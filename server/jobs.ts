import type { Pool, RowDataPacket } from 'mysql2/promise'
import { MySqlNotificationRepository } from './notifications/mailer.js'
import { processNotificationBatch, type NotificationSender } from './notifications/worker.js'
import { releaseExpiredReservations } from './order-integrity.js'
import { markDnsOperationsForReconciliation } from './dns-idempotency.js'
import { runDnsReconciliationBatch, type DnsReconciliationResult } from './dns-reconciliation.js'
import type { DnsProviderResolver } from './provider.js'
import { runDomainRemovalOutboxBatch, type DomainRemovalBatchResult } from './routes/domain-assets.js'

export async function runDomainRemovalJobs(db: Pool, providers: DnsProviderResolver, limit = 5): Promise<DomainRemovalBatchResult & { skipped?: boolean }> {
  const lock = await db.getConnection()
  let acquired = false
  try {
    const [rows] = await lock.query<(RowDataPacket & { acquired: number })[]>("SELECT GET_LOCK('chengyu_domain_removal_outbox', 0) AS acquired")
    if (Number(rows[0]?.acquired) !== 1) return { processed: 0, succeeded: 0, deferred: 0, skipped: true }
    acquired = true
    return await runDomainRemovalOutboxBatch(db, providers, limit)
  } finally {
    try { if (acquired) await lock.query("SELECT RELEASE_LOCK('chengyu_domain_removal_outbox')") } finally { lock.release() }
  }
}

export async function runDnsReconciliationJobs(db: Pool, providers: DnsProviderResolver, limit = 10): Promise<DnsReconciliationResult & { skipped?: boolean }> {
  const lock = await db.getConnection()
  let acquired = false
  try {
    const [rows] = await lock.query<(RowDataPacket & { acquired: number })[]>("SELECT GET_LOCK('chengyu_dns_reconciliation', 0) AS acquired")
    if (Number(rows[0]?.acquired) !== 1) return { processed: 0, succeeded: 0, retryable: 0, manualReview: 0, deferred: 0, skipped: true }
    acquired = true
    return await runDnsReconciliationBatch(db, providers, limit)
  } finally {
    try { if (acquired) await lock.query("SELECT RELEASE_LOCK('chengyu_dns_reconciliation')") } finally { lock.release() }
  }
}

export async function runNotificationJobs(db: Pool, sender: NotificationSender): Promise<{ skipped?: boolean }> {
  const lock = await db.getConnection()
  let acquired = false
  try {
    const [rows] = await lock.query<(RowDataPacket & { acquired: number })[]>("SELECT GET_LOCK('chengyu_notifications', 0) AS acquired")
    if (Number(rows[0]?.acquired) !== 1) return { skipped: true }
    acquired = true
    await processNotificationBatch(new MySqlNotificationRepository(db), sender)
    return {}
  } finally {
    try { if (acquired) await lock.query("SELECT RELEASE_LOCK('chengyu_notifications')") } finally { lock.release() }
  }
}

export async function runMaintenanceJobs(db: Pool, sender?: NotificationSender | null): Promise<{ released: number; skipped?: boolean }> {
  const lock = await db.getConnection()
  let acquired = false
  try {
    const [rows] = await lock.query<(RowDataPacket & { acquired: number })[]>("SELECT GET_LOCK('chengyu_dns_maintenance', 0) AS acquired")
    if (Number(rows[0]?.acquired) !== 1) return { released: 0, skipped: true }
    acquired = true
    const released = await releaseExpiredReservations(db)
    await markDnsOperationsForReconciliation(db)
    await db.query("UPDATE subscriptions SET status=CASE WHEN expires_at<UTC_DATE() THEN 'expired' WHEN expires_at<=DATE_ADD(UTC_DATE(), INTERVAL 30 DAY) THEN 'expiring' ELSE 'active' END WHERE status<>'expired' OR expires_at>=UTC_DATE()")
    await db.query("INSERT INTO orders (public_id, number, customer_id, domain_id, namespace_id, service_name, plan_kind, plan_id, cycle, amount, source, status, payment_method, payment_status, renewal_of) SELECT CONCAT('order-', UUID()), CONCAT('DNSR', DATE_FORMAT(UTC_TIMESTAMP(), '%Y%m%d%H%i%s'), LEFT(REPLACE(UUID(), '-', ''), 12)), s.customer_id, s.domain_id, n.id, s.service_name, s.plan_kind, p.id, s.cycle, IF(s.cycle='yearly', p.yearly_price, p.monthly_price), 'renewal', 'pending', COALESCE(current_order.payment_method, 'offline'), 'unpaid', s.order_id FROM subscriptions s JOIN plans p ON p.id=COALESCE(s.plan_id, (SELECT legacy_plan.id FROM plans legacy_plan WHERE legacy_plan.kind=s.plan_kind ORDER BY legacy_plan.sort_order, legacy_plan.id LIMIT 1)) JOIN orders current_order ON current_order.id=s.order_id LEFT JOIN domain_namespaces n ON n.subscription_id=s.id WHERE s.auto_renew=TRUE AND s.status IN ('expiring','expired') AND ((s.plan_kind='subdomain' AND n.id IS NOT NULL AND n.customer_id=s.customer_id AND n.status='active') OR (s.plan_kind='root' AND NOT EXISTS (SELECT 1 FROM domain_namespaces root_namespace WHERE root_namespace.domain_id=s.domain_id AND root_namespace.status IN ('reserved','active','suspended')) AND (EXISTS (SELECT 1 FROM root_domain_grants g WHERE g.domain_id=s.domain_id AND g.customer_id=s.customer_id AND g.status='active') OR (NOT EXISTS (SELECT 1 FROM root_domain_grants legacy_grant WHERE legacy_grant.domain_id=s.domain_id) AND EXISTS (SELECT 1 FROM domains legacy_domain WHERE legacy_domain.id=s.domain_id AND legacy_domain.customer_id=s.customer_id AND legacy_domain.subscription_id=s.id))))) AND NOT EXISTS (SELECT 1 FROM orders renewal WHERE renewal.renewal_of=s.order_id AND renewal.status IN ('pending','review','active'))")
    await db.query("INSERT INTO notifications (public_id, user_id, email, template, payload, dedupe_key) SELECT CONCAT('notification-', UUID()), u.id, u.email, 'order_created', JSON_OBJECT('orderNumber', o.number, 'serviceName', o.service_name, 'amount', o.amount), CONCAT('order_created:', o.id, ':', u.id) FROM orders o JOIN users u ON u.customer_id=o.customer_id WHERE o.source='renewal' AND o.status='pending' ON DUPLICATE KEY UPDATE dedupe_key=VALUES(dedupe_key)")
    await db.query("INSERT INTO notifications (public_id, user_id, email, template, payload, dedupe_key) SELECT CONCAT('notification-', UUID()), u.id, u.email, 'expiry_reminder', JSON_OBJECT('subscriptionId', s.public_id, 'serviceName', s.service_name, 'expiresAt', DATE_FORMAT(s.expires_at, '%Y-%m-%d')), CONCAT('expiry_reminder:', s.id, ':', DATE_FORMAT(s.expires_at, '%Y-%m-%d'), ':', u.id) FROM subscriptions s JOIN users u ON u.customer_id=s.customer_id WHERE s.status='expiring' ON DUPLICATE KEY UPDATE dedupe_key=VALUES(dedupe_key)")
    if (sender) await processNotificationBatch(new MySqlNotificationRepository(db), sender)
    return { released }
  } finally {
    try { if (acquired) await lock.query("SELECT RELEASE_LOCK('chengyu_dns_maintenance')") } finally { lock.release() }
  }
}
