import { randomUUID } from 'node:crypto'
import { Router as createRouter } from 'express'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { ApiError } from '../errors.js'
import { assertOrderActivation, createAdminOrder, lockOrderByPublicId, releaseUnpaidOrder } from '../order-integrity.js'
import { loadCustomersPage, loadDashboardSnapshot, loadDomainsPage, loadOrdersPage, loadPlans, loadPlatformBootstrap, loadPlatformState } from '../platform-data.js'
import { activatePaidOrder } from '../payment/orders.js'
import { loadSiteSettings, parseSiteSettings, saveSiteSettings } from '../site-settings.js'
import { maskEmail, maskPhone, maskProof, requireAdminRoles, type AdminRequest } from '../admin-access.js'

function nonNegativeNumber(value: unknown): number | null {
  if ((typeof value !== 'number' && typeof value !== 'string') || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 99_999_999.99 && Number(parsed.toFixed(2)) === parsed ? parsed : null
}

function planInput(body: Record<string, unknown>) {
  const kind = String(body.kind ?? '')
  const name = String(body.name ?? '').trim()
  const description = String(body.description ?? '').trim()
  const monthlyPrice = nonNegativeNumber(body.monthlyPrice)
  const yearlyPrice = nonNegativeNumber(body.yearlyPrice)
  const recordLimit = body.recordLimit === null ? null : Number(body.recordLimit)
  const maxHostDepth = body.maxHostDepth === null ? null : Number(body.maxHostDepth)
  const status = String(body.status ?? 'active')
  const sortOrder = Number(body.sortOrder ?? 100)
  if (!['root', 'subdomain'].includes(kind) || !name || name.length > 120 || description.length > 255 || monthlyPrice === null || yearlyPrice === null || (recordLimit !== null && (!Number.isSafeInteger(recordLimit) || recordLimit < 1 || recordLimit > 1_000_000)) || (maxHostDepth !== null && (!Number.isSafeInteger(maxHostDepth) || maxHostDepth < 0 || maxHostDepth > 20)) || !['active', 'disabled'].includes(status) || !Number.isSafeInteger(sortOrder) || sortOrder < 0 || sortOrder > 10_000) throw new ApiError(400, 'INVALID_PLAN', '请填写有效的套餐名称、价格、解析额度和层级')
  return { kind, name, description, monthlyPrice, yearlyPrice, recordLimit, maxHostDepth, status, sortOrder }
}

async function compactOrderMutation(db: Pool, order: Record<string, unknown>) {
  try { return { order, ...await loadDashboardSnapshot(db) } }
  catch { return { order } }
}

export function platformRoutes(db: Pool | null) {
  const router = createRouter()
  const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }

  router.get('/bootstrap', async (request, response, next) => { try { const database = requireDb(); response.json(request.query.compact === '1' ? await loadPlatformBootstrap(database) : await loadPlatformState(database)) } catch (error) { next(error) } })
  router.get('/dashboard', async (_request, response, next) => { try { response.json((await loadDashboardSnapshot(requireDb())).dashboard) } catch (error) { next(error) } })
  const positiveInteger = (value: unknown, fallback: number) => { const parsed = Number(value); return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback }
  const page = (request: { query: Record<string, unknown> }) => ({ page: Math.min(10_000, positiveInteger(request.query.page, 1)), pageSize: Math.min(100, Math.max(10, positiveInteger(request.query.pageSize, 25))), query: String(request.query.query ?? '').trim().slice(0, 120) })
  router.get('/customers', async (request, response, next) => { try { response.json(await loadCustomersPage(requireDb(), page(request))) } catch (error) { next(error) } })
  router.post('/customers/:id/reveal', requireAdminRoles('super_admin', 'finance', 'support'), async (request: AdminRequest, response, next) => {
    try {
      if (request.body?.confirm !== true) throw new ApiError(400, 'SENSITIVE_CONFIRMATION_REQUIRED', '查看敏感信息前必须进行二次确认')
      const database = requireDb()
      const [rows] = await database.query<(RowDataPacket & { email: string; phone: string })[]>('SELECT email, phone FROM customers WHERE public_id=? LIMIT 1', [request.params.id])
      if (!rows[0]) throw new ApiError(404, 'CUSTOMER_NOT_FOUND', '客户不存在')
      await database.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'customer.sensitive.revealed', 'customer', ?, ?)", [request.adminId ?? null, request.params.id, JSON.stringify({ requestId: request.requestId, fields: ['email', 'phone'] })])
      response.set('cache-control', 'no-store').json(rows[0])
    } catch (error) { next(error) }
  })
  router.patch('/customers/:id/status', async (request, response, next) => {
    const status = String(request.body?.status ?? '')
    if (!['active', 'paused'].includes(status)) return next(new ApiError(400, 'INVALID_CUSTOMER_STATUS', '客户状态无效'))
    const database = requireDb(); const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const [customers] = await connection.query<(RowDataPacket & { id: number; status: string; admin_linked: number })[]>('SELECT c.id, c.status, EXISTS(SELECT 1 FROM users u WHERE u.customer_id=c.id AND u.admin_id IS NOT NULL) AS admin_linked FROM customers c WHERE c.public_id=? LIMIT 1 FOR UPDATE', [request.params.id])
      const customer = customers[0]
      if (!customer) throw new ApiError(404, 'CUSTOMER_NOT_FOUND', '客户不存在')
      if (Number(customer.admin_linked) === 1) throw new ApiError(409, 'ADMIN_CUSTOMER_PROTECTED', '管理员的客户门户身份不能停用')
      await connection.query('UPDATE customers SET status=? WHERE id=?', [status, customer.id])
      if (status === 'paused') await connection.query('UPDATE user_sessions s JOIN users u ON u.id=s.user_id SET s.revoked_at=UTC_TIMESTAMP(6) WHERE u.customer_id=? AND s.revoked_at IS NULL', [customer.id])
      await connection.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'customer.status.updated', 'customer', ?, ?)", [(request as typeof request & { adminId?: number }).adminId ?? null, request.params.id, JSON.stringify({ previousStatus: customer.status, status })])
      await connection.commit()
      response.json({ customer: { id: request.params.id, status } })
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  router.delete('/customers/:id', async (request, response, next) => {
    const database = requireDb(); const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const [customers] = await connection.query<(RowDataPacket & { id: number; relationship_count: number; admin_linked: number })[]>(`SELECT c.id,
        (SELECT COUNT(*) FROM orders WHERE customer_id=c.id) +
        (SELECT COUNT(*) FROM subscriptions WHERE customer_id=c.id) +
        (SELECT COUNT(*) FROM domain_namespaces WHERE customer_id=c.id) +
        (SELECT COUNT(*) FROM root_domain_grants WHERE customer_id=c.id) +
        (SELECT COUNT(*) FROM dns_change_requests WHERE customer_id=c.id) +
        (SELECT COUNT(*) FROM domains WHERE customer_id=c.id) AS relationship_count,
        EXISTS(SELECT 1 FROM users u WHERE u.customer_id=c.id AND u.admin_id IS NOT NULL) AS admin_linked
        FROM customers c WHERE c.public_id=? LIMIT 1 FOR UPDATE`, [request.params.id])
      const customer = customers[0]
      if (!customer) throw new ApiError(404, 'CUSTOMER_NOT_FOUND', '客户不存在')
      if (Number(customer.admin_linked) === 1) throw new ApiError(409, 'ADMIN_CUSTOMER_PROTECTED', '管理员的客户门户身份不能删除')
      if (Number(customer.relationship_count) > 0) throw new ApiError(409, 'CUSTOMER_IN_USE', '客户已有订单、订阅或解析资源，请停用账号而不是删除')
      await connection.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'customer.deleted', 'customer', ?, JSON_OBJECT())", [(request as typeof request & { adminId?: number }).adminId ?? null, request.params.id])
      const [removed] = await connection.query<ResultSetHeader>('DELETE FROM customers WHERE id=?', [customer.id])
      if (removed.affectedRows !== 1) throw new ApiError(409, 'CUSTOMER_DELETE_CONFLICT', '客户状态已变化，请重试')
      await connection.commit()
      response.status(204).end()
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  router.get('/audit-logs', async (request, response, next) => {
    try {
      const database = requireDb(); const paging = page(request); const offset = (paging.page - 1) * paging.pageSize
      const actorType = ['user', 'admin', 'system', 'all'].includes(String(request.query.actorType)) ? String(request.query.actorType) : 'user'
      const search = `%${paging.query}%`; const actorFilter = actorType === 'all' ? '' : ' AND l.actor_type=?'
      const filters = actorType === 'all' ? [search] : [search, actorType]
      const from = ` FROM audit_logs l
        LEFT JOIN users u ON l.actor_type='user' AND u.id=l.actor_id
        LEFT JOIN customers c ON c.id=u.customer_id
        LEFT JOIN admins a ON l.actor_type='admin' AND a.id=l.actor_id
        WHERE CONCAT_WS(' ', l.action, l.resource_type, l.resource_id, u.email, c.name, c.company, a.email) LIKE ?${actorFilter}`
      const [[rows], [counts]] = await Promise.all([
        database.query<RowDataPacket[]>(`SELECT l.id, l.actor_type AS actorType, l.action, l.resource_type AS resourceType, l.resource_id AS resourceId, l.detail, l.created_at AS createdAt, COALESCE(u.email, a.email, '系统') AS actorLabel, c.public_id AS customerId, c.name AS customerName${from} ORDER BY l.created_at DESC, l.id DESC LIMIT ? OFFSET ?`, [...filters, paging.pageSize, offset]),
        database.query<(RowDataPacket & { total: number })[]>(`SELECT COUNT(*) AS total${from}`, filters),
      ])
      response.json({ items: rows, page: paging.page, pageSize: paging.pageSize, total: Number(counts[0]?.total ?? 0), totalPages: Math.max(1, Math.ceil(Number(counts[0]?.total ?? 0) / paging.pageSize)) })
    } catch (error) { next(error) }
  })
  router.get('/domains', async (request, response, next) => { try { const status = ['available', 'assigned', 'error'].includes(String(request.query.status)) ? String(request.query.status) : 'all'; response.json(await loadDomainsPage(requireDb(), { ...page(request), status })) } catch (error) { next(error) } })
  router.get('/domain-sources', async (_request, response, next) => { try { const [rows] = await requireDb().query('SELECT public_id AS id, provider, name, status, last_sync_at AS lastSyncAt, last_error AS lastError FROM domain_sources ORDER BY id'); response.json(rows) } catch (error) { next(error) } })
  router.get('/order-options', requireAdminRoles('super_admin', 'finance'), async (request, response, next) => {
    try {
      const database = requireDb()
      const query = String(request.query.query ?? '').trim().slice(0, 120)
      const search = `${query}%`
      const limit = Math.min(50, Math.max(1, positiveInteger(request.query.limit, 25)))
      const kind = ['customers', 'domains'].includes(String(request.query.kind)) ? String(request.query.kind) : 'all'
      const customerFilter = query ? ' AND (name LIKE ? OR company LIKE ? OR email LIKE ? OR phone LIKE ?)' : ''
      const domainFilter = query ? ' AND d.name LIKE ?' : ''
      const [[customers], [domains]] = await Promise.all([
        kind === 'domains' ? Promise.resolve<[RowDataPacket[], never]>([[], undefined as never]) : database.query<RowDataPacket[]>("SELECT public_id AS id, name, company, email, phone, status, DATE_FORMAT(created_at, '%Y-%m-%d') AS createdAt FROM customers WHERE status='active'" + customerFilter + ' ORDER BY company, name LIMIT ?', [...(query ? [search, search, search, search] : []), limit]),
        kind === 'customers' ? Promise.resolve<[RowDataPacket[], never]>([[], undefined as never]) : database.query<RowDataPacket[]>("SELECT d.public_id AS id, d.remote_id AS remoteId, d.name, d.status, d.record_count AS recordCount, DATE_FORMAT(d.synced_at, '%Y-%m-%d %H:%i') AS syncedAt, ds.public_id AS sourceId, ds.name AS sourceName, ds.provider AS sourceProvider, ds.status AS sourceStatus FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.removed_at IS NULL AND d.status IN ('available','assigned') AND ds.provider='aliyun' AND ds.status='connected'" + domainFilter + ' ORDER BY d.name LIMIT ?', [...(query ? [search] : []), limit]),
      ])
      response.json({ customers: customers.map(row => ({ ...row, email: maskEmail(row.email), phone: maskPhone(row.phone) })), domains: domains.map(row => ({ ...row, recordCount: Number(row.recordCount) })) })
    } catch (error) { next(error) }
  })
  router.get('/plans', async (_request, response, next) => { try { response.json(await loadPlans(requireDb())) } catch (error) { next(error) } })
  router.post('/plans', async (request, response, next) => { try { const database = requireDb(); const input = planInput(request.body ?? {}); const publicId = `plan-${randomUUID()}`; await database.query('INSERT INTO plans (public_id, kind, name, description, monthly_price, yearly_price, record_limit, max_host_depth, status, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [publicId, input.kind, input.name, input.description, input.monthlyPrice, input.yearlyPrice, input.recordLimit, input.maxHostDepth, input.status, input.sortOrder]); response.status(201).json({ plans: await loadPlans(database) }) } catch (error) { next(error) } })
  router.patch('/plans/:id', async (request, response, next) => { try { const database = requireDb(); const input = planInput(request.body ?? {}); const [updated] = await database.query<ResultSetHeader>('UPDATE plans SET name=?, description=?, monthly_price=?, yearly_price=?, record_limit=?, max_host_depth=?, status=?, sort_order=? WHERE public_id=? AND kind=?', [input.name, input.description, input.monthlyPrice, input.yearlyPrice, input.recordLimit, input.maxHostDepth, input.status, input.sortOrder, request.params.id, input.kind]); if (updated.affectedRows !== 1) throw new ApiError(409, 'PLAN_KIND_IMMUTABLE', '套餐不存在或适用范围不可修改'); response.json({ plans: await loadPlans(database) }) } catch (error) { next(error) } })
  router.delete('/plans/:id', async (request, response, next) => {
    const database = requireDb()
    const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<(RowDataPacket & { id: number; usage_count: number })[]>("SELECT p.id, (SELECT COUNT(*) FROM orders o WHERE o.plan_id=p.id) + (SELECT COUNT(*) FROM subscriptions s WHERE s.plan_id=p.id) + (SELECT COUNT(*) FROM root_domain_grants g WHERE g.plan_id=p.id) AS usage_count FROM plans p WHERE p.public_id=? LIMIT 1 FOR UPDATE", [request.params.id])
      const plan = rows[0]
      if (!plan) throw new ApiError(404, 'PLAN_NOT_FOUND', '套餐不存在')
      if (Number(plan.usage_count) > 0) throw new ApiError(409, 'PLAN_IN_USE', '套餐已被订单、订阅或整域授权使用，请改为停用')
      const [removed] = await connection.query<ResultSetHeader>('DELETE FROM plans WHERE id=?', [plan.id])
      if (removed.affectedRows !== 1) throw new ApiError(409, 'PLAN_DELETE_CONFLICT', '套餐状态已变化，请重试')
      const plans = await loadPlans(connection)
      await connection.commit()
      response.json({ plans })
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  router.put('/site-settings', async (request, response, next) => {
    const settings = parseSiteSettings(request.body ?? {})
    const connection = await requireDb().getConnection()
    try {
      await connection.beginTransaction()
      await connection.query('SELECT id FROM site_settings WHERE id=1 FOR UPDATE')
      await saveSiteSettings(connection, settings, (request as typeof request & { adminId?: number }).adminId ?? null)
      const saved = await loadSiteSettings(connection)
      await connection.commit()
      response.json(saved)
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })

  router.get('/orders', async (request, response, next) => { try { const status = ['pending', 'review', 'active', 'cancelled'].includes(String(request.query.status)) ? String(request.query.status) : 'all'; response.json(await loadOrdersPage(requireDb(), { ...page(request), status })) } catch (error) { next(error) } })
  router.get('/orders/:id', async (request, response, next) => {
    try {
      const database = requireDb()
      const [orders] = await database.query<(RowDataPacket & { internal_id: number; number: string; email: string; phone: string; payment_proof: string | null })[]>(`SELECT o.id AS internal_id, o.public_id AS id, o.number, o.service_name AS serviceName, o.plan_kind AS plan, o.cycle, o.amount, o.source, o.status, o.payment_method AS paymentMethod, o.payment_status AS paymentStatus, o.reservation_expires_at AS reservationExpiresAt, o.created_at AS createdAt, o.updated_at AS updatedAt, o.payment_proof, c.public_id AS customerId, c.name AS customerName, c.company AS customerCompany, c.email, c.phone, d.public_id AS domainId, d.name AS domainName FROM orders o JOIN customers c ON c.id=o.customer_id JOIN domains d ON d.id=o.domain_id WHERE o.public_id=? LIMIT 1`, [request.params.id])
      const order = orders[0]
      if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', '订单不存在')
      const [[transactions], [refunds], [events], [history]] = await Promise.all([
        database.query<RowDataPacket[]>("SELECT public_id AS id, provider, provider_trade_no AS providerTradeNo, status, amount, refunded_amount AS refundedAmount, paid_at AS paidAt, created_at AS createdAt FROM payment_transactions WHERE order_id=? ORDER BY id DESC", [order.internal_id]),
        database.query<RowDataPacket[]>("SELECT notify_id AS id, trade_number AS tradeNumber, request_number AS requestNumber, result_status AS status, amount, received_at AS receivedAt FROM alipay_message_receipts WHERE order_number=? ORDER BY received_at DESC", [order.number]),
        database.query<RowDataPacket[]>("SELECT public_id AS id, provider, event_type AS eventType, status, provider_trade_no AS providerTradeNo, amount, request_id AS requestId, detail, created_at AS createdAt FROM payment_events WHERE order_id=? ORDER BY id DESC", [order.internal_id]),
        database.query<RowDataPacket[]>("SELECT action, detail, created_at AS createdAt FROM audit_logs WHERE resource_type='order' AND resource_id IN (?, ?) ORDER BY id DESC LIMIT 100", [order.number, request.params.id]),
      ])
      response.json({ order: { ...order, internal_id: undefined, email: maskEmail(order.email), phone: maskPhone(order.phone), paymentProof: maskProof(order.payment_proof), payment_proof: undefined, amount: Number(order.amount) }, transactions: transactions.map(item => ({ ...item, amount: Number(item.amount), refundedAmount: Number(item.refundedAmount ?? 0) })), refunds: refunds.map(item => ({ ...item, amount: item.amount === null ? null : Number(item.amount) })), events, history })
    } catch (error) { next(error) }
  })
  router.post('/orders/:id/payment-proof/reveal', requireAdminRoles('super_admin', 'finance'), async (request: AdminRequest, response, next) => {
    try {
      if (request.body?.confirm !== true) throw new ApiError(400, 'SENSITIVE_CONFIRMATION_REQUIRED', '查看付款凭证前必须进行二次确认')
      const database = requireDb(); const [rows] = await database.query<(RowDataPacket & { number: string; payment_proof: string | null })[]>('SELECT number, payment_proof FROM orders WHERE public_id=? LIMIT 1', [request.params.id])
      if (!rows[0]) throw new ApiError(404, 'ORDER_NOT_FOUND', '订单不存在')
      await database.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'payment.proof.revealed', 'order', ?, ?)", [request.adminId ?? null, rows[0].number, JSON.stringify({ requestId: request.requestId })])
      response.set('cache-control', 'no-store').json({ proof: rows[0].payment_proof })
    } catch (error) { next(error) }
  })
  router.post('/orders', async (request, response, next) => {
    const database = requireDb()
    const { customerId, domainId, plan, planId, cycle, prefix, amount } = request.body ?? {}
    if (amount !== undefined && nonNegativeNumber(amount) === null) return next(new ApiError(400, 'INVALID_INPUT', '成交价无效'))
    const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const order = await createAdminOrder(connection, { customerPublicId: String(customerId ?? ''), domainPublicId: String(domainId ?? ''), plan, planId, cycle, prefix, amount, adminId: (request as typeof request & { adminId?: number }).adminId ?? null })
      await connection.commit()
      response.status(201).json(request.query.compact === '1' ? await compactOrderMutation(database, { id: order.publicId, number: order.number, serviceName: order.serviceName, amount: order.amount, status: order.status }) : await loadPlatformState(database))
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })

  router.post('/orders/:id/cancel', async (request, response, next) => {
    const database = requireDb()
    const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const order = await lockOrderByPublicId(connection, request.params.id)
      const [paymentReviews] = await connection.query<RowDataPacket[]>("SELECT id FROM payment_transactions WHERE order_id=? AND status='manual_review' LIMIT 1 FOR UPDATE", [order.id])
      if (paymentReviews[0]) throw new ApiError(409, 'PAYMENT_REVIEW_REQUIRED', '订单存在已收款的支付宝异常交易，不能直接取消')
      if (!await releaseUnpaidOrder(connection, order, 'admin_cancelled')) throw new ApiError(409, 'ORDER_NOT_CANCELLABLE', '订单当前不可取消')
      await connection.commit()
      response.json(request.query.compact === '1' ? await compactOrderMutation(database, { id: order.public_id, status: 'cancelled' }) : await loadPlatformState(database))
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })

  router.post('/orders/:id/payment-confirm', async (request, response, next) => {
    const database = requireDb()
    const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const order = await lockOrderByPublicId(connection, request.params.id)
      if (order.status !== 'review') throw new ApiError(409, 'ORDER_NOT_REVIEWABLE', '订单不是待确认状态')
      const [paymentReviews] = await connection.query<(RowDataPacket & { id: number; amount: string; provider_trade_no: string })[]>("SELECT id, amount, provider_trade_no FROM payment_transactions WHERE order_id=? AND status='manual_review' ORDER BY id DESC LIMIT 1 FOR UPDATE", [order.id])
      const review = paymentReviews[0]
      if (review) {
        await activatePaidOrder(connection, order, { allowExpiredPayment: true })
        await connection.query("UPDATE payment_transactions SET status='success' WHERE id=? AND status='manual_review'", [review.id])
        await connection.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'payment.alipay.review_confirmed', 'order', ?, ?)", [(request as typeof request & { adminId?: number }).adminId ?? null, order.number, JSON.stringify({ tradeNumber: review.provider_trade_no, paidAmount: Number(review.amount), orderAmount: Number(order.amount) })])
      } else {
        await assertOrderActivation(connection, order)
        await connection.query("INSERT INTO payment_transactions (public_id, order_id, provider, provider_trade_no, status, amount, raw_payload, paid_at) VALUES (?, ?, 'offline', ?, 'success', ?, ?, UTC_TIMESTAMP(6))", [`payment-${randomUUID()}`, order.id, `offline-${order.id}-${Date.now()}`, Number(order.amount), JSON.stringify({ proof: request.body?.note ?? 'admin-confirmed' })])
        await activatePaidOrder(connection, order)
        await connection.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'payment.offline.confirmed', 'order', ?, ?)", [(request as typeof request & { adminId?: number }).adminId ?? null, order.number, JSON.stringify({ amount: Number(order.amount) })])
      }
      const [users] = await connection.query<(RowDataPacket & { id: number; email: string })[]>('SELECT id, email FROM users WHERE customer_id=? LIMIT 1', [order.customer_id])
      if (users[0]) await connection.query('INSERT INTO notifications (public_id, user_id, email, template, payload) VALUES (?, ?, ?, ?, ?)', [`notification-${randomUUID()}`, users[0].id, users[0].email, review ? 'payment_success' : 'offline_payment_confirmed', JSON.stringify({ orderNumber: order.number, serviceName: order.service_name, amount: review ? Number(review.amount) : Number(order.amount) })])
      await connection.query('INSERT INTO activities (type, title, detail) VALUES (?, ?, ?)', ['payment', review ? '支付宝异常支付已复核' : '线下收款已确认', `${order.number} · ¥${review ? Number(review.amount) : Number(order.amount)}`])
      await connection.commit()
      response.json(request.query.compact === '1' ? await compactOrderMutation(database, { id: order.public_id, status: 'active' }) : await loadPlatformState(database))
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  return router
}
