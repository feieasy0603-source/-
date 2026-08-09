import { randomUUID } from 'node:crypto'
import { Router as createRouter, type Request } from 'express'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { compensateCreate, compensateDelete, compensateUpdate } from '../dns-change.js'
import { assertDnsHostDepth, assertDnsRecordCapacity, dnsQuotaLockId, lockDomainRecordCount, syncDomainRecordCount } from '../dns-quota.js'
import { dnsTransactionOnConnection, withDnsRecordLock } from '../dns-transaction.js'
import { beginDnsOperation, runDnsOperation } from '../dns-idempotency.js'
import { prepareDnsCreate, prepareDnsMutation } from '../dns-operation-snapshot.js'
import { ApiError } from '../errors.js'
import { mapNamespaceHost, NamespaceRuleError, normalizeNamespace } from '../namespace-rules.js'
import { CHECKOUT_HOLD_MINUTES, createCustomerSubdomainOrder, extendOfflineReview, portalAlipayAvailable, type PortalOrderRouteOptions } from '../order-integrity.js'
import type { DnsProviderResolver, RemoteZone } from '../provider.js'
import { parseRecordPayload } from './dns.js'
import { requestedPage, routePageResult } from './pagination.js'

type PortalRequest = Request & { userId?: number; customerId?: number }
interface DomainRow extends RowDataPacket { id: number; public_id: string; remote_id: string; name: string; status: string }
interface NamespaceRow extends RowDataPacket { id: number; public_id: string; domain_id: number; customer_id: number; source_id: number; normalized_prefix: string; fqdn: string; status: string; reserved_until: Date | null; remote_id: string; domain_name: string }
interface RecordRow extends RowDataPacket { id: number; public_id: string; source_id: number; remote_id: string; domain_id: number; remote_domain_id: string; domain_name: string; normalized_prefix: string; type: string; host: string; value: string; ttl: number; priority: number | null; updated_at: Date | string }
interface PortalDomainRow extends RowDataPacket { id: string; name: string; status: string; registrationStatus: string; icpNumber: string | null; registrationNote: string | null }

function customerId(request: PortalRequest): number { if (!request.customerId) throw new ApiError(401, 'UNAUTHORIZED', '请先登录'); return request.customerId }
function routeParam(value: string | string[]): string { const result = Array.isArray(value) ? value[0] : value; if (!result) throw new ApiError(400, 'INVALID_ROUTE_PARAMETER', '路由参数无效'); return result }
function prefix(value: unknown): string { try { return normalizeNamespace(String(value ?? '')) } catch (error) { if (error instanceof NamespaceRuleError) throw new ApiError(400, error.code, error.message); throw error } }

export function portalDomainRoutes(db: Pool | null, providers: DnsProviderResolver, routeOptions: PortalOrderRouteOptions = { alipayAvailable: false }) {
  const router = createRouter()
  const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }

  router.get('/', async (request, response, next) => {
    try {
      const database = requireDb(); const paging = requestedPage(request.query); const query = String(request.query.query ?? '').trim().slice(0, 100); const like = `%${query}%`
      const where = " FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.removed_at IS NULL AND d.portal_visible=TRUE AND d.status IN ('available','assigned') AND ds.provider='aliyun' AND ds.status='connected' AND (?='' OR d.name LIKE ?)"
      const [[rows], [counts]] = await Promise.all([
        database.query<PortalDomainRow[]>("SELECT d.public_id AS id, d.name, d.status, d.registration_status AS registrationStatus, d.icp_number AS icpNumber, d.registration_note AS registrationNote FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.removed_at IS NULL AND d.portal_visible=TRUE AND d.status IN ('available','assigned') AND ds.provider='aliyun' AND ds.status='connected' AND (?='' OR d.name LIKE ?) ORDER BY d.name LIMIT ? OFFSET ?", [query, like, paging.pageSize, paging.offset]),
        database.query<(RowDataPacket & { total: number })[]>(`SELECT COUNT(*) AS total${where}`, [query, like]),
      ])
      response.json(routePageResult(rows, paging, Number(counts[0]?.total ?? 0)))
    } catch (error) { next(error) }
  })
  router.get('/:domainId/availability', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const normalized = prefix(request.query.prefix)
      const [domains] = await database.query<DomainRow[]>("SELECT d.id, d.public_id, d.remote_id, d.name, d.status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.public_id=? AND d.removed_at IS NULL AND d.portal_visible=TRUE AND ds.provider='aliyun' AND ds.status='connected' LIMIT 1", [request.params.domainId])
      if (!domains[0]) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '主域名不存在')
      if (!['available', 'assigned'].includes(domains[0].status)) throw new ApiError(409, 'DOMAIN_NOT_SALEABLE', '主域名当前不可销售二级域名')
      const [[rows], [rootRecords]] = await Promise.all([
        database.query<(RowDataPacket & { status: string; reserved_until: Date | null })[]>('SELECT status, reserved_until FROM domain_namespaces WHERE domain_id=? AND normalized_prefix=? LIMIT 1', [domains[0].id, normalized]),
        database.query<RowDataPacket[]>('SELECT id FROM dns_records WHERE domain_id=? AND namespace_id IS NULL AND (LOWER(host)=? OR LOWER(host) LIKE CONCAT(\'%.\', ?)) LIMIT 1', [domains[0].id, normalized, normalized]),
      ])
      const item = rows[0]; const available = !rootRecords[0] && (!item || item.status === 'released' || (item.status === 'reserved' && item.reserved_until !== null && new Date(item.reserved_until).getTime() <= Date.now()))
      response.json({ available, prefix: normalized, fqdn: `${normalized}.${domains[0].name}` })
    } catch (error) { next(error) }
  })
  router.post('/orders', async (request: PortalRequest, response, next) => {
    const alipayAvailable = await portalAlipayAvailable(routeOptions)
    const paymentMethod = request.body?.paymentMethod ?? (alipayAvailable ? 'alipay' : 'offline')
    if (paymentMethod === 'alipay' && !alipayAvailable) return next(new ApiError(409, 'ALIPAY_NOT_CONFIGURED', '支付宝接口尚未配置，请选择线下付款'))
    const database = requireDb(); const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const order = await createCustomerSubdomainOrder(connection, { customerId: customerId(request), domainPublicId: String(request.body?.domainId ?? ''), prefix: request.body?.prefix, planId: request.body?.planId, cycle: request.body?.cycle ?? 'monthly', paymentMethod })
      const [users] = await connection.query<(RowDataPacket & { id: number; email: string })[]>('SELECT id, email FROM users WHERE customer_id=? LIMIT 1', [customerId(request)])
      if (users[0]) await connection.query("INSERT INTO notifications (public_id, user_id, email, template, payload) VALUES (?, ?, ?, 'order_created', ?)", [`notification-${randomUUID()}`, users[0].id, users[0].email, JSON.stringify({ orderNumber: order.number, serviceName: order.serviceName, amount: order.amount })])
      await connection.commit()
      response.status(201).json({ order: { id: order.publicId, number: order.number, namespaceId: order.namespacePublicId, serviceName: order.serviceName, cycle: String(request.body?.cycle ?? 'monthly'), amount: order.amount, status: order.status, paymentMethod: order.paymentMethod, expiresInSeconds: CHECKOUT_HOLD_MINUTES * 60 } })
    } catch (error) { await connection.rollback(); if ((error as { code?: string }).code === 'ER_DUP_ENTRY') next(new ApiError(409, 'NAMESPACE_OCCUPIED', '该二级域名已被占用')); else next(error) } finally { connection.release() }
  })
  router.get('/orders/mine', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const ownerId = customerId(request); const paging = requestedPage(request.query); const [[rows], [counts]] = await Promise.all([database.query<(RowDataPacket & { amount: string })[]>('SELECT public_id AS id, number, service_name AS serviceName, cycle, amount, status, payment_method AS paymentMethod, payment_status AS paymentStatus, reservation_expires_at AS reservationExpiresAt, payment_proof AS paymentProof, created_at AS createdAt FROM orders WHERE customer_id=? ORDER BY created_at DESC' + (paging ? ' LIMIT ? OFFSET ?' : ''), paging ? [ownerId, paging.pageSize, paging.offset] : [ownerId]), paging ? database.query<(RowDataPacket & { total: number })[]>('SELECT COUNT(*) AS total FROM orders WHERE customer_id=?', [ownerId]) : Promise.resolve<[Array<RowDataPacket & { total: number }>, never]>([[], undefined as never])]); const items = rows.map(row => ({ ...row, amount: Number(row.amount) })); response.json(paging ? routePageResult(items, paging, Number(counts[0]?.total ?? 0)) : items) } catch (error) { next(error) } })
  router.post('/orders/:orderId/offline-proof', async (request: PortalRequest, response, next) => {
    const database = requireDb()
    const connection = await database.getConnection()
    try {
      const proof = String(request.body?.proof ?? '').trim()
      if (!proof || proof.length > 1000) throw new ApiError(400, 'INVALID_PROOF', '请填写有效的付款凭证')
      await connection.beginTransaction()
      await extendOfflineReview(connection, routeParam(request.params.orderId), customerId(request), proof)
      await connection.commit()
      response.json({ status: 'review', paymentStatus: 'pending' })
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  router.get('/namespaces/mine', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const ownerId = customerId(request); const paging = requestedPage(request.query); const [[rows], [counts]] = await Promise.all([database.query<(RowDataPacket & { autoRenew: number })[]>("SELECT n.public_id AS id, d.public_id AS domainId, n.normalized_prefix AS prefix, n.fqdn, CASE WHEN s.id IS NULL OR s.status='expired' OR s.expires_at<UTC_DATE() THEN 'suspended' ELSE n.status END AS status, s.expires_at AS expiresAt, COALESCE(s.auto_renew, FALSE) AS autoRenew FROM domain_namespaces n JOIN domains d ON d.id=n.domain_id LEFT JOIN subscriptions s ON s.id=n.subscription_id WHERE n.customer_id=? AND n.status IN ('active','suspended') ORDER BY n.fqdn LIMIT ? OFFSET ?", [ownerId, paging.pageSize, paging.offset]), database.query<(RowDataPacket & { total: number })[]>("SELECT COUNT(*) AS total FROM domain_namespaces WHERE customer_id=? AND status IN ('active','suspended')", [ownerId])]); response.json(routePageResult(rows.map(row => ({ ...row, autoRenew: Boolean(row.autoRenew) })), paging, Number(counts[0]?.total ?? 0))) } catch (error) { next(error) } })
  router.get('/resources/mine', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const ownerId = customerId(request); const paging = requestedPage(request.query)
      const [rows] = await database.query<(RowDataPacket & { kind: 'namespace' | 'grant'; autoRenew: number })[]>("SELECT resources.* FROM (SELECT CONCAT('namespace:', n.public_id) AS `key`, n.public_id AS sourceId, 'namespace' AS kind, n.fqdn, CASE WHEN s.id IS NULL OR s.status='expired' OR s.expires_at<UTC_DATE() THEN 'suspended' ELSE n.status END AS status, s.expires_at AS expiresAt, COALESCE(s.auto_renew, FALSE) AS autoRenew FROM domain_namespaces n LEFT JOIN subscriptions s ON s.id=n.subscription_id WHERE n.customer_id=? AND n.status IN ('active','suspended') UNION ALL SELECT CONCAT('grant:', g.public_id) AS `key`, g.public_id AS sourceId, 'grant' AS kind, d.name AS fqdn, CASE WHEN s.id IS NULL OR s.status='expired' OR s.expires_at<UTC_DATE() THEN 'suspended' ELSE g.status END AS status, s.expires_at AS expiresAt, COALESCE(s.auto_renew, FALSE) AS autoRenew FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id LEFT JOIN subscriptions s ON s.id=d.subscription_id AND s.domain_id=g.domain_id AND s.customer_id=g.customer_id AND s.plan_kind='root' WHERE g.customer_id=? AND g.status IN ('active','suspended')) resources ORDER BY resources.fqdn LIMIT ? OFFSET ?", [ownerId, ownerId, paging.pageSize, paging.offset])
      const [counts] = await database.query<(RowDataPacket & { total: number })[]>("SELECT (SELECT COUNT(*) FROM domain_namespaces WHERE customer_id=? AND status IN ('active','suspended')) + (SELECT COUNT(*) FROM root_domain_grants WHERE customer_id=? AND status IN ('active','suspended')) AS total", [ownerId, ownerId])
      response.json(routePageResult(rows.map(row => ({ ...row, autoRenew: Boolean(row.autoRenew) })), paging, Number(counts[0]?.total ?? 0)))
    } catch (error) { next(error) }
  })
  router.patch('/namespaces/:namespaceId/renewal', async (request: PortalRequest, response, next) => { try { const enabled = request.body?.enabled; if (typeof enabled !== 'boolean') throw new ApiError(400, 'INVALID_INPUT', '自动续费状态无效'); const database = requireDb(); const [rows] = await database.query<(RowDataPacket & { id: number })[]>("SELECT s.id FROM subscriptions s JOIN domain_namespaces n ON n.subscription_id=s.id WHERE n.public_id=? AND n.customer_id=? AND n.status IN ('active','suspended') LIMIT 1", [routeParam(request.params.namespaceId), customerId(request)]); if (!rows[0]) throw new ApiError(404, 'NAMESPACE_NOT_FOUND', '命名空间不存在或无权访问'); await database.query<ResultSetHeader>('UPDATE subscriptions SET auto_renew=? WHERE id=?', [enabled, rows[0].id]); response.json({ autoRenew: enabled }) } catch (error) { next(error) } })
  router.get('/namespaces/:namespaceId/records', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const namespace = await ownedNamespace(database, routeParam(request.params.namespaceId), customerId(request)); const paging = requestedPage(request.query); const [[rows], [counts]] = await Promise.all([database.query<RowDataPacket[]>('SELECT public_id AS id, type, host, value, ttl, priority, enabled, updated_at AS updatedAt FROM dns_records WHERE namespace_id=? ORDER BY updated_at DESC' + (paging ? ' LIMIT ? OFFSET ?' : ''), paging ? [namespace.id, paging.pageSize, paging.offset] : [namespace.id]), paging ? database.query<(RowDataPacket & { total: number })[]>('SELECT COUNT(*) AS total FROM dns_records WHERE namespace_id=?', [namespace.id]) : Promise.resolve<[Array<RowDataPacket & { total: number }>, never]>([[], undefined as never])]); response.json({ namespace: { id: namespace.public_id, fqdn: namespace.fqdn }, records: paging ? routePageResult(rows, paging, Number(counts[0]?.total ?? 0)) : rows }) } catch (error) { next(error) } })
  router.post('/namespaces/:namespaceId/records', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const namespaceId = routeParam(request.params.namespaceId); const initial = await ownedNamespace(database, namespaceId, customerId(request)); const parsed = parseRecordPayload(request.body ?? {}); const input = { ...parsed, host: mapNamespaceHost(initial.normalized_prefix, parsed.host, initial.domain_name) }; const publicId = `record-${randomUUID()}`
      const started = await beginDnsOperation(database, { key: request.get('Idempotency-Key'), actorScope: `user:${request.userId ?? 0}`, domainId: initial.domain_id, namespaceId: initial.id, operationScope: 'namespace', resourceId: initial.id, responseMode: 'portal', action: 'create', recordPublicId: publicId, payload: input })
      const result = await runDnsOperation(started, 201, async operation => providers.withDomainProvider(initial.domain_id, provider => withDnsRecordLock(database, dnsQuotaLockId('namespace', initial.id), async connection => {
        const namespace = await ownedNamespace(connection, namespaceId, customerId(request)); await assertDnsRecordCapacity(connection, 'namespace', namespace.id, parsed.host); const remote = remoteZone(namespace); await prepareDnsCreate(operation, provider, input, { sourceId: namespace.source_id, zone: remote })
        return compensateCreate({ provider, zone: remote, input, beforeRemote: () => operation.dispatching(), remoteApplied: applied => operation.remoteApplied(applied.remoteId), compensated: () => operation.compensated(), persist: applied => dnsTransactionOnConnection(connection, async local => { await lockDomainRecordCount(local, namespace.domain_id); await local.query("INSERT INTO dns_records (public_id, domain_id, namespace_id, remote_id, type, host, value, ttl, priority, enabled, source, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'platform', ?)", [operation.recordPublicId, namespace.domain_id, namespace.id, applied.remoteId, input.type, input.host, input.value, input.ttl, input.priority ?? null, request.userId]); await syncDomainRecordCount(local, namespace.domain_id); const body = { record: { id: operation.recordPublicId, ...input } }; await operation.complete(local, 201, body); return body }), markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [namespace.domain_id]) } })
      })), database)
      response.status(result.httpStatus).json(result.responseBody)
    } catch (error) { next(namespaceError(error)) }
  })
  router.patch('/namespaces/:namespaceId/records/:recordId', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const parsed = parseRecordPayload(request.body ?? {}); const recordId = routeParam(request.params.recordId); const namespaceId = routeParam(request.params.namespaceId); const initial = await ownedNamespace(database, namespaceId, customerId(request)); const input = { ...parsed, host: mapNamespaceHost(initial.normalized_prefix, parsed.host, initial.domain_name) }
      const started = await beginDnsOperation(database, { key: request.get('Idempotency-Key'), actorScope: `user:${request.userId ?? 0}`, domainId: initial.domain_id, namespaceId: initial.id, operationScope: 'namespace', resourceId: initial.id, responseMode: 'portal', action: 'update', recordPublicId: recordId, payload: input })
      const result = await runDnsOperation(started, 200, async operation => providers.withDomainProvider(initial.domain_id, provider => withDnsRecordLock(database, recordId, async connection => {
        const namespace = await ownedNamespace(connection, namespaceId, customerId(request)); const record = await ownedRecord(connection, namespace.id, recordId); await assertDnsHostDepth(connection, 'namespace', namespace.id, parsed.host)
        const previous = recordPayload(record); const remote = remoteZone(namespace); await prepareDnsMutation(operation, provider, { sourceId: namespace.source_id, zone: remote, remoteId: record.remote_id, previous, localRecordUpdatedAt: record.updated_at })
        return compensateUpdate({ provider, zone: remote, remoteId: record.remote_id, input, previous, beforeRemote: () => operation.dispatching(), remoteApplied: applied => operation.remoteApplied(applied.remoteId), compensated: () => operation.compensated(), persist: () => dnsTransactionOnConnection(connection, async local => { const [updated] = await local.query<ResultSetHeader>("UPDATE dns_records SET type=?, host=?, value=?, ttl=?, priority=?, source='platform', created_by_user_id=? WHERE id=?", [input.type, input.host, input.value, input.ttl, input.priority ?? null, request.userId, record.id]); if (updated.affectedRows !== 1) throw new ApiError(409, 'RECORD_CHANGED', '解析记录已发生变化，请重试'); const body = { record: { id: record.public_id, ...input } }; await operation.complete(local, 200, body); return body }), markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [namespace.domain_id]) } })
      })), database)
      response.status(result.httpStatus).json(result.responseBody)
    } catch (error) { next(namespaceError(error)) }
  })
  router.delete('/namespaces/:namespaceId/records/:recordId', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const recordId = routeParam(request.params.recordId); const namespaceId = routeParam(request.params.namespaceId); const initial = await ownedNamespace(database, namespaceId, customerId(request))
      const started = await beginDnsOperation(database, { key: request.get('Idempotency-Key'), actorScope: `user:${request.userId ?? 0}`, domainId: initial.domain_id, namespaceId: initial.id, operationScope: 'namespace', resourceId: initial.id, responseMode: 'portal', action: 'delete', recordPublicId: recordId })
      const result = await runDnsOperation(started, 204, async operation => providers.withDomainProvider(initial.domain_id, provider => withDnsRecordLock(database, recordId, async connection => {
        const namespace = await ownedNamespace(connection, namespaceId, customerId(request)); const record = await ownedRecord(connection, namespace.id, recordId)
        const previous = recordPayload(record); const remote = remoteZone(namespace); await prepareDnsMutation(operation, provider, { sourceId: namespace.source_id, zone: remote, remoteId: record.remote_id, previous, localRecordUpdatedAt: record.updated_at })
        return compensateDelete({ provider, zone: remote, remoteId: record.remote_id, previous, beforeRemote: () => operation.dispatching(), remoteApplied: applied => operation.remoteApplied(applied.remoteId), compensated: () => operation.compensated(), remove: () => dnsTransactionOnConnection(connection, async local => { await lockDomainRecordCount(local, namespace.domain_id); const [removed] = await local.query<ResultSetHeader>('DELETE FROM dns_records WHERE id=?', [record.id]); if (removed.affectedRows !== 1) throw new ApiError(409, 'RECORD_CHANGED', '解析记录已发生变化，请重试'); await syncDomainRecordCount(local, namespace.domain_id); await operation.complete(local, 204) }), restoreRemoteId: async remoteId => { await database.query('UPDATE dns_records SET remote_id=? WHERE id=?', [remoteId, record.id]) }, markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [namespace.domain_id]) } })
      })), database)
      response.status(result.httpStatus).end()
    } catch (error) { next(error) }
  })
  return router
}

async function ownedNamespace(db: Pool | PoolConnection, publicId: string, ownerId: number): Promise<NamespaceRow> { const [rows] = await db.query<(NamespaceRow & { subscription_active: number })[]>("SELECT n.id, n.public_id, n.domain_id, n.customer_id, n.normalized_prefix, n.fqdn, n.status, n.reserved_until, d.source_id, d.remote_id, d.name AS domain_name, CASE WHEN s.id IS NOT NULL AND s.status IN ('active','expiring') AND s.expires_at>=UTC_DATE() THEN 1 ELSE 0 END AS subscription_active FROM domain_namespaces n JOIN domains d ON d.id=n.domain_id LEFT JOIN subscriptions s ON s.id=n.subscription_id WHERE n.public_id=? AND n.customer_id=? AND n.status='active' LIMIT 1", [publicId, ownerId]); if (!rows[0]) throw new ApiError(404, 'NAMESPACE_NOT_FOUND', '命名空间不存在或无权访问'); if (!Number(rows[0].subscription_active)) throw new ApiError(409, 'SUBSCRIPTION_INACTIVE', '订阅已到期或不可用，请先完成续费'); return rows[0] }
async function ownedRecord(db: Pool | PoolConnection, namespaceId: number, publicId: string): Promise<RecordRow> { const [rows] = await db.query<RecordRow[]>("SELECT r.id, r.public_id, r.remote_id, r.domain_id, r.type, r.host, r.value, r.ttl, r.priority, DATE_FORMAT(r.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at, d.source_id, d.remote_id AS remote_domain_id, d.name AS domain_name, n.normalized_prefix FROM dns_records r JOIN domains d ON d.id=r.domain_id JOIN domain_namespaces n ON n.id=r.namespace_id WHERE r.public_id=? AND r.namespace_id=? LIMIT 1", [publicId, namespaceId]); if (!rows[0]) throw new ApiError(404, 'RECORD_NOT_FOUND', '解析记录不存在'); return rows[0] }
function remoteZone(namespace: NamespaceRow): RemoteZone { return { remoteId: namespace.remote_id, name: namespace.domain_name } }
function recordPayload(record: RecordRow) { return { type: record.type, host: record.host, value: record.value, ttl: Number(record.ttl), priority: record.priority === null ? undefined : Number(record.priority) } }
function namespaceError(error: unknown): unknown { return error instanceof NamespaceRuleError ? new ApiError(400, error.code, error.message) : error }
