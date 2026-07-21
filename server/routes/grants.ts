import { randomUUID } from 'node:crypto'
import { Router as createRouter, type Request } from 'express'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { ApiError } from '../errors.js'
import type { DnsProvider, RemoteZone } from '../provider.js'
import { parseRecordPayload } from './dns.js'

type PortalRequest = Request & { customerId?: number; userId?: number }
interface GrantRow extends RowDataPacket { id: number; domain_id: number; remote_id: string; domain_name: string }
interface GrantRecordRow extends RowDataPacket { id: number; public_id: string; remote_id: string; remote_domain_id: string; domain_name: string }
function owner(request: PortalRequest): number { if (!request.customerId) throw new ApiError(401, 'UNAUTHORIZED', '请先登录'); return request.customerId }
function routeParam(value: string | string[]): string { const result = Array.isArray(value) ? value[0] : value; if (!result) throw new ApiError(400, 'INVALID_ROUTE_PARAMETER', '路由参数无效'); return result }

export function portalGrantRoutes(db: Pool | null, provider: DnsProvider) {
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
  router.get('/:grantId/records', async (request: PortalRequest, response, next) => { try { const grant = await activeGrant(requireDb(), routeParam(request.params.grantId), owner(request)); const [rows] = await requireDb().query('SELECT public_id AS id, type, host, value, ttl, priority, enabled, updated_at AS updatedAt FROM dns_records WHERE domain_id=? ORDER BY updated_at DESC', [grant.domain_id]); response.json({ domain: { name: grant.domain_name }, records: rows }) } catch (error) { next(error) } })
  router.post('/:grantId/records', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const grant = await activeGrant(database, routeParam(request.params.grantId), owner(request)); const input = parseRecordPayload(request.body ?? {}); const remote = await provider.createRecord(zone(grant), input); const publicId = `record-${randomUUID()}`; await database.query("INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, priority, enabled, source, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'platform', ?)", [publicId, grant.domain_id, remote.remoteId, input.type, input.host, input.value, input.ttl, input.priority ?? null, request.userId]); response.status(201).json({ record: { id: publicId, ...input } }) } catch (error) { next(error) } })
  router.patch('/:grantId/records/:recordId', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const grant = await activeGrant(database, routeParam(request.params.grantId), owner(request)); const record = await grantRecord(database, grant.domain_id, routeParam(request.params.recordId)); const input = parseRecordPayload(request.body ?? {}); await provider.updateRecord(zone(grant), record.remote_id, input); await database.query("UPDATE dns_records SET type=?, host=?, value=?, ttl=?, priority=?, source='platform', created_by_user_id=? WHERE id=?", [input.type, input.host, input.value, input.ttl, input.priority ?? null, request.userId, record.id]); response.json({ record: { id: record.public_id, ...input } }) } catch (error) { next(error) } })
  router.delete('/:grantId/records/:recordId', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const grant = await activeGrant(database, routeParam(request.params.grantId), owner(request)); const record = await grantRecord(database, grant.domain_id, routeParam(request.params.recordId)); await provider.deleteRecord(zone(grant), record.remote_id); await database.query('DELETE FROM dns_records WHERE id=?', [record.id]); response.status(204).end() } catch (error) { next(error) } })
  return router
}

async function activeGrant(db: Pool, publicId: string, customerId: number): Promise<GrantRow> { const [rows] = await db.query<GrantRow[]>("SELECT g.id, g.domain_id, d.remote_id, d.name AS domain_name FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id WHERE g.public_id=? AND g.customer_id=? AND g.status='active' LIMIT 1", [publicId, customerId]); if (!rows[0]) throw new ApiError(404, 'GRANT_NOT_FOUND', '有效主域名授权不存在或无权访问'); return rows[0] }
async function grantRecord(db: Pool, domainId: number, publicId: string): Promise<GrantRecordRow> { const [rows] = await db.query<GrantRecordRow[]>('SELECT r.id, r.public_id, r.remote_id, d.remote_id AS remote_domain_id, d.name AS domain_name FROM dns_records r JOIN domains d ON d.id=r.domain_id WHERE r.public_id=? AND r.domain_id=? LIMIT 1', [publicId, domainId]); if (!rows[0]) throw new ApiError(404, 'RECORD_NOT_FOUND', '解析记录不存在'); return rows[0] }
function zone(grant: GrantRow): RemoteZone { return { remoteId: grant.remote_id, name: grant.domain_name } }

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
