import type { NextFunction, RequestHandler, Response } from 'express'
import type { Pool, ResultSetHeader } from 'mysql2/promise'
import type { AdminRequest } from './admin-access.js'

const sensitiveKey = /(password|secret|private.?key|public.?key|token|proof|credential|authorization|cookie)/i

function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[truncated]'
  if (Array.isArray(value)) return value.slice(0, 20).map(item => sanitize(item, depth + 1))
  if (!value || typeof value !== 'object') return typeof value === 'string' && value.length > 500 ? `${value.slice(0, 500)}…` : value
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 50).map(([key, item]) => [key, sensitiveKey.test(key) ? '[redacted]' : sanitize(item, depth + 1)]))
}

function resource(path: string): { type: string; id: string | null } {
  const parts = path.split('/').filter(Boolean)
  return { type: parts[1] ?? 'admin_api', id: parts[2] ?? null }
}

export function adminMutationAudit(db: Pool | null): RequestHandler {
  return async (request: AdminRequest, response: Response, next: NextFunction) => {
    if (!db || ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return next()
    const started = Date.now()
    const path = request.originalUrl.split('?')[0]
    const target = resource(path)
    const base = { requestId: request.requestId, method: request.method, path, body: sanitize(request.body) }
    try {
      const [result] = await db.query<ResultSetHeader>("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'admin.http.mutation', ?, ?, ?)", [request.adminId ?? null, target.type, target.id, JSON.stringify({ ...base, outcome: 'started' })])
      let finalized = false
      const finalize = (aborted = false) => {
        if (finalized) return
        finalized = true
        const detail = JSON.stringify({ ...base, status: response.statusCode, outcome: aborted ? 'aborted' : response.statusCode < 400 ? 'success' : 'failure', durationMs: Date.now() - started })
        void db.query('UPDATE audit_logs SET detail=? WHERE id=?', [detail, result.insertId]).catch(() => undefined)
      }
      response.once('finish', () => finalize(false))
      response.once('close', () => finalize(!response.writableFinished))
      next()
    } catch (error) { next(error) }
  }
}
