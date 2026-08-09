import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createDatabaseInstallationApp, databaseInputToUrl, readInstalledMysqlUrl, saveInstalledMysqlUrl } from './installation.js'

function csrfRequest(app: ReturnType<typeof createDatabaseInstallationApp>) {
  return request(app).get('/api/csrf').then(issued => ({ token: issued.body.token as string, cookie: String(issued.headers['set-cookie']?.[0]).split(';')[0] }))
}

describe('browser database installation', () => {
  it('reports a healthy process while waiting for database configuration', async () => {
    const app = createDatabaseInstallationApp({ setupToken: 'database-setup-token', onInstall: async () => undefined })
    await request(app).get('/api/health').expect(200, { ok: true, installing: true })
  })

  it('ignores the old template connection placeholder', async () => {
    const previous = process.env.MYSQL_URL
    const previousDataDir = process.env.CHENGYU_DATA_DIR
    const directory = await mkdtemp(join(tmpdir(), 'chengyu-installation-empty-'))
    process.env.MYSQL_URL = 'mysql://user:replace-with-password@127.0.0.1:3306/db'
    process.env.CHENGYU_DATA_DIR = directory
    try { await expect(readInstalledMysqlUrl()).resolves.toBeUndefined() }
    finally {
      if (previous === undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL = previous
      if (previousDataDir === undefined) delete process.env.CHENGYU_DATA_DIR; else process.env.CHENGYU_DATA_DIR = previousDataDir
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('builds an encoded MySQL URL from validated fields', () => {
    expect(databaseInputToUrl({ host: 'db.internal', port: 3306, database: 'chengyu_dns', user: 'dns user', password: 'p@ss:/word' })).toBe('mysql://dns%20user:p%40ss%3A%2Fword@db.internal:3306/chengyu_dns')
    expect(() => databaseInputToUrl({ host: 'https://evil.example', port: 3306, database: 'db', user: 'u', password: '' })).toThrow('MySQL 主机')
    expect(() => databaseInputToUrl({ host: 'localhost', port: 70000, database: 'db', user: 'u', password: '' })).toThrow('MySQL 端口')
  })

  it('requires the log-only setup code and accepts one valid installation', async () => {
    const onInstall = vi.fn(async () => undefined)
    const app = createDatabaseInstallationApp({ setupToken: 'database-setup-token', onInstall })
    const security = await csrfRequest(app)
    const input = { host: '127.0.0.1', port: 3306, database: 'chengyu_dns', user: 'chengyu', password: 'secret' }

    await request(app).post('/api/installation/database').set('Cookie', security.cookie).set('x-csrf-token', security.token).send({ ...input, setupToken: 'wrong' }).expect(401)
    await request(app).post('/api/installation/database').set('Cookie', security.cookie).set('x-csrf-token', security.token).send({ ...input, setupToken: 'database-setup-token' }).expect(201)

    expect(onInstall).toHaveBeenCalledWith('mysql://chengyu:secret@127.0.0.1:3306/chengyu_dns')
  })

  it('keeps the installer retryable when database initialization fails', async () => {
    const onInstall = vi.fn()
      .mockRejectedValueOnce(new Error('CREATE command denied'))
      .mockResolvedValueOnce(undefined)
    const app = createDatabaseInstallationApp({ setupToken: 'database-setup-token', onInstall })
    const security = await csrfRequest(app)
    const input = { host: '127.0.0.1', port: 3306, database: 'chengyu_dns', user: 'chengyu', password: 'secret', setupToken: 'database-setup-token' }

    await request(app)
      .post('/api/installation/database')
      .set('Cookie', security.cookie)
      .set('x-csrf-token', security.token)
      .send(input)
      .expect(400, { error: { code: 'DATABASE_CONNECTION_FAILED', message: 'MySQL 账号缺少初始化权限，请授予建表、修改表和索引权限后重试' } })
    await request(app)
      .post('/api/installation/database')
      .set('Cookie', security.cookie)
      .set('x-csrf-token', security.token)
      .send(input)
      .expect(201)

    expect(onInstall).toHaveBeenCalledTimes(2)
  })

  it('accepts an HTTPS browser origin when TLS is terminated by a reverse proxy', async () => {
    const onInstall = vi.fn(async () => undefined)
    const app = createDatabaseInstallationApp({ setupToken: 'database-setup-token', onInstall })
    const security = await csrfRequest(app)
    const input = { host: '127.0.0.1', port: 3306, database: 'chengyu_dns', user: 'chengyu', password: 'secret', setupToken: 'database-setup-token' }

    await request(app)
      .post('/api/installation/database')
      .set('Host', 'dns.example.com')
      .set('Origin', 'https://dns.example.com')
      .set('Cookie', security.cookie)
      .set('x-csrf-token', security.token)
      .send(input)
      .expect(201)

    expect(onInstall).toHaveBeenCalledOnce()
  })

  it('uses the public host forwarded by a trusted local reverse proxy', async () => {
    const onInstall = vi.fn(async () => undefined)
    const app = createDatabaseInstallationApp({ setupToken: 'database-setup-token', onInstall })
    const security = await csrfRequest(app)

    await request(app)
      .post('/api/installation/database')
      .set('Host', '127.0.0.1:4173')
      .set('X-Forwarded-Host', 'dns.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://dns.example.com')
      .set('Cookie', security.cookie)
      .set('x-csrf-token', security.token)
      .send({ host: '127.0.0.1', port: 3306, database: 'chengyu_dns', user: 'chengyu', password: 'secret', setupToken: 'database-setup-token' })
      .expect(201)

    expect(onInstall).toHaveBeenCalledOnce()
  })

  it('still rejects an installation request from another host', async () => {
    const app = createDatabaseInstallationApp({ setupToken: 'database-setup-token', onInstall: async () => undefined })
    const security = await csrfRequest(app)

    await request(app)
      .post('/api/installation/database')
      .set('Host', 'dns.example.com')
      .set('Origin', 'https://evil.example')
      .set('Cookie', security.cookie)
      .set('x-csrf-token', security.token)
      .send({ host: '127.0.0.1', port: 3306, database: 'chengyu_dns', user: 'chengyu', password: 'secret', setupToken: 'database-setup-token' })
      .expect(403, { error: { code: 'ORIGIN_NOT_ALLOWED', message: '请求来源不受信任' } })
  })

  it('stores the generated installation file with owner-only permissions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'chengyu-installation-test-'))
    try {
      const target = join(directory, 'installation.json')
      await saveInstalledMysqlUrl('mysql://user:secret@db:3306/app', target)
      expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ mysqlUrl: 'mysql://user:secret@db:3306/app' })
      expect((await stat(target)).mode & 0o777).toBe(0o600)
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
})
