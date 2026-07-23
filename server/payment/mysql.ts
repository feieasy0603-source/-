import { randomUUID } from 'node:crypto'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { ApiError } from '../errors.js'
import { assertOrderActivation, lockOrderByNumber } from '../order-integrity.js'
import type { PaymentApplyResult, PaymentRepository } from './alipay.js'
import { activatePaidOrder } from './orders.js'

export class MySqlPaymentRepository implements PaymentRepository {
  constructor(private readonly db: Pool) {}
  async applySuccessfulPayment(orderNumber: string, tradeNumber: string, amount: number, payload: Record<string, string> = {}): Promise<PaymentApplyResult> {
    const connection = await this.db.getConnection()
    try {
      await connection.beginTransaction()
      const [duplicate] = await connection.query<RowDataPacket[]>('SELECT id FROM payment_transactions WHERE provider_trade_no=? LIMIT 1', [tradeNumber])
      if (duplicate[0]) { await connection.rollback(); return { applied: false, reason: 'duplicate' } }
      const order = await lockOrderByNumber(connection, orderNumber)
      if (!order) { await connection.rollback(); return { applied: false, reason: 'order_not_found' } }
      if (Math.abs(Number(order.amount) - amount) > 0.001) { await connection.rollback(); return { applied: false, reason: 'amount_mismatch' } }
      if (order.status === 'active') { await connection.rollback(); return { applied: false, reason: 'order_already_paid' } }
      if (order.status !== 'pending') { await connection.rollback(); return { applied: false, reason: 'order_not_payable' } }
      try { await assertOrderActivation(connection, order) } catch (error) {
        if (!(error instanceof ApiError)) throw error
        await connection.rollback()
        return { applied: false, reason: error.code === 'ORDER_EXPIRED' ? 'order_expired' : 'order_unavailable' }
      }
      await connection.query("INSERT INTO payment_transactions (public_id, order_id, provider, provider_trade_no, status, amount, raw_payload, paid_at) VALUES (?, ?, 'alipay', ?, 'success', ?, ?, UTC_TIMESTAMP(6))", [`payment-${randomUUID()}`, order.id, tradeNumber, amount, JSON.stringify(payload)])
      await activatePaidOrder(connection, order)
      await connection.query("INSERT INTO activities (type, title, detail) VALUES ('payment', '支付宝支付已确认', ?)", [`${order.number} · ¥${amount}`])
      await connection.query("INSERT INTO audit_logs (actor_type, action, resource_type, resource_id, detail) VALUES ('system', 'payment.alipay.success', 'order', ?, ?)", [order.number, JSON.stringify({ tradeNumber, amount })])
      const [users] = await connection.query<(RowDataPacket & { id: number; email: string })[]>('SELECT u.id, u.email FROM users u WHERE u.customer_id=? LIMIT 1', [order.customer_id])
      if (users[0]) await connection.query("INSERT INTO notifications (public_id, user_id, email, template, payload) VALUES (?, ?, ?, 'payment_success', ?)", [`notification-${randomUUID()}`, users[0].id, users[0].email, JSON.stringify({ orderNumber: order.number, serviceName: order.service_name, amount })])
      await connection.commit(); return { applied: true, orderNumber, amount }
    } catch (error) { await connection.rollback(); if ((error as { code?: string }).code === 'ER_DUP_ENTRY') return { applied: false, reason: 'duplicate' }; if (error instanceof ApiError) return { applied: false, reason: error.code === 'ORDER_EXPIRED' ? 'order_expired' : 'order_unavailable' }; throw error } finally { connection.release() }
  }
}
