import { createHash } from 'node:crypto'
import type { NextFunction, Request, RequestHandler, Response, Router } from 'express'
import { Router as createRouter } from 'express'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { hashSessionToken, LoginAttemptLimiter, verifyPassword } from '../auth.js'
import { createLoginSessions, findAdminByEmail, provisionAdminPortalIdentity } from '../admin-portal-identity.js'
import { authenticateUser, beginRegistration, completeRegistration, issueVerificationCode, resendRegistrationCode, resetPassword, UserAuthError, verifyEmailCode, MySqlUserAuthRepository } from '../user-auth.js'
import type { AdminRole } from '../admin-access.js'

export interface AuthOptions {
  db: Pool | null
  cookieSecure: boolean
  sessionSecret: string
}

export interface PortalAuthOptions {
  db: Pool | null
  cookieSecure: boolean
  sessionSecret: string
  sendVerificationCode?: (email: string, purpose: 'verify_email' | 'reset_password', code: string) => Promise<void>
}

interface AdminRow extends RowDataPacket { id: number; email: string; password_hash: string; status: 'active' | 'disabled' }

const maxEmailLength = 254
const maxPasswordLength = 1024

function requestIp(request: Request): string { return request.ip || request.socket.remoteAddress || 'unknown' }
function limiterKey(ip: string, email: string): string { return `${ip}:${createHash('sha256').update(email).digest('hex')}` }

function cookies(request: Request): Record<string, string> {
  return Object.fromEntries((request.headers.cookie ?? '').split(';').map(item => item.trim().split('=' as string, 2) as [string, string]).filter(([key]) => key).map(([key, value]) => [key, decodeURIComponent(value)]))
}

export function requireAdmin(db: Pool | null, sessionSecret = ''): RequestHandler {
  return async (request: Request & { adminId?: number; adminRole?: AdminRole }, response: Response, next: NextFunction) => {
    const token = cookies(request).chengyu_session
    if (!db || !token) return response.status(401).json({ error: { code: 'UNAUTHORIZED', message: '请先登录' } })
    try {
      const [rows] = await db.query<(RowDataPacket & { admin_id: number; admin_role: AdminRole })[]>("SELECT s.admin_id, COALESCE(r.role, 'super_admin') AS admin_role FROM sessions s JOIN admins a ON a.id=s.admin_id LEFT JOIN admin_role_assignments r ON r.admin_id=a.id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>UTC_TIMESTAMP(6) AND a.status='active' LIMIT 1", [hashSessionToken(token, sessionSecret)])
      if (!rows[0]) return response.status(401).json({ error: { code: 'UNAUTHORIZED', message: '登录已过期，请重新登录' } })
      request.adminId = rows[0].admin_id
      request.adminRole = rows[0].admin_role
      next()
    } catch (error) { next(error) }
  }
}

export function authRoutes(options: AuthOptions): Router {
  const router = createRouter()
  const limiter = new LoginAttemptLimiter()
  const ipLimiter = new LoginAttemptLimiter(100)
  router.post('/login', async (request, response, next) => {
    if (!options.db) return response.status(503).json({ error: { code: 'DATABASE_UNAVAILABLE', message: '数据库暂不可用' } })
    const email = String(request.body?.email ?? '').trim().toLowerCase()
    const password = String(request.body?.password ?? '')
    const ip = requestIp(request)
    if (!ipLimiter.allow(ip)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '登录尝试过于频繁，请稍后再试' } })
    if (!email || !password || email.length > maxEmailLength || password.length > maxPasswordLength) return response.status(400).json({ error: { code: 'INVALID_INPUT', message: '请输入有效的邮箱和密码', fields: { email: '邮箱或密码格式无效' } } })
    const limitKey = limiterKey(ip, email)
    if (!limiter.allow(limitKey)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '登录尝试过于频繁，请稍后再试' } })
    try {
      const [rows] = await options.db.query<AdminRow[]>('SELECT id, email, password_hash, status FROM admins WHERE email = ? LIMIT 1', [email])
      const admin = rows[0]
      if (!admin || admin.status !== 'active' || !(await verifyPassword(password, admin.password_hash))) return response.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: '邮箱或密码错误' } })
      limiter.clear(limitKey)
      const portal = await provisionAdminPortalIdentity(options.db, admin.id)
      const tokens = await createLoginSessions(options.db, { userId: portal.id, adminId: admin.id, sessionSecret: options.sessionSecret })
      await options.db.query('UPDATE admins SET last_login_at = UTC_TIMESTAMP(6) WHERE id = ?', [admin.id])
      response.cookie('chengyu_session', tokens.adminToken!, { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, maxAge: 1000 * 60 * 60 * 24 * 30, path: '/' })
      response.cookie('chengyu_portal_session', tokens.portalToken, { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, maxAge: 1000 * 60 * 60 * 24 * 30, path: '/' })
      response.json({ user: { id: admin.id, email: admin.email, canAccessPortal: true } })
    } catch (error) { next(error) }
  })
  router.post('/logout', async (request, response, next) => {
    if (options.db) try {
      const values = cookies(request)
      if (values.chengyu_session) await options.db.query<ResultSetHeader>('UPDATE sessions SET revoked_at = UTC_TIMESTAMP(6) WHERE token_hash = ?', [hashSessionToken(values.chengyu_session, options.sessionSecret)])
      if (values.chengyu_portal_session) await options.db.query<ResultSetHeader>('UPDATE user_sessions SET revoked_at = UTC_TIMESTAMP(6) WHERE token_hash = ?', [hashSessionToken(values.chengyu_portal_session, options.sessionSecret)])
    } catch (error) { return next(error) }
    response.clearCookie('chengyu_session', { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, path: '/' })
    response.clearCookie('chengyu_portal_session', { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, path: '/' })
    response.status(204).end()
  })
  return router
}

function portalError(error: unknown, response: Response, next: NextFunction): void {
  if (!(error instanceof UserAuthError)) return next(error)
  const status = error.code === 'DATABASE_UNAVAILABLE' ? 503 : error.code === 'EMAIL_TAKEN' ? 409 : error.code === 'INVALID_CREDENTIALS' ? 401 : error.code === 'ACCOUNT_DISABLED' ? 403 : 400
  response.status(status).json({ error: { code: error.code, message: error.message } })
}

export function portalAuthRoutes(options: PortalAuthOptions): Router {
  const router = createRouter()
  const limiter = new LoginAttemptLimiter()
  const loginIpLimiter = new LoginAttemptLimiter(100)
  const verificationLimiter = new LoginAttemptLimiter(3)
  const verificationIpLimiter = new LoginAttemptLimiter(30)
  const codeAttemptLimiter = new LoginAttemptLimiter(10)
  const codeAttemptIpLimiter = new LoginAttemptLimiter(100)
  const repository = () => {
    if (!options.db) throw new UserAuthError('DATABASE_UNAVAILABLE', '数据库暂不可用')
    return new MySqlUserAuthRepository(options.db)
  }
  const send = options.sendVerificationCode ?? (async () => undefined)
  router.post('/register', async (request, response, next) => {
    const email = String(request.body?.email ?? '').trim().toLowerCase()
    const ip = requestIp(request)
    const limitKey = limiterKey(ip, email)
    if (!verificationIpLimiter.allow(ip) || !verificationLimiter.allow(limitKey)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '验证码发送过于频繁，请稍后再试' } })
    try {
      if (options.db && await findAdminByEmail(options.db, email)) throw new UserAuthError('EMAIL_TAKEN', '管理员账号已存在，请直接登录')
      const database = options.db; if (!database) throw new UserAuthError('DATABASE_UNAVAILABLE', '数据库暂不可用')
      const pending = await beginRegistration(database, email, String(request.body?.password ?? ''), options.sessionSecret)
      await send(pending.email, 'verify_email', pending.code)
      response.status(201).json({ user: { email: pending.email }, message: '验证码已发送，验证通过后才会创建账号' })
    } catch (error) { portalError(error, response, next) }
  })
  router.post('/verify-email', async (request, response, next) => {
    const email = String(request.body?.email ?? '').trim().toLowerCase()
    const ip = requestIp(request); const limitKey = limiterKey(ip, email)
    if (!codeAttemptIpLimiter.allow(ip) || !codeAttemptLimiter.allow(limitKey)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '验证尝试过于频繁，请稍后再试' } })
    try {
      const repo = repository(); const legacy = await repo.findUserByEmail(email)
      const user = legacy?.status === 'pending'
        ? await verifyEmailCode(repo, email, String(request.body?.code ?? ''), 'verify_email', options.sessionSecret)
        : await completeRegistration(options.db!, email, String(request.body?.code ?? ''), options.sessionSecret)
      codeAttemptLimiter.clear(limitKey)
      response.json({ user: { id: user.publicId, email: user.email, status: user.status } })
    } catch (error) { portalError(error, response, next) }
  })
  router.post('/resend-verification', async (request, response, next) => {
    const email = String(request.body?.email ?? '').trim().toLowerCase()
    const ip = requestIp(request); const limitKey = limiterKey(ip, email)
    if (!verificationIpLimiter.allow(ip) || !verificationLimiter.allow(limitKey)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '验证码发送过于频繁，请稍后再试' } })
    try {
      const repo = repository(); const legacy = await repo.findUserByEmail(email)
      const code = legacy?.status === 'pending'
        ? await issueVerificationCode(repo, email, 'verify_email', options.sessionSecret)
        : await resendRegistrationCode(options.db!, email, options.sessionSecret)
      if (code) await send(email, 'verify_email', code)
      response.status(202).json({ message: '如果该邮箱正在等待验证，新验证码将发送到该邮箱' })
    } catch (error) { portalError(error, response, next) }
  })
  router.post('/login', async (request, response, next) => {
    const ip = requestIp(request)
    const email = String(request.body?.email ?? '').trim().toLowerCase()
    const password = String(request.body?.password ?? '')
    const limitKey = limiterKey(ip, email)
    if (!loginIpLimiter.allow(ip) || !limiter.allow(limitKey)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '登录尝试过于频繁，请稍后再试' } })
    if (!email || !password || email.length > maxEmailLength || password.length > maxPasswordLength) return response.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: '邮箱或密码错误' } })
    try {
      const admin = options.db ? await findAdminByEmail(options.db, email) : null
      const authenticatedAdmin = admin?.status === 'active' && await verifyPassword(password, admin.passwordHash) ? admin : null
      const user = authenticatedAdmin
        ? await provisionAdminPortalIdentity(options.db!, authenticatedAdmin.id)
        : await authenticateUser(repository(), email, password)
      const [customers] = await options.db!.query<(RowDataPacket & { status: string })[]>('SELECT status FROM customers WHERE id=? LIMIT 1', [user.customerId])
      if (customers[0]?.status !== 'active') throw new UserAuthError('ACCOUNT_DISABLED', '账号已停用')
      const tokens = await createLoginSessions(options.db!, { userId: user.id, ...(authenticatedAdmin ? { adminId: authenticatedAdmin.id } : {}), sessionSecret: options.sessionSecret })
      await options.db!.query('UPDATE users SET last_login_at=UTC_TIMESTAMP(6) WHERE id=?', [user.id])
      if (authenticatedAdmin) await options.db!.query('UPDATE admins SET last_login_at=UTC_TIMESTAMP(6) WHERE id=?', [authenticatedAdmin.id])
      await options.db!.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('user', ?, 'portal.login', 'user', ?, ?)", [user.id, user.publicId, JSON.stringify({ customerId: user.customerId })])
      limiter.clear(limitKey)
      response.cookie('chengyu_portal_session', tokens.portalToken, { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, maxAge: 1000 * 60 * 60 * 24 * 30, path: '/' })
      if (tokens.adminToken) response.cookie('chengyu_session', tokens.adminToken, { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, maxAge: 1000 * 60 * 60 * 24 * 30, path: '/' })
      response.json({ user: { id: user.publicId, email: user.email, canAccessAdmin: Boolean(authenticatedAdmin) } })
    } catch (error) { portalError(error, response, next) }
  })
  router.post('/logout', async (request, response, next) => {
    try {
      if (options.db) {
        const values = cookies(request)
        if (values.chengyu_portal_session) await options.db.query('UPDATE user_sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE token_hash=?', [hashSessionToken(values.chengyu_portal_session, options.sessionSecret)])
        if (values.chengyu_session) await options.db.query('UPDATE sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE token_hash=?', [hashSessionToken(values.chengyu_session, options.sessionSecret)])
      }
      response.clearCookie('chengyu_portal_session', { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, path: '/' })
      response.clearCookie('chengyu_session', { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, path: '/' })
      response.status(204).end()
    } catch (error) { next(error) }
  })
  router.post('/forgot-password', async (request, response, next) => {
    const email = String(request.body?.email ?? '').trim().toLowerCase()
    const ip = requestIp(request)
    const limitKey = limiterKey(ip, email)
    if (!verificationIpLimiter.allow(ip) || !verificationLimiter.allow(limitKey)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '验证码发送过于频繁，请稍后再试' } })
    try {
      const repo = repository()
      try { const code = await issueVerificationCode(repo, email, 'reset_password', options.sessionSecret); await send(email, 'reset_password', code) } catch (error) { if (!(error instanceof UserAuthError) || error.code !== 'USER_NOT_FOUND') throw error }
      response.status(202).json({ message: '如果邮箱已注册，验证码将发送到该邮箱' })
    } catch (error) { portalError(error, response, next) }
  })
  router.post('/reset-password', async (request, response, next) => {
    const email = String(request.body?.email ?? '').trim().toLowerCase()
    const ip = requestIp(request); const limitKey = limiterKey(ip, email)
    if (!codeAttemptIpLimiter.allow(ip) || !codeAttemptLimiter.allow(limitKey)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '验证尝试过于频繁，请稍后再试' } })
    try {
      await resetPassword(repository(), email, String(request.body?.code ?? ''), String(request.body?.password ?? ''), options.sessionSecret)
      codeAttemptLimiter.clear(limitKey)
      response.json({ message: '密码已重置' })
    } catch (error) { portalError(error, response, next) }
  })
  return router
}

export function requireUser(db: Pool | null, sessionSecret = ''): RequestHandler {
  return async (request: Request & { userId?: number; customerId?: number; portalAdminId?: number; userEmail?: string }, response: Response, next: NextFunction) => {
    const token = cookies(request).chengyu_portal_session
    if (!db || !token) return response.status(401).json({ error: { code: 'UNAUTHORIZED', message: '请先登录' } })
    try {
      const [rows] = await db.query<(RowDataPacket & { user_id: number; customer_id: number; email: string; admin_id: number | null })[]>("SELECT s.user_id, u.customer_id, u.email, IF(a.status='active', a.id, NULL) AS admin_id FROM user_sessions s JOIN users u ON u.id=s.user_id JOIN customers c ON c.id=u.customer_id LEFT JOIN admins a ON a.id=u.admin_id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>UTC_TIMESTAMP(6) AND u.status='active' AND c.status='active' LIMIT 1", [hashSessionToken(token, sessionSecret)])
      if (!rows[0]) return response.status(401).json({ error: { code: 'UNAUTHORIZED', message: '登录已过期，请重新登录' } })
      request.userId = rows[0].user_id
      request.customerId = rows[0].customer_id
      request.portalAdminId = rows[0].admin_id ?? undefined
      request.userEmail = rows[0].email
      next()
    } catch (error) { next(error) }
  }
}
