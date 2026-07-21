import type { NextFunction, Request, RequestHandler, Response, Router } from 'express'
import { Router as createRouter } from 'express'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createSessionToken, hashSessionToken, LoginAttemptLimiter, verifyPassword } from '../auth.js'
import { authenticateUser, issueVerificationCode, registerUser, resetPassword, UserAuthError, verifyEmailCode, MySqlUserAuthRepository } from '../user-auth.js'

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

function cookies(request: Request): Record<string, string> {
  return Object.fromEntries((request.headers.cookie ?? '').split(';').map(item => item.trim().split('=' as string, 2) as [string, string]).filter(([key]) => key).map(([key, value]) => [key, decodeURIComponent(value)]))
}

export function requireAdmin(db: Pool | null, sessionSecret = ''): RequestHandler {
  return async (request: Request & { adminId?: number }, response: Response, next: NextFunction) => {
    const token = cookies(request).chengyu_session
    if (!db || !token) return response.status(401).json({ error: { code: 'UNAUTHORIZED', message: '请先登录' } })
    try {
      const [rows] = await db.query<(RowDataPacket & { admin_id: number })[]>('SELECT admin_id FROM sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP(6) LIMIT 1', [hashSessionToken(token, sessionSecret)])
      if (!rows[0]) return response.status(401).json({ error: { code: 'UNAUTHORIZED', message: '登录已过期，请重新登录' } })
      request.adminId = rows[0].admin_id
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
    const ip = request.ip || request.socket.remoteAddress || 'unknown'
    const limitKey = `${ip}:${email}`
    if (!ipLimiter.allow(ip) || !limiter.allow(limitKey)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '登录尝试过于频繁，请稍后再试' } })
    if (!email || !password) return response.status(400).json({ error: { code: 'INVALID_INPUT', message: '请输入邮箱和密码', fields: { email: '邮箱和密码不能为空' } } })
    try {
      const [rows] = await options.db.query<AdminRow[]>('SELECT id, email, password_hash, status FROM admins WHERE email = ? LIMIT 1', [email])
      const admin = rows[0]
      if (!admin || admin.status !== 'active' || !(await verifyPassword(password, admin.password_hash))) return response.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: '邮箱或密码错误' } })
      limiter.clear(limitKey)
      const token = createSessionToken()
      await options.db.query('INSERT INTO sessions (admin_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 DAY))', [admin.id, hashSessionToken(token, options.sessionSecret)])
      await options.db.query('UPDATE admins SET last_login_at = UTC_TIMESTAMP(6) WHERE id = ?', [admin.id])
      response.cookie('chengyu_session', token, { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, maxAge: 1000 * 60 * 60 * 24 * 30, path: '/' })
      response.json({ user: { id: admin.id, email: admin.email } })
    } catch (error) { next(error) }
  })
  router.post('/logout', async (request, response, next) => {
    if (options.db) try { const token = cookies(request).chengyu_session; if (token) await options.db.query<ResultSetHeader>('UPDATE sessions SET revoked_at = UTC_TIMESTAMP(6) WHERE token_hash = ?', [hashSessionToken(token, options.sessionSecret)]) } catch (error) { return next(error) }
    response.clearCookie('chengyu_session', { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, path: '/' })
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
  const repository = () => {
    if (!options.db) throw new UserAuthError('DATABASE_UNAVAILABLE', '数据库暂不可用')
    return new MySqlUserAuthRepository(options.db)
  }
  const send = options.sendVerificationCode ?? (async () => undefined)
  router.post('/register', async (request, response, next) => {
    const email = String(request.body?.email ?? '').trim().toLowerCase()
    const ip = request.ip || request.socket.remoteAddress || 'unknown'
    const limitKey = `${ip}:${email}`
    if (!verificationIpLimiter.allow(ip) || !verificationLimiter.allow(limitKey)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '验证码发送过于频繁，请稍后再试' } })
    try {
      const repo = repository()
      const user = await registerUser(repo, email, String(request.body?.password ?? ''))
      const code = await issueVerificationCode(repo, user.email, 'verify_email', options.sessionSecret)
      await send(user.email, 'verify_email', code)
      response.status(201).json({ user: { id: user.publicId, email: user.email }, message: '验证码已发送' })
    } catch (error) { portalError(error, response, next) }
  })
  router.post('/verify-email', async (request, response, next) => {
    try {
      const user = await verifyEmailCode(repository(), String(request.body?.email ?? ''), String(request.body?.code ?? ''), 'verify_email', options.sessionSecret)
      response.json({ user: { id: user.publicId, email: user.email, status: user.status } })
    } catch (error) { portalError(error, response, next) }
  })
  router.post('/login', async (request, response, next) => {
    const ip = request.ip || request.socket.remoteAddress || 'unknown'
    const email = String(request.body?.email ?? '').trim().toLowerCase()
    const limitKey = `${ip}:${email}`
    if (!loginIpLimiter.allow(ip) || !limiter.allow(limitKey)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '登录尝试过于频繁，请稍后再试' } })
    try {
      const user = await authenticateUser(repository(), email, String(request.body?.password ?? ''))
      const token = createSessionToken()
      await options.db!.query('INSERT INTO user_sessions (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 DAY))', [user.id, hashSessionToken(token, options.sessionSecret)])
      await options.db!.query('UPDATE users SET last_login_at=UTC_TIMESTAMP(6) WHERE id=?', [user.id])
      limiter.clear(limitKey)
      response.cookie('chengyu_portal_session', token, { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, maxAge: 1000 * 60 * 60 * 24 * 30, path: '/' })
      response.json({ user: { id: user.publicId, email: user.email } })
    } catch (error) { portalError(error, response, next) }
  })
  router.post('/logout', async (request, response, next) => {
    try {
      if (options.db) { const token = cookies(request).chengyu_portal_session; if (token) await options.db.query('UPDATE user_sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE token_hash=?', [hashSessionToken(token, options.sessionSecret)]) }
      response.clearCookie('chengyu_portal_session', { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, path: '/' })
      response.status(204).end()
    } catch (error) { next(error) }
  })
  router.post('/forgot-password', async (request, response, next) => {
    const email = String(request.body?.email ?? '').trim().toLowerCase()
    const ip = request.ip || request.socket.remoteAddress || 'unknown'
    const limitKey = `${ip}:${email}`
    if (!verificationIpLimiter.allow(ip) || !verificationLimiter.allow(limitKey)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '验证码发送过于频繁，请稍后再试' } })
    try {
      const repo = repository()
      try { const code = await issueVerificationCode(repo, email, 'reset_password', options.sessionSecret); await send(email, 'reset_password', code) } catch (error) { if (!(error instanceof UserAuthError) || error.code !== 'USER_NOT_FOUND') throw error }
      response.status(202).json({ message: '如果邮箱已注册，验证码将发送到该邮箱' })
    } catch (error) { portalError(error, response, next) }
  })
  router.post('/reset-password', async (request, response, next) => {
    try {
      await resetPassword(repository(), String(request.body?.email ?? ''), String(request.body?.code ?? ''), String(request.body?.password ?? ''), options.sessionSecret)
      response.json({ message: '密码已重置' })
    } catch (error) { portalError(error, response, next) }
  })
  return router
}

export function requireUser(db: Pool | null, sessionSecret = ''): RequestHandler {
  return async (request: Request & { userId?: number; customerId?: number }, response: Response, next: NextFunction) => {
    const token = cookies(request).chengyu_portal_session
    if (!db || !token) return response.status(401).json({ error: { code: 'UNAUTHORIZED', message: '请先登录' } })
    try {
      const [rows] = await db.query<(RowDataPacket & { user_id: number; customer_id: number; email: string })[]>('SELECT s.user_id, u.customer_id, u.email FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>UTC_TIMESTAMP(6) AND u.status=\'active\' LIMIT 1', [hashSessionToken(token, sessionSecret)])
      if (!rows[0]) return response.status(401).json({ error: { code: 'UNAUTHORIZED', message: '登录已过期，请重新登录' } })
      request.userId = rows[0].user_id
      request.customerId = rows[0].customer_id
      next()
    } catch (error) { next(error) }
  }
}
