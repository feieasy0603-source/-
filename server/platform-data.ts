import type { Pool, RowDataPacket } from 'mysql2/promise'
import { maskEmail, maskPhone, maskProof } from './admin-access.js'

type Queryable = Pick<Pool, 'query'>

export interface DashboardSummary {
  reviewOrderCount: number
  activeSubscriptionCount: number
  activeDomainCount: number
  expiringSubscriptionCount: number
  expiredSubscriptionCount: number
  confirmedRevenue: number
  errorDomainCount: number
  errorDomains: string[]
}

export interface DashboardSnapshot {
  dashboard: DashboardSummary
  lastSyncAt: string
}

const dashboardErrorSampleLimit = 10

function date(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return String(value ?? '').slice(0, 10)
}

function dateTime(value: unknown): string {
  if (value instanceof Date) return value.toISOString().replace('T', ' ').slice(0, 16)
  return String(value ?? '').replace('T', ' ').slice(0, 16)
}

export interface PageRequest { page: number; pageSize: number; query?: string; status?: string }
export interface PageResult<T> { items: T[]; page: number; pageSize: number; total: number; totalPages: number }

function pageResult<T>(items: T[], request: PageRequest, total: number): PageResult<T> {
  return { items, page: request.page, pageSize: request.pageSize, total, totalPages: Math.max(1, Math.ceil(total / request.pageSize)) }
}

function planRows(rows: RowDataPacket[]) {
  return rows.map(row => ({ id: row.public_id, kind: row.kind, name: row.name, description: row.description, monthlyPrice: Number(row.monthly_price), yearlyPrice: Number(row.yearly_price), recordLimit: row.record_limit === null ? null : Number(row.record_limit), maxHostDepth: row.max_host_depth === null ? null : Number(row.max_host_depth), status: row.status, sortOrder: Number(row.sort_order) }))
}

function activityRows(rows: RowDataPacket[]) {
  return rows.map(row => ({ id: `activity-${row.id}`, type: row.type, title: row.title, detail: row.detail, createdAt: dateTime(row.created_at) }))
}

export async function loadPlans(db: Queryable) {
  const [rows] = await db.query<RowDataPacket[]>('SELECT public_id, kind, name, description, monthly_price, yearly_price, record_limit, max_host_depth, status, sort_order FROM plans ORDER BY sort_order, id')
  return planRows(rows)
}

export async function loadDashboardSnapshot(db: Queryable): Promise<DashboardSnapshot> {
  const [[summaryRows], [errorRows]] = await Promise.all([
    db.query<RowDataPacket[]>("SELECT (SELECT COUNT(*) FROM orders WHERE status='review') AS review_order_count, (SELECT COUNT(*) FROM subscriptions WHERE status='active') AS active_subscription_count, (SELECT COUNT(DISTINCT domain_id) FROM subscriptions WHERE status='active') AS active_domain_count, (SELECT COUNT(*) FROM subscriptions WHERE expires_at BETWEEN UTC_DATE() AND DATE_ADD(UTC_DATE(), INTERVAL 30 DAY)) AS expiring_subscription_count, (SELECT COUNT(*) FROM subscriptions WHERE expires_at<UTC_DATE()) AS expired_subscription_count, (SELECT COALESCE(SUM(amount), 0) FROM payment_transactions WHERE status='success') AS confirmed_revenue, (SELECT COUNT(*) FROM domains WHERE status='error' AND removed_at IS NULL) AS error_domain_count, (SELECT MAX(synced_at) FROM domains WHERE removed_at IS NULL) AS latest_sync_at"),
    db.query<RowDataPacket[]>("SELECT name FROM domains WHERE status='error' AND removed_at IS NULL ORDER BY name LIMIT ?", [dashboardErrorSampleLimit]),
  ])
  const summary = summaryRows[0] ?? {}
  return {
    dashboard: {
      reviewOrderCount: Number(summary.review_order_count ?? 0),
      activeSubscriptionCount: Number(summary.active_subscription_count ?? 0),
      activeDomainCount: Number(summary.active_domain_count ?? 0),
      expiringSubscriptionCount: Number(summary.expiring_subscription_count ?? 0),
      expiredSubscriptionCount: Number(summary.expired_subscription_count ?? 0),
      confirmedRevenue: Number(summary.confirmed_revenue ?? 0),
      errorDomainCount: Number(summary.error_domain_count ?? 0),
      errorDomains: errorRows.map(row => String(row.name)),
    },
    lastSyncAt: dateTime(summary.latest_sync_at),
  }
}

export async function loadPlatformBootstrap(db: Pool) {
  const [[plans], [activities], dashboardSnapshot] = await Promise.all([
    db.query<RowDataPacket[]>('SELECT public_id, kind, name, description, monthly_price, yearly_price, record_limit, max_host_depth, status, sort_order FROM plans ORDER BY sort_order, id'),
    db.query<RowDataPacket[]>('SELECT id, type, title, detail, created_at FROM activities ORDER BY created_at DESC LIMIT 100'),
    loadDashboardSnapshot(db),
  ])
  return {
    plans: planRows(plans),
    customers: [],
    domains: [],
    orders: [],
    subscriptions: [],
    records: [],
    activities: activityRows(activities),
    ...dashboardSnapshot,
  }
}

export async function loadPlatformState(db: Queryable, collectionLimit = 100) {
  const [[plans], [customers], [domains], [orders], [subscriptions], [records], [activities], dashboardSnapshot] = await Promise.all([
    db.query<RowDataPacket[]>('SELECT public_id, kind, name, description, monthly_price, yearly_price, record_limit, max_host_depth, status, sort_order FROM plans ORDER BY sort_order, id'),
    db.query<RowDataPacket[]>('SELECT public_id, name, company, email, phone, status, created_at FROM customers ORDER BY id LIMIT ?', [collectionLimit]),
    db.query<RowDataPacket[]>('SELECT d.public_id, d.remote_id, d.name, d.status, d.registration_status, d.icp_number, d.registration_note, d.portal_visible, c.public_id AS customer_public_id, c.company AS customer_company, s.public_id AS subscription_public_id, d.record_count, d.synced_at, ds.public_id AS source_public_id, ds.name AS source_name, ds.provider AS source_provider, ds.status AS source_status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id LEFT JOIN customers c ON c.id = d.customer_id LEFT JOIN subscriptions s ON s.id = d.subscription_id WHERE d.removed_at IS NULL ORDER BY d.id LIMIT ?', [collectionLimit]),
    db.query<RowDataPacket[]>('SELECT o.public_id, o.number, c.public_id AS customer_public_id, c.name AS customer_name, c.company AS customer_company, d.public_id AS domain_public_id, d.name AS domain_name, o.service_name, o.plan_kind, p.public_id AS plan_public_id, p.name AS plan_name, o.cycle, o.amount, o.source, o.status, o.payment_method, o.payment_status, o.reservation_expires_at, o.created_at, o.payment_proof, ro.public_id AS renewal_public_id, (SELECT pt.status FROM payment_transactions pt WHERE pt.order_id=o.id ORDER BY pt.id DESC LIMIT 1) AS payment_transaction_status FROM orders o JOIN customers c ON c.id = o.customer_id JOIN domains d ON d.id = o.domain_id LEFT JOIN plans p ON p.id=o.plan_id LEFT JOIN orders ro ON ro.id = o.renewal_of ORDER BY o.created_at DESC LIMIT ?', [collectionLimit]),
    db.query<RowDataPacket[]>('SELECT s.public_id, o.public_id AS order_public_id, c.public_id AS customer_public_id, d.public_id AS domain_public_id, s.service_name, s.plan_kind, s.cycle, s.status, s.started_at, s.expires_at, s.auto_renew FROM subscriptions s JOIN orders o ON o.id = s.order_id JOIN customers c ON c.id = s.customer_id JOIN domains d ON d.id = s.domain_id ORDER BY s.created_at DESC LIMIT ?', [collectionLimit]),
    db.query<RowDataPacket[]>('SELECT r.public_id, d.public_id AS domain_public_id, r.remote_id, r.type, r.host, r.value, r.ttl, r.priority, r.enabled, r.updated_at, r.source FROM dns_records r JOIN domains d ON d.id = r.domain_id WHERE d.removed_at IS NULL ORDER BY r.updated_at DESC LIMIT ?', [collectionLimit]),
    db.query<RowDataPacket[]>('SELECT id, type, title, detail, created_at FROM activities ORDER BY created_at DESC LIMIT 100'),
    loadDashboardSnapshot(db),
  ])
  return {
    plans: planRows(plans),
    customers: customers.map(row => ({ id: row.public_id, name: row.name, company: row.company, email: maskEmail(row.email), phone: maskPhone(row.phone), status: row.status, createdAt: date(row.created_at) })),
    domains: domains.map(row => ({ id: row.public_id, remoteId: row.remote_id, name: row.name, status: row.status, registrationStatus: row.registration_status ?? 'unknown', icpNumber: row.icp_number ?? undefined, registrationNote: row.registration_note ?? undefined, portalVisible: Boolean(row.portal_visible), customerId: row.customer_public_id ?? undefined, customerCompany: row.customer_company ?? undefined, subscriptionId: row.subscription_public_id ?? undefined, recordCount: Number(row.record_count), syncedAt: dateTime(row.synced_at), sourceId: row.source_public_id ?? undefined, sourceName: row.source_name ?? undefined, sourceProvider: row.source_provider ?? undefined, sourceStatus: row.source_status ?? undefined })),
    orders: orders.map(row => orderRow(row)),
    subscriptions: subscriptions.map(row => ({ id: row.public_id, orderId: row.order_public_id, customerId: row.customer_public_id, domainId: row.domain_public_id, serviceName: row.service_name, plan: row.plan_kind, cycle: row.cycle, status: row.status, startedAt: date(row.started_at), expiresAt: date(row.expires_at), autoRenew: Boolean(row.auto_renew) })),
    records: records.map(row => ({ id: row.public_id, domainId: row.domain_public_id, remoteId: row.remote_id, type: row.type, host: row.host, value: row.value, ttl: Number(row.ttl), priority: row.priority === null ? undefined : Number(row.priority), enabled: Boolean(row.enabled), updatedAt: dateTime(row.updated_at), source: row.source })),
    activities: activityRows(activities),
    ...dashboardSnapshot,
  }
}

function orderRow(row: RowDataPacket) { return { id: row.public_id, number: row.number, customerId: row.customer_public_id, customerName: row.customer_name, customerCompany: row.customer_company, domainId: row.domain_public_id, domainName: row.domain_name, serviceName: row.service_name, plan: row.plan_kind, planId: row.plan_public_id ?? undefined, planName: row.plan_name ?? undefined, cycle: row.cycle, amount: Number(row.amount), source: row.source, status: row.status, paymentMethod: row.payment_method ?? undefined, paymentStatus: row.payment_status, paymentTransactionStatus: row.payment_transaction_status ?? undefined, reservationExpiresAt: row.reservation_expires_at ? dateTime(row.reservation_expires_at) : undefined, createdAt: dateTime(row.created_at), paymentProof: maskProof(row.payment_proof), renewalOf: row.renewal_public_id ?? undefined } }

export async function loadCustomersPage(db: Pool, request: PageRequest) {
  const query = String(request.query ?? '').trim(); const offset = (request.page - 1) * request.pageSize
  const search = `${query}%`
  const where = query ? ' WHERE c.name LIKE ? OR c.company LIKE ? OR c.email LIKE ?' : ''
  const filters = query ? [search, search, search] : []
  const [[rows], [counts]] = await Promise.all([
    db.query<RowDataPacket[]>('SELECT c.public_id, c.name, c.company, c.email, c.phone, c.status, c.created_at, COUNT(DISTINCT d.id) AS domain_count, COUNT(DISTINCT o.id) AS order_count, MAX(u.admin_id IS NOT NULL) AS admin_identity FROM customers c LEFT JOIN domains d ON d.customer_id=c.id AND d.removed_at IS NULL LEFT JOIN orders o ON o.customer_id=c.id LEFT JOIN users u ON u.customer_id=c.id' + where + ' GROUP BY c.id ORDER BY c.id LIMIT ? OFFSET ?', [...filters, request.pageSize, offset]),
    db.query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM customers c' + where, filters),
  ])
  return pageResult(rows.map(row => ({ id: row.public_id, name: row.name, company: row.company, email: maskEmail(row.email), phone: maskPhone(row.phone), status: row.status, createdAt: date(row.created_at), domainCount: Number(row.domain_count), orderCount: Number(row.order_count), adminIdentity: Boolean(row.admin_identity) })), request, Number(counts[0]?.total ?? 0))
}

export async function loadDomainsPage(db: Pool, request: PageRequest) {
  const query = String(request.query ?? '').trim(); const search = `${query}%`; const offset = (request.page - 1) * request.pageSize
  const status = request.status && request.status !== 'all' ? request.status : null
  const filters = [...(query ? [search] : []), ...(status ? [status] : [])]
  const where = ' WHERE d.removed_at IS NULL' + (query ? ' AND d.name LIKE ?' : '') + (status ? ' AND d.status=?' : '')
  const [[rows], [counts]] = await Promise.all([
    db.query<RowDataPacket[]>("SELECT d.public_id, d.remote_id, d.name, d.status, d.registration_status, d.icp_number, d.registration_note, d.portal_visible, c.public_id AS customer_public_id, c.company AS customer_company, s.public_id AS subscription_public_id, d.record_count, d.synced_at, ds.public_id AS source_public_id, ds.name AS source_name, ds.provider AS source_provider, ds.status AS source_status, removal.status AS removal_status, removal.last_error AS removal_last_error, (SELECT COUNT(*) FROM orders o WHERE o.domain_id=d.id) AS order_count, (SELECT COUNT(*) FROM subscriptions sub WHERE sub.domain_id=d.id) AS subscription_count FROM domains d JOIN domain_sources ds ON ds.id=d.source_id LEFT JOIN customers c ON c.id=d.customer_id LEFT JOIN subscriptions s ON s.id=d.subscription_id LEFT JOIN domain_removal_jobs removal ON removal.domain_id=d.id AND removal.status IN ('pending','processing')" + where + ' ORDER BY d.id LIMIT ? OFFSET ?', [...filters, request.pageSize, offset]),
    db.query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM domains d' + where, filters),
  ])
  return pageResult(rows.map(row => ({ id: row.public_id, remoteId: row.remote_id, name: row.name, status: row.status, registrationStatus: row.registration_status ?? 'unknown', icpNumber: row.icp_number ?? undefined, registrationNote: row.registration_note ?? undefined, portalVisible: Boolean(row.portal_visible), customerId: row.customer_public_id ?? undefined, customerCompany: row.customer_company ?? undefined, subscriptionId: row.subscription_public_id ?? undefined, recordCount: Number(row.record_count), syncedAt: dateTime(row.synced_at), sourceId: row.source_public_id, sourceName: row.source_name, sourceProvider: row.source_provider, sourceStatus: row.source_status, ...(row.removal_status ? { removalStatus: row.removal_status, removalLastError: row.removal_last_error ?? undefined } : {}), orderCount: Number(row.order_count), subscriptionCount: Number(row.subscription_count) })), request, Number(counts[0]?.total ?? 0))
}

export async function loadOrdersPage(db: Pool, request: PageRequest) {
  const query = String(request.query ?? '').trim(); const offset = (request.page - 1) * request.pageSize
  const search = `${query}%`
  const status = request.status && request.status !== 'all' ? request.status : null
  const searchWhere = query ? ' AND (o.number LIKE ? OR o.service_name LIKE ? OR o.customer_id IN (SELECT sc.id FROM customers sc WHERE sc.company LIKE ? OR sc.name LIKE ? OR sc.email LIKE ?) OR o.domain_id IN (SELECT sd.id FROM domains sd WHERE sd.name LIKE ?) OR o.plan_id IN (SELECT sp.id FROM plans sp WHERE sp.name LIKE ?))' : ''
  const from = ' FROM orders o JOIN customers c ON c.id=o.customer_id JOIN domains d ON d.id=o.domain_id LEFT JOIN plans p ON p.id=o.plan_id LEFT JOIN orders ro ON ro.id=o.renewal_of WHERE 1=1' + searchWhere + (status ? ' AND o.status=?' : '')
  const filters = [...(query ? [search, search, search, search, search, search, search] : []), ...(status ? [status] : [])]
  const [[rows], [counts]] = await Promise.all([
    db.query<RowDataPacket[]>('SELECT o.public_id, o.number, c.public_id AS customer_public_id, c.name AS customer_name, c.company AS customer_company, d.public_id AS domain_public_id, d.name AS domain_name, o.service_name, o.plan_kind, p.public_id AS plan_public_id, p.name AS plan_name, o.cycle, o.amount, o.source, o.status, o.payment_method, o.payment_status, o.reservation_expires_at, o.created_at, o.payment_proof, ro.public_id AS renewal_public_id, (SELECT pt.status FROM payment_transactions pt WHERE pt.order_id=o.id ORDER BY pt.id DESC LIMIT 1) AS payment_transaction_status' + from + ' ORDER BY o.created_at DESC LIMIT ? OFFSET ?', [...filters, request.pageSize, offset]),
    db.query<RowDataPacket[]>('SELECT COUNT(*) AS total' + from, filters),
  ])
  return pageResult(rows.map(orderRow), request, Number(counts[0]?.total ?? 0))
}
