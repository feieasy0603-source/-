import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { MySqlNotificationRepository } from './notifications/mailer.js'
import { processNotificationBatch, type NotificationSender } from './notifications/worker.js'
import { releaseExpiredReservations } from './order-integrity.js'
import { markDnsOperationsForReconciliation } from './dns-idempotency.js'
import { runDnsReconciliationBatch, type DnsReconciliationResult } from './dns-reconciliation.js'
import type { DnsProviderResolver } from './provider.js'
import { runDomainRemovalOutboxBatch, type DomainRemovalBatchResult } from './routes/domain-assets.js'
import type { JobAlertReporter } from './operations-alerts.js'

async function jobStarted(db: Pool, name: string): Promise<number> {
  const started = Date.now()
  await db.query('INSERT INTO background_job_status (job_name, running, last_started_at, last_error) VALUES (?, TRUE, UTC_TIMESTAMP(6), NULL) ON DUPLICATE KEY UPDATE running=TRUE, last_started_at=VALUES(last_started_at), last_error=NULL', [name])
  return started
}

async function jobSucceeded(db: Pool, name: string, started: number, processed: number, detail: unknown): Promise<void> {
  await db.query('UPDATE background_job_status SET running=FALSE, last_finished_at=UTC_TIMESTAMP(6), last_succeeded_at=UTC_TIMESTAMP(6), last_error=NULL, consecutive_failures=0, last_processed_count=?, last_duration_ms=?, last_detail=? WHERE job_name=?', [Math.max(0, processed), Math.max(0, Date.now() - started), JSON.stringify(detail), name])
}

async function jobFailed(db: Pool, name: string, started: number, error: unknown, alerts?: JobAlertReporter): Promise<void> {
  const message = error instanceof Error ? error.message : String(error)
  await db.query('INSERT INTO background_job_status (job_name, running, last_started_at, last_finished_at, last_error, consecutive_failures, last_duration_ms) VALUES (?, FALSE, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6), ?, 1, ?) ON DUPLICATE KEY UPDATE running=FALSE, last_finished_at=UTC_TIMESTAMP(6), last_error=VALUES(last_error), consecutive_failures=consecutive_failures+1, last_duration_ms=VALUES(last_duration_ms)', [name, message.slice(0, 1000), Math.max(0, Date.now() - started)]).catch(() => undefined)
  await alerts?.reportJobFailure(name, error).catch(() => undefined)
}

export async function runDomainRemovalJobs(db: Pool, providers: DnsProviderResolver, limit = 5, alerts?: JobAlertReporter): Promise<DomainRemovalBatchResult & { skipped?: boolean }> {
  const lock = await db.getConnection()
  let acquired = false
  try {
    const [rows] = await lock.query<(RowDataPacket & { acquired: number })[]>("SELECT GET_LOCK('chengyu_domain_removal_outbox', 0) AS acquired")
    if (Number(rows[0]?.acquired) !== 1) return { processed: 0, succeeded: 0, deferred: 0, skipped: true }
    acquired = true
    const started = await jobStarted(db, 'domain_removal')
    try { const result = await runDomainRemovalOutboxBatch(db, providers, limit); await jobSucceeded(db, 'domain_removal', started, result.processed, result); return result }
    catch (error) { await jobFailed(db, 'domain_removal', started, error, alerts); throw error }
  } finally {
    try { if (acquired) await lock.query("SELECT RELEASE_LOCK('chengyu_domain_removal_outbox')") } finally { lock.release() }
  }
}

export async function runDnsReconciliationJobs(db: Pool, providers: DnsProviderResolver, limit = 10, alerts?: JobAlertReporter): Promise<DnsReconciliationResult & { skipped?: boolean }> {
  const lock = await db.getConnection()
  let acquired = false
  try {
    const [rows] = await lock.query<(RowDataPacket & { acquired: number })[]>("SELECT GET_LOCK('chengyu_dns_reconciliation', 0) AS acquired")
    if (Number(rows[0]?.acquired) !== 1) return { processed: 0, succeeded: 0, retryable: 0, manualReview: 0, deferred: 0, skipped: true }
    acquired = true
    const started = await jobStarted(db, 'dns_reconciliation')
    try { const result = await runDnsReconciliationBatch(db, providers, limit); await jobSucceeded(db, 'dns_reconciliation', started, result.processed, result); return result }
    catch (error) { await jobFailed(db, 'dns_reconciliation', started, error, alerts); throw error }
  } finally {
    try { if (acquired) await lock.query("SELECT RELEASE_LOCK('chengyu_dns_reconciliation')") } finally { lock.release() }
  }
}

export async function runNotificationJobs(db: Pool, sender: NotificationSender, alerts?: JobAlertReporter): Promise<{ claimed?: number; sent?: number; retried?: number; failed?: number; skipped?: boolean }> {
  const lock = await db.getConnection()
  let acquired = false
  try {
    const [rows] = await lock.query<(RowDataPacket & { acquired: number })[]>("SELECT GET_LOCK('chengyu_notifications', 0) AS acquired")
    if (Number(rows[0]?.acquired) !== 1) return { skipped: true }
    acquired = true
    const started = await jobStarted(db, 'notifications')
    try { const result = await processNotificationBatch(new MySqlNotificationRepository(db), sender); await jobSucceeded(db, 'notifications', started, result.claimed, result); return result }
    catch (error) { await jobFailed(db, 'notifications', started, error, alerts); throw error }
  } finally {
    try { if (acquired) await lock.query("SELECT RELEASE_LOCK('chengyu_notifications')") } finally { lock.release() }
  }
}

export async function runMaintenanceJobs(db: Pool, sender?: NotificationSender | null, alerts?: JobAlertReporter): Promise<{ released: number; skipped?: boolean }> {
  const lock = await db.getConnection()
  let acquired = false
  let jobStart = Date.now()
  try {
    const [rows] = await lock.query<(RowDataPacket & { acquired: number })[]>("SELECT GET_LOCK('chengyu_dns_maintenance', 0) AS acquired")
    if (Number(rows[0]?.acquired) !== 1) return { released: 0, skipped: true }
    acquired = true
    const started = await jobStarted(db, 'maintenance'); jobStart = started
    await db.query("INSERT INTO maintenance_job_state (job_name, last_started_at, last_error) VALUES ('maintenance', UTC_TIMESTAMP(6), NULL) ON DUPLICATE KEY UPDATE last_started_at=VALUES(last_started_at), last_error=NULL")
    const released = await releaseExpiredReservations(db)
    await markDnsOperationsForReconciliation(db)
    await db.query("UPDATE subscriptions SET status=CASE WHEN expires_at<UTC_DATE() THEN 'expired' WHEN expires_at<=DATE_ADD(UTC_DATE(), INTERVAL 30 DAY) THEN 'expiring' ELSE 'active' END WHERE status<>'expired' OR expires_at>=UTC_DATE()")
    await db.query("INSERT IGNORE INTO orders (public_id, number, customer_id, domain_id, namespace_id, service_name, plan_kind, plan_id, cycle, amount, source, status, payment_method, payment_status, renewal_of) SELECT CONCAT('order-', UUID()), CONCAT('DNSR', DATE_FORMAT(UTC_TIMESTAMP(), '%Y%m%d%H%i%s'), LEFT(REPLACE(UUID(), '-', ''), 12)), s.customer_id, s.domain_id, n.id, s.service_name, s.plan_kind, p.id, s.cycle, IF(s.cycle='yearly', p.yearly_price, p.monthly_price), 'renewal', 'pending', COALESCE(current_order.payment_method, 'offline'), 'unpaid', s.order_id FROM subscriptions s JOIN plans p ON p.id=COALESCE(s.plan_id, (SELECT legacy_plan.id FROM plans legacy_plan WHERE legacy_plan.kind=s.plan_kind ORDER BY legacy_plan.sort_order, legacy_plan.id LIMIT 1)) JOIN orders current_order ON current_order.id=s.order_id LEFT JOIN domain_namespaces n ON n.subscription_id=s.id WHERE s.auto_renew=TRUE AND s.status IN ('expiring','expired') AND ((s.plan_kind='subdomain' AND n.id IS NOT NULL AND n.customer_id=s.customer_id AND n.status='active') OR (s.plan_kind='root' AND (EXISTS (SELECT 1 FROM root_domain_grants g WHERE g.domain_id=s.domain_id AND g.customer_id=s.customer_id AND g.status='active') OR (NOT EXISTS (SELECT 1 FROM root_domain_grants legacy_grant WHERE legacy_grant.domain_id=s.domain_id) AND EXISTS (SELECT 1 FROM domains legacy_domain WHERE legacy_domain.id=s.domain_id AND legacy_domain.customer_id=s.customer_id AND legacy_domain.subscription_id=s.id))))) AND NOT EXISTS (SELECT 1 FROM orders renewal WHERE renewal.renewal_of=s.order_id AND renewal.status IN ('pending','review','active'))")
    await db.query("INSERT INTO notifications (public_id, user_id, email, template, payload, dedupe_key) SELECT CONCAT('notification-', UUID()), u.id, u.email, 'order_created', JSON_OBJECT('orderNumber', o.number, 'serviceName', o.service_name, 'amount', o.amount), CONCAT('order_created:', o.id, ':', u.id) FROM orders o JOIN users u ON u.customer_id=o.customer_id WHERE o.source='renewal' AND o.status='pending' ON DUPLICATE KEY UPDATE dedupe_key=VALUES(dedupe_key)")
    await db.query("INSERT INTO notifications (public_id, user_id, email, template, payload, dedupe_key) SELECT CONCAT('notification-', UUID()), u.id, u.email, 'expiry_reminder', JSON_OBJECT('subscriptionId', s.public_id, 'serviceName', s.service_name, 'expiresAt', DATE_FORMAT(s.expires_at, '%Y-%m-%d')), CONCAT('expiry_reminder:', s.id, ':', DATE_FORMAT(s.expires_at, '%Y-%m-%d'), ':', u.id) FROM subscriptions s JOIN users u ON u.customer_id=s.customer_id WHERE s.status='expiring' ON DUPLICATE KEY UPDATE dedupe_key=VALUES(dedupe_key)")
    if (sender) await processNotificationBatch(new MySqlNotificationRepository(db), sender)
    const [cleanupClaim] = await db.query<ResultSetHeader>("UPDATE maintenance_job_state SET last_cleanup_at=UTC_TIMESTAMP(6) WHERE job_name='maintenance' AND (last_cleanup_at IS NULL OR last_cleanup_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 DAY))")
    const cleanup = cleanupClaim.affectedRows === 1 ? await cleanupOperationalData(db) : { total: 0, incomplete: false }
    const cleaned = cleanup.total
    if (cleanup.incomplete) await db.query("UPDATE maintenance_job_state SET last_cleanup_at=NULL WHERE job_name='maintenance'")
    await db.query("UPDATE maintenance_job_state SET last_finished_at=UTC_TIMESTAMP(6), last_succeeded_at=UTC_TIMESTAMP(6), last_error=NULL, last_released_orders=? WHERE job_name='maintenance'", [released])
    await jobSucceeded(db, 'maintenance', started, released + cleaned, { releasedOrders: released, cleanedRows: cleaned })
    await alerts?.evaluateOperationalHealth().catch(() => undefined)
    if (released > 0) await db.query("INSERT INTO activities (type, title, detail) VALUES ('order', '维护任务释放过期订单', ?)", [`释放订单 ${released} 个`])
    return { released }
  } catch (error) {
    const message = error instanceof Error ? error.message : '维护任务失败'
    await db.query("UPDATE maintenance_job_state SET last_finished_at=UTC_TIMESTAMP(6), last_error=? WHERE job_name='maintenance'", [message.slice(0, 1000)]).catch(() => undefined)
    await db.query("INSERT INTO activities (type, title, detail) VALUES ('sync', '维护任务执行失败', ?)", [message.slice(0, 1000)]).catch(() => undefined)
    await jobFailed(db, 'maintenance', jobStart, error, alerts)
    throw error
  } finally {
    try { if (acquired) await lock.query("SELECT RELEASE_LOCK('chengyu_dns_maintenance')") } finally { lock.release() }
  }
}

async function cleanupOperationalData(db: Pool): Promise<{ total: number; incomplete: boolean }> {
  const statements = [
    'DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 30 DAY)) OR expires_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 30 DAY) LIMIT 1000',
    'DELETE FROM user_sessions WHERE (revoked_at IS NOT NULL AND revoked_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 30 DAY)) OR expires_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 30 DAY) LIMIT 1000',
    'DELETE FROM verification_codes WHERE expires_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 7 DAY) LIMIT 1000',
    'DELETE FROM pending_registrations WHERE expires_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 7 DAY) LIMIT 1000',
    "DELETE FROM notifications WHERE status IN ('sent','failed') AND updated_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 90 DAY) LIMIT 1000",
    'DELETE FROM audit_logs WHERE created_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 365 DAY) LIMIT 1000',
    'DELETE FROM activities WHERE created_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 90 DAY) LIMIT 1000',
  ]
  const deadline = Date.now() + 2_000; let total = 0; let incomplete = false
  for (const statement of statements) {
    if (Date.now() >= deadline) { incomplete = true; break }
    let drained = false
    for (let batch = 0; batch < 20 && Date.now() < deadline; batch += 1) {
      const [result] = await db.query<ResultSetHeader>(statement); total += result.affectedRows
      if (result.affectedRows < 1000) { drained = true; break }
    }
    if (!drained) incomplete = true
  }
  return { total, incomplete }
}
