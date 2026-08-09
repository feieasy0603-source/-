import { randomInt, randomUUID } from 'node:crypto'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { ApiError } from './errors.js'
import { NamespaceRuleError, normalizeNamespace } from './namespace-rules.js'

export const CHECKOUT_HOLD_MINUTES = 30
export const REVIEW_HOLD_MINUTES = 24 * 60

export type ManagedPaymentMethod = 'alipay' | 'offline'
export type ManagedPlan = 'root' | 'subdomain'
export type ManagedSource = 'customer' | 'admin' | 'renewal'
export type ManagedCycle = 'monthly' | 'yearly'

export interface PortalOrderRouteOptions {
  alipayAvailable: boolean | (() => Promise<boolean>)
}

export async function portalAlipayAvailable(options: PortalOrderRouteOptions): Promise<boolean> {
  return typeof options.alipayAvailable === 'function' ? options.alipayAvailable() : options.alipayAvailable
}

export interface CreatedManagedOrder {
  id: number
  publicId: string
  number: string
  serviceName: string
  amount: number
  status: 'pending' | 'review'
  paymentMethod: ManagedPaymentMethod
  reservationExpiresAt: Date
  namespacePublicId?: string
}

export interface LockedOrder extends RowDataPacket {
  id: number
  public_id: string
  number: string
  customer_id: number
  domain_id: number
  namespace_id: number | null
  service_name: string
  plan_kind: ManagedPlan
  plan_id: number | null
  cycle: ManagedCycle
  amount: string
  source: ManagedSource
  status: 'pending' | 'review' | 'active' | 'cancelled'
  reservation_expires_at: Date | null
  payment_method: ManagedPaymentMethod | null
  payment_status: 'unpaid' | 'pending' | 'paid' | 'failed' | 'refunded'
  renewal_of: number | null
}

export interface LockedSubscription extends RowDataPacket {
  id: number
  order_id: number
  customer_id: number
  domain_id: number
  service_name: string
  plan_kind: ManagedPlan
  plan_id: number | null
  cycle: ManagedCycle
  status: string
}

export interface ActivationContext {
  domain: ManagedDomainRow
  subscription: LockedSubscription | undefined
  namespace?: LockedNamespaceRow
  rootGrant?: RootGrantRow
}

export interface OrderActivationOptions {
  /** Verified provider callbacks may arrive after the checkout hold. */
  allowExpiredPayment?: boolean
}

interface ManagedCustomerRow extends RowDataPacket { id: number; email: string; status: string }
export interface ManagedDomainRow extends RowDataPacket { id: number; name: string; status: string; customer_id: number | null; subscription_id: number | null; provider: string; source_status: string; portal_visible: number }
interface PlanRow extends RowDataPacket { id: number; kind: ManagedPlan; monthly_price: string; yearly_price: string }
interface NamespaceRow extends RowDataPacket { id: number; status: string; reserved_until: Date | null; order_id: number | null; subscription_id: number | null; reservation_expired?: number }
export interface LockedNamespaceRow extends NamespaceRow { domain_id: number; customer_id: number }
export interface RootGrantRow extends RowDataPacket { id: number; customer_id: number; order_id: number | null; status: string }
interface ApprovedGrantRow extends RootGrantRow { domain_id: number; plan_id: number | null; cycle: ManagedCycle; payment_method: ManagedPaymentMethod; domain_name: string }
interface GrantLookupRow extends RowDataPacket { domain_id: number; customer_id: number }

interface CustomerSubdomainOrderInput {
  customerId: number
  domainPublicId: string
  prefix: unknown
  cycle: unknown
  paymentMethod: unknown
  planId?: unknown
}

interface AdminOrderInput {
  customerPublicId: string
  domainPublicId: string
  plan: unknown
  planId?: unknown
  cycle: unknown
  prefix?: unknown
  amount?: unknown
  adminId: number | null
}

interface ApprovedRootGrantOrderInput {
  grantId: number
  adminId: number | null
}

export function paymentMethods(alipayAvailable: boolean): ManagedPaymentMethod[] {
  return alipayAvailable ? ['alipay', 'offline'] : ['offline']
}

export function isReservationOrder(input: { source: ManagedSource; plan: ManagedPlan; renewalOf: number | null }): boolean {
  return input.source !== 'renewal' && input.renewalOf == null
}

export function reviewReservationSql(): string {
  return 'DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1440 MINUTE)'
}

export function checkoutReservationSql(): string {
  return 'DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 MINUTE)'
}

function orderNumber(): string {
  return `DNS${Date.now()}${String(randomInt(0, 10_000)).padStart(4, '0')}`
}

function requirePlan(value: unknown): ManagedPlan {
  if (value === 'root' || value === 'subdomain') return value
  throw new ApiError(400, 'INVALID_INPUT', '套餐无效')
}

function requireCycle(value: unknown): ManagedCycle {
  if (value === 'monthly' || value === 'yearly') return value
  throw new ApiError(400, 'INVALID_INPUT', '订阅周期无效')
}

function requirePaymentMethod(value: unknown): ManagedPaymentMethod {
  if (value === 'alipay' || value === 'offline') return value
  throw new ApiError(400, 'INVALID_INPUT', '付款方式无效')
}

function optionalNonNegativeAmount(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if ((typeof value !== 'number' && typeof value !== 'string') || !Number.isFinite(Number(value)) || Number(value) < 0) throw new ApiError(400, 'INVALID_INPUT', '成交价无效')
  return Number(value)
}

function requirePrefix(value: unknown): string {
  try {
    return normalizeNamespace(String(value ?? ''))
  } catch (error) {
    if (error instanceof NamespaceRuleError) throw new ApiError(400, error.code, error.message)
    throw error
  }
}

function reservationExpiresAt(minutes: number): Date {
  return new Date(Date.now() + minutes * 60_000)
}

async function lockCustomerByPublicId(connection: PoolConnection, publicId: string): Promise<ManagedCustomerRow> {
  const [rows] = await connection.query<ManagedCustomerRow[]>('SELECT id, email, status FROM customers WHERE public_id=? LIMIT 1 FOR UPDATE', [publicId])
  if (!rows[0] || rows[0].status !== 'active') throw new ApiError(404, 'CUSTOMER_NOT_FOUND', '客户不存在或已停用')
  return rows[0]
}

async function lockCustomerById(connection: PoolConnection, id: number): Promise<ManagedCustomerRow> {
  const [rows] = await connection.query<ManagedCustomerRow[]>('SELECT id, email, status FROM customers WHERE id=? LIMIT 1 FOR UPDATE', [id])
  if (!rows[0] || rows[0].status !== 'active') throw new ApiError(404, 'CUSTOMER_NOT_FOUND', '客户不存在或已停用')
  return rows[0]
}

async function lockManagedDomain(connection: PoolConnection, publicId: string): Promise<ManagedDomainRow> {
  const [rows] = await connection.query<ManagedDomainRow[]>("SELECT d.id, d.name, d.status, d.customer_id, d.subscription_id, d.portal_visible, ds.provider, ds.status AS source_status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.public_id=? AND d.removed_at IS NULL LIMIT 1 FOR UPDATE", [publicId])
  if (!rows[0] || rows[0].provider !== 'aliyun' || rows[0].source_status !== 'connected') throw new ApiError(404, 'DOMAIN_NOT_FOUND', '主域名不存在')
  return rows[0]
}

async function lockManagedDomainById(connection: PoolConnection, id: number): Promise<ManagedDomainRow> {
  const [rows] = await connection.query<ManagedDomainRow[]>("SELECT d.id, d.name, d.status, d.customer_id, d.subscription_id, d.portal_visible, ds.provider, ds.status AS source_status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.id=? AND d.removed_at IS NULL LIMIT 1 FOR UPDATE", [id])
  if (!rows[0] || rows[0].provider !== 'aliyun' || rows[0].source_status !== 'connected') throw new ApiError(409, 'DOMAIN_SOURCE_UNAVAILABLE', '域名来源当前不可用')
  return rows[0]
}

function assertAvailableDomain(domain: ManagedDomainRow): void {
  if (domain.status !== 'available') throw new ApiError(409, 'ROOT_DOMAIN_OCCUPIED', '主域名当前不可销售')
}

function assertSubdomainSaleableDomain(domain: ManagedDomainRow): void {
  if (!['available', 'assigned'].includes(domain.status)) throw new ApiError(409, 'DOMAIN_NOT_SALEABLE', '主域名当前不可销售二级域名')
}

async function lockPlan(connection: PoolConnection, plan: ManagedPlan, cycle: ManagedCycle, selector: { publicId?: unknown; databaseId?: number | null } = {}): Promise<{ id: number; amount: number }> {
  const publicId = String(selector.publicId ?? '').trim()
  const [rows] = selector.databaseId
    ? await connection.query<PlanRow[]>("SELECT id, kind, monthly_price, yearly_price FROM plans WHERE id=? AND kind=? AND status='active' LIMIT 1 FOR UPDATE", [selector.databaseId, plan])
    : publicId
      ? await connection.query<PlanRow[]>("SELECT id, kind, monthly_price, yearly_price FROM plans WHERE public_id=? AND kind=? AND status='active' LIMIT 1 FOR UPDATE", [publicId, plan])
      : await connection.query<PlanRow[]>("SELECT id, kind, monthly_price, yearly_price FROM plans WHERE kind=? AND status='active' ORDER BY sort_order, id LIMIT 1 FOR UPDATE", [plan])
  const selected = rows[0]
  if (!selected) throw new ApiError(publicId || selector.databaseId ? 404 : 500, 'PLAN_NOT_FOUND', '套餐不存在或已停用')
  return { id: selected.id, amount: Number(cycle === 'yearly' ? selected.yearly_price : selected.monthly_price) }
}

async function lockRootGrant(connection: PoolConnection, domainId: number): Promise<RootGrantRow | undefined> {
  const [rows] = await connection.query<RootGrantRow[]>('SELECT id, customer_id, order_id, status FROM root_domain_grants WHERE domain_id=? LIMIT 1 FOR UPDATE', [domainId])
  return rows[0]
}

function rootGrantBlocks(status: string): boolean {
  return ['requested', 'approved', 'active', 'suspended'].includes(status)
}

async function assertNoPendingRootGrant(connection: PoolConnection, domainId: number): Promise<void> {
  const grant = await lockRootGrant(connection, domainId)
  if (grant?.status === 'requested') throw new ApiError(409, 'ROOT_DOMAIN_OCCUPIED', '主域名授权正在审批，暂不能预留二级域名')
}

async function assertNoBlockingNamespace(connection: PoolConnection, domainId: number): Promise<void> {
  const [rows] = await connection.query<NamespaceRow[]>("SELECT id, status, reserved_until FROM domain_namespaces WHERE domain_id=? AND status IN ('reserved','active','suspended') FOR UPDATE", [domainId])
  if (rows.length) throw new ApiError(409, 'ROOT_DOMAIN_HAS_NAMESPACES', '该主域名已有客户命名空间')
}

const lockedOrderColumns = 'id, public_id, number, customer_id, domain_id, namespace_id, service_name, plan_kind, plan_id, cycle, amount, source, status, reservation_expires_at, payment_method, payment_status, renewal_of'

async function lockOrderBy(connection: PoolConnection, column: 'id' | 'public_id' | 'number', value: number | string): Promise<LockedOrder | undefined> {
  const [rows] = await connection.query<LockedOrder[]>(`SELECT ${lockedOrderColumns} FROM orders WHERE ${column}=? LIMIT 1 FOR UPDATE`, [value])
  return rows[0]
}

async function lockOrderById(connection: PoolConnection, id: number): Promise<LockedOrder | undefined> {
  return lockOrderBy(connection, 'id', id)
}

export async function lockOrderByPublicId(connection: PoolConnection, publicId: string): Promise<LockedOrder> {
  const order = await lockOrderBy(connection, 'public_id', publicId)
  if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', '订单不存在')
  return order
}

export async function lockOrderByNumber(connection: PoolConnection, number: string): Promise<LockedOrder | undefined> {
  return lockOrderBy(connection, 'number', number)
}

async function reserveNamespace(connection: PoolConnection, domain: ManagedDomainRow, customerId: number, prefix: string, holdSql: string): Promise<{ id: number; publicId: string }> {
  const [rootRecords] = await connection.query<RowDataPacket[]>('SELECT id FROM dns_records WHERE domain_id=? AND namespace_id IS NULL AND (LOWER(host)=? OR LOWER(host) LIKE CONCAT(\'%.\', ?)) LIMIT 1 FOR UPDATE', [domain.id, prefix, prefix])
  if (rootRecords[0]) throw new ApiError(409, 'NAMESPACE_DNS_CONFLICT', '该前缀已有整域解析记录，请更换前缀')
  const [rows] = await connection.query<NamespaceRow[]>("SELECT id, status, reserved_until, order_id, subscription_id, CASE WHEN status='reserved' AND reserved_until<=UTC_TIMESTAMP(6) THEN 1 ELSE 0 END AS reservation_expired FROM domain_namespaces WHERE domain_id=? AND normalized_prefix=? LIMIT 1 FOR UPDATE", [domain.id, prefix])
  const existing = rows[0]
  const expiredReservation = existing?.status === 'reserved' && Number(existing.reservation_expired) === 1
  if (existing && existing.status !== 'released' && !expiredReservation) throw new ApiError(409, 'NAMESPACE_OCCUPIED', '该二级域名已被占用')

  if (existing?.order_id) {
    const previousOrder = await lockOrderById(connection, existing.order_id)
    if (previousOrder && previousOrder.status !== 'cancelled' && !(await releaseUnpaidOrder(connection, previousOrder, 'namespace_replaced'))) throw new ApiError(409, 'NAMESPACE_OCCUPIED', '该二级域名已被占用')
  }

  const publicId = `namespace-${randomUUID()}`
  if (existing) {
    await connection.query(`UPDATE domain_namespaces SET public_id=?, customer_id=?, fqdn=?, status='reserved', reserved_until=${holdSql}, order_id=NULL, subscription_id=NULL WHERE id=?`, [publicId, customerId, `${prefix}.${domain.name}`, existing.id])
    return { id: existing.id, publicId }
  }

  const [created] = await connection.query<ResultSetHeader>(`INSERT INTO domain_namespaces (public_id, domain_id, customer_id, normalized_prefix, fqdn, status, reserved_until) VALUES (?, ?, ?, ?, ?, 'reserved', ${holdSql})`, [publicId, domain.id, customerId, prefix, `${prefix}.${domain.name}`])
  return { id: created.insertId, publicId }
}

async function insertOrder(connection: PoolConnection, input: {
  customerId: number
  domainId: number
  namespaceId: number | null
  serviceName: string
  plan: ManagedPlan
  planId: number
  cycle: ManagedCycle
  amount: number
  source: Exclude<ManagedSource, 'renewal'>
  status: 'pending' | 'review'
  paymentMethod: ManagedPaymentMethod
  holdSql: string
  holdMinutes: number
  namespacePublicId?: string
}): Promise<CreatedManagedOrder> {
  const publicId = `order-${randomUUID()}`
  const number = orderNumber()
  const [created] = await connection.query<ResultSetHeader>(`INSERT INTO orders (public_id, number, customer_id, domain_id, namespace_id, service_name, plan_kind, plan_id, cycle, amount, source, status, reservation_expires_at, payment_method, payment_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${input.holdSql}, ?, 'unpaid')`, [publicId, number, input.customerId, input.domainId, input.namespaceId, input.serviceName, input.plan, input.planId, input.cycle, input.amount, input.source, input.status, input.paymentMethod])
  return { id: created.insertId, publicId, number, serviceName: input.serviceName, amount: input.amount, status: input.status, paymentMethod: input.paymentMethod, reservationExpiresAt: reservationExpiresAt(input.holdMinutes), namespacePublicId: input.namespacePublicId }
}

async function addOrderActivity(connection: PoolConnection, title: string, order: CreatedManagedOrder): Promise<void> {
  await connection.query('INSERT INTO activities (type, title, detail) VALUES (?, ?, ?)', ['order', title, `${order.number} · ${order.serviceName}`])
}

export async function createCustomerSubdomainOrder(connection: PoolConnection, input: CustomerSubdomainOrderInput): Promise<CreatedManagedOrder> {
  const cycle = requireCycle(input.cycle)
  const paymentMethod = requirePaymentMethod(input.paymentMethod)
  const normalizedPrefix = requirePrefix(input.prefix)
  const domain = await lockManagedDomain(connection, input.domainPublicId)
  if (!domain.portal_visible) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '主域名不存在')
  await lockCustomerById(connection, input.customerId)
  assertSubdomainSaleableDomain(domain)
  await assertNoPendingRootGrant(connection, domain.id)
  const selectedPlan = await lockPlan(connection, 'subdomain', cycle, { publicId: input.planId })
  const namespace = await reserveNamespace(connection, domain, input.customerId, normalizedPrefix, checkoutReservationSql())
  const order = await insertOrder(connection, { customerId: input.customerId, domainId: domain.id, namespaceId: namespace.id, serviceName: `${normalizedPrefix}.${domain.name}`, plan: 'subdomain', planId: selectedPlan.id, cycle, amount: selectedPlan.amount, source: 'customer', status: 'pending', paymentMethod, holdSql: checkoutReservationSql(), holdMinutes: CHECKOUT_HOLD_MINUTES, namespacePublicId: namespace.publicId })
  await connection.query('UPDATE domain_namespaces SET order_id=? WHERE id=?', [order.id, namespace.id])
  await addOrderActivity(connection, '二级域名已锁定', order)
  return order
}

export async function createAdminOrder(connection: PoolConnection, input: AdminOrderInput): Promise<CreatedManagedOrder> {
  const plan = requirePlan(input.plan)
  const cycle = requireCycle(input.cycle)
  const domain = await lockManagedDomain(connection, input.domainPublicId)
  const customer = await lockCustomerByPublicId(connection, input.customerPublicId)
  const selectedPlan = await lockPlan(connection, plan, cycle, { publicId: input.planId })
  const amount = optionalNonNegativeAmount(input.amount) ?? selectedPlan.amount

  if (plan === 'subdomain') {
    const normalizedPrefix = requirePrefix(input.prefix)
    assertSubdomainSaleableDomain(domain)
    await assertNoPendingRootGrant(connection, domain.id)
    const namespace = await reserveNamespace(connection, domain, customer.id, normalizedPrefix, reviewReservationSql())
    const order = await insertOrder(connection, { customerId: customer.id, domainId: domain.id, namespaceId: namespace.id, serviceName: `${normalizedPrefix}.${domain.name}`, plan, planId: selectedPlan.id, cycle, amount, source: 'admin', status: 'review', paymentMethod: 'offline', holdSql: reviewReservationSql(), holdMinutes: REVIEW_HOLD_MINUTES, namespacePublicId: namespace.publicId })
    await connection.query('UPDATE domain_namespaces SET order_id=? WHERE id=?', [order.id, namespace.id])
    await addOrderActivity(connection, '后台订单已预留', order)
    return order
  }

  assertAvailableDomain(domain)
  await assertNoBlockingNamespace(connection, domain.id)
  const existingGrant = await lockRootGrant(connection, domain.id)
  if (existingGrant && rootGrantBlocks(existingGrant.status)) throw new ApiError(409, 'ROOT_DOMAIN_OCCUPIED', '主域名已有独占授权或正在审批')
  const grantPublicId = `grant-${randomUUID()}`
  let grantId: number
  if (existingGrant) {
    grantId = existingGrant.id
    if (existingGrant.order_id) {
      const previousOrder = await lockOrderById(connection, existingGrant.order_id)
      if (previousOrder && previousOrder.status !== 'cancelled' && !(await releaseUnpaidOrder(connection, previousOrder, 'root_grant_replaced'))) throw new ApiError(409, 'ROOT_DOMAIN_OCCUPIED', '主域名已有不可替换的订单')
    }
    await connection.query("UPDATE root_domain_grants SET public_id=?, customer_id=?, plan_id=?, order_id=NULL, status='approved', use_case=?, contact=?, cycle=?, payment_method='offline', reviewed_by=?, reviewed_at=UTC_TIMESTAMP(6) WHERE id=?", [grantPublicId, customer.id, selectedPlan.id, '后台代客下单', customer.email, cycle, input.adminId, grantId])
  } else {
    const [created] = await connection.query<ResultSetHeader>("INSERT INTO root_domain_grants (public_id, domain_id, customer_id, plan_id, status, use_case, contact, cycle, payment_method, reviewed_by, reviewed_at) VALUES (?, ?, ?, ?, 'approved', ?, ?, ?, 'offline', ?, UTC_TIMESTAMP(6))", [grantPublicId, domain.id, customer.id, selectedPlan.id, '后台代客下单', customer.email, cycle, input.adminId])
    grantId = created.insertId
  }
  const order = await insertOrder(connection, { customerId: customer.id, domainId: domain.id, namespaceId: null, serviceName: domain.name, plan, planId: selectedPlan.id, cycle, amount, source: 'admin', status: 'review', paymentMethod: 'offline', holdSql: reviewReservationSql(), holdMinutes: REVIEW_HOLD_MINUTES })
  await connection.query('UPDATE root_domain_grants SET order_id=? WHERE id=?', [order.id, grantId])
  await addOrderActivity(connection, '后台订单已预留', order)
  return order
}

export async function createApprovedRootGrantOrder(connection: PoolConnection, input: ApprovedRootGrantOrderInput): Promise<CreatedManagedOrder> {
  const [lookups] = await connection.query<GrantLookupRow[]>('SELECT domain_id, customer_id FROM root_domain_grants WHERE id=? LIMIT 1', [input.grantId])
  const lookup = lookups[0]
  if (!lookup) throw new ApiError(404, 'GRANT_NOT_FOUND', '授权申请不存在')
  const domain = await lockManagedDomainById(connection, lookup.domain_id)
  await lockCustomerById(connection, lookup.customer_id)
  const [rows] = await connection.query<ApprovedGrantRow[]>("SELECT g.id, g.customer_id, g.order_id, g.status, g.domain_id, g.plan_id, g.cycle, g.payment_method, d.name AS domain_name FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id WHERE g.id=? LIMIT 1 FOR UPDATE", [input.grantId])
  const grant = rows[0]
  if (!grant || grant.status !== 'requested') throw new ApiError(409, 'GRANT_NOT_REVIEWABLE', '当前授权状态不可执行此操作')
  assertAvailableDomain(domain)
  await assertNoBlockingNamespace(connection, domain.id)
  const selectedPlan = await lockPlan(connection, 'root', grant.cycle, { databaseId: grant.plan_id })
  const order = await insertOrder(connection, { customerId: grant.customer_id, domainId: domain.id, namespaceId: null, serviceName: grant.domain_name, plan: 'root', planId: selectedPlan.id, cycle: grant.cycle, amount: selectedPlan.amount, source: 'customer', status: 'pending', paymentMethod: grant.payment_method, holdSql: checkoutReservationSql(), holdMinutes: CHECKOUT_HOLD_MINUTES })
  await connection.query("UPDATE root_domain_grants SET status='approved', order_id=?, reviewed_by=?, reviewed_at=UTC_TIMESTAMP(6) WHERE id=?", [order.id, input.adminId, grant.id])
  await addOrderActivity(connection, '主域名订单已创建', order)
  return order
}

function isRenewalOrder(order: LockedOrder): boolean {
  return order.source === 'renewal' || order.renewal_of !== null
}

function isUnpaidOrder(order: LockedOrder): boolean {
  return ['pending', 'review'].includes(order.status) && ['unpaid', 'pending'].includes(order.payment_status)
}

async function assertOrderNotExpired(connection: PoolConnection, order: LockedOrder): Promise<void> {
  const [rows] = await connection.query<(RowDataPacket & { expired: number })[]>('SELECT CASE WHEN reservation_expires_at IS NOT NULL AND reservation_expires_at<=UTC_TIMESTAMP(6) THEN 1 ELSE 0 END AS expired FROM orders WHERE id=? LIMIT 1 FOR UPDATE', [order.id])
  if (!rows[0] || Number(rows[0].expired) === 1) throw new ApiError(409, 'ORDER_EXPIRED', '订单保留已到期')
}

async function lockNamespaceForOrder(connection: PoolConnection, order: LockedOrder, options: OrderActivationOptions = {}): Promise<LockedNamespaceRow> {
  if (!order.namespace_id) throw new ApiError(409, 'NAMESPACE_OWNERSHIP_CONFLICT', '订单未绑定有效命名空间')
  const [rows] = await connection.query<LockedNamespaceRow[]>("SELECT id, domain_id, customer_id, status, reserved_until, order_id, subscription_id, CASE WHEN reserved_until IS NOT NULL AND reserved_until<=UTC_TIMESTAMP(6) THEN 1 ELSE 0 END AS reservation_expired FROM domain_namespaces WHERE id=? LIMIT 1 FOR UPDATE", [order.namespace_id])
  const namespace = rows[0]
  if (!namespace || namespace.domain_id !== order.domain_id || namespace.customer_id !== order.customer_id) throw new ApiError(409, 'NAMESPACE_OWNERSHIP_CONFLICT', '命名空间不再属于当前订单')

  if (isRenewalOrder(order)) {
    if (namespace.status !== 'active' || !namespace.subscription_id) throw new ApiError(409, 'NAMESPACE_OWNERSHIP_CONFLICT', '续费命名空间不可用')
  } else if (namespace.status !== 'reserved' || namespace.order_id !== order.id || (!options.allowExpiredPayment && Number(namespace.reservation_expired) === 1)) {
    throw new ApiError(409, 'NAMESPACE_OWNERSHIP_CONFLICT', '命名空间预留已失效')
  }
  return namespace
}

async function lockDomainNamespaces(connection: PoolConnection, domainId: number): Promise<LockedNamespaceRow[]> {
  const [rows] = await connection.query<LockedNamespaceRow[]>("SELECT id, domain_id, customer_id, status, reserved_until, order_id, subscription_id FROM domain_namespaces WHERE domain_id=? AND status IN ('reserved','active','suspended') FOR UPDATE", [domainId])
  return rows
}

async function lockOwnedSubscription(connection: PoolConnection, order: LockedOrder): Promise<LockedSubscription | undefined> {
  const [rows] = await connection.query<LockedSubscription[]>('SELECT id, order_id, customer_id, domain_id, service_name, plan_kind, cycle, status FROM subscriptions WHERE domain_id=? AND plan_kind=? AND service_name=? FOR UPDATE', [order.domain_id, order.plan_kind, order.service_name])
  if (rows.length > 1) throw new ApiError(409, 'SUBSCRIPTION_OWNERSHIP_CONFLICT', '服务存在多个订阅记录')
  const subscription = rows[0]
  if (subscription && subscription.customer_id !== order.customer_id) throw new ApiError(409, 'SUBSCRIPTION_OWNERSHIP_CONFLICT', '服务已归属其他客户')

  if (isRenewalOrder(order)) {
    if (!subscription || order.renewal_of === null || subscription.order_id !== order.renewal_of) throw new ApiError(409, 'RENEWAL_OWNERSHIP_CONFLICT', '续费订单不再对应当前订阅')
  } else if (subscription) {
    throw new ApiError(409, 'SUBSCRIPTION_OWNERSHIP_CONFLICT', '服务已有订阅，请通过续费订单处理')
  }
  return subscription
}

async function assertRootGrantOwnership(connection: PoolConnection, order: LockedOrder, domain: ManagedDomainRow, customer: ManagedCustomerRow, subscription: LockedSubscription | undefined, grant: RootGrantRow | undefined): Promise<RootGrantRow> {
  if (!isRenewalOrder(order)) {
    if (!grant || grant.status !== 'approved' || grant.customer_id !== order.customer_id || grant.order_id !== order.id) throw new ApiError(409, 'ROOT_GRANT_OWNERSHIP_CONFLICT', '主域名授权不再属于当前订单')
    return grant
  }

  if (grant) {
    if (grant.status !== 'active' || grant.customer_id !== order.customer_id) throw new ApiError(409, 'ROOT_GRANT_OWNERSHIP_CONFLICT', '主域名授权不再属于当前订阅')
    return grant
  }

  if (!subscription || domain.customer_id !== order.customer_id || domain.subscription_id !== subscription.id || subscription.customer_id !== order.customer_id) {
    throw new ApiError(409, 'LEGACY_ROOT_OWNERSHIP_CONFLICT', '历史整域订阅的归属无法确认')
  }

  const [created] = await connection.query<ResultSetHeader>("INSERT INTO root_domain_grants (public_id, domain_id, customer_id, order_id, status, use_case, contact, cycle, payment_method, reviewed_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, UTC_TIMESTAMP(6))", [`grant-${randomUUID()}`, domain.id, customer.id, subscription.order_id, '历史订单归属修复', customer.email, order.cycle, order.payment_method ?? 'offline'])
  await connection.query("INSERT INTO audit_logs (actor_type, action, resource_type, resource_id, detail) VALUES ('system', 'root_grant.legacy_repaired', 'domain', ?, ?)", [String(domain.id), JSON.stringify({ orderId: order.public_id, subscriptionId: subscription.id, customerId: customer.id })])
  return { id: created.insertId, customer_id: customer.id, order_id: subscription.order_id, status: 'active' } as RootGrantRow
}

export async function assertOrderActivation(connection: PoolConnection, order: LockedOrder, options: OrderActivationOptions = {}): Promise<ActivationContext> {
  if (!isUnpaidOrder(order)) throw new ApiError(409, 'ORDER_NOT_PAYABLE', '订单当前不可付款')
  if (!options.allowExpiredPayment) await assertOrderNotExpired(connection, order)

  const domain = await lockManagedDomainById(connection, order.domain_id)
  const customer = await lockCustomerById(connection, order.customer_id)
  const grant = await lockRootGrant(connection, domain.id)
  let namespace: LockedNamespaceRow | undefined

  if (order.plan_kind === 'subdomain') {
    assertSubdomainSaleableDomain(domain)
    namespace = await lockNamespaceForOrder(connection, order, options)
  } else {
    if (order.namespace_id !== null) throw new ApiError(409, 'ROOT_GRANT_OWNERSHIP_CONFLICT', '整域订单不能绑定命名空间')
    if (!isRenewalOrder(order)) assertAvailableDomain(domain)
    if (!isRenewalOrder(order) && (await lockDomainNamespaces(connection, domain.id)).length) throw new ApiError(409, 'ROOT_DOMAIN_HAS_NAMESPACES', '该主域名已有客户命名空间')
  }

  const subscription = await lockOwnedSubscription(connection, order)
  if (namespace && isRenewalOrder(order) && namespace.subscription_id !== subscription?.id) throw new ApiError(409, 'NAMESPACE_OWNERSHIP_CONFLICT', '续费命名空间未绑定当前订阅')
  const rootGrant = order.plan_kind === 'root' ? await assertRootGrantOwnership(connection, order, domain, customer, subscription, grant) : undefined
  return { domain, subscription, namespace, rootGrant }
}

export async function revokeRootGrantService(connection: PoolConnection, grantId: number, actorId: number | null, reason: string): Promise<{ customerId: number; domainId: number; domainName: string }> {
  const [rows] = await connection.query<(RowDataPacket & { id: number; domain_id: number; customer_id: number; order_id: number | null; status: string; domain_name: string; subscription_id: number | null })[]>(
    'SELECT g.id, g.domain_id, g.customer_id, g.order_id, g.status, d.name AS domain_name, d.subscription_id FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id WHERE g.id=? LIMIT 1 FOR UPDATE',
    [grantId],
  )
  const grant = rows[0]
  if (!grant) throw new ApiError(404, 'GRANT_NOT_FOUND', '授权申请不存在')
  if (grant.status === 'revoked') return { customerId: grant.customer_id, domainId: grant.domain_id, domainName: grant.domain_name }

  if (grant.status === 'approved' && grant.order_id) {
    await connection.query("UPDATE orders SET status='cancelled', payment_status='failed', reservation_expires_at=NULL WHERE id=? AND status IN ('pending','review') AND payment_status IN ('unpaid','pending')", [grant.order_id])
  }
  if (['active', 'suspended'].includes(grant.status) && grant.subscription_id) {
    await connection.query("UPDATE subscriptions SET status='expired', auto_renew=FALSE, expires_at=LEAST(expires_at, UTC_DATE()) WHERE id=? AND domain_id=? AND customer_id=? AND plan_kind='root'", [grant.subscription_id, grant.domain_id, grant.customer_id])
    const [[namespaceCount]] = await connection.query<(RowDataPacket & { total: number })[]>('SELECT COUNT(*) AS total FROM domain_namespaces WHERE domain_id=? AND status IN (\'reserved\',\'active\',\'suspended\')', [grant.domain_id])
    const [[rootRecordCount]] = await connection.query<(RowDataPacket & { total: number })[]>('SELECT COUNT(*) AS total FROM dns_records WHERE domain_id=? AND namespace_id IS NULL', [grant.domain_id])
    const nextDomainStatus = Number(namespaceCount?.total ?? 0) > 0 || Number(rootRecordCount?.total ?? 0) > 0 ? 'assigned' : 'available'
    await connection.query('UPDATE domains SET customer_id=NULL, subscription_id=NULL, status=? WHERE id=? AND subscription_id=? AND customer_id=?', [nextDomainStatus, grant.domain_id, grant.subscription_id, grant.customer_id])
  }
  await connection.query('UPDATE root_domain_grants SET status=\'revoked\', order_id=NULL, reviewed_by=?, reviewed_at=UTC_TIMESTAMP(6) WHERE id=? AND status<>\'revoked\'', [actorId, grantId])
  await connection.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES (?, ?, 'root_grant.revoked', 'domain', ?, ?)", [actorId ? 'admin' : 'system', actorId, String(grant.domain_id), JSON.stringify({ grantId, customerId: grant.customer_id, reason })])
  return { customerId: grant.customer_id, domainId: grant.domain_id, domainName: grant.domain_name }
}

export async function extendOfflineReview(connection: PoolConnection, publicId: string, customerId: number, proof: string): Promise<void> {
  const order = await lockOrderByPublicId(connection, publicId)
  if (order.customer_id !== customerId || order.status !== 'pending' || !['unpaid', 'pending'].includes(order.payment_status)) throw new ApiError(409, 'ORDER_NOT_PAYABLE', '订单已过期或不可付款')
  await assertOrderActivation(connection, order)
  const [updated] = await connection.query<ResultSetHeader>(`UPDATE orders SET status='review', payment_method='offline', payment_status='pending', payment_proof=?, reservation_expires_at=${reviewReservationSql()} WHERE id=? AND status='pending'`, [proof, order.id])
  if (updated.affectedRows !== 1) throw new ApiError(409, 'ORDER_NOT_PAYABLE', '订单已过期或不可付款')
}

export async function releaseUnpaidOrder(connection: PoolConnection, order: LockedOrder, reason: string): Promise<boolean> {
  const [cancelled] = await connection.query<ResultSetHeader>("UPDATE orders SET status='cancelled', payment_status='failed', reservation_expires_at=NULL WHERE id=? AND status IN ('pending','review') AND payment_status IN ('unpaid','pending')", [order.id])
  if (cancelled.affectedRows !== 1) return false

  if (isReservationOrder({ source: order.source, plan: order.plan_kind, renewalOf: order.renewal_of })) {
    if (order.plan_kind === 'subdomain' && order.namespace_id) {
      await connection.query("UPDATE domain_namespaces SET status='released', order_id=NULL, reserved_until=NULL WHERE id=? AND order_id=? AND status='reserved'", [order.namespace_id, order.id])
    }
    if (order.plan_kind === 'root') {
      await connection.query("UPDATE root_domain_grants SET status='revoked', order_id=NULL WHERE domain_id=? AND order_id=? AND customer_id=? AND status='approved'", [order.domain_id, order.id, order.customer_id])
    }
  }
  await connection.query("INSERT INTO audit_logs (actor_type, action, resource_type, resource_id, detail) VALUES ('system', 'order.released', 'order', ?, ?)", [order.public_id, JSON.stringify({ reason })])
  return true
}

export async function releaseExpiredReservations(db: Pool): Promise<number> {
  const connection = await db.getConnection()
  try {
    await connection.beginTransaction()
    const [orders] = await connection.query<LockedOrder[]>(`SELECT ${lockedOrderColumns} FROM orders WHERE status IN ('pending','review') AND payment_status IN ('unpaid','pending') AND reservation_expires_at<=UTC_TIMESTAMP(6) FOR UPDATE`)
    let released = 0
    for (const order of orders) if (await releaseUnpaidOrder(connection, order, 'expired')) released++
    if (released) await connection.query("INSERT INTO activities (type, title, detail) VALUES ('order', '超时订单已释放', ?)", [`释放 ${released} 个待付款订单`])
    await connection.commit()
    return released
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}
