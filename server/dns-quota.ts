import type { PoolConnection, RowDataPacket } from 'mysql2/promise'
import { ApiError } from './errors.js'

export type DnsQuotaScope = 'namespace' | 'root'

export function dnsQuotaLockId(scope: DnsQuotaScope, resourceId: number): string {
  return `quota:${scope}:${resourceId}`
}

async function dnsPlanLimits(connection: PoolConnection, scope: DnsQuotaScope, resourceId: number) {
  const planKind = scope === 'namespace' ? 'subdomain' : 'root'
  const planSql = scope === 'namespace'
    ? 'SELECT p.record_limit, p.max_host_depth FROM domain_namespaces n JOIN subscriptions s ON s.id=n.subscription_id JOIN plans p ON p.id=s.plan_id WHERE n.id=? LIMIT 1'
    : 'SELECT p.record_limit, p.max_host_depth FROM domains d JOIN subscriptions s ON s.id=d.subscription_id JOIN plans p ON p.id=s.plan_id WHERE d.id=? LIMIT 1'
  let [plans] = await connection.query<(RowDataPacket & { record_limit: number | null; max_host_depth: number | null })[]>(planSql, [resourceId])
  if (!plans[0]) [plans] = await connection.query<(RowDataPacket & { record_limit: number | null; max_host_depth: number | null })[]>("SELECT record_limit, max_host_depth FROM plans WHERE kind=? AND status='active' ORDER BY sort_order, id LIMIT 1", [planKind])
  const plan = plans[0]
  if (!plan) throw new ApiError(503, 'RECORD_LIMIT_UNAVAILABLE', '解析记录额度暂不可用')
  return plan
}

export async function assertDnsHostDepth(connection: PoolConnection, scope: DnsQuotaScope, resourceId: number, host = '@'): Promise<void> {
  const plan = await dnsPlanLimits(connection, scope, resourceId)
  const depth = host === '@' ? 0 : host.split('.').filter(Boolean).length
  if (plan.max_host_depth !== null && depth > Number(plan.max_host_depth)) throw new ApiError(409, 'HOST_DEPTH_REACHED', `当前套餐最多支持 ${Number(plan.max_host_depth)} 级下级主机记录`)
}

export async function assertDnsRecordCapacity(connection: PoolConnection, scope: DnsQuotaScope, resourceId: number, host = '@'): Promise<void> {
  const plan = await dnsPlanLimits(connection, scope, resourceId)
  const depth = host === '@' ? 0 : host.split('.').filter(Boolean).length
  if (plan.max_host_depth !== null && depth > Number(plan.max_host_depth)) throw new ApiError(409, 'HOST_DEPTH_REACHED', `当前套餐最多支持 ${Number(plan.max_host_depth)} 级下级主机记录`)
  if (plan.record_limit === null) return
  const countSql = scope === 'namespace'
    ? 'SELECT COUNT(*) AS current_count FROM dns_records WHERE namespace_id=?'
    : 'SELECT COUNT(*) AS current_count FROM dns_records WHERE domain_id=? AND namespace_id IS NULL'
  const [[counts]] = await Promise.all([
    connection.query<(RowDataPacket & { current_count: number })[]>(countSql, [resourceId]),
  ])
  const limit = Number(plan.record_limit)
  if (!Number.isFinite(limit)) throw new ApiError(503, 'RECORD_LIMIT_UNAVAILABLE', '解析记录额度暂不可用')
  if (Number(counts[0]?.current_count ?? 0) >= limit) throw new ApiError(409, 'RECORD_LIMIT_REACHED', `解析记录数量已达到套餐上限（${limit} 条）`)
}

export async function lockDomainRecordCount(connection: PoolConnection, domainId: number): Promise<void> {
  await connection.query('SELECT id FROM domains WHERE id=? LIMIT 1 FOR UPDATE', [domainId])
}

export async function syncDomainRecordCount(connection: PoolConnection, domainId: number): Promise<void> {
  await connection.query('UPDATE domains SET record_count=(SELECT COUNT(*) FROM dns_records WHERE domain_id=?) WHERE id=?', [domainId, domainId])
}
