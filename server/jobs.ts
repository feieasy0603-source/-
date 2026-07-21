import type { Pool, ResultSetHeader } from 'mysql2/promise'
import { MySqlNotificationRepository } from './notifications/mailer.js'
import { processNotificationBatch, type NotificationSender } from './notifications/worker.js'

export async function runMaintenanceJobs(db: Pool, sender?: NotificationSender | null): Promise<{ released: number }> {
  const [released] = await db.query<ResultSetHeader>("UPDATE orders o JOIN domain_namespaces n ON n.order_id=o.id SET o.status='cancelled', o.payment_status='failed', n.status='released', n.order_id=NULL, n.reserved_until=NULL WHERE o.status='pending' AND o.reservation_expires_at<=UTC_TIMESTAMP(6) AND n.status='reserved'")
  if (released.affectedRows) await db.query("INSERT INTO activities (type, title, detail) VALUES ('order', '超时命名空间已释放', ?)", [`释放 ${released.affectedRows} 个待付款订单`])
  await db.query("UPDATE subscriptions SET status=CASE WHEN expires_at<UTC_DATE() THEN 'expired' WHEN expires_at<=DATE_ADD(UTC_DATE(), INTERVAL 7 DAY) THEN 'expiring' ELSE 'active' END WHERE status<>'expired' OR expires_at>=UTC_DATE()")
  if (sender) await processNotificationBatch(new MySqlNotificationRepository(db), sender)
  return { released: released.affectedRows }
}
