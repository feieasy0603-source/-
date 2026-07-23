import { Router as createRouter, type Request } from 'express'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { withSourceOperationLock } from '../aliyun-accounts.js'
import { ApiError } from '../errors.js'

interface SourceLookup extends RowDataPacket { source_id: number; provider: string; source_status: string }
interface LockedDomain extends RowDataPacket {
  id: number; source_id: number; provider: string; source_status: string; name: string
  customer_id: number | null; subscription_id: number | null
}
interface Dependencies extends RowDataPacket {
  has_orders: number; has_subscriptions: number; has_namespaces: number
  has_grants: number; has_requests: number; has_records: number
}

const blockers: Array<[keyof Dependencies, string]> = [
  ['has_orders', '订单'], ['has_subscriptions', '订阅'],
  ['has_namespaces', '二级域名'], ['has_grants', '主域名授权'],
  ['has_requests', 'DNS 申请'], ['has_records', '解析记录'],
]

function removableSource(provider: string, status: string) {
  return provider === 'aliyun' || (provider === 'manual' && status === 'disabled')
}

const dependencySql = `
  SELECT EXISTS(SELECT 1 FROM orders WHERE domain_id=?) AS has_orders,
         EXISTS(SELECT 1 FROM subscriptions WHERE domain_id=?) AS has_subscriptions,
         EXISTS(SELECT 1 FROM domain_namespaces WHERE domain_id=?) AS has_namespaces,
         EXISTS(SELECT 1 FROM root_domain_grants WHERE domain_id=?) AS has_grants,
         EXISTS(SELECT 1 FROM dns_change_requests WHERE domain_id=?) AS has_requests,
         EXISTS(SELECT 1 FROM dns_records WHERE domain_id=?) AS has_records`

async function removeOnConnection(connection: PoolConnection, publicId: string, sourceId: number, actorId: number | null) {
  await connection.beginTransaction()
  try {
    const [rows] = await connection.query<LockedDomain[]>(
      `SELECT d.id, d.source_id, d.name, d.customer_id, d.subscription_id, s.provider, s.status AS source_status
       FROM domains d JOIN domain_sources s ON s.id=d.source_id
       WHERE d.public_id=? LIMIT 1 FOR UPDATE`, [publicId])
    const domain = rows[0]
    if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
    if (domain.source_id !== sourceId) throw new ApiError(409, 'DOMAIN_SOURCE_CHANGED', '域名来源正在变更，请稍后重试')
    if (!removableSource(domain.provider, domain.source_status)) throw new ApiError(409, 'DOMAIN_NOT_REMOVABLE', '仅阿里云导入域名或已停用的手动域名可以移出域名池')

    const [dependencies] = await connection.query<Dependencies[]>(dependencySql, [domain.id, domain.id, domain.id, domain.id, domain.id, domain.id])
    const blocked = blockers.find(([field]) => Boolean(dependencies[0]?.[field]))
    if (blocked) throw new ApiError(409, 'DOMAIN_IN_USE', `域名仍有关联${blocked[1]}，不能移除`)

    const orphanedAssignment = domain.customer_id || domain.subscription_id
      ? { customerId: domain.customer_id, subscriptionId: domain.subscription_id }
      : undefined
    await connection.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'domain.removed', 'domain', ?, ?)", [actorId, publicId, JSON.stringify({ name: domain.name, sourceId, orphanedAssignment })])
    const [deleted] = await connection.query<ResultSetHeader>('DELETE FROM domains WHERE id=?', [domain.id])
    if (deleted.affectedRows !== 1) throw new ApiError(409, 'DOMAIN_CHANGED', '域名已发生变化，请重试')
    await connection.commit()
  } catch (error) {
    await connection.rollback()
    throw error
  }
}

export async function removeDomainAsset(db: Pool, publicId: string, actorId: number | null): Promise<void> {
  const [rows] = await db.query<SourceLookup[]>('SELECT d.source_id, s.provider, s.status AS source_status FROM domains d JOIN domain_sources s ON s.id=d.source_id WHERE d.public_id=? LIMIT 1', [publicId])
  const domain = rows[0]
  if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
  if (!removableSource(domain.provider, domain.source_status)) throw new ApiError(409, 'DOMAIN_NOT_REMOVABLE', '仅阿里云导入域名或已停用的手动域名可以移出域名池')
  await withSourceOperationLock(db, domain.source_id, connection => removeOnConnection(connection, publicId, domain.source_id, actorId))
}

export function domainAssetRoutes(db: Pool | null) {
  const router = createRouter()
  router.delete('/:domainId', async (request, response, next) => {
    try {
      if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用')
      await removeDomainAsset(db, String(request.params.domainId), (request as Request & { adminId?: number }).adminId ?? null)
      response.status(204).end()
    } catch (error) { next(error) }
  })
  return router
}
