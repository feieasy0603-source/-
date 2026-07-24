import { randomUUID } from 'node:crypto'
import { Router as createRouter, type Request } from 'express'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { compensateCreate, compensateDelete, compensateUpdate } from '../dns-change.js'
import { dnsCreateLockId, dnsTransactionOnConnection, withDnsRecordLock } from '../dns-transaction.js'
import { ApiError } from '../errors.js'
import { mapNamespaceHost, NamespaceRuleError, normalizeNamespace } from '../namespace-rules.js'
import { CHECKOUT_HOLD_MINUTES, createCustomerSubdomainOrder, extendOfflineReview, type PortalOrderRouteOptions } from '../order-integrity.js'
import type { DnsProviderResolver, RemoteZone } from '../provider.js'
import { parseRecordPayload } from './dns.js'

type PortalRequest = Request & { userId?: number; customerId?: number }
interface DomainRow extends RowDataPacket { id: number; public_id: string; remote_id: string; name: string; status: string }
interface NamespaceRow extends RowDataPacket { id: number; public_id: string; domain_id: number; customer_id: number; normalized_prefix: string; fqdn: string; status: string; reserved_until: Date | null; remote_id: string; domain_name: string }
interface RecordRow extends RowDataPacket { id: number; public_id: string; remote_id: string; domain_id: number; remote_domain_id: string; domain_name: string; normalized_prefix: string; type: string; host: string; value: string; ttl: number; priority: number | null }
interface PortalDomainRow extends RowDataPacket { id: string; name: string; status: string; monthlyPrice: string; yearlyPrice: string; rootMonthlyPrice: string; rootYearlyPrice: string }

function customerId(request: PortalRequest): number { if (!request.customerId) throw new ApiError(401, 'UNAUTHORIZED', '请先登录'); return request.customerId }
function routeParam(value: string | string[]): string { const result = Array.isArray(value) ? value[0] : value; if (!result) throw new ApiError(400, 'INVALID_ROUTE_PARAMETER', '路由参数无效'); return result }
function prefix(value: unknown): string { try { return normalizeNamespace(String(value ?? '')) } catch (error) { if (error instanceof NamespaceRuleError) throw new ApiError(400, error.code, error.message); throw error } }

export function portalDomainRoutes(db: Pool | null, providers: DnsProviderResolver, routeOptions: PortalOrderRouteOptions = { alipayAvailable: false }) {
  const router = createRouter()
  const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }

  router.get('/', async (_request, response, next) => { try { const [rows] = await requireDb().query<PortalDomainRow[]>("SELECT d.public_id AS id, d.name, d.status, sub.monthly_price AS monthlyPrice, sub.yearly_price AS yearlyPrice, root.monthly_price AS rootMonthlyPrice, root.yearly_price AS rootYearlyPrice FROM domains d JOIN domain_sources ds ON ds.id=d.source_id JOIN plans sub ON sub.kind='subdomain' JOIN plans root ON root.kind='root' WHERE d.removed_at IS NULL AND d.status='available' AND ds.provider='aliyun' AND ds.status='connected' AND NOT EXISTS (SELECT 1 FROM root_domain_grants g WHERE g.domain_id=d.id AND g.status IN ('requested','approved','active','suspended')) ORDER BY d.name"); response.json(rows.map(row => ({ ...row, monthlyPrice: Number(row.monthlyPrice), yearlyPrice: Number(row.yearlyPrice), rootMonthlyPrice: Number(row.rootMonthlyPrice), rootYearlyPrice: Number(row.rootYearlyPrice) }))) } catch (error) { next(error) } })
  router.get('/:domainId/availability', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const normalized = prefix(request.query.prefix)
      const [domains] = await database.query<DomainRow[]>("SELECT d.id, d.public_id, d.remote_id, d.name, d.status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.public_id=? AND d.removed_at IS NULL AND ds.provider='aliyun' AND ds.status='connected' LIMIT 1", [request.params.domainId])
      if (!domains[0]) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '主域名不存在')
      const [grants] = await database.query<RowDataPacket[]>("SELECT id FROM root_domain_grants WHERE domain_id=? AND status IN ('requested','approved','active','suspended') LIMIT 1", [domains[0].id])
      if (domains[0].status !== 'available' || grants[0]) throw new ApiError(409, 'ROOT_DOMAIN_OCCUPIED', '主域名已有独占授权或正在审批')
      const [rows] = await database.query<(RowDataPacket & { status: string; reserved_until: Date | null })[]>('SELECT status, reserved_until FROM domain_namespaces WHERE domain_id=? AND normalized_prefix=? LIMIT 1', [domains[0].id, normalized])
      const item = rows[0]; const available = !item || item.status === 'released' || (item.status === 'reserved' && item.reserved_until !== null && new Date(item.reserved_until).getTime() <= Date.now())
      response.json({ available, prefix: normalized, fqdn: `${normalized}.${domains[0].name}` })
    } catch (error) { next(error) }
  })
  router.post('/orders', async (request: PortalRequest, response, next) => {
    const paymentMethod = request.body?.paymentMethod ?? (routeOptions.alipayAvailable ? 'alipay' : 'offline')
    if (paymentMethod === 'alipay' && !routeOptions.alipayAvailable) return next(new ApiError(409, 'ALIPAY_NOT_CONFIGURED', '支付宝接口尚未配置，请选择线下付款'))
    const database = requireDb(); const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const order = await createCustomerSubdomainOrder(connection, { customerId: customerId(request), domainPublicId: String(request.body?.domainId ?? ''), prefix: request.body?.prefix, cycle: request.body?.cycle ?? 'monthly', paymentMethod })
      const [users] = await connection.query<(RowDataPacket & { id: number; email: string })[]>('SELECT id, email FROM users WHERE customer_id=? LIMIT 1', [customerId(request)])
      if (users[0]) await connection.query("INSERT INTO notifications (public_id, user_id, email, template, payload) VALUES (?, ?, ?, 'order_created', ?)", [`notification-${randomUUID()}`, users[0].id, users[0].email, JSON.stringify({ orderNumber: order.number, serviceName: order.serviceName, amount: order.amount })])
      await connection.commit()
      response.status(201).json({ order: { id: order.publicId, number: order.number, namespaceId: order.namespacePublicId, serviceName: order.serviceName, cycle: String(request.body?.cycle ?? 'monthly'), amount: order.amount, status: order.status, paymentMethod: order.paymentMethod, expiresInSeconds: CHECKOUT_HOLD_MINUTES * 60 } })
    } catch (error) { await connection.rollback(); if ((error as { code?: string }).code === 'ER_DUP_ENTRY') next(new ApiError(409, 'NAMESPACE_OCCUPIED', '该二级域名已被占用')); else next(error) } finally { connection.release() }
  })
  router.get('/orders/mine', async (request: PortalRequest, response, next) => { try { const [rows] = await requireDb().query<(RowDataPacket & { amount: string })[]>('SELECT public_id AS id, number, service_name AS serviceName, cycle, amount, status, payment_method AS paymentMethod, payment_status AS paymentStatus, reservation_expires_at AS reservationExpiresAt, payment_proof AS paymentProof, created_at AS createdAt FROM orders WHERE customer_id=? ORDER BY created_at DESC', [customerId(request)]); response.json(rows.map(row => ({ ...row, amount: Number(row.amount) }))) } catch (error) { next(error) } })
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
  router.get('/namespaces/mine', async (request: PortalRequest, response, next) => { try { const [rows] = await requireDb().query<(RowDataPacket & { autoRenew: number })[]>("SELECT n.public_id AS id, d.public_id AS domainId, n.normalized_prefix AS prefix, n.fqdn, n.status, s.expires_at AS expiresAt, s.auto_renew AS autoRenew FROM domain_namespaces n JOIN domains d ON d.id=n.domain_id LEFT JOIN subscriptions s ON s.id=n.subscription_id WHERE n.customer_id=? AND n.status IN ('active','suspended') ORDER BY n.fqdn", [customerId(request)]); response.json(rows.map(row => ({ ...row, autoRenew: Boolean(row.autoRenew) }))) } catch (error) { next(error) } })
  router.patch('/namespaces/:namespaceId/renewal', async (request: PortalRequest, response, next) => { try { const enabled = request.body?.enabled; if (typeof enabled !== 'boolean') throw new ApiError(400, 'INVALID_INPUT', '自动续费状态无效'); const [result] = await requireDb().query<ResultSetHeader>("UPDATE subscriptions s JOIN domain_namespaces n ON n.subscription_id=s.id SET s.auto_renew=? WHERE n.public_id=? AND n.customer_id=? AND n.status IN ('active','suspended')", [enabled, routeParam(request.params.namespaceId), customerId(request)]); if (!result.affectedRows) throw new ApiError(404, 'NAMESPACE_NOT_FOUND', '命名空间不存在或无权访问'); response.json({ autoRenew: enabled }) } catch (error) { next(error) } })
  router.get('/namespaces/:namespaceId/records', async (request: PortalRequest, response, next) => { try { const namespace = await ownedNamespace(requireDb(), routeParam(request.params.namespaceId), customerId(request)); const [rows] = await requireDb().query('SELECT public_id AS id, type, host, value, ttl, priority, enabled, updated_at AS updatedAt FROM dns_records WHERE namespace_id=? ORDER BY updated_at DESC', [namespace.id]); response.json({ namespace: { id: namespace.public_id, fqdn: namespace.fqdn }, records: rows }) } catch (error) { next(error) } })
  router.post('/namespaces/:namespaceId/records', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const namespaceId = routeParam(request.params.namespaceId); const initial = await ownedNamespace(database, namespaceId, customerId(request)); const parsed = parseRecordPayload(request.body ?? {}); const initialHost = mapNamespaceHost(initial.normalized_prefix, parsed.host, initial.domain_name); const record = await providers.withDomainProvider(initial.domain_id, provider => withDnsRecordLock(database, dnsCreateLockId(initial.domain_id, parsed.type, initialHost), async connection => { const namespace = await ownedNamespace(connection, namespaceId, customerId(request)); const input = { ...parsed, host: mapNamespaceHost(namespace.normalized_prefix, parsed.host, namespace.domain_name) }; const publicId = `record-${randomUUID()}`; return compensateCreate({ provider, zone: remoteZone(namespace), input, persist: remote => dnsTransactionOnConnection(connection, async local => { await local.query("INSERT INTO dns_records (public_id, domain_id, namespace_id, remote_id, type, host, value, ttl, priority, enabled, source, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'platform', ?)", [publicId, namespace.domain_id, namespace.id, remote.remoteId, input.type, input.host, input.value, input.ttl, input.priority ?? null, request.userId]); return { id: publicId, ...input } }), markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [namespace.domain_id]) } }) })); response.status(201).json({ record }) } catch (error) { next(namespaceError(error)) } })
  router.patch('/namespaces/:namespaceId/records/:recordId', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const input = parseRecordPayload(request.body ?? {}); const recordId = routeParam(request.params.recordId); const namespaceId = routeParam(request.params.namespaceId); const initial = await ownedNamespace(database, namespaceId, customerId(request))
      const updated = await providers.withDomainProvider(initial.domain_id, provider => withDnsRecordLock(database, recordId, async connection => {
        const namespace = await ownedNamespace(connection, namespaceId, customerId(request)); input.host = mapNamespaceHost(namespace.normalized_prefix, input.host, namespace.domain_name); const record = await ownedRecord(connection, namespace.id, recordId)
        return compensateUpdate({ provider, zone: remoteZone(namespace), remoteId: record.remote_id, input, previous: recordPayload(record), persist: () => dnsTransactionOnConnection(connection, async local => { const [result] = await local.query<ResultSetHeader>("UPDATE dns_records SET type=?, host=?, value=?, ttl=?, priority=?, source='platform', created_by_user_id=? WHERE id=?", [input.type, input.host, input.value, input.ttl, input.priority ?? null, request.userId, record.id]); if (result.affectedRows !== 1) throw new ApiError(409, 'RECORD_CHANGED', '解析记录已发生变化，请重试'); return { id: record.public_id, ...input } }), markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [namespace.domain_id]) } })
      }))
      response.json({ record: updated })
    } catch (error) { next(namespaceError(error)) }
  })
  router.delete('/namespaces/:namespaceId/records/:recordId', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const recordId = routeParam(request.params.recordId); const namespaceId = routeParam(request.params.namespaceId); const initial = await ownedNamespace(database, namespaceId, customerId(request))
      await providers.withDomainProvider(initial.domain_id, provider => withDnsRecordLock(database, recordId, async connection => {
        const namespace = await ownedNamespace(connection, namespaceId, customerId(request)); const record = await ownedRecord(connection, namespace.id, recordId)
        await compensateDelete({ provider, zone: remoteZone(namespace), remoteId: record.remote_id, previous: recordPayload(record), remove: () => dnsTransactionOnConnection(connection, async local => { const [result] = await local.query<ResultSetHeader>('DELETE FROM dns_records WHERE id=?', [record.id]); if (result.affectedRows !== 1) throw new ApiError(409, 'RECORD_CHANGED', '解析记录已发生变化，请重试') }), restoreRemoteId: async remoteId => { await database.query('UPDATE dns_records SET remote_id=? WHERE id=?', [remoteId, record.id]) }, markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [namespace.domain_id]) } })
      }))
      response.status(204).end()
    } catch (error) { next(error) }
  })
  return router
}

async function ownedNamespace(db: Pool | PoolConnection, publicId: string, ownerId: number): Promise<NamespaceRow> { const [rows] = await db.query<NamespaceRow[]>("SELECT n.id, n.public_id, n.domain_id, n.customer_id, n.normalized_prefix, n.fqdn, n.status, n.reserved_until, d.remote_id, d.name AS domain_name FROM domain_namespaces n JOIN domains d ON d.id=n.domain_id WHERE n.public_id=? AND n.customer_id=? AND n.status='active' LIMIT 1", [publicId, ownerId]); if (!rows[0]) throw new ApiError(404, 'NAMESPACE_NOT_FOUND', '命名空间不存在或无权访问'); return rows[0] }
async function ownedRecord(db: Pool | PoolConnection, namespaceId: number, publicId: string): Promise<RecordRow> { const [rows] = await db.query<RecordRow[]>('SELECT r.id, r.public_id, r.remote_id, r.domain_id, r.type, r.host, r.value, r.ttl, r.priority, d.remote_id AS remote_domain_id, d.name AS domain_name, n.normalized_prefix FROM dns_records r JOIN domains d ON d.id=r.domain_id JOIN domain_namespaces n ON n.id=r.namespace_id WHERE r.public_id=? AND r.namespace_id=? LIMIT 1', [publicId, namespaceId]); if (!rows[0]) throw new ApiError(404, 'RECORD_NOT_FOUND', '解析记录不存在'); return rows[0] }
function remoteZone(namespace: NamespaceRow): RemoteZone { return { remoteId: namespace.remote_id, name: namespace.domain_name } }
function recordPayload(record: RecordRow) { return { type: record.type, host: record.host, value: record.value, ttl: Number(record.ttl), priority: record.priority === null ? undefined : Number(record.priority) } }
function namespaceError(error: unknown): unknown { return error instanceof NamespaceRuleError ? new ApiError(400, error.code, error.message) : error }
