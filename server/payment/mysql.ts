import { randomUUID } from 'node:crypto'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { ApiError } from '../errors.js'
import { assertOrderActivation, lockOrderByNumber, revokeRootGrantService } from '../order-integrity.js'
import type { LockedOrder } from '../order-integrity.js'
import type { PaymentApplyResult, PaymentMessageRepository, PaymentRepository } from './alipay.js'
import { activatePaidOrder } from './orders.js'

export class MySqlPaymentRepository implements PaymentRepository {
  constructor(private readonly db: Pool) {}

  private async manualReview(connection: import('mysql2/promise').PoolConnection, order: LockedOrder, tradeNumber: string, amount: number, payload: Record<string, string>, reason: string): Promise<PaymentApplyResult> {
    await connection.query("INSERT INTO payment_transactions (public_id, order_id, provider, provider_trade_no, status, amount, raw_payload, paid_at) VALUES (?, ?, 'alipay', ?, 'manual_review', ?, ?, UTC_TIMESTAMP(6))", [`payment-${randomUUID()}`, order.id, tradeNumber, amount, JSON.stringify({ ...payload, review_reason: reason })])
    await connection.query("UPDATE orders SET status='review', payment_status='pending', reservation_expires_at=NULL WHERE id=? AND status IN ('pending','review','cancelled')", [order.id])
    await connection.query("INSERT INTO activities (type, title, detail) VALUES ('payment', '支付宝支付待人工复核', ?)", [`${order.number} · ${reason}`])
    await connection.query("INSERT INTO audit_logs (actor_type, action, resource_type, resource_id, detail) VALUES ('system', 'payment.alipay.manual_review', 'order', ?, ?)", [order.number, JSON.stringify({ tradeNumber, amount, reason })])
    await connection.commit()
    return { applied: false, reason: 'manual_review', orderNumber: order.number, amount }
  }

  async applySuccessfulPayment(orderNumber: string, tradeNumber: string, amount: number, payload: Record<string, string> = {}): Promise<PaymentApplyResult> {
    const connection = await this.db.getConnection()
    try {
      await connection.beginTransaction()
      const [duplicate] = await connection.query<RowDataPacket[]>('SELECT id FROM payment_transactions WHERE provider_trade_no=? LIMIT 1', [tradeNumber])
      if (duplicate[0]) { await connection.rollback(); return { applied: false, reason: 'duplicate' } }
      const order = await lockOrderByNumber(connection, orderNumber)
      if (!order) { await connection.rollback(); return { applied: false, reason: 'order_not_found' } }
      if (Math.abs(Number(order.amount) - amount) > 0.001) return await this.manualReview(connection, order, tradeNumber, amount, payload, 'amount_mismatch')
      if (order.status === 'active') { await connection.rollback(); return { applied: false, reason: 'order_already_paid' } }
      if (order.status !== 'pending') { await connection.rollback(); return { applied: false, reason: 'order_not_payable' } }
      try { await assertOrderActivation(connection, order, { allowExpiredPayment: true }) } catch (error) {
        if (!(error instanceof ApiError)) throw error
        return await this.manualReview(connection, order, tradeNumber, amount, payload, error.code === 'ORDER_EXPIRED' ? 'order_expired' : 'order_unavailable')
      }
      await connection.query("INSERT INTO payment_transactions (public_id, order_id, provider, provider_trade_no, status, amount, raw_payload, paid_at) VALUES (?, ?, 'alipay', ?, 'success', ?, ?, UTC_TIMESTAMP(6))", [`payment-${randomUUID()}`, order.id, tradeNumber, amount, JSON.stringify(payload)])
      await activatePaidOrder(connection, order, { allowExpiredPayment: true })
      await connection.query("INSERT INTO activities (type, title, detail) VALUES ('payment', '支付宝支付已确认', ?)", [`${order.number} · ¥${amount}`])
      await connection.query("INSERT INTO audit_logs (actor_type, action, resource_type, resource_id, detail) VALUES ('system', 'payment.alipay.success', 'order', ?, ?)", [order.number, JSON.stringify({ tradeNumber, amount })])
      const [users] = await connection.query<(RowDataPacket & { id: number; email: string })[]>('SELECT u.id, u.email FROM users u WHERE u.customer_id=? LIMIT 1', [order.customer_id])
      if (users[0]) await connection.query("INSERT INTO notifications (public_id, user_id, email, template, payload) VALUES (?, ?, ?, 'payment_success', ?)", [`notification-${randomUUID()}`, users[0].id, users[0].email, JSON.stringify({ orderNumber: order.number, serviceName: order.service_name, amount })])
      await connection.commit(); return { applied: true, orderNumber, amount }
    } catch (error) { await connection.rollback(); if ((error as { code?: string }).code === 'ER_DUP_ENTRY') return { applied: false, reason: 'duplicate' }; if (error instanceof ApiError) return { applied: false, reason: error.code === 'ORDER_EXPIRED' ? 'order_expired' : 'order_unavailable' }; throw error } finally { connection.release() }
  }
}

export class MySqlAlipayMessageRepository implements PaymentMessageRepository {
  constructor(private readonly db: Pool) {}
  async recordRefundDepositback(input: { notifyId: string; orderNumber: string; tradeNumber: string; requestNumber: string; status: 'S' | 'F'; amount?: number; payload: Record<string, string> }): Promise<{ recorded: boolean }> {
    const connection = await this.db.getConnection()
    try {
      await connection.beginTransaction()
      const [result] = await connection.query<ResultSetHeader>(`INSERT IGNORE INTO alipay_message_receipts (notify_id, message_method, order_number, trade_number, request_number, result_status, amount, raw_payload)
        VALUES (?, 'alipay.trade.refund.depositback.completed', ?, ?, ?, ?, ?, ?)`, [input.notifyId, input.orderNumber, input.tradeNumber, input.requestNumber, input.status, input.amount ?? null, JSON.stringify(input.payload)])
      if (result.affectedRows !== 1) { await connection.rollback(); return { recorded: false } }
      if (input.status === 'S') {
        const [[order]] = await connection.query<(RowDataPacket & { id: number; amount: string; status: string; plan_kind: string; customer_id: number; domain_id: number })[]>('SELECT id, amount, status, plan_kind, customer_id, domain_id FROM orders WHERE number=? LIMIT 1 FOR UPDATE', [input.orderNumber])
        const [[payment]] = await connection.query<(RowDataPacket & { id: number; order_id: number; amount: string; status: string; refunded_amount: string | number | null })[]>('SELECT id, order_id, amount, status, refunded_amount FROM payment_transactions WHERE provider_trade_no=? LIMIT 1 FOR UPDATE', [input.tradeNumber])
        if (order && payment && payment.order_id === order.id) {
          const refundAmount = input.amount === undefined ? Number(payment.amount) : Number(input.amount)
          const refundedAmount = Math.min(Number(payment.amount), Number(payment.refunded_amount ?? 0) + refundAmount)
          const fullyRefunded = refundedAmount + 0.001 >= Number(payment.amount)
          await connection.query("UPDATE payment_transactions SET refunded_amount=?, status=? WHERE id=?", [refundedAmount, fullyRefunded ? 'refunded' : 'success', payment.id])
          if (fullyRefunded) {
            await connection.query("UPDATE orders SET status='cancelled', payment_status='refunded', reservation_expires_at=NULL WHERE id=? AND status IN ('active','review','cancelled')", [order.id])
            await connection.query("UPDATE subscriptions SET status='expired', auto_renew=FALSE, expires_at=LEAST(expires_at, UTC_DATE()) WHERE order_id=?", [order.id])
            if (order.plan_kind === 'root') {
              const [[grant]] = await connection.query<(RowDataPacket & { id: number })[]>('SELECT id FROM root_domain_grants WHERE order_id=? LIMIT 1 FOR UPDATE', [order.id])
              if (grant) await revokeRootGrantService(connection, grant.id, null, 'alipay_refund')
            } else {
              await connection.query("UPDATE domain_namespaces SET status='suspended' WHERE subscription_id IN (SELECT id FROM subscriptions WHERE order_id=?) AND status='active'", [order.id])
            }
          }
        }
      }
      await connection.query("INSERT INTO audit_logs (actor_type, action, resource_type, resource_id, detail) VALUES ('system', 'payment.alipay.refund_depositback', 'order', ?, ?)", [input.orderNumber, JSON.stringify({ notifyId: input.notifyId, tradeNumber: input.tradeNumber, requestNumber: input.requestNumber, status: input.status, amount: input.amount ?? null })])
      await connection.commit()
      return { recorded: true }
    } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
  }
}
