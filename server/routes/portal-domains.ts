import { randomInt, randomUUID } from 'node:crypto'
import { Router as createRouter, type Request } from 'express'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { ApiError } from '../errors.js'
import { mapNamespaceHost, NamespaceRuleError, normalizeNamespace } from '../namespace-rules.js'
import type { DnsProvider, RemoteZone } from '../provider.js'
import { parseRecordPayload } from './dns.js'

type PortalRequest = Request & { userId?: number; customerId?: number }
interface DomainRow extends RowDataPacket { id: number; public_id: string; remote_id: string; name: string }
interface NamespaceRow extends RowDataPacket { id: number; public_id: string; domain_id: number; customer_id: number; normalized_prefix: string; fqdn: string; status: string; reserved_until: Date | null; remote_id: string; domain_name: string }
interface RecordRow extends RowDataPacket { id: number; public_id: string; remote_id: string; domain_id: number; remote_domain_id: string; domain_name: string; normalized_prefix: string }

function customerId(request: PortalRequest): number { if (!request.customerId) throw new ApiError(401, 'UNAUTHORIZED', '请先登录'); return request.customerId }
function routeParam(value: string | string[]): string { const result = Array.isArray(value) ? value[0] : value; if (!result) throw new ApiError(400, 'INVALID_ROUTE_PARAMETER', '路由参数无效'); return result }
function prefix(value: unknown): string { try { return normalizeNamespace(String(value ?? '')) } catch (error) { if (error instanceof NamespaceRuleError) throw new ApiError(400, error.code, error.message); throw error } }
function publicOrderNumber(): string { return `DNS${Date.now()}${String(randomInt(0, 10_000)).padStart(4, '0')}` }

export function portalDomainRoutes(db: Pool | null, provider: DnsProvider) {
  const router = createRouter()
  const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }

  router.get('/', async (_request, response, next) => { try { const [rows] = await requireDb().query('SELECT d.public_id AS id, d.name, d.status, p.monthly_price AS monthlyPrice, p.yearly_price AS yearlyPrice FROM domains d JOIN plans p ON p.kind=\'subdomain\' WHERE d.status<>\'error\' ORDER BY d.name'); response.json(rows) } catch (error) { next(error) } })
  router.get('/:domainId/availability', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const normalized = prefix(request.query.prefix)
      const [domains] = await database.query<DomainRow[]>('SELECT id, public_id, remote_id, name FROM domains WHERE public_id=? AND status<>\'error\' LIMIT 1', [request.params.domainId])
      if (!domains[0]) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '主域名不存在')
      const [rows] = await database.query<(RowDataPacket & { status: string; reserved_until: Date | null })[]>('SELECT status, reserved_until FROM domain_namespaces WHERE domain_id=? AND normalized_prefix=? LIMIT 1', [domains[0].id, normalized])
      const item = rows[0]; const available = !item || item.status === 'released' || (item.status === 'reserved' && item.reserved_until !== null && new Date(item.reserved_until).getTime() <= Date.now())
      response.json({ available, prefix: normalized, fqdn: `${normalized}.${domains[0].name}` })
    } catch (error) { next(error) }
  })
  router.post('/orders', async (request: PortalRequest, response, next) => {
    const database = requireDb(); const connection = await database.getConnection()
    try {
      const normalized = prefix(request.body?.prefix); const cycle = String(request.body?.cycle ?? 'monthly'); const paymentMethod = String(request.body?.paymentMethod ?? 'alipay')
      if (!['monthly', 'yearly'].includes(cycle) || !['alipay', 'offline'].includes(paymentMethod)) throw new ApiError(400, 'INVALID_INPUT', '订阅周期或付款方式无效')
      await connection.beginTransaction()
      const [domains] = await connection.query<DomainRow[]>('SELECT id, public_id, remote_id, name FROM domains WHERE public_id=? AND status<>\'error\' LIMIT 1 FOR UPDATE', [request.body?.domainId])
      const domain = domains[0]; if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '主域名不存在')
      const [plans] = await connection.query<(RowDataPacket & { monthly_price: string; yearly_price: string })[]>('SELECT monthly_price, yearly_price FROM plans WHERE kind=\'subdomain\' LIMIT 1')
      if (!plans[0]) throw new ApiError(500, 'PLAN_NOT_FOUND', '二级域名套餐未配置')
      const [existingRows] = await connection.query<(RowDataPacket & { id: number; status: string; reserved_until: Date | null })[]>('SELECT id, status, reserved_until FROM domain_namespaces WHERE domain_id=? AND normalized_prefix=? LIMIT 1 FOR UPDATE', [domain.id, normalized])
      const existing = existingRows[0]
      if (existing && existing.status !== 'released' && !(existing.status === 'reserved' && existing.reserved_until && new Date(existing.reserved_until).getTime() <= Date.now())) throw new ApiError(409, 'NAMESPACE_OCCUPIED', '该二级域名已被占用')
      const namespacePublicId = `namespace-${randomUUID()}`; let namespaceId: number
      if (existing) { namespaceId = existing.id; await connection.query("UPDATE domain_namespaces SET public_id=?, customer_id=?, fqdn=?, status='reserved', reserved_until=DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 MINUTE), order_id=NULL, subscription_id=NULL WHERE id=?", [namespacePublicId, customerId(request), `${normalized}.${domain.name}`, namespaceId]) }
      else { const [created] = await connection.query<ResultSetHeader>("INSERT INTO domain_namespaces (public_id, domain_id, customer_id, normalized_prefix, fqdn, status, reserved_until) VALUES (?, ?, ?, ?, ?, 'reserved', DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 MINUTE))", [namespacePublicId, domain.id, customerId(request), normalized, `${normalized}.${domain.name}`]); namespaceId = created.insertId }
      const orderPublicId = `order-${randomUUID()}`; const number = publicOrderNumber(); const amount = cycle === 'yearly' ? plans[0].yearly_price : plans[0].monthly_price
      const [order] = await connection.query<ResultSetHeader>("INSERT INTO orders (public_id, number, customer_id, domain_id, namespace_id, service_name, plan_kind, cycle, amount, source, status, reservation_expires_at, payment_method, payment_status) VALUES (?, ?, ?, ?, ?, ?, 'subdomain', ?, ?, 'customer', 'pending', DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 MINUTE), ?, 'unpaid')", [orderPublicId, number, customerId(request), domain.id, namespaceId, `${normalized}.${domain.name}`, cycle, amount, paymentMethod])
      await connection.query('UPDATE domain_namespaces SET order_id=? WHERE id=?', [order.insertId, namespaceId])
      await connection.query('INSERT INTO activities (type, title, detail) VALUES (\'order\', \'二级域名已锁定\', ?)', [`${number} · ${normalized}.${domain.name}`])
      await connection.commit()
      response.status(201).json({ order: { id: orderPublicId, number, namespaceId: namespacePublicId, serviceName: `${normalized}.${domain.name}`, cycle, amount: Number(amount), status: 'pending', paymentMethod, expiresInSeconds: 1800 } })
    } catch (error) { await connection.rollback(); if ((error as { code?: string }).code === 'ER_DUP_ENTRY') next(new ApiError(409, 'NAMESPACE_OCCUPIED', '该二级域名已被占用')); else next(error) } finally { connection.release() }
  })
  router.get('/orders/mine', async (request: PortalRequest, response, next) => { try { const [rows] = await requireDb().query('SELECT public_id AS id, number, service_name AS serviceName, cycle, amount, status, payment_method AS paymentMethod, payment_status AS paymentStatus, reservation_expires_at AS reservationExpiresAt, payment_proof AS paymentProof, created_at AS createdAt FROM orders WHERE customer_id=? ORDER BY created_at DESC', [customerId(request)]); response.json(rows) } catch (error) { next(error) } })
  router.post('/orders/:orderId/offline-proof', async (request: PortalRequest, response, next) => { try { const proof = String(request.body?.proof ?? '').trim(); if (!proof || proof.length > 1000) throw new ApiError(400, 'INVALID_PROOF', '请填写有效的付款凭证'); const [result] = await requireDb().query<ResultSetHeader>("UPDATE orders SET status='review', payment_method='offline', payment_status='pending', payment_proof=? WHERE public_id=? AND customer_id=? AND status='pending' AND reservation_expires_at>UTC_TIMESTAMP(6)", [proof, request.params.orderId, customerId(request)]); if (!result.affectedRows) throw new ApiError(409, 'ORDER_NOT_PAYABLE', '订单已过期或不可付款'); response.json({ status: 'review', paymentStatus: 'pending' }) } catch (error) { next(error) } })
  router.get('/namespaces/mine', async (request: PortalRequest, response, next) => { try { const [rows] = await requireDb().query("SELECT n.public_id AS id, d.public_id AS domainId, n.normalized_prefix AS prefix, n.fqdn, n.status, s.expires_at AS expiresAt, s.auto_renew AS autoRenew FROM domain_namespaces n JOIN domains d ON d.id=n.domain_id LEFT JOIN subscriptions s ON s.id=n.subscription_id WHERE n.customer_id=? AND n.status IN ('active','suspended') ORDER BY n.fqdn", [customerId(request)]); response.json(rows) } catch (error) { next(error) } })
  router.patch('/namespaces/:namespaceId/renewal', async (request: PortalRequest, response, next) => { try { const enabled = request.body?.enabled; if (typeof enabled !== 'boolean') throw new ApiError(400, 'INVALID_INPUT', '自动续费状态无效'); const [result] = await requireDb().query<ResultSetHeader>("UPDATE subscriptions s JOIN domain_namespaces n ON n.subscription_id=s.id SET s.auto_renew=? WHERE n.public_id=? AND n.customer_id=? AND n.status IN ('active','suspended')", [enabled, routeParam(request.params.namespaceId), customerId(request)]); if (!result.affectedRows) throw new ApiError(404, 'NAMESPACE_NOT_FOUND', '命名空间不存在或无权访问'); response.json({ autoRenew: enabled }) } catch (error) { next(error) } })
  router.get('/namespaces/:namespaceId/records', async (request: PortalRequest, response, next) => { try { const namespace = await ownedNamespace(requireDb(), routeParam(request.params.namespaceId), customerId(request)); const [rows] = await requireDb().query('SELECT public_id AS id, type, host, value, ttl, priority, enabled, updated_at AS updatedAt FROM dns_records WHERE namespace_id=? ORDER BY updated_at DESC', [namespace.id]); response.json({ namespace: { id: namespace.public_id, fqdn: namespace.fqdn }, records: rows }) } catch (error) { next(error) } })
  router.post('/namespaces/:namespaceId/records', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const namespace = await ownedNamespace(database, routeParam(request.params.namespaceId), customerId(request)); const input = parseRecordPayload(request.body ?? {}); input.host = mapNamespaceHost(namespace.normalized_prefix, input.host, namespace.domain_name); const remote = await provider.createRecord(remoteZone(namespace), input); const publicId = `record-${randomUUID()}`; await database.query("INSERT INTO dns_records (public_id, domain_id, namespace_id, remote_id, type, host, value, ttl, priority, enabled, source, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'platform', ?)", [publicId, namespace.domain_id, namespace.id, remote.remoteId, input.type, input.host, input.value, input.ttl, input.priority ?? null, request.userId]); response.status(201).json({ record: { id: publicId, ...input } }) } catch (error) { next(namespaceError(error)) } })
  router.patch('/namespaces/:namespaceId/records/:recordId', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const namespace = await ownedNamespace(database, routeParam(request.params.namespaceId), customerId(request)); const input = parseRecordPayload(request.body ?? {}); input.host = mapNamespaceHost(namespace.normalized_prefix, input.host, namespace.domain_name); const record = await ownedRecord(database, namespace.id, routeParam(request.params.recordId)); await provider.updateRecord(remoteZone(namespace), record.remote_id, input); await database.query("UPDATE dns_records SET type=?, host=?, value=?, ttl=?, priority=?, source='platform', created_by_user_id=? WHERE id=?", [input.type, input.host, input.value, input.ttl, input.priority ?? null, request.userId, record.id]); response.json({ record: { id: record.public_id, ...input } }) } catch (error) { next(namespaceError(error)) } })
  router.delete('/namespaces/:namespaceId/records/:recordId', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const namespace = await ownedNamespace(database, routeParam(request.params.namespaceId), customerId(request)); const record = await ownedRecord(database, namespace.id, routeParam(request.params.recordId)); await provider.deleteRecord(remoteZone(namespace), record.remote_id); await database.query('DELETE FROM dns_records WHERE id=?', [record.id]); response.status(204).end() } catch (error) { next(error) } })
  return router
}

async function ownedNamespace(db: Pool, publicId: string, ownerId: number): Promise<NamespaceRow> { const [rows] = await db.query<NamespaceRow[]>("SELECT n.id, n.public_id, n.domain_id, n.customer_id, n.normalized_prefix, n.fqdn, n.status, n.reserved_until, d.remote_id, d.name AS domain_name FROM domain_namespaces n JOIN domains d ON d.id=n.domain_id WHERE n.public_id=? AND n.customer_id=? AND n.status='active' LIMIT 1", [publicId, ownerId]); if (!rows[0]) throw new ApiError(404, 'NAMESPACE_NOT_FOUND', '命名空间不存在或无权访问'); return rows[0] }
async function ownedRecord(db: Pool, namespaceId: number, publicId: string): Promise<RecordRow> { const [rows] = await db.query<RecordRow[]>('SELECT r.id, r.public_id, r.remote_id, r.domain_id, d.remote_id AS remote_domain_id, d.name AS domain_name, n.normalized_prefix FROM dns_records r JOIN domains d ON d.id=r.domain_id JOIN domain_namespaces n ON n.id=r.namespace_id WHERE r.public_id=? AND r.namespace_id=? LIMIT 1', [publicId, namespaceId]); if (!rows[0]) throw new ApiError(404, 'RECORD_NOT_FOUND', '解析记录不存在'); return rows[0] }
function remoteZone(namespace: NamespaceRow): RemoteZone { return { remoteId: namespace.remote_id, name: namespace.domain_name } }
function namespaceError(error: unknown): unknown { return error instanceof NamespaceRuleError ? new ApiError(400, error.code, error.message) : error }
