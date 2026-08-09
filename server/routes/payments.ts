import { randomBytes, randomUUID } from 'node:crypto'
import { Router as createRouter, type Request } from 'express'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { ApiError } from '../errors.js'
import { paymentMethods } from '../order-integrity.js'
import { verifyAndApplyAlipayCallback, verifyAndRecordRefundDepositback } from '../payment/alipay.js'
import type { ManagedAlipayProvider } from '../payment/managed-alipay.js'
import { MySqlAlipayMessageRepository, MySqlPaymentRepository } from '../payment/mysql.js'

type PortalRequest = Request & { customerId?: number }
interface PayableOrderRow extends RowDataPacket { number: string; service_name: string; amount: string }
function owner(request: PortalRequest): number { if (!request.customerId) throw new ApiError(401, 'UNAUTHORIZED', '请先登录'); return request.customerId }

async function payableOrder(db: Pool, request: PortalRequest): Promise<PayableOrderRow> {
  const [rows] = await db.query<PayableOrderRow[]>("SELECT number, service_name, amount FROM orders WHERE public_id=? AND customer_id=? AND status='pending' AND payment_method='alipay' AND (reservation_expires_at IS NULL OR reservation_expires_at>UTC_TIMESTAMP(6)) LIMIT 1", [request.params.orderId, owner(request)])
  if (!rows[0]) throw new ApiError(409, 'ORDER_NOT_PAYABLE', '订单已过期或不可支付')
  return rows[0]
}

async function paymentEvent(db: Pool, orderNumber: string, eventType: string, status: string, input: { tradeNumber?: string; amount?: number; requestId?: string; detail?: Record<string, unknown> } = {}): Promise<void> {
  await db.query(`INSERT INTO payment_events (public_id, order_id, provider, event_type, status, provider_trade_no, amount, request_id, detail)
    SELECT ?, o.id, 'alipay', ?, ?, ?, ?, ?, ? FROM orders o WHERE o.number=?`, [`event-${randomUUID()}`, eventType, status, input.tradeNumber ?? null, input.amount ?? null, input.requestId ?? null, input.detail ? JSON.stringify(input.detail) : null, orderNumber])
}

export function portalCapabilityRoutes(db: Pool | null, alipay: ManagedAlipayProvider) {
  const router = createRouter()
  router.get('/capabilities', async (_request, response, next) => { try { response.json({ paymentMethods: paymentMethods(Boolean(await alipay.provider())) }) } catch (error) { next(error) } })
  router.get('/plans', async (_request, response, next) => { try { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); const [rows] = await db.query<RowDataPacket[]>("SELECT public_id AS id, kind, name, description, monthly_price AS monthlyPrice, yearly_price AS yearlyPrice, record_limit AS recordLimit, max_host_depth AS maxHostDepth, status, sort_order AS sortOrder FROM plans WHERE status='active' ORDER BY sort_order, id"); response.json(rows.map(row => ({ ...row, monthlyPrice: Number(row.monthlyPrice), yearlyPrice: Number(row.yearlyPrice), recordLimit: row.recordLimit === null ? null : Number(row.recordLimit), maxHostDepth: row.maxHostDepth === null ? null : Number(row.maxHostDepth), sortOrder: Number(row.sortOrder) }))) } catch (error) { next(error) } })
  return router
}

export function portalPaymentRoutes(db: Pool | null, alipay: ManagedAlipayProvider) {
  const router = createRouter()
  router.get('/alipay/:orderId', async (request: PortalRequest, response, next) => {
    try {
      if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用')
      const provider = await alipay.provider()
      if (!provider) throw new ApiError(503, 'ALIPAY_NOT_CONFIGURED', '支付宝接口尚未配置')
      const order = await payableOrder(db, request)
      const nonce = randomBytes(18).toString('base64url')
      await paymentEvent(db, order.number, 'payment_form_created', 'initiated', { amount: Number(order.amount), requestId: randomUUID() })
      response.set({
        'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; form-action ${provider.formActionSources()}; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
        'Referrer-Policy': 'no-referrer',
      }).type('html').send(provider.createOrderForm({ number: order.number, subject: `${order.service_name} 解析服务`, amount: Number(order.amount) }, nonce))
    } catch (error) { next(error) }
  })
  router.post('/alipay/:orderId', async (request: PortalRequest, response, next) => {
    try {
      if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用')
      const provider = await alipay.provider()
      if (!provider) throw new ApiError(503, 'ALIPAY_NOT_CONFIGURED', '支付宝接口尚未配置')
      const order = await payableOrder(db, request)
      await paymentEvent(db, order.number, 'payment_url_created', 'initiated', { amount: Number(order.amount), requestId: randomUUID() })
      response.json({ paymentUrl: provider.createOrder({ number: order.number, subject: `${order.service_name} 解析服务`, amount: Number(order.amount) }) })
    } catch (error) { next(error) }
  })
  return router
}

export function publicPaymentRoutes(db: Pool | null, alipay: ManagedAlipayProvider) {
  const router = createRouter()
  router.post('/alipay/callback', async (request, response) => {
    if (!db) return response.status(503).type('text/plain').send('failure')
    const fields = Object.fromEntries(Object.entries(request.body ?? {}).map(([name, value]) => [name, String(value)]))
    try {
      const provider = await alipay.provider()
      if (!provider) return response.status(503).type('text/plain').send('failure')
      const result = await verifyAndApplyAlipayCallback(provider, new MySqlPaymentRepository(db), fields)
      await paymentEvent(db, fields.out_trade_no ?? result.orderNumber ?? '', 'payment_callback', result.applied ? 'success' : String(result.reason ?? 'rejected'), { tradeNumber: fields.trade_no, amount: fields.total_amount ? Number(fields.total_amount) : result.amount, requestId: String(request.get('x-request-id') ?? randomUUID()), detail: { tradeStatus: fields.trade_status ?? null, reason: result.reason ?? null } })
      response.type('text/plain').send(result.applied || result.reason === 'duplicate' || result.reason === 'order_already_paid' || result.reason === 'manual_review' ? 'success' : 'failure')
    } catch (error) { console.error(error); response.status(500).type('text/plain').send('failure') }
  })
  router.post('/alipay/message', async (request, response) => {
    if (!db) return response.status(503).type('text/plain').send('fail')
    const fields = Object.fromEntries(Object.entries(request.body ?? {}).map(([name, value]) => [name, String(value)]))
    try {
      const provider = await alipay.provider()
      if (!provider) return response.status(503).type('text/plain').send('fail')
      const result = await verifyAndRecordRefundDepositback(provider, new MySqlAlipayMessageRepository(db), fields)
      let content: Record<string, unknown> = {}
      try { content = JSON.parse(fields.biz_content ?? '{}') as Record<string, unknown> } catch { content = {} }
      await paymentEvent(db, String(content.out_trade_no ?? ''), 'refund_callback', result.recorded ? 'recorded' : String(result.reason ?? 'duplicate'), { tradeNumber: typeof content.trade_no === 'string' ? content.trade_no : undefined, amount: content.dback_amount === undefined ? undefined : Number(content.dback_amount), requestId: String(request.get('x-request-id') ?? randomUUID()), detail: { notifyId: fields.notify_id ?? null, requestNumber: content.out_request_no ?? null } })
      response.type('text/plain').send(result.recorded || result.reason === 'duplicate' ? 'success' : 'fail')
    } catch (error) { console.error(error); response.status(500).type('text/plain').send('fail') }
  })
  return router
}
