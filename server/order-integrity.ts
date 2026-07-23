import { randomInt, randomUUID } from 'node:crypto'
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { ApiError } from './errors.js'
import { NamespaceRuleError, normalizeNamespace } from './namespace-rules.js'

export const CHECKOUT_HOLD_MINUTES = 30
export const REVIEW_HOLD_MINUTES = 24 * 60

export type ManagedPaymentMethod = 'alipay' | 'offline'
export type ManagedPlan = 'root' | 'subdomain'
export type ManagedSource = 'customer' | 'admin' | 'renewal'
export type ManagedCycle = 'monthly' | 'yearly'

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

interface ManagedCustomerRow extends RowDataPacket { id: number; email: string; status: string }
interface ManagedDomainRow extends RowDataPacket { id: number; name: string; status: string; provider: string; source_status: string }
interface PlanRow extends RowDataPacket { monthly_price: string; yearly_price: string }
interface NamespaceRow extends RowDataPacket { id: number; status: string; reserved_until: Date | null }
interface RootGrantRow extends RowDataPacket { id: number; customer_id: number; order_id: number | null; status: string }
interface ApprovedGrantRow extends RootGrantRow { domain_id: number; cycle: ManagedCycle; payment_method: ManagedPaymentMethod; domain_name: string }
interface GrantLookupRow extends RowDataPacket { domain_id: number; customer_id: number }

interface CustomerSubdomainOrderInput {
  customerId: number
  domainPublicId: string
  prefix: unknown
  cycle: unknown
  paymentMethod: unknown
}

interface AdminOrderInput {
  customerPublicId: string
  domainPublicId: string
  plan: unknown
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
  return input.source !== 'renewal' && input.renewalOf === null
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

function isExpired(value: Date | null): boolean {
  return value !== null && new Date(value).getTime() <= Date.now()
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
  const [rows] = await connection.query<ManagedDomainRow[]>("SELECT d.id, d.name, d.status, ds.provider, ds.status AS source_status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.public_id=? LIMIT 1 FOR UPDATE", [publicId])
  if (!rows[0] || rows[0].provider !== 'aliyun' || rows[0].source_status !== 'connected') throw new ApiError(404, 'DOMAIN_NOT_FOUND', '主域名不存在')
  return rows[0]
}

async function lockManagedDomainById(connection: PoolConnection, id: number): Promise<ManagedDomainRow> {
  const [rows] = await connection.query<ManagedDomainRow[]>("SELECT d.id, d.name, d.status, ds.provider, ds.status AS source_status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id WHERE d.id=? LIMIT 1 FOR UPDATE", [id])
  if (!rows[0] || rows[0].provider !== 'aliyun' || rows[0].source_status !== 'connected') throw new ApiError(409, 'DOMAIN_SOURCE_UNAVAILABLE', '域名来源当前不可用')
  return rows[0]
}

function assertAvailableDomain(domain: ManagedDomainRow): void {
  if (domain.status !== 'available') throw new ApiError(409, 'ROOT_DOMAIN_OCCUPIED', '主域名当前不可销售')
}

async function lockPlanPrice(connection: PoolConnection, plan: ManagedPlan, cycle: ManagedCycle): Promise<number> {
  const [rows] = await connection.query<PlanRow[]>('SELECT monthly_price, yearly_price FROM plans WHERE kind=? LIMIT 1 FOR UPDATE', [plan])
  const selected = rows[0]
  if (!selected) throw new ApiError(500, 'PLAN_NOT_FOUND', '套餐未配置')
  return Number(cycle === 'yearly' ? selected.yearly_price : selected.monthly_price)
}

async function lockRootGrant(connection: PoolConnection, domainId: number): Promise<RootGrantRow | undefined> {
  const [rows] = await connection.query<RootGrantRow[]>('SELECT id, customer_id, order_id, status FROM root_domain_grants WHERE domain_id=? LIMIT 1 FOR UPDATE', [domainId])
  return rows[0]
}

function rootGrantBlocks(status: string): boolean {
  return ['requested', 'approved', 'active', 'suspended'].includes(status)
}

async function assertNoBlockingRootGrant(connection: PoolConnection, domainId: number): Promise<void> {
  const grant = await lockRootGrant(connection, domainId)
  if (grant && rootGrantBlocks(grant.status)) throw new ApiError(409, 'ROOT_DOMAIN_OCCUPIED', '主域名已有独占授权或正在审批')
}

async function assertNoBlockingNamespace(connection: PoolConnection, domainId: number): Promise<void> {
  const [rows] = await connection.query<NamespaceRow[]>("SELECT id, status, reserved_until FROM domain_namespaces WHERE domain_id=? AND status IN ('reserved','active','suspended') FOR UPDATE", [domainId])
  if (rows.length) throw new ApiError(409, 'ROOT_DOMAIN_HAS_NAMESPACES', '该主域名已有客户命名空间')
}

async function reserveNamespace(connection: PoolConnection, domain: ManagedDomainRow, customerId: number, prefix: string, holdSql: string): Promise<{ id: number; publicId: string }> {
  const [rows] = await connection.query<NamespaceRow[]>('SELECT id, status, reserved_until FROM domain_namespaces WHERE domain_id=? AND normalized_prefix=? LIMIT 1 FOR UPDATE', [domain.id, prefix])
  const existing = rows[0]
  if (existing && existing.status !== 'released' && !(existing.status === 'reserved' && isExpired(existing.reserved_until))) throw new ApiError(409, 'NAMESPACE_OCCUPIED', '该二级域名已被占用')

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
  const [created] = await connection.query<ResultSetHeader>(`INSERT INTO orders (public_id, number, customer_id, domain_id, namespace_id, service_name, plan_kind, cycle, amount, source, status, reservation_expires_at, payment_method, payment_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${input.holdSql}, ?, 'unpaid')`, [publicId, number, input.customerId, input.domainId, input.namespaceId, input.serviceName, input.plan, input.cycle, input.amount, input.source, input.status, input.paymentMethod])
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
  await lockCustomerById(connection, input.customerId)
  assertAvailableDomain(domain)
  await assertNoBlockingRootGrant(connection, domain.id)
  const amount = await lockPlanPrice(connection, 'subdomain', cycle)
  const namespace = await reserveNamespace(connection, domain, input.customerId, normalizedPrefix, checkoutReservationSql())
  const order = await insertOrder(connection, { customerId: input.customerId, domainId: domain.id, namespaceId: namespace.id, serviceName: `${normalizedPrefix}.${domain.name}`, plan: 'subdomain', cycle, amount, source: 'customer', status: 'pending', paymentMethod, holdSql: checkoutReservationSql(), holdMinutes: CHECKOUT_HOLD_MINUTES, namespacePublicId: namespace.publicId })
  await connection.query('UPDATE domain_namespaces SET order_id=? WHERE id=?', [order.id, namespace.id])
  await addOrderActivity(connection, '二级域名已锁定', order)
  return order
}

export async function createAdminOrder(connection: PoolConnection, input: AdminOrderInput): Promise<CreatedManagedOrder> {
  const plan = requirePlan(input.plan)
  const cycle = requireCycle(input.cycle)
  const domain = await lockManagedDomain(connection, input.domainPublicId)
  const customer = await lockCustomerByPublicId(connection, input.customerPublicId)
  assertAvailableDomain(domain)
  const configuredAmount = await lockPlanPrice(connection, plan, cycle)
  const amount = optionalNonNegativeAmount(input.amount) ?? configuredAmount

  if (plan === 'subdomain') {
    const normalizedPrefix = requirePrefix(input.prefix)
    await assertNoBlockingRootGrant(connection, domain.id)
    const namespace = await reserveNamespace(connection, domain, customer.id, normalizedPrefix, reviewReservationSql())
    const order = await insertOrder(connection, { customerId: customer.id, domainId: domain.id, namespaceId: namespace.id, serviceName: `${normalizedPrefix}.${domain.name}`, plan, cycle, amount, source: 'admin', status: 'review', paymentMethod: 'offline', holdSql: reviewReservationSql(), holdMinutes: REVIEW_HOLD_MINUTES, namespacePublicId: namespace.publicId })
    await connection.query('UPDATE domain_namespaces SET order_id=? WHERE id=?', [order.id, namespace.id])
    await addOrderActivity(connection, '后台订单已预留', order)
    return order
  }

  await assertNoBlockingNamespace(connection, domain.id)
  const existingGrant = await lockRootGrant(connection, domain.id)
  if (existingGrant && rootGrantBlocks(existingGrant.status)) throw new ApiError(409, 'ROOT_DOMAIN_OCCUPIED', '主域名已有独占授权或正在审批')
  const grantPublicId = `grant-${randomUUID()}`
  let grantId: number
  if (existingGrant) {
    grantId = existingGrant.id
    if (existingGrant.order_id) await connection.query("UPDATE orders SET status='cancelled', payment_status='failed' WHERE id=? AND status IN ('pending','review')", [existingGrant.order_id])
    await connection.query("UPDATE root_domain_grants SET public_id=?, customer_id=?, order_id=NULL, status='approved', use_case=?, contact=?, cycle=?, payment_method='offline', reviewed_by=?, reviewed_at=UTC_TIMESTAMP(6) WHERE id=?", [grantPublicId, customer.id, '后台代客下单', customer.email, cycle, input.adminId, grantId])
  } else {
    const [created] = await connection.query<ResultSetHeader>("INSERT INTO root_domain_grants (public_id, domain_id, customer_id, status, use_case, contact, cycle, payment_method, reviewed_by, reviewed_at) VALUES (?, ?, ?, 'approved', ?, ?, ?, 'offline', ?, UTC_TIMESTAMP(6))", [grantPublicId, domain.id, customer.id, '后台代客下单', customer.email, cycle, input.adminId])
    grantId = created.insertId
  }
  const order = await insertOrder(connection, { customerId: customer.id, domainId: domain.id, namespaceId: null, serviceName: domain.name, plan, cycle, amount, source: 'admin', status: 'review', paymentMethod: 'offline', holdSql: reviewReservationSql(), holdMinutes: REVIEW_HOLD_MINUTES })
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
  const [rows] = await connection.query<ApprovedGrantRow[]>("SELECT g.id, g.customer_id, g.order_id, g.status, g.domain_id, g.cycle, g.payment_method, d.name AS domain_name FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id WHERE g.id=? LIMIT 1 FOR UPDATE", [input.grantId])
  const grant = rows[0]
  if (!grant || grant.status !== 'requested') throw new ApiError(409, 'GRANT_NOT_REVIEWABLE', '当前授权状态不可执行此操作')
  assertAvailableDomain(domain)
  await assertNoBlockingNamespace(connection, domain.id)
  const amount = await lockPlanPrice(connection, 'root', grant.cycle)
  const order = await insertOrder(connection, { customerId: grant.customer_id, domainId: domain.id, namespaceId: null, serviceName: grant.domain_name, plan: 'root', cycle: grant.cycle, amount, source: 'customer', status: 'pending', paymentMethod: grant.payment_method, holdSql: checkoutReservationSql(), holdMinutes: CHECKOUT_HOLD_MINUTES })
  await connection.query("UPDATE root_domain_grants SET status='approved', order_id=?, reviewed_by=?, reviewed_at=UTC_TIMESTAMP(6) WHERE id=?", [order.id, input.adminId, grant.id])
  await addOrderActivity(connection, '主域名订单已创建', order)
  return order
}
