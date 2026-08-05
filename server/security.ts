import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { NextFunction, Request, RequestHandler, Response } from 'express'

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS'])

function readCookies(request: Request): Record<string, string> {
  const result: Record<string, string> = {}
  for (const item of (request.headers.cookie ?? '').split(';')) {
    const separator = item.indexOf('=')
    if (separator < 1) continue
    try { result[item.slice(0, separator).trim()] = decodeURIComponent(item.slice(separator + 1)) } catch { /* Ignore malformed cookies. */ }
  }
  return result
}

function equal(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function csrfTokenRoute(secure: boolean): RequestHandler {
  return (request, response) => {
    const existing = readCookies(request).chengyu_csrf
    const token = existing && /^[A-Za-z0-9_-]{43}$/.test(existing) ? existing : randomBytes(32).toString('base64url')
    response.set('cache-control', 'no-store')
    if (token !== existing) response.cookie('chengyu_csrf', token, { httpOnly: false, sameSite: 'strict', secure, path: '/' })
    response.json({ token })
  }
}

export function requestIntegrity(options: { allowedOrigins?: string[]; isProduction: boolean }): RequestHandler {
  const allowed = new Set((options.allowedOrigins ?? []).map(origin => origin.replace(/\/$/, '')))
  return (request: Request, response: Response, next: NextFunction) => {
    if (safeMethods.has(request.method) || request.path === '/api/payments/alipay/callback') return next()
    const origin = request.get('origin')?.replace(/\/$/, '')
    const requestOrigin = `${request.protocol}://${request.get('host')}`
    if (origin && origin !== requestOrigin && !allowed.has(origin)) return response.status(403).json({ error: { code: 'ORIGIN_NOT_ALLOWED', message: '请求来源不受信任' } })

    const cookies = readCookies(request)
    const hasSession = Boolean(cookies.chengyu_session || cookies.chengyu_portal_session)
    if ((options.isProduction || (hasSession && Boolean(origin))) && !equal(request.get('x-csrf-token'), cookies.chengyu_csrf)) {
      return response.status(403).json({ error: { code: 'CSRF_TOKEN_INVALID', message: '安全令牌无效，请刷新页面后重试' } })
    }
    next()
  }
}
