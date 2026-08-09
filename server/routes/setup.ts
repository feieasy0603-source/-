import { createHash, timingSafeEqual } from 'node:crypto'
import type { Request, Router } from 'express'
import { Router as createRouter } from 'express'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { hashPassword, LoginAttemptLimiter } from '../auth.js'

interface SetupOptions {
  db: Pool | null
  setupToken?: string
}

interface CountRow extends RowDataPacket { total: number }
interface LockRow extends RowDataPacket { acquired: number | null }

const setupLockName = 'chengyu_dns:first_admin'
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function requestIp(request: Request): string {
  return request.ip || request.socket.remoteAddress || 'unknown'
}

function tokenMatches(received: string, expected: string): boolean {
  const left = createHash('sha256').update(received).digest()
  const right = createHash('sha256').update(expected).digest()
  return timingSafeEqual(left, right)
}

export function setupRoutes(options: SetupOptions): Router {
  const router = createRouter()
  const attempts = new LoginAttemptLimiter(10, 15 * 60_000, 10_000)

  router.get('/status', async (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store')
    if (!options.db) return response.status(503).json({ error: { code: 'DATABASE_UNAVAILABLE', message: '数据库暂不可用' } })
    try {
      const [rows] = await options.db.query<RowDataPacket[]>('SELECT 1 FROM admins LIMIT 1')
      response.json({ required: rows.length === 0 })
    } catch (error) { next(error) }
  })

  router.post('/admin', async (request, response, next) => {
    if (!options.db) return response.status(503).json({ error: { code: 'DATABASE_UNAVAILABLE', message: '数据库暂不可用' } })
    if (!options.setupToken) return response.status(503).json({ error: { code: 'SETUP_UNAVAILABLE', message: '首次安装服务尚未初始化，请重启服务后重试' } })

    const ip = requestIp(request)
    if (!attempts.allow(ip)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '安装尝试过于频繁，请稍后再试' } })
    const setupToken = String(request.body?.setupToken ?? '')
    if (!tokenMatches(setupToken, options.setupToken)) return response.status(401).json({ error: { code: 'INVALID_SETUP_TOKEN', message: '安装码无效' } })

    const email = String(request.body?.email ?? '').trim().toLowerCase()
    const password = String(request.body?.password ?? '')
    if (!emailPattern.test(email) || email.length > 254) return response.status(400).json({ error: { code: 'INVALID_INPUT', message: '请输入有效的管理员邮箱', fields: { email: '邮箱格式无效' } } })
    if (password.length < 12 || password.length > 1024) return response.status(400).json({ error: { code: 'INVALID_INPUT', message: '管理员密码需要 12 至 1024 个字符', fields: { password: '管理员密码需要 12 至 1024 个字符' } } })

    const passwordHash = await hashPassword(password)
    const connection = await options.db.getConnection()
    let locked = false
    let transaction = false
    try {
      const [locks] = await connection.query<LockRow[]>('SELECT GET_LOCK(?, 5) AS acquired', [setupLockName])
      locked = locks[0]?.acquired === 1
      if (!locked) return response.status(503).json({ error: { code: 'SETUP_BUSY', message: '另一项安装操作正在进行，请稍后重试' } })
      await connection.beginTransaction()
      transaction = true
      const [counts] = await connection.query<CountRow[]>('SELECT COUNT(*) AS total FROM admins')
      if (Number(counts[0]?.total ?? 0) > 0) {
        await connection.rollback()
        transaction = false
        return response.status(409).json({ error: { code: 'SETUP_ALREADY_COMPLETED', message: '管理员已创建，请直接登录' } })
      }
      await connection.query("INSERT INTO admins (email, password_hash, status) VALUES (?, ?, 'active')", [email, passwordHash])
      await connection.commit()
      transaction = false
      attempts.clear(ip)
      response.status(201).json({ admin: { email }, message: '管理员创建成功，请登录管理端' })
    } catch (error) {
      if (transaction) await connection.rollback()
      next(error)
    } finally {
      if (locked) await connection.query('SELECT RELEASE_LOCK(?)', [setupLockName]).catch(() => undefined)
      connection.release()
    }
  })

  return router
}
