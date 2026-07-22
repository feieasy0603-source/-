# Order Integrity And Operations Truth Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (- [ ]) syntax for tracking.

**Goal:** Make order creation, resource reservation, payment activation, payment availability, dashboard metrics, and legacy-domain removal match persisted business state.

**Architecture:** Keep the existing MySQL model. The existing domain_namespaces and root_domain_grants tables remain the exclusive resource reservations. A new server-side order-integrity module owns reservation policy, safe creation, activation preconditions, and release behavior; routes only authenticate, validate request shape, and invoke it. Bootstrap returns a server-computed dashboard summary so the admin app never invents business metrics from presentation data.

**Tech Stack:** TypeScript, Express 5, MySQL 8 with mysql2, React, Vite, Vitest, Supertest.

## Global Constraints

- Do not print, persist, or expose AccessKey values, secrets, .env values, payment private keys, or credential-vault values.
- Never call a DNS provider while removing a domain asset. The operation remains local SQL only.
- Do not add migrations or tables. Reuse orders.reservation_expires_at, domain_namespaces, and root_domain_grants.
- New managed services and payment activation require an Aliyun source with connected status.
- Lock every state-bearing order, domain, namespace, grant, and subscription with FOR UPDATE before a transition.
- Customer orders use persisted plan prices. Only the admin route may override a non-negative amount.
- Checkout holds last 30 minutes. Offline review and administrator-created review orders hold resources for 24 hours. Renewals reserve no new resource.
- Preserve paid orders, subscriptions, audits, and remote DNS data. Only unpaid pending or review orders can be cancelled or released.
- Use test-driven development: write a failing focused test, run it, implement the minimum behavior, rerun it, then commit.

## File Structure

- Create: server/order-integrity.ts - lifecycle policy, reservation, activation preconditions, and release helpers.
- Create: server/order-integrity.test.ts - isolated lifecycle policy tests.
- Create: server/jobs.test.ts - hold release and expiry-window tests.
- Modify: server/payment/orders.ts and server/payment/mysql.ts - payment activation against locked resources.
- Modify: server/routes/platform.ts, server/routes/portal-domains.ts, and server/routes/grants.ts - use centralized order creation and cancellation.
- Modify: server/routes/payments.ts and server/app.ts - expose and enforce the current payment capability.
- Modify: server/jobs.ts and server/platform-data.ts - real maintenance state and dashboard summary.
- Modify: server/routes/domain-assets.ts and server/domain-assets.test.ts - safe removal of orphaned assignment fields.
- Modify: server/e2e.test.ts, server/routes.test.ts, and server/payment/alipay.test.ts - route and integration regression coverage.
- Modify: src/domain/types.ts, src/data/seed.ts, src/api/client.ts, and src/api/client.test.ts - typed API contracts.
- Modify: src/apps/PortalApp.tsx, src/apps/AdminApp.tsx, src/pages/admin/AdminOrders.tsx, src/pages/admin/AdminDashboard.tsx, and src/apps/entries.test.tsx - dynamic payment and truthful admin UI.

---

### Task 1: Establish Testable Lifecycle Policy

**Files:**
- Create: server/order-integrity.ts
- Create: server/order-integrity.test.ts

**Interfaces:**
- Produces CHECKOUT_HOLD_MINUTES, REVIEW_HOLD_MINUTES, isReservationOrder, reviewReservationSql, and paymentMethods.
- Later tasks use these exports instead of route-local 30-minute, 24-hour, and payment defaults.

- [ ] **Step 1: Write the failing policy tests**

~~~ts
import { describe, expect, it } from 'vitest'
import {
  CHECKOUT_HOLD_MINUTES,
  REVIEW_HOLD_MINUTES,
  isReservationOrder,
  paymentMethods,
  reviewReservationSql,
} from './order-integrity.js'

describe('order integrity policy', () => {
  it('uses a 30 minute checkout hold and a 24 hour review hold', () => {
    expect(CHECKOUT_HOLD_MINUTES).toBe(30)
    expect(REVIEW_HOLD_MINUTES).toBe(24 * 60)
    expect(reviewReservationSql()).toBe('DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1440 MINUTE)')
  })

  it('does not reserve new inventory for renewals', () => {
    expect(isReservationOrder({ source: 'customer', plan: 'subdomain', renewalOf: null })).toBe(true)
    expect(isReservationOrder({ source: 'admin', plan: 'root', renewalOf: null })).toBe(true)
    expect(isReservationOrder({ source: 'renewal', plan: 'root', renewalOf: 11 })).toBe(false)
  })

  it('only exposes Alipay when configured', () => {
    expect(paymentMethods(false)).toEqual(['offline'])
    expect(paymentMethods(true)).toEqual(['alipay', 'offline'])
  })
})
~~~

- [ ] **Step 2: Run the test to verify it fails**

Run: npm test -- --run server/order-integrity.test.ts

Expected: FAIL because server/order-integrity.ts does not exist.

- [ ] **Step 3: Implement the policy module**

~~~ts
export const CHECKOUT_HOLD_MINUTES = 30
export const REVIEW_HOLD_MINUTES = 24 * 60

export type ManagedPaymentMethod = 'alipay' | 'offline'
export type ManagedPlan = 'root' | 'subdomain'
export type ManagedSource = 'customer' | 'admin' | 'renewal'

export function paymentMethods(alipayAvailable: boolean): ManagedPaymentMethod[] {
  return alipayAvailable ? ['alipay', 'offline'] : ['offline']
}

export function isReservationOrder(input: { source: ManagedSource; plan: ManagedPlan; renewalOf: number | null }): boolean {
  return input.source !== 'renewal' && input.renewalOf === null
}

export function reviewReservationSql(): string {
  return 'DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1440 MINUTE)'
}
~~~

- [ ] **Step 4: Run the test to verify it passes**

Run: npm test -- --run server/order-integrity.test.ts

Expected: PASS with 3 passing tests.

- [ ] **Step 5: Commit**

~~~bash
git add server/order-integrity.ts server/order-integrity.test.ts
git commit -m "feat: define order reservation policy"
~~~

### Task 2: Centralize New Resource Reservation And Order Creation

**Files:**
- Modify: server/order-integrity.ts
- Modify: server/routes/portal-domains.ts
- Modify: server/routes/platform.ts
- Modify: server/routes/grants.ts
- Modify: server/e2e.test.ts
- Modify: server/routes.test.ts

**Interfaces:**
- Produces createCustomerSubdomainOrder(connection, input), createAdminOrder(connection, input), and createApprovedRootGrantOrder(connection, input).
- createCustomerSubdomainOrder consumes customer id, domain public id, prefix, cycle, and payment method.
- createAdminOrder consumes customer public id, domain public id, plan, cycle, optional prefix, optional amount, and administrator id.
- All creation functions return the generated order identity, server-derived service name, price, payment method, state, reservation expiration, and optional namespace public id.

- [ ] **Step 1: Add failing integration tests for server-derived orders**

Add this case to server/e2e.test.ts after logging in as admin:

~~~ts
const response = await admin.post('/api/orders').send({
  customerId: 'customer-1',
  domainId: 'domain-3',
  plan: 'subdomain',
  prefix: 'managed',
  cycle: 'monthly',
  amount: 8,
  serviceName: 'forged.example',
  source: 'customer',
  status: 'active',
})
expect(response.status).toBe(201)

const created = response.body.orders.find((order: { serviceName: string }) => order.serviceName === 'managed.race.test')
expect(created).toMatchObject({
  status: 'review',
  source: 'admin',
  paymentMethod: 'offline',
  amount: 8,
})

const [namespaces] = await pool.query<mysql.RowDataPacket[]>(
  "SELECT status, order_id FROM domain_namespaces WHERE fqdn='managed.race.test'",
)
expect(namespaces).toHaveLength(1)
expect(namespaces[0].status).toBe('reserved')
expect(namespaces[0].order_id).toBeTruthy()
~~~

Add this root-order case directly after the subdomain assertions:

~~~ts
const rootResponse = await admin.post('/api/orders').send({
  customerId: 'customer-2',
  domainId: 'domain-2',
  plan: 'root',
  cycle: 'yearly',
})
expect(rootResponse.status).toBe(201)
const rootOrder = rootResponse.body.orders.find((order: { domainId: string; plan: string }) => order.domainId === 'domain-2' && order.plan === 'root')
const [grants] = await pool.query<mysql.RowDataPacket[]>(
  "SELECT status, order_id FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-2')",
)
expect(grants).toHaveLength(1)
expect(grants[0]).toMatchObject({ status: 'approved' })
expect(grants[0].order_id).toBeTruthy()

const conflict = await second.post('/api/portal/domains/orders').send({
  domainId: 'domain-2',
  prefix: 'blocked',
  cycle: 'monthly',
  paymentMethod: 'offline',
})
expect(conflict.status).toBe(409)
expect(conflict.body.error.code).toBe('ROOT_DOMAIN_OCCUPIED')
expect(rootOrder).toBeTruthy()
~~~

- [ ] **Step 2: Run the new test to verify it fails**

Run: npm test -- --run server/e2e.test.ts

Expected: FAIL because the current admin route creates pending orders, trusts serviceName, and creates neither a namespace nor a root grant.

- [ ] **Step 3: Add locked creation helpers**

Define the public result and locked-domain guard in server/order-integrity.ts:

~~~ts
export interface CreatedManagedOrder {
  id: number
  publicId: string
  number: string
  serviceName: string
  amount: number
  status: 'pending' | 'review'
  paymentMethod: ManagedPaymentMethod
  reservationExpiresAt: Date | null
  namespacePublicId?: string
}

async function lockManagedDomain(connection: PoolConnection, publicId: string): Promise<ManagedDomainRow> {
  const [rows] = await connection.query<ManagedDomainRow[]>(
    "SELECT d.id, d.name, d.status, ds.provider, ds.status AS source_status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.public_id=? LIMIT 1 FOR UPDATE",
    [publicId],
  )
  if (!rows[0] || rows[0].provider !== 'aliyun' || rows[0].source_status !== 'connected') {
    throw new ApiError(404, 'DOMAIN_NOT_FOUND', '主域名不存在')
  }
  return rows[0]
}

async function lockManagedDomainById(connection: PoolConnection, id: number): Promise<ManagedDomainRow> {
  const [rows] = await connection.query<ManagedDomainRow[]>(
    "SELECT d.id, d.name, d.status, ds.provider, ds.status AS source_status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.id=? LIMIT 1 FOR UPDATE",
    [id],
  )
  if (!rows[0] || rows[0].provider !== 'aliyun' || rows[0].source_status !== 'connected') {
    throw new ApiError(409, 'DOMAIN_SOURCE_UNAVAILABLE', '域名来源当前不可用')
  }
  return rows[0]
}
~~~

For subdomains, lock the exact namespace row and reject only a non-released, non-expired reservation for the same prefix. Also lock root grants and reject requested, approved, active, and suspended grants. Insert the order before assigning domain_namespaces.order_id.

For roots, lock the domain, all blocking namespaces, and the unique root grant. New admin orders may only replace a rejected or revoked grant, must set it approved, and must assign its order id in the same transaction. Grant approval reuses its exact locked grant.

- [ ] **Step 4: Replace each route-local order insert**

In server/routes/platform.ts, accept only business input and call the new helper:

~~~ts
const { customerId, domainId, plan, cycle, prefix, amount } = request.body ?? {}
const order = await createAdminOrder(connection, {
  customerPublicId: String(customerId ?? ''),
  domainPublicId: String(domainId ?? ''),
  plan,
  cycle,
  prefix: prefix === undefined ? undefined : String(prefix),
  amount,
  adminId: request.adminId ?? null,
})
~~~

In server/routes/portal-domains.ts, replace the current domain, namespace, plan, and order inserts with createCustomerSubdomainOrder. In server/routes/grants.ts, replace the approval branch's root-order insert with createApprovedRootGrantOrder after the grant is set to approved within the same transaction.

- [ ] **Step 5: Add a narrow route-boundary test**

Replace the payload in server/routes.test.ts with:

~~~ts
.send({
  customerId: 'customer-1',
  domainId: 'domain-1',
  plan: 'subdomain',
  prefix: 'ops',
  cycle: 'yearly',
  amount: 299,
  serviceName: 'ignored.invalid',
  source: 'customer',
  status: 'active',
})
~~~

Assert the locked domain query contains FOR UPDATE, a namespace write occurs before INSERT INTO orders, and the order insert binds admin, review, and offline rather than client-owned source or status fields.

- [ ] **Step 6: Run focused tests**

Run: npm test -- --run server/routes.test.ts server/e2e.test.ts

Expected: PASS with server-derived subdomain names and an order-linked root grant.

- [ ] **Step 7: Commit**

~~~bash
git add server/order-integrity.ts server/routes/platform.ts server/routes/portal-domains.ts server/routes/grants.ts server/e2e.test.ts server/routes.test.ts
git commit -m "feat: reserve managed resources when creating orders"
~~~

### Task 3: Revalidate And Release Resources Around Payment

**Files:**
- Modify: server/order-integrity.ts
- Modify: server/payment/orders.ts
- Modify: server/payment/mysql.ts
- Modify: server/routes/platform.ts
- Modify: server/routes/portal-domains.ts
- Modify: server/jobs.ts
- Modify: server/e2e.test.ts
- Create: server/jobs.test.ts

**Interfaces:**
- Produces assertOrderActivation(connection, order), extendOfflineReview(connection, orderId, customerId, proof), releaseUnpaidOrder(connection, order, reason), and releaseExpiredReservations(db).
- activatePaidOrder must invoke assertOrderActivation before it writes any subscription, order, domain, grant, or namespace state.
- releaseUnpaidOrder only changes unpaid pending or review orders.

- [ ] **Step 1: Add failing payment and release regressions**

Add an integration case that disables the order's source between creation and payment confirmation:

~~~ts
await pool.query("UPDATE domain_sources SET status='disabled' WHERE public_id='source-aliyun-a'")
const rejected = await admin.post('/api/orders/' + created.id + '/payment-confirm').send()
expect(rejected.status).toBe(409)
expect(rejected.body.error.code).toBe('DOMAIN_SOURCE_UNAVAILABLE')

const [payments] = await pool.query<mysql.RowDataPacket[]>(
  'SELECT id FROM payment_transactions WHERE order_id=(SELECT id FROM orders WHERE public_id=?)',
  [created.id],
)
expect(payments).toEqual([])
await pool.query("UPDATE domain_sources SET status='connected' WHERE public_id='source-aliyun-a'")
~~~

Then confirm that the restored source allows activation, the namespace becomes active, and a duplicate confirmation cannot add a second payment transaction. In server/jobs.test.ts, assert that an expired review order releases its namespace and a paid active order is never selected.

- [ ] **Step 2: Run the tests to verify they fail**

Run: npm test -- --run server/e2e.test.ts server/jobs.test.ts

Expected: FAIL because activation does not re-lock source ownership and the maintenance job only releases pending namespace orders.

- [ ] **Step 3: Validate the exact owner before activation**

Expand the locked payment-order shape to include reservation_expires_at and renewal_of. Implement this ordering in server/order-integrity.ts:

~~~ts
export async function assertOrderActivation(connection: PoolConnection, order: LockedOrder): Promise<ActivationContext> {
  if (order.reservation_expires_at && new Date(order.reservation_expires_at).getTime() <= Date.now()) {
    throw new ApiError(409, 'ORDER_EXPIRED', '订单保留已到期')
  }
  const domain = await lockManagedDomainById(connection, order.domain_id)
  if (order.plan_kind === 'subdomain') await assertNamespaceOwnership(connection, order, domain)
  else await assertRootGrantOwnership(connection, order, domain)
  const subscription = await lockOwnedSubscription(connection, order)
  return { domain, subscription }
}
~~~

Lock subscriptions by domain id, plan kind, and service name, then reject a differing customer id. Only a matching renewal may extend an existing subscription. New subdomain orders require their own unexpired reserved namespace. New root orders require their own approved grant and no namespaces.

For a legacy active root subscription with no grant, create an active grant only when the domain customer, subscription customer, and order customer match and no namespace exists. Write root_grant.legacy_repaired to audit_logs. Otherwise throw LEGACY_ROOT_OWNERSHIP_CONFLICT.

- [ ] **Step 4: Put review extension and cancellation through lifecycle helpers**

Replace the direct offline-proof update with an update that sets reservation_expires_at to DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1440 MINUTE). Add POST /api/orders/:id/cancel to server/routes/platform.ts:

~~~ts
router.post('/orders/:id/cancel', async (request, response, next) => {
  const connection = await requireDb().getConnection()
  try {
    await connection.beginTransaction()
    const order = await lockOrderByPublicId(connection, request.params.id)
    await releaseUnpaidOrder(connection, order, 'admin_cancelled')
    await connection.commit()
    response.json(await loadPlatformState(requireDb()))
  } catch (error) {
    await connection.rollback()
    next(error)
  } finally {
    connection.release()
  }
})
~~~

The confirmation route must select a review order with its reservation expiration, call activatePaidOrder, and write the offline payment transaction inside the same transaction.

- [ ] **Step 5: Reuse release behavior from maintenance**

Select every expired unpaid hold with FOR UPDATE, call releaseUnpaidOrder for each, and commit once:

~~~ts
const [orders] = await connection.query<LockedOrder[]>(
  "SELECT id, public_id, customer_id, domain_id, namespace_id, plan_kind, status, payment_status FROM orders WHERE status IN ('pending','review') AND reservation_expires_at<=UTC_TIMESTAMP(6) FOR UPDATE",
)
for (const order of orders) await releaseUnpaidOrder(connection, order, 'expired')
~~~

A namespace release sets released, clears order_id and reserved_until. A root release sets its matching approved grant to revoked and clears order_id. Never release active resources.

- [ ] **Step 6: Run focused payment tests**

Run: npm test -- --run server/e2e.test.ts server/jobs.test.ts server/payment/alipay.test.ts

Expected: PASS with no payment row when resource validation fails and consistent release of pending and review holds.

- [ ] **Step 7: Commit**

~~~bash
git add server/order-integrity.ts server/payment/orders.ts server/payment/mysql.ts server/routes/platform.ts server/routes/portal-domains.ts server/jobs.ts server/e2e.test.ts server/jobs.test.ts
git commit -m "fix: validate and release order reservations consistently"
~~~

### Task 4: Expose And Enforce Real Payment Capability

**Files:**
- Modify: server/routes/payments.ts
- Modify: server/routes/portal-domains.ts
- Modify: server/routes/grants.ts
- Modify: server/app.ts
- Modify: server/routes.test.ts
- Modify: server/e2e.test.ts

**Interfaces:**
- Produces GET /api/portal/capabilities with paymentMethods.
- Portal order routes receive a PortalOrderRouteOptions object with one alipayAvailable boolean and reject unavailable Alipay at creation time.

- [ ] **Step 1: Write failing capability tests**

Use an authenticated portal-session mock in server/routes.test.ts:

~~~ts
const response = await request(app)
  .get('/api/portal/capabilities')
  .set('Cookie', 'chengyu_portal_session=portal-token')
expect(response.status).toBe(200)
expect(response.body).toEqual({ paymentMethods: ['offline'] })
~~~

Add an e2e case that posts paymentMethod alipay to a no-provider app and expects 409 ALIPAY_NOT_CONFIGURED without an inserted order.

- [ ] **Step 2: Run tests red**

Run: npm test -- --run server/routes.test.ts server/e2e.test.ts

Expected: FAIL because no capability route exists and order creation accepts unavailable Alipay.

- [ ] **Step 3: Add capability route and configuration injection**

Implement this route in server/routes/payments.ts:

~~~ts
export function portalCapabilityRoutes(alipayAvailable: boolean) {
  const router = createRouter()
  router.get('/capabilities', (_request, response) => {
    response.json({ paymentMethods: paymentMethods(alipayAvailable) })
  })
  return router
}
~~~

Mount it in server/app.ts under authenticated /api/portal routes. Add and pass this explicit route option to portalDomainRoutes and portalGrantRoutes:

~~~ts
export interface PortalOrderRouteOptions {
  alipayAvailable: boolean
}
~~~

Before opening either order transaction, validate:

~~~ts
if (!paymentMethods(routeOptions.alipayAvailable).includes(paymentMethod)) {
  throw new ApiError(409, 'ALIPAY_NOT_CONFIGURED', '支付宝接口尚未配置，请选择线下付款')
}
~~~

- [ ] **Step 4: Run capability tests green**

Run: npm test -- --run server/routes.test.ts server/e2e.test.ts

Expected: PASS with offline the only method when Alipay is not configured.

- [ ] **Step 5: Commit**

~~~bash
git add server/routes/payments.ts server/routes/portal-domains.ts server/routes/grants.ts server/app.ts server/routes.test.ts server/e2e.test.ts
git commit -m "fix: expose configured payment methods to portal"
~~~

### Task 5: Make Maintenance And Dashboard Metrics Truthful

**Files:**
- Modify: server/jobs.ts
- Modify: server/jobs.test.ts
- Modify: server/platform-data.ts
- Modify: server/routes/platform.ts
- Modify: server/e2e.test.ts

**Interfaces:**
- Produces DashboardSummary with reviewOrderCount, activeSubscriptionCount, activeDomainCount, expiringSubscriptionCount, expiredSubscriptionCount, confirmedRevenue, and errorDomains.
- GET /api/dashboard returns the same object as bootstrap.dashboard.

- [ ] **Step 1: Add failing date and metric tests**

Set deterministic subscription dates and a dynamic error domain in server/e2e.test.ts, then restore the domain after the assertion:

~~~ts
await pool.query("UPDATE subscriptions SET expires_at=DATE_ADD(UTC_DATE(), INTERVAL 20 DAY) WHERE public_id='sub-1'")
await pool.query("UPDATE subscriptions SET expires_at=DATE_SUB(UTC_DATE(), INTERVAL 1 DAY) WHERE public_id='sub-2'")
await pool.query("UPDATE domains SET status='error', error_source='sync' WHERE public_id='domain-3'")
try {
  const dashboard = await admin.get('/api/dashboard')
  expect(dashboard.body).toMatchObject({
    activeDomainCount: expect.any(Number),
    expiringSubscriptionCount: 1,
    expiredSubscriptionCount: 1,
  })
  expect(dashboard.body.errorDomains).toContain('race.test')
  expect(dashboard.body.errorDomains).not.toContain('cloudnote.cn')
} finally {
  await pool.query("UPDATE domains SET status='available', error_source=NULL WHERE public_id='domain-3'")
}
~~~

In server/jobs.test.ts, assert the subscription-status SQL uses INTERVAL 30 DAY and does not contain INTERVAL 7 DAY.

- [ ] **Step 2: Run tests red**

Run: npm test -- --run server/e2e.test.ts server/jobs.test.ts

Expected: FAIL because the dashboard derives local values and maintenance uses a seven-day expiring window.

- [ ] **Step 3: Add a shared dashboard summary**

Add this exported type to server/platform-data.ts and append its result to loadPlatformState:

~~~ts
export interface DashboardSummary {
  reviewOrderCount: number
  activeSubscriptionCount: number
  activeDomainCount: number
  expiringSubscriptionCount: number
  expiredSubscriptionCount: number
  confirmedRevenue: number
  errorDomains: string[]
}
~~~

Compute the scalar summary and names with these two queries, then map numeric values before returning them:

~~~ts
const [[summaryRow], [errorRows]] = await Promise.all([
  db.query<RowDataPacket[]>(
    "SELECT (SELECT COUNT(*) FROM orders WHERE status='review') AS review_order_count, (SELECT COUNT(*) FROM subscriptions WHERE status='active') AS active_subscription_count, (SELECT COUNT(DISTINCT domain_id) FROM subscriptions WHERE status='active') AS active_domain_count, (SELECT COUNT(*) FROM subscriptions WHERE expires_at BETWEEN UTC_DATE() AND DATE_ADD(UTC_DATE(), INTERVAL 30 DAY)) AS expiring_subscription_count, (SELECT COUNT(*) FROM subscriptions WHERE expires_at<UTC_DATE()) AS expired_subscription_count, (SELECT COALESCE(SUM(amount), 0) FROM payment_transactions WHERE status='success') AS confirmed_revenue",
  ),
  db.query<RowDataPacket[]>("SELECT name FROM domains WHERE status='error' ORDER BY name"),
])
const dashboard: DashboardSummary = {
  reviewOrderCount: Number(summaryRow.review_order_count),
  activeSubscriptionCount: Number(summaryRow.active_subscription_count),
  activeDomainCount: Number(summaryRow.active_domain_count),
  expiringSubscriptionCount: Number(summaryRow.expiring_subscription_count),
  expiredSubscriptionCount: Number(summaryRow.expired_subscription_count),
  confirmedRevenue: Number(summaryRow.confirmed_revenue),
  errorDomains: errorRows.map(row => String(row.name)),
}
~~~

Replace the local filter in GET /api/dashboard with response.json((await loadPlatformState(database)).dashboard).

- [ ] **Step 4: Align maintenance state with the summary**

Replace the seven-day query with:

~~~sql
UPDATE subscriptions
SET status=CASE
  WHEN expires_at<UTC_DATE() THEN 'expired'
  WHEN expires_at<=DATE_ADD(UTC_DATE(), INTERVAL 30 DAY) THEN 'expiring'
  ELSE 'active'
END
WHERE status<>'expired' OR expires_at>=UTC_DATE()
~~~

Retain notification deduplication by subscription public id and renewal deduplication by current subscription order id.

Restrict the renewal insert to the exact current customer-owned resource. Keep the existing left join to domain_namespaces and add this predicate before the duplicate-order check:

~~~sql
AND (
  (s.plan_kind='subdomain' AND n.id IS NOT NULL AND n.customer_id=s.customer_id AND n.status='active')
  OR
  (s.plan_kind='root' AND EXISTS (
    SELECT 1 FROM root_domain_grants g
    WHERE g.domain_id=s.domain_id AND g.customer_id=s.customer_id AND g.status='active'
  ))
)
~~~

Add an integration case with a subscription whose matching namespace or root grant belongs to another customer and assert that runMaintenanceJobs creates no renewal order for it.

- [ ] **Step 5: Run metric tests green**

Run: npm test -- --run server/e2e.test.ts server/jobs.test.ts

Expected: PASS with a 30-day boundary, distinct active-domain coverage, payment-derived revenue, and dynamic error names.

- [ ] **Step 6: Commit**

~~~bash
git add server/jobs.ts server/jobs.test.ts server/platform-data.ts server/routes/platform.ts server/e2e.test.ts
git commit -m "fix: report operational metrics from persisted state"
~~~

### Task 6: Permit Removal Of Orphaned Legacy Assignment Metadata

**Files:**
- Modify: server/routes/domain-assets.ts
- Modify: server/domain-assets.test.ts
- Modify: src/pages/admin/AdminDomains.tsx
- Modify: src/apps/entries.test.tsx

**Interfaces:**
- removeDomainAsset blocks only real relational dependencies.
- Direct customer_id or subscription_id values with no orders, subscriptions, namespaces, grants, DNS requests, or DNS records become audit metadata.

- [ ] **Step 1: Update the removal test first**

First extend the fixture so each query retains its bound values:

~~~ts
const calls: Array<{ statement: string; values: unknown[] }> = []
const query = vi.fn(async (statement: string, values: unknown[] = []) => {
  calls.push({ statement, values })
  sql.push(statement)
  if (statement.includes('GET_LOCK')) return [[{ acquired: 1 }], []]
  if (statement.includes('RELEASE_LOCK')) return [[{ released: 1 }], []]
  if (statement.includes('FOR UPDATE')) return [[domain], []]
  if (statement.includes('has_orders')) return [[{ ...clearDependencies, ...overrides.dependencies }], []]
  if (statement.startsWith('DELETE FROM domains')) return [{ affectedRows: overrides.affectedRows ?? 1 }, []]
  return [[], []]
})
const connection = {
  beginTransaction: vi.fn(async () => undefined),
  commit: vi.fn(async () => undefined),
  rollback: vi.fn(async () => undefined),
  release: vi.fn(),
  destroy: vi.fn(),
  query,
}
const db = {
  query: vi.fn(async () => [overrides.source ?? [{ source_id: 7, provider: 'aliyun', source_status: 'connected' }], []]),
  getConnection: vi.fn(async () => connection),
} as unknown as Pool
return { db, connection, sql, calls }
~~~

Then replace direct-owner rejection tests in server/domain-assets.test.ts with:

~~~ts
it('removes an orphaned assignment and audits the residual values', async () => {
  const { db, calls, connection, sql } = fixture({ domain: { customer_id: 2, subscription_id: 4 } })
  await expect(removeDomainAsset(db, 'orphaned', 3)).resolves.toBeUndefined()
  expect(sql.some(statement => statement.startsWith('DELETE FROM domains'))).toBe(true)
  const audit = calls.find(call => call.statement.includes('INSERT INTO audit_logs'))
  expect(String(audit?.values.at(-1))).toContain('orphanedAssignment')
  expect(connection.commit).toHaveBeenCalledOnce()
})
~~~

Keep all six dependency blocker cases. Update the UI helper test so an otherwise empty disabled-manual asset with stale assignment values is removable.

- [ ] **Step 2: Run removal tests red**

Run: npm test -- --run server/domain-assets.test.ts src/apps/entries.test.tsx

Expected: FAIL because direct customer and subscription fields are currently blockers.

- [ ] **Step 3: Implement local-only orphan handling**

Remove the early direct-field rejection from removeOnConnection. Preserve dependencySql unchanged. Write audit detail as:

~~~ts
const orphanedAssignment = domain.customer_id || domain.subscription_id
  ? { customerId: domain.customer_id, subscriptionId: domain.subscription_id }
  : undefined
await connection.query(
  "INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'domain.removed', 'domain', ?, ?)",
  [actorId, publicId, JSON.stringify({ name: domain.name, sourceId, orphanedAssignment })],
)
~~~

In domainRemovalReason, remove direct customerId and subscriptionId checks but retain source eligibility and the local state blockers that the current bootstrap contains: orders, subscriptions, and records. Let the existing backend response describe namespaces, grants, and DNS requests because bootstrap intentionally does not expose those administrative dependency rows. Keep the local-only confirmation language.

- [ ] **Step 4: Run removal tests green**

Run: npm test -- --run server/domain-assets.test.ts src/apps/entries.test.tsx

Expected: PASS, including zero provider calls and preserved blockers.

- [ ] **Step 5: Commit**

~~~bash
git add server/routes/domain-assets.ts server/domain-assets.test.ts src/pages/admin/AdminDomains.tsx src/apps/entries.test.tsx
git commit -m "fix: remove unreferenced legacy domain assignments"
~~~

### Task 7: Update Typed Client Contracts And Portal UX

**Files:**
- Modify: src/domain/types.ts
- Modify: src/data/seed.ts
- Modify: src/api/client.ts
- Modify: src/api/client.test.ts
- Modify: src/apps/PortalApp.tsx
- Modify: src/apps/entries.test.tsx

**Interfaces:**
- PlatformState gains dashboard: DashboardSummary.
- PortalInitialData gains capabilities: PaymentCapabilities.
- Client gains portalCapabilities, cancelOrder, and createAdminOrder with a narrowed payload.

- [ ] **Step 1: Write failing client and static-render tests**

Add to src/api/client.test.ts:

~~~ts
await client.portalCapabilities()
await client.cancelOrder('order/a')
expect(fetcher).toHaveBeenCalledWith('/api/portal/capabilities', expect.objectContaining({ credentials: 'include' }))
expect(fetcher).toHaveBeenCalledWith('/api/orders/order%2Fa/cancel', expect.objectContaining({ method: 'POST' }))
~~~

Update src/apps/entries.test.tsx so a review order with reservationExpiresAt makes hasPendingCountdown return true, and a portal with offline-only capabilities contains no selectable Alipay control.

- [ ] **Step 2: Run frontend tests red**

Run: npm test -- --run src/api/client.test.ts src/apps/entries.test.tsx

Expected: FAIL because current types, client, and portal initial data do not include capability or review-hold behavior.

- [ ] **Step 3: Add typed API data and narrow admin input**

~~~ts
export interface DashboardSummary {
  reviewOrderCount: number
  activeSubscriptionCount: number
  activeDomainCount: number
  expiringSubscriptionCount: number
  expiredSubscriptionCount: number
  confirmedRevenue: number
  errorDomains: string[]
}

export interface PaymentCapabilities {
  paymentMethods: Array<'alipay' | 'offline'>
}

export interface AdminOrderInput {
  customerId: string
  domainId: string
  plan: PlanKind
  cycle: BillingCycle
  prefix?: string
  amount?: number
}
~~~

Make portalCapabilities request /api/portal/capabilities, cancelOrder post to the encoded cancel route, and createAdminOrder post only AdminOrderInput fields.

- [ ] **Step 4: Render only configured payment options**

Refresh portal data with capabilities alongside domains, orders, namespaces, and grants. Default to offline; render Alipay controls in PortalMarket and PortalGrants only when capabilities.paymentMethods contains alipay. Keep the offline proof request as the server-persisted way to change an Alipay order to offline. Show a countdown for every pending or review order with a reservation expiration:

~~~ts
export function hasPendingCountdown(orders: PortalOrder[]): boolean {
  return orders.some(order => ['pending', 'review'].includes(order.status) && Boolean(order.reservationExpiresAt))
}
~~~

Update demo and static initial data with a complete dashboard and offline-only payment capability.

- [ ] **Step 5: Run frontend tests green**

Run: npm test -- --run src/api/client.test.ts src/apps/entries.test.tsx

Expected: PASS with unavailable Alipay hidden and review holds counted.

- [ ] **Step 6: Commit**

~~~bash
git add src/domain/types.ts src/data/seed.ts src/api/client.ts src/api/client.test.ts src/apps/PortalApp.tsx src/apps/entries.test.tsx
git commit -m "feat: show portal payment capability and reservation state"
~~~

### Task 8: Make Admin Order And Dashboard UI Use Server Truth

**Files:**
- Modify: src/apps/AdminApp.tsx
- Modify: src/pages/admin/AdminOrders.tsx
- Modify: src/pages/admin/AdminDashboard.tsx
- Modify: src/apps/entries.test.tsx

**Interfaces:**
- AdminOrders consumes onCreate(input: AdminOrderInput), onConfirm(orderId), and onCancel(orderId).
- AdminDashboard consumes state.dashboard; it does not calculate metrics from domains or hardcode error names.

- [ ] **Step 1: Write failing UI tests**

Export dashboardTaskCount and add this assertion:

~~~ts
expect(dashboardTaskCount({
  reviewOrderCount: 2,
  expiringSubscriptionCount: 3,
  expiredSubscriptionCount: 1,
  errorDomains: ['sync.example'],
})).toBe(7)
~~~

Render AdminOrders with review and pending rows. Assert review shows 确认收款, both non-active rows show 取消订单, and the creation modal has no editable service-name field.

- [ ] **Step 2: Run the UI test red**

Run: npm test -- --run src/apps/entries.test.tsx

Expected: FAIL because the component fabricates a complete client order, has no cancellation action, and the dashboard contains a fixed cloudnote task.

- [ ] **Step 3: Replace client-side order fabrication with API mutations**

In src/apps/AdminApp.tsx, use this mutation pattern:

~~~ts
async function createAdminOrder(input: AdminOrderInput) {
  const next = await api.createAdminOrder(input)
  setState(next)
  setToast('代客订单已创建，等待确认收款')
}
~~~

Implement analogous confirmation and cancellation functions that await the server response before setting state. Do not generate a client order id, order number, status, source, or service name.

In AdminOrders, submit customerId, domainId, plan, cycle, prefix, and amount. Add a cancellation confirmation modal and disable repeat actions while a mutation is running.

- [ ] **Step 4: Render the dashboard summary directly**

Use summary fields rather than presentation-state filters:

~~~tsx
const metrics = state.dashboard
const errorCount = metrics.errorDomains.length
const taskCount = metrics.reviewOrderCount
  + metrics.expiringSubscriptionCount
  + metrics.expiredSubscriptionCount
  + errorCount
~~~

Show error work only when errorCount is non-zero, show returned domain names, show coverage from activeDomainCount, and display expired services separately from the future 30-day count. Remove cloudnote.cn and 演示订单口径 text.

- [ ] **Step 5: Run UI tests green**

Run: npm test -- --run src/apps/entries.test.tsx

Expected: PASS with server-owned order fields, cancellation availability, and dynamic dashboard content.

- [ ] **Step 6: Commit**

~~~bash
git add src/apps/AdminApp.tsx src/pages/admin/AdminOrders.tsx src/pages/admin/AdminDashboard.tsx src/apps/entries.test.tsx
git commit -m "fix: render administration workflows from server state"
~~~

### Task 9: Full Verification And Browser Validation

**Files:**
- Modify only a scoped file named in Tasks 1-8 if verification exposes a regression.
- Test: the full Vitest suite, TypeScript project references, production build, and separate-port browser workflows.

**Interfaces:**
- Verifies all endpoint and UI contracts introduced in this plan without replacing the existing services on ports 4173 or 5173.

- [ ] **Step 1: Run all automated tests**

Run: npm test -- --run

Expected: PASS with no failed test files.

- [ ] **Step 2: Run static and build verification**

Run: npm run typecheck && npm run build

Expected: both commands exit 0 and the build contains admin.html, portal.html, and index.html.

- [ ] **Step 3: Inspect the final change surface**

Run: git diff main...HEAD --check && git status --short && npm audit --omit=dev

Expected: no whitespace errors, no unexpected generated files, and no new production dependency vulnerability caused by this work.

- [ ] **Step 4: Start a separate verification server**

Run: PORT=4174 npm run server

Expected: the server listens on http://127.0.0.1:4174 and does not replace the existing 4173 or 5173 process.

- [ ] **Step 5: Verify browser workflows at the separate port**

Open http://127.0.0.1:4174/admin.html and http://127.0.0.1:4174/portal.html in desktop and mobile viewports:

~~~text
1. Create a subdomain proxy order, see review, confirm it, then see an active namespace.
2. Create then cancel an unpaid order and confirm its namespace or root grant is available again.
3. With no Alipay configuration, see only offline payment and a review countdown after proof submission.
4. Verify dashboard coverage, 30-day expiry, payment revenue, and dynamic error task have no fixed domain text.
5. Remove an unreferenced disabled legacy asset locally and verify a referenced asset stays blocked.
~~~

- [ ] **Step 6: Capture evidence and commit only scoped verification fixes**

Run: git status --short && git log --oneline main..HEAD

Expected: only planned commits are present. If browser verification exposes a defect, first add a regression test, rerun Steps 1-5, then commit that focused fix.
