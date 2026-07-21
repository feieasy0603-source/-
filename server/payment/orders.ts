import { randomUUID } from 'node:crypto'
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'

export interface PayableOrder extends RowDataPacket { id: number; number: string; customer_id: number; domain_id: number; namespace_id: number | null; service_name: string; plan_kind: 'root' | 'subdomain'; cycle: 'monthly' | 'yearly'; amount: string; status: string; reservation_expires_at?: Date | null }

export async function activatePaidOrder(connection: PoolConnection, order: PayableOrder): Promise<number> {
  const [existing] = await connection.query<(RowDataPacket & { id: number })[]>('SELECT id FROM subscriptions WHERE service_name=? LIMIT 1 FOR UPDATE', [order.service_name])
  const interval = order.cycle === 'yearly' ? '1 YEAR' : '1 MONTH'; let subscriptionId: number
  if (existing[0]) { subscriptionId = existing[0].id; await connection.query(`UPDATE subscriptions SET order_id=?, cycle=?, status='active', expires_at=DATE_ADD(GREATEST(expires_at, UTC_DATE()), INTERVAL ${interval}) WHERE id=?`, [order.id, order.cycle, subscriptionId]) }
  else { const [created] = await connection.query<ResultSetHeader>(`INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, cycle, status, started_at, expires_at, auto_renew) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', UTC_DATE(), DATE_ADD(UTC_DATE(), INTERVAL ${interval}), TRUE)`, [`subscription-${randomUUID()}`, order.id, order.customer_id, order.domain_id, order.service_name, order.plan_kind, order.cycle]); subscriptionId = created.insertId }
  await connection.query("UPDATE orders SET status='active', payment_status='paid' WHERE id=?", [order.id])
  if (order.plan_kind === 'root') await connection.query("UPDATE domains SET status='assigned', customer_id=?, subscription_id=? WHERE id=?", [order.customer_id, subscriptionId, order.domain_id])
  if (order.plan_kind === 'root') await connection.query("UPDATE root_domain_grants SET status='active' WHERE order_id=? AND customer_id=? AND status='approved'", [order.id, order.customer_id])
  if (order.namespace_id) { const [namespaces] = await connection.query<(RowDataPacket & { status: string; customer_id: number; order_id: number | null; subscription_id: number | null })[]>('SELECT status, customer_id, order_id, subscription_id FROM domain_namespaces WHERE id=? LIMIT 1 FOR UPDATE', [order.namespace_id]); const namespace = namespaces[0]; if (namespace?.status === 'reserved' && namespace.customer_id === order.customer_id && namespace.order_id === order.id) await connection.query("UPDATE domain_namespaces SET status='active', subscription_id=?, reserved_until=NULL WHERE id=?", [subscriptionId, order.namespace_id]); else if (!(namespace?.status === 'active' && namespace.customer_id === order.customer_id && namespace.subscription_id === subscriptionId)) throw new Error('Namespace reservation is no longer owned by this order') }
  return subscriptionId
}
