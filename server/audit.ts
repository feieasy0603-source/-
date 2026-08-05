import type { NextFunction, Request, RequestHandler, Response } from 'express'
import type { Pool } from 'mysql2/promise'

type PortalRequest = Request & { userId?: number; customerId?: number }

function portalAction(method: string, path: string): string {
  if (path === '/auth/login') return 'portal.login'
  if (path.endsWith('/offline-proof')) return 'portal.payment_proof.submitted'
  if (path.includes('/payments/alipay/')) return 'portal.payment.started'
  if (path.endsWith('/renewal')) return 'portal.renewal.updated'
  if (path.includes('/records')) return `portal.dns_record.${method === 'POST' ? 'created' : method === 'PATCH' ? 'updated' : 'deleted'}`
  if (path.endsWith('/orders')) return 'portal.order.created'
  if (path === '/root-grants') return 'portal.root_grant.requested'
  return `portal.request.${method.toLowerCase()}`
}

export function auditPortalMutations(db: Pool | null): RequestHandler {
  return (request: PortalRequest, response: Response, next: NextFunction) => {
    if (!db || !request.userId || ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return next()
    const path = request.originalUrl.split('?')[0].replace(/^\/api\/portal/, '') || '/'
    response.once('finish', () => {
      void db.query(
        "INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('user', ?, ?, 'portal_request', ?, ?)",
        [request.userId, portalAction(request.method, path), path, JSON.stringify({ method: request.method, path, status: response.statusCode, customerId: request.customerId })],
      ).catch(() => undefined)
    })
    next()
  }
}
