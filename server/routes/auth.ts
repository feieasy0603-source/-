import type { NextFunction, Request, RequestHandler, Response, Router } from 'express'
import { Router as createRouter } from 'express'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createSessionToken, hashSessionToken, LoginAttemptLimiter, verifyPassword } from '../auth.js'

export interface AuthOptions {
  db: Pool | null
  cookieSecure: boolean
  sessionSecret: string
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
  router.post('/login', async (request, response, next) => {
    if (!options.db) return response.status(503).json({ error: { code: 'DATABASE_UNAVAILABLE', message: '数据库暂不可用' } })
    const email = String(request.body?.email ?? '').trim().toLowerCase()
    const password = String(request.body?.password ?? '')
    const ip = request.ip || request.socket.remoteAddress || 'unknown'
    if (!limiter.allow(ip)) return response.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: '登录尝试过于频繁，请稍后再试' } })
    if (!email || !password) return response.status(400).json({ error: { code: 'INVALID_INPUT', message: '请输入邮箱和密码', fields: { email: '邮箱和密码不能为空' } } })
    try {
      const [rows] = await options.db.query<AdminRow[]>('SELECT id, email, password_hash, status FROM admins WHERE email = ? LIMIT 1', [email])
      const admin = rows[0]
      if (!admin || admin.status !== 'active' || !(await verifyPassword(password, admin.password_hash))) return response.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: '邮箱或密码错误' } })
      limiter.clear(ip)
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
