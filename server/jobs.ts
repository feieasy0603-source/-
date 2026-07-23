import type { Pool } from 'mysql2/promise'
import { MySqlNotificationRepository } from './notifications/mailer.js'
import { processNotificationBatch, type NotificationSender } from './notifications/worker.js'
import { releaseExpiredReservations } from './order-integrity.js'

export async function runMaintenanceJobs(db: Pool, sender?: NotificationSender | null): Promise<{ released: number }> {
  const released = await releaseExpiredReservations(db)
  await db.query("UPDATE subscriptions SET status=CASE WHEN expires_at<UTC_DATE() THEN 'expired' WHEN expires_at<=DATE_ADD(UTC_DATE(), INTERVAL 7 DAY) THEN 'expiring' ELSE 'active' END WHERE status<>'expired' OR expires_at>=UTC_DATE()")
  await db.query("INSERT INTO orders (public_id, number, customer_id, domain_id, namespace_id, service_name, plan_kind, cycle, amount, source, status, payment_method, payment_status, renewal_of) SELECT CONCAT('order-', UUID()), CONCAT('DNSR', DATE_FORMAT(UTC_TIMESTAMP(), '%Y%m%d%H%i%s'), LEFT(REPLACE(UUID(), '-', ''), 12)), s.customer_id, s.domain_id, n.id, s.service_name, s.plan_kind, s.cycle, IF(s.cycle='yearly', p.yearly_price, p.monthly_price), 'renewal', 'pending', COALESCE(current_order.payment_method, 'offline'), 'unpaid', s.order_id FROM subscriptions s JOIN plans p ON p.kind=s.plan_kind JOIN orders current_order ON current_order.id=s.order_id LEFT JOIN domain_namespaces n ON n.subscription_id=s.id WHERE s.auto_renew=TRUE AND s.status='expiring' AND NOT EXISTS (SELECT 1 FROM orders renewal WHERE renewal.renewal_of=s.order_id AND renewal.status IN ('pending','review','active'))")
  await db.query("INSERT INTO notifications (public_id, user_id, email, template, payload) SELECT CONCAT('notification-', UUID()), u.id, u.email, 'order_created', JSON_OBJECT('orderNumber', o.number, 'serviceName', o.service_name, 'amount', o.amount) FROM orders o JOIN users u ON u.customer_id=o.customer_id WHERE o.source='renewal' AND o.status='pending' AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id=u.id AND n.template='order_created' AND JSON_UNQUOTE(JSON_EXTRACT(n.payload, '$.orderNumber'))=o.number)")
  await db.query("INSERT INTO notifications (public_id, user_id, email, template, payload) SELECT CONCAT('notification-', UUID()), u.id, u.email, 'expiry_reminder', JSON_OBJECT('subscriptionId', s.public_id, 'serviceName', s.service_name, 'expiresAt', DATE_FORMAT(s.expires_at, '%Y-%m-%d')) FROM subscriptions s JOIN users u ON u.customer_id=s.customer_id WHERE s.status='expiring' AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id=u.id AND n.template='expiry_reminder' AND JSON_UNQUOTE(JSON_EXTRACT(n.payload, '$.subscriptionId'))=s.public_id)")
  if (sender) await processNotificationBatch(new MySqlNotificationRepository(db), sender)
  return { released }
}
