import { randomUUID } from 'node:crypto'
import { Router as createRouter, type Request } from 'express'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { ApiError } from '../errors.js'

type PortalRequest = Request & { customerId?: number }
function owner(request: PortalRequest): number { if (!request.customerId) throw new ApiError(401, 'UNAUTHORIZED', '请先登录'); return request.customerId }

export function portalGrantRoutes(db: Pool | null) {
  const router = createRouter(); const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }
  router.get('/', async (request: PortalRequest, response, next) => { try { const [rows] = await requireDb().query('SELECT g.public_id AS id, d.public_id AS domainId, d.name AS domainName, g.status, g.use_case AS useCase, g.contact, g.reviewed_at AS reviewedAt, g.created_at AS createdAt FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id WHERE g.customer_id=? ORDER BY g.created_at DESC', [owner(request)]); response.json(rows) } catch (error) { next(error) } })
  router.post('/', async (request: PortalRequest, response, next) => {
    const database = requireDb(); const connection = await database.getConnection()
    try {
      const useCase = String(request.body?.useCase ?? '').trim(); const contact = String(request.body?.contact ?? '').trim()
      if (!useCase || !contact || useCase.length > 1000 || contact.length > 255) throw new ApiError(400, 'INVALID_GRANT_REQUEST', '请填写用途和联系人')
      await connection.beginTransaction()
      const [domains] = await connection.query<(RowDataPacket & { id: number; name: string })[]>('SELECT id, name FROM domains WHERE public_id=? AND status<>\'error\' LIMIT 1 FOR UPDATE', [request.body?.domainId]); const domain = domains[0]
      if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '主域名不存在')
      const [existingRows] = await connection.query<(RowDataPacket & { id: number; customer_id: number; status: string })[]>('SELECT id, customer_id, status FROM root_domain_grants WHERE domain_id=? LIMIT 1 FOR UPDATE', [domain.id]); const existing = existingRows[0]
      if (existing && ['requested', 'active', 'suspended'].includes(existing.status)) throw new ApiError(409, existing.customer_id === owner(request) ? 'GRANT_ALREADY_REQUESTED' : 'ROOT_DOMAIN_OCCUPIED', existing.customer_id === owner(request) ? '已提交过该主域名申请' : '该主域名已有独占申请或授权')
      const publicId = `grant-${randomUUID()}`
      if (existing) await connection.query("UPDATE root_domain_grants SET public_id=?, customer_id=?, status='requested', use_case=?, contact=?, reviewed_by=NULL, reviewed_at=NULL WHERE id=?", [publicId, owner(request), useCase, contact, existing.id])
      else await connection.query("INSERT INTO root_domain_grants (public_id, domain_id, customer_id, status, use_case, contact) VALUES (?, ?, ?, 'requested', ?, ?)", [publicId, domain.id, owner(request), useCase, contact])
      await connection.query('INSERT INTO activities (type, title, detail) VALUES (\'order\', \'主域名授权申请\', ?)', [`${domain.name} · ${contact}`]); await connection.commit()
      response.status(201).json({ grant: { id: publicId, domainName: domain.name, status: 'requested', useCase, contact } })
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  return router
}

export function adminGrantRoutes(db: Pool | null) {
  const router = createRouter(); const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }
  router.get('/root-grants', async (_request, response, next) => { try { const [rows] = await requireDb().query('SELECT g.public_id AS id, d.name AS domainName, c.public_id AS customerId, c.name AS customerName, g.status, g.use_case AS useCase, g.contact, g.created_at AS createdAt, g.reviewed_at AS reviewedAt FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id JOIN customers c ON c.id=g.customer_id ORDER BY g.created_at DESC'); response.json(rows) } catch (error) { next(error) } })
  router.patch('/root-grants/:grantId', async (request: Request & { adminId?: number }, response, next) => {
    const database = requireDb(); const action = String(request.body?.action ?? ''); const allowed: Record<string, string[]> = { approve: ['requested'], reject: ['requested'], suspend: ['active'], revoke: ['active', 'suspended'] }; if (!allowed[action]) return next(new ApiError(400, 'INVALID_GRANT_ACTION', '授权操作无效'))
    const connection = await database.getConnection()
    try { await connection.beginTransaction(); const [rows] = await connection.query<(RowDataPacket & { id: number; status: string })[]>('SELECT id, status FROM root_domain_grants WHERE public_id=? LIMIT 1 FOR UPDATE', [request.params.grantId]); const grant = rows[0]; if (!grant) throw new ApiError(404, 'GRANT_NOT_FOUND', '授权申请不存在'); if (!allowed[action].includes(grant.status)) throw new ApiError(409, 'GRANT_NOT_REVIEWABLE', '当前授权状态不可执行此操作'); const status = action === 'approve' ? 'active' : action === 'reject' ? 'rejected' : action === 'suspend' ? 'suspended' : 'revoked'; const [result] = await connection.query<ResultSetHeader>('UPDATE root_domain_grants SET status=?, reviewed_by=?, reviewed_at=UTC_TIMESTAMP(6) WHERE id=?', [status, request.adminId, grant.id]); await connection.query('INSERT INTO activities (type, title, detail) VALUES (\'customer\', \'主域名授权状态已更新\', ?)', [`${request.params.grantId} · ${status}`]); await connection.commit(); response.json({ id: request.params.grantId, status, updated: result.affectedRows === 1 }) } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  return router
}
