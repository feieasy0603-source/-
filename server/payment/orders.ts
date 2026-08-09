import { randomUUID } from 'node:crypto'
import type { PoolConnection, ResultSetHeader } from 'mysql2/promise'
import { assertOrderActivation, isReservationOrder, type LockedOrder, type OrderActivationOptions } from '../order-integrity.js'

export type PayableOrder = LockedOrder

export async function activatePaidOrder(connection: PoolConnection, order: PayableOrder, options: OrderActivationOptions = {}): Promise<number> {
  const activation = await assertOrderActivation(connection, order, options)
  const interval = order.cycle === 'yearly' ? '1 YEAR' : '1 MONTH'
  let subscriptionId: number

  if (activation.subscription) {
    subscriptionId = activation.subscription.id
    await connection.query(`UPDATE subscriptions SET order_id=?, plan_id=?, cycle=?, status='active', expires_at=DATE_ADD(GREATEST(expires_at, UTC_DATE()), INTERVAL ${interval}) WHERE id=?`, [order.id, order.plan_id, order.cycle, subscriptionId])
  } else {
    const [created] = await connection.query<ResultSetHeader>(`INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, plan_id, cycle, status, started_at, expires_at, auto_renew) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', UTC_DATE(), DATE_ADD(UTC_DATE(), INTERVAL ${interval}), TRUE)`, [`subscription-${randomUUID()}`, order.id, order.customer_id, order.domain_id, order.service_name, order.plan_kind, order.plan_id, order.cycle])
    subscriptionId = created.insertId
  }

  await connection.query("UPDATE orders SET status='active', payment_status='paid', reservation_expires_at=NULL WHERE id=?", [order.id])
  if (order.plan_kind === 'root') {
    await connection.query("UPDATE domains SET status='assigned', customer_id=?, subscription_id=? WHERE id=?", [order.customer_id, subscriptionId, order.domain_id])
    if (activation.rootGrant) await connection.query("UPDATE root_domain_grants SET status='active' WHERE id=? AND customer_id=? AND status IN ('approved','active')", [activation.rootGrant.id, order.customer_id])
  }
  if (activation.namespace && isReservationOrder({ source: order.source, plan: order.plan_kind, renewalOf: order.renewal_of })) {
    const [updated] = await connection.query<ResultSetHeader>("UPDATE domain_namespaces SET status='active', subscription_id=?, reserved_until=NULL WHERE id=? AND customer_id=? AND order_id=? AND status='reserved'", [subscriptionId, activation.namespace.id, order.customer_id, order.id])
    if (updated.affectedRows !== 1) throw new Error('Namespace reservation is no longer owned by this order')
  }
  return subscriptionId
}
