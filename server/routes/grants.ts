import { randomUUID } from 'node:crypto'
import { Router as createRouter, type Request } from 'express'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { compensateCreate, compensateDelete, compensateUpdate } from '../dns-change.js'
import { dnsCreateLockId, dnsTransactionOnConnection, withDnsRecordLock } from '../dns-transaction.js'
import { ApiError } from '../errors.js'
import { createApprovedRootGrantOrder, type PortalOrderRouteOptions } from '../order-integrity.js'
import type { DnsProviderResolver, RemoteZone } from '../provider.js'
import { parseRecordPayload } from './dns.js'

type PortalRequest = Request & { customerId?: number; userId?: number }
interface GrantRow extends RowDataPacket { id: number; domain_id: number; remote_id: string; domain_name: string }
interface GrantRecordRow extends RowDataPacket { id: number; public_id: string; remote_id: string; remote_domain_id: string; domain_name: string; type: string; host: string; value: string; ttl: number; priority: number | null }
function owner(request: PortalRequest): number { if (!request.customerId) throw new ApiError(401, 'UNAUTHORIZED', '请先登录'); return request.customerId }
function routeParam(value: string | string[]): string { const result = Array.isArray(value) ? value[0] : value; if (!result) throw new ApiError(400, 'INVALID_ROUTE_PARAMETER', '路由参数无效'); return result }

export function portalGrantRoutes(db: Pool | null, providers: DnsProviderResolver, routeOptions: PortalOrderRouteOptions = { alipayAvailable: false }) {
  const router = createRouter(); const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }
  router.get('/', async (request: PortalRequest, response, next) => { try { const [rows] = await requireDb().query('SELECT g.public_id AS id, d.public_id AS domainId, d.name AS domainName, g.status, g.use_case AS useCase, g.contact, g.cycle, g.payment_method AS paymentMethod, g.reviewed_at AS reviewedAt, g.created_at AS createdAt FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id WHERE g.customer_id=? ORDER BY g.created_at DESC', [owner(request)]); response.json(rows) } catch (error) { next(error) } })
  router.post('/', async (request: PortalRequest, response, next) => {
    const database = requireDb(); const connection = await database.getConnection()
    try {
      const useCase = String(request.body?.useCase ?? '').trim(); const contact = String(request.body?.contact ?? '').trim(); const cycle = String(request.body?.cycle ?? 'yearly'); const paymentMethod = String(request.body?.paymentMethod ?? 'offline')
      if (!useCase || !contact || useCase.length > 1000 || contact.length > 255 || !['monthly', 'yearly'].includes(cycle) || !['alipay', 'offline'].includes(paymentMethod)) throw new ApiError(400, 'INVALID_GRANT_REQUEST', '请填写用途、联系人、订阅周期和付款方式')
      if (paymentMethod === 'alipay' && !routeOptions.alipayAvailable) throw new ApiError(409, 'ALIPAY_NOT_CONFIGURED', '支付宝接口尚未配置，请选择线下付款')
      await connection.beginTransaction()
      const [domains] = await connection.query<(RowDataPacket & { id: number; name: string; status: string })[]>("SELECT d.id, d.name, d.status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.public_id=? AND d.removed_at IS NULL AND d.status='available' AND ds.provider='aliyun' AND ds.status='connected' LIMIT 1 FOR UPDATE", [request.body?.domainId]); const domain = domains[0]
      if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '主域名不存在')
      const [existingRows] = await connection.query<(RowDataPacket & { id: number; customer_id: number; status: string })[]>('SELECT id, customer_id, status FROM root_domain_grants WHERE domain_id=? LIMIT 1 FOR UPDATE', [domain.id]); const existing = existingRows[0]
      if (existing && ['requested', 'approved', 'active', 'suspended'].includes(existing.status)) throw new ApiError(409, existing.customer_id === owner(request) ? 'GRANT_ALREADY_REQUESTED' : 'ROOT_DOMAIN_OCCUPIED', existing.customer_id === owner(request) ? '已提交过该主域名申请' : '该主域名已有独占申请或授权')
      const [namespaces] = await connection.query<RowDataPacket[]>("SELECT id FROM domain_namespaces WHERE domain_id=? AND status IN ('reserved','active','suspended') LIMIT 1 FOR UPDATE", [domain.id])
      if (domain.status !== 'available' || namespaces[0]) throw new ApiError(409, 'ROOT_DOMAIN_HAS_NAMESPACES', '该主域名已有客户命名空间，不能授予整域权限')
      const publicId = `grant-${randomUUID()}`
      if (existing) await connection.query("UPDATE root_domain_grants SET public_id=?, customer_id=?, order_id=NULL, status='requested', use_case=?, contact=?, cycle=?, payment_method=?, reviewed_by=NULL, reviewed_at=NULL WHERE id=?", [publicId, owner(request), useCase, contact, cycle, paymentMethod, existing.id])
      else await connection.query("INSERT INTO root_domain_grants (public_id, domain_id, customer_id, status, use_case, contact, cycle, payment_method) VALUES (?, ?, ?, 'requested', ?, ?, ?, ?)", [publicId, domain.id, owner(request), useCase, contact, cycle, paymentMethod])
      await connection.query('INSERT INTO activities (type, title, detail) VALUES (\'order\', \'主域名授权申请\', ?)', [`${domain.name} · ${contact}`]); await connection.commit()
      response.status(201).json({ grant: { id: publicId, domainName: domain.name, status: 'requested', useCase, contact, cycle, paymentMethod } })
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  router.get('/:grantId/records', async (request: PortalRequest, response, next) => { try { const grant = await activeGrant(requireDb(), routeParam(request.params.grantId), owner(request)); const [rows] = await requireDb().query('SELECT public_id AS id, type, host, value, ttl, priority, enabled, updated_at AS updatedAt FROM dns_records WHERE domain_id=? AND namespace_id IS NULL ORDER BY updated_at DESC', [grant.domain_id]); response.json({ domain: { name: grant.domain_name }, records: rows }) } catch (error) { next(error) } })
  router.post('/:grantId/records', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const grantId = routeParam(request.params.grantId); const initial = await activeGrant(database, grantId, owner(request)); const input = parseRecordPayload(request.body ?? {}); const record = await providers.withDomainProvider(initial.domain_id, provider => withDnsRecordLock(database, dnsCreateLockId(initial.domain_id, input.type, input.host), async connection => { const grant = await activeGrant(connection, grantId, owner(request)); const publicId = `record-${randomUUID()}`; return compensateCreate({ provider, zone: zone(grant), input, persist: remote => dnsTransactionOnConnection(connection, async local => { await local.query("INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, priority, enabled, source, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'platform', ?)", [publicId, grant.domain_id, remote.remoteId, input.type, input.host, input.value, input.ttl, input.priority ?? null, request.userId]); return { id: publicId, ...input } }), markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [grant.domain_id]) } }) })); response.status(201).json({ record }) } catch (error) { next(error) } })
  router.patch('/:grantId/records/:recordId', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const input = parseRecordPayload(request.body ?? {}); const recordId = routeParam(request.params.recordId); const grantId = routeParam(request.params.grantId); const initial = await activeGrant(database, grantId, owner(request))
      const updated = await providers.withDomainProvider(initial.domain_id, provider => withDnsRecordLock(database, recordId, async connection => {
        const grant = await activeGrant(connection, grantId, owner(request)); const record = await grantRecord(connection, grant.domain_id, recordId)
        return compensateUpdate({ provider, zone: zone(grant), remoteId: record.remote_id, input, previous: grantRecordPayload(record), persist: () => dnsTransactionOnConnection(connection, async local => { const [result] = await local.query<ResultSetHeader>("UPDATE dns_records SET type=?, host=?, value=?, ttl=?, priority=?, source='platform', created_by_user_id=? WHERE id=?", [input.type, input.host, input.value, input.ttl, input.priority ?? null, request.userId, record.id]); if (result.affectedRows !== 1) throw new ApiError(409, 'RECORD_CHANGED', '解析记录已发生变化，请重试'); return { id: record.public_id, ...input } }), markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [grant.domain_id]) } })
      }))
      response.json({ record: updated })
    } catch (error) { next(error) }
  })
  router.delete('/:grantId/records/:recordId', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const recordId = routeParam(request.params.recordId); const grantId = routeParam(request.params.grantId); const initial = await activeGrant(database, grantId, owner(request))
      await providers.withDomainProvider(initial.domain_id, provider => withDnsRecordLock(database, recordId, async connection => {
        const grant = await activeGrant(connection, grantId, owner(request)); const record = await grantRecord(connection, grant.domain_id, recordId)
        await compensateDelete({ provider, zone: zone(grant), remoteId: record.remote_id, previous: grantRecordPayload(record), remove: () => dnsTransactionOnConnection(connection, async local => { const [result] = await local.query<ResultSetHeader>('DELETE FROM dns_records WHERE id=?', [record.id]); if (result.affectedRows !== 1) throw new ApiError(409, 'RECORD_CHANGED', '解析记录已发生变化，请重试') }), restoreRemoteId: async remoteId => { await database.query('UPDATE dns_records SET remote_id=? WHERE id=?', [remoteId, record.id]) }, markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [grant.domain_id]) } })
      }))
      response.status(204).end()
    } catch (error) { next(error) }
  })
  return router
}

async function activeGrant(db: Pool | PoolConnection, publicId: string, customerId: number): Promise<GrantRow> { const [rows] = await db.query<GrantRow[]>("SELECT g.id, g.domain_id, d.remote_id, d.name AS domain_name FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id WHERE g.public_id=? AND g.customer_id=? AND g.status='active' LIMIT 1", [publicId, customerId]); if (!rows[0]) throw new ApiError(404, 'GRANT_NOT_FOUND', '有效主域名授权不存在或无权访问'); const [namespaces] = await db.query<RowDataPacket[]>("SELECT id FROM domain_namespaces WHERE domain_id=? AND status IN ('reserved','active','suspended') LIMIT 1", [rows[0].domain_id]); if (namespaces[0]) throw new ApiError(409, 'ROOT_DOMAIN_HAS_NAMESPACES', '该主域名存在客户命名空间，整域操作已暂停'); return rows[0] }
async function grantRecord(db: Pool | PoolConnection, domainId: number, publicId: string): Promise<GrantRecordRow> { const [rows] = await db.query<GrantRecordRow[]>('SELECT r.id, r.public_id, r.remote_id, r.type, r.host, r.value, r.ttl, r.priority, d.remote_id AS remote_domain_id, d.name AS domain_name FROM dns_records r JOIN domains d ON d.id=r.domain_id WHERE r.public_id=? AND r.domain_id=? AND r.namespace_id IS NULL LIMIT 1', [publicId, domainId]); if (!rows[0]) throw new ApiError(404, 'RECORD_NOT_FOUND', '解析记录不存在'); return rows[0] }
function zone(grant: GrantRow): RemoteZone { return { remoteId: grant.remote_id, name: grant.domain_name } }
function grantRecordPayload(record: GrantRecordRow) { return { type: record.type, host: record.host, value: record.value, ttl: Number(record.ttl), priority: record.priority === null ? undefined : Number(record.priority) } }

export function adminGrantRoutes(db: Pool | null) {
  const router = createRouter(); const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }
  router.get('/root-grants', async (_request, response, next) => { try { const [rows] = await requireDb().query('SELECT g.public_id AS id, d.name AS domainName, c.public_id AS customerId, c.name AS customerName, g.status, g.use_case AS useCase, g.contact, g.cycle, g.payment_method AS paymentMethod, g.created_at AS createdAt, g.reviewed_at AS reviewedAt FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id JOIN customers c ON c.id=g.customer_id ORDER BY g.created_at DESC'); response.json(rows) } catch (error) { next(error) } })
  router.patch('/root-grants/:grantId', async (request: Request & { adminId?: number }, response, next) => {
    const database = requireDb(); const action = String(request.body?.action ?? ''); const allowed: Record<string, string[]> = { approve: ['requested'], reject: ['requested'], suspend: ['active'], revoke: ['approved', 'active', 'suspended'] }; if (!allowed[action]) return next(new ApiError(400, 'INVALID_GRANT_ACTION', '授权操作无效'))
    const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<(RowDataPacket & { id: number; status: string; customer_id: number; domain_name: string })[]>('SELECT g.id, g.status, g.customer_id, d.name AS domain_name FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id WHERE g.public_id=? LIMIT 1', [request.params.grantId])
      const grant = rows[0]
      if (!grant) throw new ApiError(404, 'GRANT_NOT_FOUND', '授权申请不存在')
      if (!allowed[action].includes(grant.status)) throw new ApiError(409, 'GRANT_NOT_REVIEWABLE', '当前授权状态不可执行此操作')

      const status = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : action === 'suspend' ? 'suspended' : 'revoked'
      let orderNotice: Record<string, unknown> | null = null
      if (action === 'approve') {
        const order = await createApprovedRootGrantOrder(connection, { grantId: grant.id, adminId: request.adminId ?? null })
        orderNotice = { orderNumber: order.number, serviceName: order.serviceName, amount: order.amount }
      } else {
        const [updated] = await connection.query<ResultSetHeader>('UPDATE root_domain_grants SET status=?, reviewed_by=?, reviewed_at=UTC_TIMESTAMP(6) WHERE id=? AND status=?', [status, request.adminId ?? null, grant.id, grant.status])
        if (updated.affectedRows !== 1) throw new ApiError(409, 'GRANT_NOT_REVIEWABLE', '当前授权状态不可执行此操作')
        if (action === 'revoke' && grant.status === 'approved') await connection.query("UPDATE orders SET status='cancelled', payment_status='failed' WHERE id=(SELECT order_id FROM root_domain_grants WHERE id=?) AND status IN ('pending','review')", [grant.id])
      }

      const [users] = await connection.query<(RowDataPacket & { id: number; email: string })[]>('SELECT id, email FROM users WHERE customer_id=? LIMIT 1', [grant.customer_id])
      if (users[0]) {
        await connection.query("INSERT INTO notifications (public_id, user_id, email, template, payload) VALUES (?, ?, ?, 'grant_updated', ?)", [`notification-${randomUUID()}`, users[0].id, users[0].email, JSON.stringify({ domainName: grant.domain_name, status })])
        if (orderNotice) await connection.query("INSERT INTO notifications (public_id, user_id, email, template, payload) VALUES (?, ?, ?, 'order_created', ?)", [`notification-${randomUUID()}`, users[0].id, users[0].email, JSON.stringify(orderNotice)])
      }
      await connection.query('INSERT INTO activities (type, title, detail) VALUES (\'customer\', \'主域名授权状态已更新\', ?)', [`${request.params.grantId} · ${status}`])
      await connection.commit()
      response.json({ id: request.params.grantId, status, updated: true })
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  return router
}
