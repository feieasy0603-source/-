import { randomUUID } from 'node:crypto'
import { Router as createRouter } from 'express'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { ApiError } from '../errors.js'
import { loadPlatformState } from '../platform-data.js'
import { activatePaidOrder, type PayableOrder } from '../payment/orders.js'

function nonNegativeNumber(value: unknown): number | null {
  if ((typeof value !== 'number' && typeof value !== 'string') || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

export function platformRoutes(db: Pool | null) {
  const router = createRouter()
  const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }

  router.get('/bootstrap', async (_request, response, next) => { try { response.json(await loadPlatformState(requireDb())) } catch (error) { next(error) } })
  router.get('/dashboard', async (_request, response, next) => { try { const state = await loadPlatformState(requireDb()); response.json({ pendingPayments: state.orders.filter(order => order.status === 'review').length, activeSubscriptions: state.subscriptions.filter(item => item.status === 'active').length, expiringSubscriptions: state.subscriptions.filter(item => item.status !== 'active').length, confirmedRevenue: state.orders.filter(order => order.status === 'active').reduce((sum, order) => sum + order.amount, 0) }) } catch (error) { next(error) } })
  router.get('/customers', async (_request, response, next) => { try { response.json((await loadPlatformState(requireDb())).customers) } catch (error) { next(error) } })
  router.get('/domains', async (_request, response, next) => { try { response.json((await loadPlatformState(requireDb())).domains) } catch (error) { next(error) } })
  router.get('/domain-sources', async (_request, response, next) => { try { const [rows] = await requireDb().query('SELECT public_id AS id, provider, name, status, last_sync_at AS lastSyncAt, last_error AS lastError FROM domain_sources ORDER BY id'); response.json(rows) } catch (error) { next(error) } })
  router.get('/plans', async (_request, response, next) => { try { response.json((await loadPlatformState(requireDb())).plans) } catch (error) { next(error) } })
  router.patch('/plans/:kind', async (request, response, next) => { try { const database = requireDb(); const monthly = nonNegativeNumber(request.body?.monthlyPrice); const yearly = nonNegativeNumber(request.body?.yearlyPrice); if (!['root', 'subdomain'].includes(request.params.kind) || monthly === null || yearly === null) throw new ApiError(400, 'INVALID_INPUT', '套餐或价格无效'); await database.query('UPDATE plans SET monthly_price = ?, yearly_price = ? WHERE kind = ?', [monthly, yearly, request.params.kind]); response.json(await loadPlatformState(database)) } catch (error) { next(error) } })

  router.get('/orders', async (_request, response, next) => { try { response.json((await loadPlatformState(requireDb())).orders) } catch (error) { next(error) } })
  router.post('/orders', async (request, response, next) => {
    const database = requireDb()
    const { customerId, domainId, serviceName, plan, cycle, amount, source = 'admin' } = request.body ?? {}
    const numericAmount = nonNegativeNumber(amount)
    if (!customerId || !domainId || !serviceName || !['root', 'subdomain'].includes(plan) || !['monthly', 'yearly'].includes(cycle) || numericAmount === null) return next(new ApiError(400, 'INVALID_INPUT', '订单信息不完整'))
    const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const [customers] = await connection.query<(RowDataPacket & { id: number })[]>('SELECT id FROM customers WHERE public_id = ? LIMIT 1 FOR UPDATE', [customerId])
      const [domains] = await connection.query<(RowDataPacket & { id: number })[]>("SELECT d.id FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.public_id=? AND d.status='available' AND ds.provider='aliyun' AND ds.status='connected' LIMIT 1 FOR UPDATE", [domainId])
      if (!customers[0] || !domains[0]) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '客户或域名不存在')
      const publicId = `order-${randomUUID()}`
      const number = `DNS${Date.now()}`
      await connection.query('INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, cycle, amount, source, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [publicId, number, customers[0].id, domains[0].id, serviceName, plan, cycle, numericAmount, source, 'pending'])
      await connection.query('INSERT INTO activities (type, title, detail) VALUES (?, ?, ?)', ['order', '新订单已创建', number])
      await connection.commit()
      response.status(201).json(await loadPlatformState(database))
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })

  router.post('/orders/:id/payment-confirm', async (request, response, next) => {
    const database = requireDb()
    const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const [orders] = await connection.query<PayableOrder[]>('SELECT id, number, customer_id, domain_id, namespace_id, service_name, plan_kind, cycle, amount, status FROM orders WHERE public_id = ? AND status = ? FOR UPDATE', [request.params.id, 'review'])
      const order = orders[0]
      if (!order) throw new ApiError(409, 'ORDER_NOT_REVIEWABLE', '订单不是待确认状态')
      await activatePaidOrder(connection, order)
      await connection.query("INSERT INTO payment_transactions (public_id, order_id, provider, provider_trade_no, status, amount, raw_payload, paid_at) VALUES (?, ?, 'offline', ?, 'success', ?, ?, UTC_TIMESTAMP(6))", [`payment-${randomUUID()}`, order.id, `offline-${order.id}-${Date.now()}`, Number(order.amount), JSON.stringify({ proof: request.body?.note ?? 'admin-confirmed' })])
      await connection.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'payment.offline.confirmed', 'order', ?, ?)", [(request as typeof request & { adminId?: number }).adminId ?? null, order.number, JSON.stringify({ amount: Number(order.amount) })])
      const [users] = await connection.query<(RowDataPacket & { id: number; email: string })[]>('SELECT id, email FROM users WHERE customer_id=? LIMIT 1', [order.customer_id])
      if (users[0]) await connection.query("INSERT INTO notifications (public_id, user_id, email, template, payload) VALUES (?, ?, ?, 'offline_payment_confirmed', ?)", [`notification-${randomUUID()}`, users[0].id, users[0].email, JSON.stringify({ orderNumber: order.number, serviceName: order.service_name, amount: Number(order.amount) })])
      await connection.query('INSERT INTO activities (type, title, detail) VALUES (?, ?, ?)', ['payment', '线下收款已确认', `${order.number} · ¥${Number(order.amount)}`])
      await connection.commit()
      response.json(await loadPlatformState(database))
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  return router
}
