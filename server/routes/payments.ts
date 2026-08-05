import { Router as createRouter, type Request } from 'express'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { ApiError } from '../errors.js'
import { paymentMethods } from '../order-integrity.js'
import { AlipayProvider, verifyAndApplyAlipayCallback } from '../payment/alipay.js'
import { MySqlPaymentRepository } from '../payment/mysql.js'

type PortalRequest = Request & { customerId?: number }
function owner(request: PortalRequest): number { if (!request.customerId) throw new ApiError(401, 'UNAUTHORIZED', '请先登录'); return request.customerId }

export function portalCapabilityRoutes(db: Pool | null, alipayAvailable: boolean) {
  const router = createRouter()
  router.get('/capabilities', (_request, response) => response.json({ paymentMethods: paymentMethods(alipayAvailable) }))
  router.get('/plans', async (_request, response, next) => { try { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); const [rows] = await db.query<RowDataPacket[]>("SELECT public_id AS id, kind, name, description, monthly_price AS monthlyPrice, yearly_price AS yearlyPrice, record_limit AS recordLimit, max_host_depth AS maxHostDepth, status, sort_order AS sortOrder FROM plans WHERE status='active' ORDER BY sort_order, id"); response.json(rows.map(row => ({ ...row, monthlyPrice: Number(row.monthlyPrice), yearlyPrice: Number(row.yearlyPrice), recordLimit: row.recordLimit === null ? null : Number(row.recordLimit), maxHostDepth: row.maxHostDepth === null ? null : Number(row.maxHostDepth), sortOrder: Number(row.sortOrder) }))) } catch (error) { next(error) } })
  return router
}

export function portalPaymentRoutes(db: Pool | null, provider: AlipayProvider | null) {
  const router = createRouter()
  router.post('/alipay/:orderId', async (request: PortalRequest, response, next) => { try { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); if (!provider) throw new ApiError(503, 'ALIPAY_NOT_CONFIGURED', '支付宝接口尚未配置'); const [rows] = await db.query<(RowDataPacket & { number: string; service_name: string; amount: string })[]>("SELECT number, service_name, amount FROM orders WHERE public_id=? AND customer_id=? AND status='pending' AND payment_method='alipay' AND (reservation_expires_at IS NULL OR reservation_expires_at>UTC_TIMESTAMP(6)) LIMIT 1", [request.params.orderId, owner(request)]); if (!rows[0]) throw new ApiError(409, 'ORDER_NOT_PAYABLE', '订单已过期或不可支付'); response.json({ paymentUrl: provider.createOrder({ number: rows[0].number, subject: `${rows[0].service_name} 解析服务`, amount: Number(rows[0].amount) }) }) } catch (error) { next(error) } })
  return router
}

export function publicPaymentRoutes(db: Pool | null, provider: AlipayProvider | null) {
  const router = createRouter()
  router.post('/alipay/callback', async (request, response) => {
    if (!db || !provider) return response.status(503).type('text/plain').send('failure')
    const fields = Object.fromEntries(Object.entries(request.body ?? {}).map(([name, value]) => [name, String(value)]))
    try { const result = await verifyAndApplyAlipayCallback(provider, new MySqlPaymentRepository(db), fields); response.type('text/plain').send(result.applied || result.reason === 'duplicate' || result.reason === 'order_already_paid' ? 'success' : 'failure') }
    catch (error) { console.error(error); response.status(500).type('text/plain').send('failure') }
  })
  return router
}
