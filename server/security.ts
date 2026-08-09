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

function matchesRequestHost(origin: string, host: string | undefined): boolean {
  if (!host) return false
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return parsed.host === new URL(`http://${host}`).host
  } catch {
    return false
  }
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
    if (safeMethods.has(request.method) || ['/api/payments/alipay/callback', '/api/payments/alipay/message'].includes(request.path)) return next()
    const origin = request.get('origin')?.replace(/\/$/, '')
    // Express resolves request.host from X-Forwarded-Host only when the direct
    // peer is covered by the configured trust-proxy policy.
    const requestHost = request.host
    const requestOrigin = `${request.protocol}://${requestHost}`
    // TLS is commonly terminated by Nginx, 1Panel or a cloud load balancer. In
    // that setup Express may see HTTP even though the browser correctly sends
    // an HTTPS Origin. Matching the authority keeps same-site requests working
    // without allowing another host; CSRF validation still runs below.
    if (origin && origin !== requestOrigin && !matchesRequestHost(origin, requestHost) && !allowed.has(origin)) {
      return response.status(403).json({ error: { code: 'ORIGIN_NOT_ALLOWED', message: '请求来源不受信任' } })
    }

    const cookies = readCookies(request)
    const hasSession = Boolean(cookies.chengyu_session || cookies.chengyu_portal_session)
    if ((options.isProduction || (hasSession && Boolean(origin))) && !equal(request.get('x-csrf-token'), cookies.chengyu_csrf)) {
      return response.status(403).json({ error: { code: 'CSRF_TOKEN_INVALID', message: '安全令牌无效，请刷新页面后重试' } })
    }
    next()
  }
}
