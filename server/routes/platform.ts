import { randomUUID } from 'node:crypto'
import { Router as createRouter } from 'express'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { ApiError } from '../errors.js'
import { loadPlatformState } from '../platform-data.js'
import type { DnsProvider } from '../provider.js'

export function platformRoutes(db: Pool | null, provider: DnsProvider) {
  const router = createRouter()
  const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }

  router.get('/bootstrap', async (_request, response, next) => { try { response.json(await loadPlatformState(requireDb())) } catch (error) { next(error) } })
  router.get('/dashboard', async (_request, response, next) => { try { const state = await loadPlatformState(requireDb()); response.json({ pendingPayments: state.orders.filter(order => order.status === 'review').length, activeSubscriptions: state.subscriptions.filter(item => item.status === 'active').length, expiringSubscriptions: state.subscriptions.filter(item => item.status !== 'active').length, confirmedRevenue: state.orders.filter(order => order.status === 'active').reduce((sum, order) => sum + order.amount, 0) }) } catch (error) { next(error) } })
  router.get('/customers', async (_request, response, next) => { try { response.json((await loadPlatformState(requireDb())).customers) } catch (error) { next(error) } })
  router.get('/domains', async (_request, response, next) => { try { response.json((await loadPlatformState(requireDb())).domains) } catch (error) { next(error) } })
  router.get('/domain-sources', async (_request, response, next) => { try { const [rows] = await requireDb().query('SELECT public_id AS id, provider, name, status, last_sync_at AS lastSyncAt, last_error AS lastError FROM domain_sources ORDER BY id'); response.json(rows) } catch (error) { next(error) } })
  router.get('/plans', async (_request, response, next) => { try { response.json((await loadPlatformState(requireDb())).plans) } catch (error) { next(error) } })
  router.patch('/plans/:kind', async (request, response, next) => { try { const database = requireDb(); const monthly = Number(request.body?.monthlyPrice); const yearly = Number(request.body?.yearlyPrice); if (!['root', 'subdomain'].includes(request.params.kind) || monthly < 0 || yearly < 0) throw new ApiError(400, 'INVALID_INPUT', '套餐或价格无效'); await database.query('UPDATE plans SET monthly_price = ?, yearly_price = ? WHERE kind = ?', [monthly, yearly, request.params.kind]); response.json(await loadPlatformState(database)) } catch (error) { next(error) } })

  router.post('/domains/sync', async (_request, response, next) => {
    try {
      const database = requireDb()
      const zones = await provider.listZones()
      const connection = await database.getConnection()
      try {
        await connection.beginTransaction()
        await connection.query("INSERT INTO domain_sources (public_id, provider, name, config_summary, status, last_sync_at) VALUES ('source-aliyun', 'aliyun', '统一阿里云账号', JSON_OBJECT('credentials','environment'), 'connected', UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE status='connected', last_sync_at=UTC_TIMESTAMP(6), last_error=NULL")
        const [sources] = await connection.query<(RowDataPacket & { id: number })[]>('SELECT id FROM domain_sources WHERE public_id = ? LIMIT 1', ['source-aliyun'])
        const sourceId = sources[0]?.id
        for (const zone of zones) await connection.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, synced_at) VALUES (?, ?, ?, ?, 'available', UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE name=VALUES(name), synced_at=UTC_TIMESTAMP(6), status=IF(status='error','available',status)", [`domain-${randomUUID()}`, sourceId, zone.remoteId, zone.name])
        await connection.query('INSERT INTO activities (type, title, detail) VALUES (?, ?, ?)', ['sync', '阿里云域名池同步完成', `同步 ${zones.length} 个域名`])
        await connection.commit()
      } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
      response.json(await loadPlatformState(database))
    } catch (error) { next(error) }
  })

  router.post('/domains/manual', async (request, response, next) => {
    try {
      const database = requireDb()
      const values = Array.isArray(request.body?.domains) ? request.body.domains.map((value: unknown) => String(value).trim().toLowerCase()).filter(Boolean) : []
      const names = [...new Set<string>(values)]
      if (!names.length || names.length > 100 || names.some(name => !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(name))) throw new ApiError(400, 'INVALID_DOMAINS', '请输入有效域名，每次最多 100 个')
      const connection = await database.getConnection()
      try {
        await connection.beginTransaction()
        await connection.query("INSERT INTO domain_sources (public_id, provider, name, config_summary, status, last_sync_at) VALUES ('source-manual', 'manual', '手动添加', JSON_OBJECT('managed','platform'), 'connected', UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE last_sync_at=UTC_TIMESTAMP(6)")
        const [sources] = await connection.query<(RowDataPacket & { id: number })[]>('SELECT id FROM domain_sources WHERE public_id = ? LIMIT 1', ['source-manual'])
        for (const name of names) await connection.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, synced_at) VALUES (?, ?, ?, ?, 'available', UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE name=VALUES(name), synced_at=UTC_TIMESTAMP(6)", [`domain-${randomUUID()}`, sources[0].id, `manual:${name}`, name])
        await connection.query('INSERT INTO activities (type, title, detail) VALUES (?, ?, ?)', ['sync', '手动域名已添加', `添加 ${names.length} 个域名`])
        await connection.commit()
      } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
      response.status(201).json(await loadPlatformState(database))
    } catch (error) { next(error) }
  })

  router.get('/orders', async (_request, response, next) => { try { response.json((await loadPlatformState(requireDb())).orders) } catch (error) { next(error) } })
  router.post('/orders', async (request, response, next) => {
    try {
      const database = requireDb()
      const { customerId, domainId, serviceName, plan, cycle, amount, source = 'admin' } = request.body ?? {}
      if (!customerId || !domainId || !serviceName || !['root', 'subdomain'].includes(plan) || !['monthly', 'yearly'].includes(cycle) || Number(amount) < 0) throw new ApiError(400, 'INVALID_INPUT', '订单信息不完整')
      const [customers] = await database.query<(RowDataPacket & { id: number })[]>('SELECT id FROM customers WHERE public_id = ? LIMIT 1', [customerId])
      const [domains] = await database.query<(RowDataPacket & { id: number })[]>('SELECT id FROM domains WHERE public_id = ? LIMIT 1', [domainId])
      if (!customers[0] || !domains[0]) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '客户或域名不存在')
      const publicId = `order-${randomUUID()}`
      const number = `DNS${Date.now()}`
      await database.query('INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, cycle, amount, source, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [publicId, number, customers[0].id, domains[0].id, serviceName, plan, cycle, Number(amount), source, 'pending'])
      await database.query('INSERT INTO activities (type, title, detail) VALUES (?, ?, ?)', ['order', '新订单已创建', number])
      response.status(201).json(await loadPlatformState(database))
    } catch (error) { next(error) }
  })

  router.post('/orders/:id/payment-confirm', async (request, response, next) => {
    const database = requireDb()
    const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const [orders] = await connection.query<(RowDataPacket & { id: number; number: string; customer_id: number; domain_id: number; namespace_id: number | null; service_name: string; plan_kind: 'root' | 'subdomain'; cycle: 'monthly' | 'yearly'; amount: string })[]>('SELECT id, number, customer_id, domain_id, namespace_id, service_name, plan_kind, cycle, amount FROM orders WHERE public_id = ? AND status = ? FOR UPDATE', [request.params.id, 'review'])
      const order = orders[0]
      if (!order) throw new ApiError(409, 'ORDER_NOT_REVIEWABLE', '订单不是待确认状态')
      const [existing] = await connection.query<(RowDataPacket & { id: number })[]>('SELECT id FROM subscriptions WHERE service_name = ? LIMIT 1', [order.service_name])
      const interval = order.cycle === 'yearly' ? '1 YEAR' : '1 MONTH'
      let subscriptionId: number
      if (existing[0]) {
        subscriptionId = existing[0].id
        await connection.query(`UPDATE subscriptions SET order_id=?, cycle=?, status='active', expires_at=DATE_ADD(GREATEST(expires_at, UTC_DATE()), INTERVAL ${interval}) WHERE id=?`, [order.id, order.cycle, subscriptionId])
      } else {
        const [result] = await connection.query<ResultSetHeader>(`INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, cycle, status, started_at, expires_at, auto_renew) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', UTC_DATE(), DATE_ADD(UTC_DATE(), INTERVAL ${interval}), TRUE)`, [`subscription-${randomUUID()}`, order.id, order.customer_id, order.domain_id, order.service_name, order.plan_kind, order.cycle])
        subscriptionId = result.insertId
      }
      await connection.query("UPDATE orders SET status='active', payment_status='paid' WHERE id=?", [order.id])
      if (order.plan_kind === 'root') await connection.query("UPDATE domains SET status='assigned', customer_id=?, subscription_id=? WHERE id=?", [order.customer_id, subscriptionId, order.domain_id])
      if (order.namespace_id) await connection.query("UPDATE domain_namespaces SET status='active', subscription_id=?, reserved_until=NULL WHERE id=? AND customer_id=?", [subscriptionId, order.namespace_id, order.customer_id])
      await connection.query('INSERT INTO activities (type, title, detail) VALUES (?, ?, ?)', ['payment', '线下收款已确认', `${order.number} · ¥${Number(order.amount)}`])
      await connection.commit()
      response.json(await loadPlatformState(database))
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  return router
}
