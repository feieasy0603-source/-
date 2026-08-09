import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import helmet from 'helmet'
import mysql from 'mysql2/promise'
import { LoginAttemptLimiter } from './auth.js'
import { csrfTokenRoute, requestIntegrity } from './security.js'
import { defaultSiteSettings } from './site-settings.js'

export interface DatabaseInstallationInput {
  setupToken: string
  host: string
  port: number
  database: string
  user: string
  password: string
}

interface InstallationAppOptions {
  setupToken: string
  onInstall: (mysqlUrl: string) => Promise<void>
  onInstalled?: () => void
}

interface DatabaseInstallerOptions {
  host: string
  port: number
  staticDir: string
  initialize: (mysqlUrl: string) => Promise<void>
}

function installationFile(): string {
  return resolve(process.env.CHENGYU_DATA_DIR?.trim() || '.data', 'installation.json')
}

export async function readInstalledMysqlUrl(): Promise<string | undefined> {
  const environmentUrl = process.env.MYSQL_URL?.trim()
  if (environmentUrl && !environmentUrl.includes('replace-with-')) return environmentUrl
  try {
    const parsed = JSON.parse(await readFile(installationFile(), 'utf8')) as { mysqlUrl?: unknown }
    return typeof parsed.mysqlUrl === 'string' && parsed.mysqlUrl.trim() ? parsed.mysqlUrl.trim() : undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined
    throw error
  }
}

export function databaseInputToUrl(input: Omit<DatabaseInstallationInput, 'setupToken'>): string {
  const host = String(input.host ?? '').trim()
  const database = String(input.database ?? '').trim()
  const user = String(input.user ?? '').trim()
  const password = String(input.password ?? '')
  const port = Number(input.port)
  if (!host || host.length > 253 || !/^[A-Za-z0-9.-]+$/.test(host)) throw new Error('请输入有效的 MySQL 主机地址')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('请输入有效的 MySQL 端口')
  if (!/^[A-Za-z0-9_$-]{1,64}$/.test(database)) throw new Error('数据库名只能包含字母、数字、下划线、$ 和连字符')
  if (!user || user.length > 128) throw new Error('请输入有效的 MySQL 用户名')
  if (password.length > 1024) throw new Error('MySQL 密码过长')
  return `mysql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`
}

export async function testMysqlConnection(mysqlUrl: string): Promise<void> {
  const connection = await mysql.createConnection({ uri: mysqlUrl, connectTimeout: 5_000 })
  try { await connection.query('SELECT 1') } finally { await connection.end() }
}

export async function saveInstalledMysqlUrl(mysqlUrl: string, target = installationFile()): Promise<void> {
  const directory = resolve(target, '..')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify({ mysqlUrl })}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await rename(temporary, target)
    await chmod(target, 0o600)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

function tokenMatches(received: string, expected: string): boolean {
  const left = createHash('sha256').update(received).digest()
  const right = createHash('sha256').update(expected).digest()
  return timingSafeEqual(left, right)
}

export function createDatabaseInstallationApp(options: InstallationAppOptions): Express {
  const app = express()
  const limiter = new LoginAttemptLimiter(10, 15 * 60_000)
  let installing = false
  app.set('trust proxy', process.env.TRUST_PROXY || 'loopback, linklocal, uniquelocal')
  app.disable('x-powered-by')
  app.use(helmet())
  app.use(express.json({ limit: '16kb' }))
  app.get('/api/health', (_request, response) => response.json({ ok: true, installing: true }))
  app.get('/api/csrf', csrfTokenRoute(false))
  app.use(requestIntegrity({ isProduction: true }))
  app.get('/api/installation/status', (_request, response) => response.set('cache-control', 'no-store').json({ required: true }))
  app.get('/api/site-settings', (_request, response) => response.set('cache-control', 'no-store').json(defaultSiteSettings))
  app.post('/api/installation/database', async (request, response) => {
    const ip = request.ip || request.socket.remoteAddress || 'unknown'
    if (!limiter.allow(ip)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '安装尝试过于频繁，请稍后再试' } })
    if (!tokenMatches(String(request.body?.setupToken ?? ''), options.setupToken)) return response.status(401).json({ error: { code: 'INVALID_SETUP_TOKEN', message: '安装码无效' } })
    if (installing) return response.status(409).json({ error: { code: 'INSTALLATION_IN_PROGRESS', message: '数据库正在初始化，请稍候' } })
    try {
      const mysqlUrl = databaseInputToUrl({ host: request.body?.host, port: request.body?.port, database: request.body?.database, user: request.body?.user, password: request.body?.password })
      installing = true
      await options.onInstall(mysqlUrl)
      limiter.clear(ip)
      response.on('finish', () => options.onInstalled?.())
      response.clearCookie('chengyu_csrf', { sameSite: 'strict', path: '/' })
      response.status(201).json({ message: '数据库连接成功，正在初始化系统', restarting: true })
    } catch (error) {
      installing = false
      const details = error instanceof Error ? error.message : ''
      const message = /denied|permission|privilege|command/i.test(details)
        ? 'MySQL 账号缺少初始化权限，请授予建表、修改表和索引权限后重试'
        : details && !/connect|timeout|ECONN|ENOTFOUND/i.test(details)
          ? details
          : '无法连接 MySQL，请检查地址、数据库、账号和网络权限'
      response.status(400).json({ error: { code: 'DATABASE_CONNECTION_FAILED', message } })
    }
  })
  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    console.error('Database installer error', error)
    response.status(500).json({ error: { code: 'INSTALLATION_FAILED', message: '安装服务暂时无法处理请求' } })
  })
  return app
}

export async function runDatabaseInstaller(options: DatabaseInstallerOptions): Promise<string> {
  const setupToken = randomBytes(24).toString('base64url')
  process.env.SETUP_TOKEN ||= setupToken
  let installedUrl = ''
  let finish: ((mysqlUrl: string) => void) | undefined
  let fail: ((error: Error) => void) | undefined
  const completed = new Promise<string>((resolveCompleted, rejectCompleted) => { finish = resolveCompleted; fail = rejectCompleted })
  const app = createDatabaseInstallationApp({
    setupToken,
    onInstall: async mysqlUrl => {
      await testMysqlConnection(mysqlUrl)
      await options.initialize(mysqlUrl)
      await saveInstalledMysqlUrl(mysqlUrl)
      installedUrl = mysqlUrl
    },
    onInstalled: () => setTimeout(() => server.close(() => finish?.(installedUrl)), 100),
  })
  app.use(express.static(options.staticDir))
  app.get(/^(?!\/api).*/, (_request, response) => response.sendFile(resolve(options.staticDir, 'admin.html')))
  const server: ReturnType<Express['listen']> = app.listen(options.port, options.host, () => {
    console.log(`Database installer listening on http://${options.host}:${options.port}/admin.html`)
    console.log(`One-time database setup code: ${setupToken}`)
  })
  server.on('error', error => fail?.(error))
  app.use((_request, response) => response.status(404).json({ error: { code: 'NOT_FOUND', message: '接口不存在' } }))
  return completed
}
