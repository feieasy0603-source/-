import { randomUUID } from 'node:crypto'
import { Router as createRouter, type Request } from 'express'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { compensateCreate, compensateDelete, compensateUpdate } from '../dns-change.js'
import { assertDnsHostDepth, assertDnsRecordCapacity, dnsQuotaLockId, lockDomainRecordCount, syncDomainRecordCount } from '../dns-quota.js'
import { dnsTransactionOnConnection, withDnsRecordLock } from '../dns-transaction.js'
import { beginDnsOperation, runDnsOperation } from '../dns-idempotency.js'
import { prepareDnsCreate, prepareDnsMutation } from '../dns-operation-snapshot.js'
import { ApiError } from '../errors.js'
import { createApprovedRootGrantOrder, portalAlipayAvailable, revokeRootGrantService, type PortalOrderRouteOptions } from '../order-integrity.js'
import type { DnsProviderResolver, RemoteZone } from '../provider.js'
import { parseRecordPayload } from './dns.js'
import { requestedPage, routePageResult } from './pagination.js'

type PortalRequest = Request & { customerId?: number; userId?: number }
interface GrantRow extends RowDataPacket { id: number; domain_id: number; source_id: number; remote_id: string; domain_name: string }
interface GrantRecordRow extends RowDataPacket { id: number; public_id: string; source_id: number; remote_id: string; remote_domain_id: string; domain_name: string; type: string; host: string; value: string; ttl: number; priority: number | null; updated_at: Date | string }
function owner(request: PortalRequest): number { if (!request.customerId) throw new ApiError(401, 'UNAUTHORIZED', '请先登录'); return request.customerId }
function routeParam(value: string | string[]): string { const result = Array.isArray(value) ? value[0] : value; if (!result) throw new ApiError(400, 'INVALID_ROUTE_PARAMETER', '路由参数无效'); return result }

export function portalGrantRoutes(db: Pool | null, providers: DnsProviderResolver, routeOptions: PortalOrderRouteOptions = { alipayAvailable: false }) {
  const router = createRouter(); const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }
  router.get('/', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const ownerId = owner(request); const paging = requestedPage(request.query); const [[rows], [counts]] = await Promise.all([database.query<RowDataPacket[]>('SELECT g.public_id AS id, d.public_id AS domainId, d.name AS domainName, g.status, g.use_case AS useCase, g.contact, g.cycle, g.payment_method AS paymentMethod, g.reviewed_at AS reviewedAt, g.created_at AS createdAt FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id WHERE g.customer_id=? ORDER BY g.created_at DESC' + (paging ? ' LIMIT ? OFFSET ?' : ''), paging ? [ownerId, paging.pageSize, paging.offset] : [ownerId]), paging ? database.query<(RowDataPacket & { total: number })[]>('SELECT COUNT(*) AS total FROM root_domain_grants WHERE customer_id=?', [ownerId]) : Promise.resolve<[Array<RowDataPacket & { total: number }>, never]>([[], undefined as never])]); response.json(paging ? routePageResult(rows, paging, Number(counts[0]?.total ?? 0)) : rows) } catch (error) { next(error) } })
  router.post('/', async (request: PortalRequest, response, next) => {
    const database = requireDb(); const connection = await database.getConnection()
    try {
      const useCase = String(request.body?.useCase ?? '').trim(); const contact = String(request.body?.contact ?? '').trim(); const cycle = String(request.body?.cycle ?? 'yearly'); const paymentMethod = String(request.body?.paymentMethod ?? 'offline')
      if (!useCase || !contact || useCase.length > 1000 || contact.length > 255 || !['monthly', 'yearly'].includes(cycle) || !['alipay', 'offline'].includes(paymentMethod)) throw new ApiError(400, 'INVALID_GRANT_REQUEST', '请填写用途、联系人、订阅周期和付款方式')
      if (paymentMethod === 'alipay' && !await portalAlipayAvailable(routeOptions)) throw new ApiError(409, 'ALIPAY_NOT_CONFIGURED', '支付宝接口尚未配置，请选择线下付款')
      await connection.beginTransaction()
      const planId = String(request.body?.planId ?? '').trim()
      const [plans] = planId
        ? await connection.query<(RowDataPacket & { id: number })[]>("SELECT id FROM plans WHERE public_id=? AND kind='root' AND status='active' LIMIT 1 FOR UPDATE", [planId])
        : await connection.query<(RowDataPacket & { id: number })[]>("SELECT id FROM plans WHERE kind='root' AND status='active' ORDER BY sort_order, id LIMIT 1 FOR UPDATE")
      if (!plans[0]) throw new ApiError(404, 'PLAN_NOT_FOUND', '套餐不存在或已停用')
      const [domains] = await connection.query<(RowDataPacket & { id: number; name: string; status: string })[]>("SELECT d.id, d.name, d.status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.public_id=? AND d.removed_at IS NULL AND d.portal_visible=TRUE AND d.status='available' AND ds.provider='aliyun' AND ds.status='connected' LIMIT 1 FOR UPDATE", [request.body?.domainId]); const domain = domains[0]
      if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '主域名不存在')
      const [existingRows] = await connection.query<(RowDataPacket & { id: number; customer_id: number; status: string })[]>('SELECT id, customer_id, status FROM root_domain_grants WHERE domain_id=? LIMIT 1 FOR UPDATE', [domain.id]); const existing = existingRows[0]
      if (existing && ['requested', 'approved', 'active', 'suspended'].includes(existing.status)) throw new ApiError(409, existing.customer_id === owner(request) ? 'GRANT_ALREADY_REQUESTED' : 'ROOT_DOMAIN_OCCUPIED', existing.customer_id === owner(request) ? '已提交过该主域名申请' : '该主域名已有独占申请或授权')
      const [namespaces] = await connection.query<RowDataPacket[]>("SELECT id FROM domain_namespaces WHERE domain_id=? AND status IN ('reserved','active','suspended') LIMIT 1 FOR UPDATE", [domain.id])
      if (domain.status !== 'available' || namespaces[0]) throw new ApiError(409, 'ROOT_DOMAIN_HAS_NAMESPACES', '该主域名已有客户命名空间，不能授予整域权限')
      const publicId = `grant-${randomUUID()}`
      if (existing) await connection.query("UPDATE root_domain_grants SET public_id=?, customer_id=?, plan_id=?, order_id=NULL, status='requested', use_case=?, contact=?, cycle=?, payment_method=?, reviewed_by=NULL, reviewed_at=NULL WHERE id=?", [publicId, owner(request), plans[0].id, useCase, contact, cycle, paymentMethod, existing.id])
      else await connection.query("INSERT INTO root_domain_grants (public_id, domain_id, customer_id, plan_id, status, use_case, contact, cycle, payment_method) VALUES (?, ?, ?, ?, 'requested', ?, ?, ?, ?)", [publicId, domain.id, owner(request), plans[0].id, useCase, contact, cycle, paymentMethod])
      await connection.query('INSERT INTO activities (type, title, detail) VALUES (\'order\', \'主域名授权申请\', ?)', [`${domain.name} · ${contact}`]); await connection.commit()
      response.status(201).json({ grant: { id: publicId, domainName: domain.name, status: 'requested', useCase, contact, cycle, paymentMethod } })
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  router.get('/resources', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const ownerId = owner(request); const paging = requestedPage(request.query); const [[rows], [counts]] = await Promise.all([database.query<RowDataPacket[]>('SELECT g.public_id AS id, d.public_id AS domainId, d.name AS domainName, g.status FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id WHERE g.customer_id=? AND g.status=\'active\' ORDER BY d.name LIMIT ? OFFSET ?', [ownerId, paging.pageSize, paging.offset]), database.query<(RowDataPacket & { total: number })[]>("SELECT COUNT(*) AS total FROM root_domain_grants WHERE customer_id=? AND status='active'", [ownerId])]); response.json(routePageResult(rows, paging, Number(counts[0]?.total ?? 0))) } catch (error) { next(error) } })
  router.patch('/:grantId/renewal', async (request: PortalRequest, response, next) => { try { const enabled = request.body?.enabled; if (typeof enabled !== 'boolean') throw new ApiError(400, 'INVALID_INPUT', '自动续费状态无效'); const database = requireDb(); const [rows] = await database.query<(RowDataPacket & { id: number })[]>("SELECT s.id FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id JOIN subscriptions s ON s.id=d.subscription_id AND s.domain_id=g.domain_id AND s.customer_id=g.customer_id AND s.plan_kind='root' WHERE g.public_id=? AND g.customer_id=? AND g.status IN ('active','suspended') LIMIT 1", [routeParam(request.params.grantId), owner(request)]); if (!rows[0]) throw new ApiError(404, 'GRANT_NOT_FOUND', '主域名授权不存在或无权访问'); await database.query<ResultSetHeader>('UPDATE subscriptions SET auto_renew=? WHERE id=?', [enabled, rows[0].id]); response.json({ autoRenew: enabled }) } catch (error) { next(error) } })
  router.get('/:grantId/records', async (request: PortalRequest, response, next) => { try { const database = requireDb(); const grant = await activeGrant(database, routeParam(request.params.grantId), owner(request)); const paging = requestedPage(request.query); const visible = " AND NOT EXISTS (SELECT 1 FROM domain_namespaces n WHERE n.domain_id=r.domain_id AND n.status IN ('reserved','active','suspended') AND (LOWER(r.host)=n.normalized_prefix OR LOWER(r.host) LIKE CONCAT('%.', n.normalized_prefix)))"; const [[rows], [counts]] = await Promise.all([database.query<RowDataPacket[]>('SELECT r.public_id AS id, r.type, r.host, r.value, r.ttl, r.priority, r.enabled, r.updated_at AS updatedAt FROM dns_records r WHERE r.domain_id=? AND r.namespace_id IS NULL' + visible + ' ORDER BY r.updated_at DESC' + (paging ? ' LIMIT ? OFFSET ?' : ''), paging ? [grant.domain_id, paging.pageSize, paging.offset] : [grant.domain_id]), paging ? database.query<(RowDataPacket & { total: number })[]>('SELECT COUNT(*) AS total FROM dns_records r WHERE r.domain_id=? AND r.namespace_id IS NULL' + visible, [grant.domain_id]) : Promise.resolve<[Array<RowDataPacket & { total: number }>, never]>([[], undefined as never])]); response.json({ domain: { name: grant.domain_name }, records: paging ? routePageResult(rows, paging, Number(counts[0]?.total ?? 0)) : rows }) } catch (error) { next(error) } })
  router.post('/:grantId/records', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const grantId = routeParam(request.params.grantId); const initial = await activeGrant(database, grantId, owner(request)); const input = parseRecordPayload(request.body ?? {}); const publicId = `record-${randomUUID()}`
      const started = await beginDnsOperation(database, { key: request.get('Idempotency-Key'), actorScope: `user:${request.userId ?? 0}`, domainId: initial.domain_id, operationScope: 'root_grant', resourceId: initial.id, responseMode: 'portal', action: 'create', recordPublicId: publicId, payload: input })
      const result = await runDnsOperation(started, 201, async operation => providers.withDomainProvider(initial.domain_id, provider => withDnsRecordLock(database, dnsQuotaLockId('root', initial.id), async connection => { const grant = await activeGrant(connection, grantId, owner(request)); await assertRootHostAvailable(connection, grant.domain_id, input.host); await assertDnsRecordCapacity(connection, 'root', grant.domain_id, input.host); const remote = zone(grant); await prepareDnsCreate(operation, provider, input, { sourceId: grant.source_id, zone: remote }); return compensateCreate({ provider, zone: remote, input, beforeRemote: () => operation.dispatching(), remoteApplied: applied => operation.remoteApplied(applied.remoteId), compensated: () => operation.compensated(), persist: applied => dnsTransactionOnConnection(connection, async local => { await lockDomainRecordCount(local, grant.domain_id); await assertRootHostAvailable(local, grant.domain_id, input.host); await local.query("INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, priority, enabled, source, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'platform', ?)", [operation.recordPublicId, grant.domain_id, applied.remoteId, input.type, input.host, input.value, input.ttl, input.priority ?? null, request.userId]); await syncDomainRecordCount(local, grant.domain_id); const body = { record: { id: operation.recordPublicId, ...input } }; await operation.complete(local, 201, body); return body }), markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [grant.domain_id]) } }) })), database)
      response.status(result.httpStatus).json(result.responseBody)
    } catch (error) { next(error) }
  })
  router.patch('/:grantId/records/:recordId', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const input = parseRecordPayload(request.body ?? {}); const recordId = routeParam(request.params.recordId); const grantId = routeParam(request.params.grantId); const initial = await activeGrant(database, grantId, owner(request))
      const started = await beginDnsOperation(database, { key: request.get('Idempotency-Key'), actorScope: `user:${request.userId ?? 0}`, domainId: initial.domain_id, operationScope: 'root_grant', resourceId: initial.id, responseMode: 'portal', action: 'update', recordPublicId: recordId, payload: input })
      const result = await runDnsOperation(started, 200, async operation => providers.withDomainProvider(initial.domain_id, provider => withDnsRecordLock(database, recordId, async connection => {
        const grant = await activeGrant(connection, grantId, owner(request)); const record = await grantRecord(connection, grant.domain_id, recordId); await assertRootHostAvailable(connection, grant.domain_id, record.host); await assertRootHostAvailable(connection, grant.domain_id, input.host); await assertDnsHostDepth(connection, 'root', grant.domain_id, input.host)
        const previous = grantRecordPayload(record); const remote = zone(grant); await prepareDnsMutation(operation, provider, { sourceId: grant.source_id, zone: remote, remoteId: record.remote_id, previous, localRecordUpdatedAt: record.updated_at })
        return compensateUpdate({ provider, zone: remote, remoteId: record.remote_id, input, previous, beforeRemote: () => operation.dispatching(), remoteApplied: applied => operation.remoteApplied(applied.remoteId), compensated: () => operation.compensated(), persist: () => dnsTransactionOnConnection(connection, async local => { await lockDomainRecordCount(local, grant.domain_id); await assertRootHostAvailable(local, grant.domain_id, input.host); const [updated] = await local.query<ResultSetHeader>("UPDATE dns_records SET type=?, host=?, value=?, ttl=?, priority=?, source='platform', created_by_user_id=? WHERE id=?", [input.type, input.host, input.value, input.ttl, input.priority ?? null, request.userId, record.id]); if (updated.affectedRows !== 1) throw new ApiError(409, 'RECORD_CHANGED', '解析记录已发生变化，请重试'); const body = { record: { id: record.public_id, ...input } }; await operation.complete(local, 200, body); return body }), markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [grant.domain_id]) } })
      })), database)
      response.status(result.httpStatus).json(result.responseBody)
    } catch (error) { next(error) }
  })
  router.delete('/:grantId/records/:recordId', async (request: PortalRequest, response, next) => {
    try {
      const database = requireDb(); const recordId = routeParam(request.params.recordId); const grantId = routeParam(request.params.grantId); const initial = await activeGrant(database, grantId, owner(request))
      const started = await beginDnsOperation(database, { key: request.get('Idempotency-Key'), actorScope: `user:${request.userId ?? 0}`, domainId: initial.domain_id, operationScope: 'root_grant', resourceId: initial.id, responseMode: 'portal', action: 'delete', recordPublicId: recordId })
      const result = await runDnsOperation(started, 204, async operation => providers.withDomainProvider(initial.domain_id, provider => withDnsRecordLock(database, recordId, async connection => {
        const grant = await activeGrant(connection, grantId, owner(request)); const record = await grantRecord(connection, grant.domain_id, recordId); await assertRootHostAvailable(connection, grant.domain_id, record.host)
        const previous = grantRecordPayload(record); const remote = zone(grant); await prepareDnsMutation(operation, provider, { sourceId: grant.source_id, zone: remote, remoteId: record.remote_id, previous, localRecordUpdatedAt: record.updated_at })
        return compensateDelete({ provider, zone: remote, remoteId: record.remote_id, previous, beforeRemote: () => operation.dispatching(), remoteApplied: applied => operation.remoteApplied(applied.remoteId), compensated: () => operation.compensated(), remove: () => dnsTransactionOnConnection(connection, async local => { await lockDomainRecordCount(local, grant.domain_id); const [removed] = await local.query<ResultSetHeader>('DELETE FROM dns_records WHERE id=?', [record.id]); if (removed.affectedRows !== 1) throw new ApiError(409, 'RECORD_CHANGED', '解析记录已发生变化，请重试'); await syncDomainRecordCount(local, grant.domain_id); await operation.complete(local, 204) }), restoreRemoteId: async remoteId => { await database.query('UPDATE dns_records SET remote_id=? WHERE id=?', [remoteId, record.id]) }, markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [grant.domain_id]) } })
      })), database)
      response.status(result.httpStatus).end()
    } catch (error) { next(error) }
  })
  return router
}

async function activeGrant(db: Pool | PoolConnection, publicId: string, customerId: number): Promise<GrantRow> { const [rows] = await db.query<(GrantRow & { subscription_active: number })[]>("SELECT g.id, g.domain_id, d.source_id, d.remote_id, d.name AS domain_name, CASE WHEN s.id IS NOT NULL AND s.status IN ('active','expiring') AND s.expires_at>=UTC_DATE() THEN 1 ELSE 0 END AS subscription_active FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id LEFT JOIN subscriptions s ON s.id=d.subscription_id AND s.domain_id=g.domain_id AND s.customer_id=g.customer_id AND s.plan_kind='root' WHERE g.public_id=? AND g.customer_id=? AND g.status='active' LIMIT 1", [publicId, customerId]); if (!rows[0]) throw new ApiError(404, 'GRANT_NOT_FOUND', '有效主域名授权不存在或无权访问'); if (!Number(rows[0].subscription_active)) throw new ApiError(409, 'SUBSCRIPTION_INACTIVE', '订阅已到期或不可用，请先完成续费'); return rows[0] }
async function assertRootHostAvailable(db: Pool | PoolConnection, domainId: number, host: string): Promise<void> { const normalized = host.trim().replace(/\.$/, '').toLowerCase(); if (normalized === '@') return; const [rows] = await db.query<RowDataPacket[]>("SELECT id FROM domain_namespaces WHERE domain_id=? AND status IN ('reserved','active','suspended') AND (?=normalized_prefix OR ? LIKE CONCAT('%.', normalized_prefix)) LIMIT 1", [domainId, normalized, normalized]); if (rows[0]) throw new ApiError(409, 'NAMESPACE_PROTECTED', '该主机记录属于已分配的二级域名，整域账号不能修改') }
async function grantRecord(db: Pool | PoolConnection, domainId: number, publicId: string): Promise<GrantRecordRow> { const [rows] = await db.query<GrantRecordRow[]>("SELECT r.id, r.public_id, r.remote_id, r.type, r.host, r.value, r.ttl, r.priority, DATE_FORMAT(r.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at, d.source_id, d.remote_id AS remote_domain_id, d.name AS domain_name FROM dns_records r JOIN domains d ON d.id=r.domain_id WHERE r.public_id=? AND r.domain_id=? AND r.namespace_id IS NULL LIMIT 1", [publicId, domainId]); if (!rows[0]) throw new ApiError(404, 'RECORD_NOT_FOUND', '解析记录不存在'); return rows[0] }
function zone(grant: GrantRow): RemoteZone { return { remoteId: grant.remote_id, name: grant.domain_name } }
function grantRecordPayload(record: GrantRecordRow) { return { type: record.type, host: record.host, value: record.value, ttl: Number(record.ttl), priority: record.priority === null ? undefined : Number(record.priority) } }

export function adminGrantRoutes(db: Pool | null) {
  const router = createRouter(); const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }
  router.get('/root-grants', async (request, response, next) => { try { const database = requireDb(); const paging = requestedPage(request.query); const query = String(request.query.query ?? '').trim().slice(0, 100); const like = `%${query}%`; const [[rows], [counts]] = await Promise.all([database.query<RowDataPacket[]>("SELECT g.public_id AS id, d.name AS domainName, c.public_id AS customerId, c.name AS customerName, g.status, g.use_case AS useCase, g.contact, g.cycle, g.payment_method AS paymentMethod, g.created_at AS createdAt, g.reviewed_at AS reviewedAt FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id JOIN customers c ON c.id=g.customer_id WHERE (?='' OR d.name LIKE ? OR c.name LIKE ? OR g.contact LIKE ?) ORDER BY g.created_at DESC LIMIT ? OFFSET ?", [query, like, like, like, paging.pageSize, paging.offset]), database.query<(RowDataPacket & { total: number })[]>("SELECT COUNT(*) AS total FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id JOIN customers c ON c.id=g.customer_id WHERE (?='' OR d.name LIKE ? OR c.name LIKE ? OR g.contact LIKE ?)", [query, like, like, like])]); response.json(routePageResult(rows, paging, Number(counts[0]?.total ?? 0))) } catch (error) { next(error) } })
  router.patch('/root-grants/:grantId', async (request: Request & { adminId?: number }, response, next) => {
    const database = requireDb(); const action = String(request.body?.action ?? ''); const allowed: Record<string, string[]> = { approve: ['requested'], reject: ['requested'], suspend: ['active'], resume: ['suspended'], revoke: ['approved', 'active', 'suspended'] }; if (!allowed[action]) return next(new ApiError(400, 'INVALID_GRANT_ACTION', '授权操作无效'))
    const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<(RowDataPacket & { id: number; status: string; customer_id: number; domain_name: string })[]>('SELECT g.id, g.status, g.customer_id, d.name AS domain_name FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id WHERE g.public_id=? LIMIT 1', [request.params.grantId])
      const grant = rows[0]
      if (!grant) throw new ApiError(404, 'GRANT_NOT_FOUND', '授权申请不存在')
      if (!allowed[action].includes(grant.status)) throw new ApiError(409, 'GRANT_NOT_REVIEWABLE', '当前授权状态不可执行此操作')

      const status = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : action === 'suspend' ? 'suspended' : action === 'resume' ? 'active' : 'revoked'
      let orderNotice: Record<string, unknown> | null = null
      if (action === 'approve') {
        const order = await createApprovedRootGrantOrder(connection, { grantId: grant.id, adminId: request.adminId ?? null })
        orderNotice = { orderNumber: order.number, serviceName: order.serviceName, amount: order.amount }
      } else if (action === 'revoke') {
        await revokeRootGrantService(connection, grant.id, request.adminId ?? null, 'admin_revoke')
      } else if (action === 'resume') {
        const [subscriptions] = await connection.query<(RowDataPacket & { id: number; status: string })[]>("SELECT s.id, s.status FROM subscriptions s JOIN domains d ON d.subscription_id=s.id JOIN root_domain_grants g ON g.domain_id=d.id WHERE g.id=? AND g.customer_id=? AND s.customer_id=g.customer_id AND s.plan_kind='root' AND s.expires_at>=UTC_DATE() LIMIT 1 FOR UPDATE", [grant.id, grant.customer_id])
        const subscription = subscriptions[0]
        if (!subscription || !['active', 'expiring'].includes(subscription.status)) throw new ApiError(409, 'SUBSCRIPTION_INACTIVE', '订阅已到期，不能恢复授权，请先续费')
        const [updated] = await connection.query<ResultSetHeader>('UPDATE root_domain_grants SET status=\'active\', reviewed_by=?, reviewed_at=UTC_TIMESTAMP(6) WHERE id=? AND status=\'suspended\'', [request.adminId ?? null, grant.id])
        if (updated.affectedRows !== 1) throw new ApiError(409, 'GRANT_NOT_REVIEWABLE', '当前授权状态不可执行此操作')
      } else {
        const [updated] = await connection.query<ResultSetHeader>('UPDATE root_domain_grants SET status=?, reviewed_by=?, reviewed_at=UTC_TIMESTAMP(6) WHERE id=? AND status=?', [status, request.adminId ?? null, grant.id, grant.status])
        if (updated.affectedRows !== 1) throw new ApiError(409, 'GRANT_NOT_REVIEWABLE', '当前授权状态不可执行此操作')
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
