import type { Pool, RowDataPacket } from 'mysql2/promise'

export interface DashboardSummary {
  reviewOrderCount: number
  activeSubscriptionCount: number
  activeDomainCount: number
  expiringSubscriptionCount: number
  expiredSubscriptionCount: number
  confirmedRevenue: number
  errorDomains: string[]
}

function date(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return String(value ?? '').slice(0, 10)
}

function dateTime(value: unknown): string {
  if (value instanceof Date) return value.toISOString().replace('T', ' ').slice(0, 16)
  return String(value ?? '').replace('T', ' ').slice(0, 16)
}

export async function loadPlatformState(db: Pool) {
  const [[plans], [customers], [domains], [orders], [subscriptions], [records], [activities], [summaryRows], [errorRows]] = await Promise.all([
    db.query<RowDataPacket[]>('SELECT public_id, kind, name, description, monthly_price, yearly_price, record_limit FROM plans ORDER BY id'),
    db.query<RowDataPacket[]>('SELECT public_id, name, company, email, phone, status, created_at FROM customers ORDER BY id'),
    db.query<RowDataPacket[]>('SELECT d.public_id, d.remote_id, d.name, d.status, c.public_id AS customer_public_id, s.public_id AS subscription_public_id, d.record_count, d.synced_at, ds.public_id AS source_public_id, ds.name AS source_name, ds.provider AS source_provider, ds.status AS source_status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id LEFT JOIN customers c ON c.id = d.customer_id LEFT JOIN subscriptions s ON s.id = d.subscription_id WHERE d.removed_at IS NULL ORDER BY d.id'),
    db.query<RowDataPacket[]>('SELECT o.public_id, o.number, c.public_id AS customer_public_id, d.public_id AS domain_public_id, o.service_name, o.plan_kind, o.cycle, o.amount, o.source, o.status, o.payment_method, o.payment_status, o.reservation_expires_at, o.created_at, o.payment_proof, ro.public_id AS renewal_public_id FROM orders o JOIN customers c ON c.id = o.customer_id JOIN domains d ON d.id = o.domain_id LEFT JOIN orders ro ON ro.id = o.renewal_of ORDER BY o.created_at DESC'),
    db.query<RowDataPacket[]>('SELECT s.public_id, o.public_id AS order_public_id, c.public_id AS customer_public_id, d.public_id AS domain_public_id, s.service_name, s.plan_kind, s.cycle, s.status, s.started_at, s.expires_at, s.auto_renew FROM subscriptions s JOIN orders o ON o.id = s.order_id JOIN customers c ON c.id = s.customer_id JOIN domains d ON d.id = s.domain_id ORDER BY s.created_at DESC'),
    db.query<RowDataPacket[]>('SELECT r.public_id, d.public_id AS domain_public_id, r.remote_id, r.type, r.host, r.value, r.ttl, r.priority, r.enabled, r.updated_at, r.source FROM dns_records r JOIN domains d ON d.id = r.domain_id WHERE d.removed_at IS NULL ORDER BY r.updated_at DESC'),
    db.query<RowDataPacket[]>('SELECT id, type, title, detail, created_at FROM activities ORDER BY created_at DESC LIMIT 100'),
    db.query<RowDataPacket[]>("SELECT (SELECT COUNT(*) FROM orders WHERE status='review') AS review_order_count, (SELECT COUNT(*) FROM subscriptions WHERE status='active') AS active_subscription_count, (SELECT COUNT(DISTINCT domain_id) FROM subscriptions WHERE status='active') AS active_domain_count, (SELECT COUNT(*) FROM subscriptions WHERE expires_at BETWEEN UTC_DATE() AND DATE_ADD(UTC_DATE(), INTERVAL 30 DAY)) AS expiring_subscription_count, (SELECT COUNT(*) FROM subscriptions WHERE expires_at<UTC_DATE()) AS expired_subscription_count, (SELECT COALESCE(SUM(amount), 0) FROM payment_transactions WHERE status='success') AS confirmed_revenue"),
    db.query<RowDataPacket[]>("SELECT name FROM domains WHERE status='error' AND removed_at IS NULL ORDER BY name"),
  ])
  const latestSync = domains.map(row => dateTime(row.synced_at)).sort().reverse()[0] ?? ''
  const summary = summaryRows[0] ?? {}
  const dashboard: DashboardSummary = {
    reviewOrderCount: Number(summary.review_order_count ?? 0),
    activeSubscriptionCount: Number(summary.active_subscription_count ?? 0),
    activeDomainCount: Number(summary.active_domain_count ?? 0),
    expiringSubscriptionCount: Number(summary.expiring_subscription_count ?? 0),
    expiredSubscriptionCount: Number(summary.expired_subscription_count ?? 0),
    confirmedRevenue: Number(summary.confirmed_revenue ?? 0),
    errorDomains: errorRows.map(row => String(row.name)),
  }
  return {
    plans: plans.map(row => ({ id: row.kind, name: row.name, description: row.description, monthlyPrice: Number(row.monthly_price), yearlyPrice: Number(row.yearly_price), recordLimit: Number(row.record_limit) })),
    customers: customers.map(row => ({ id: row.public_id, name: row.name, company: row.company, email: row.email, phone: row.phone, status: row.status, createdAt: date(row.created_at) })),
    domains: domains.map(row => ({ id: row.public_id, remoteId: row.remote_id, name: row.name, status: row.status, customerId: row.customer_public_id ?? undefined, subscriptionId: row.subscription_public_id ?? undefined, recordCount: Number(row.record_count), syncedAt: dateTime(row.synced_at), sourceId: row.source_public_id ?? undefined, sourceName: row.source_name ?? undefined, sourceProvider: row.source_provider ?? undefined, sourceStatus: row.source_status ?? undefined })),
    orders: orders.map(row => ({ id: row.public_id, number: row.number, customerId: row.customer_public_id, domainId: row.domain_public_id, serviceName: row.service_name, plan: row.plan_kind, cycle: row.cycle, amount: Number(row.amount), source: row.source, status: row.status, paymentMethod: row.payment_method ?? undefined, paymentStatus: row.payment_status, reservationExpiresAt: row.reservation_expires_at ? dateTime(row.reservation_expires_at) : undefined, createdAt: dateTime(row.created_at), paymentProof: row.payment_proof ?? undefined, renewalOf: row.renewal_public_id ?? undefined })),
    subscriptions: subscriptions.map(row => ({ id: row.public_id, orderId: row.order_public_id, customerId: row.customer_public_id, domainId: row.domain_public_id, serviceName: row.service_name, plan: row.plan_kind, cycle: row.cycle, status: row.status, startedAt: date(row.started_at), expiresAt: date(row.expires_at), autoRenew: Boolean(row.auto_renew) })),
    records: records.map(row => ({ id: row.public_id, domainId: row.domain_public_id, remoteId: row.remote_id, type: row.type, host: row.host, value: row.value, ttl: Number(row.ttl), priority: row.priority === null ? undefined : Number(row.priority), enabled: Boolean(row.enabled), updatedAt: dateTime(row.updated_at), source: row.source })),
    activities: activities.map(row => ({ id: `activity-${row.id}`, type: row.type, title: row.title, detail: row.detail, createdAt: dateTime(row.created_at) })),
    lastSyncAt: latestSync,
    dashboard,
  }
}
