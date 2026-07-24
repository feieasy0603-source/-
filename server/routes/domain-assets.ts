import { Router as createRouter, type Request } from 'express'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { withSourceOperationLock } from '../aliyun-accounts.js'
import { ApiError } from '../errors.js'

interface SourceLookup extends RowDataPacket { source_id: number }
interface LockedDomain extends RowDataPacket {
  id: number; source_id: number; provider: string; source_status: string; name: string
  customer_id: number | null; subscription_id: number | null
  record_count: number; removed_at: Date | null
}
interface RelationshipSummary extends RowDataPacket {
  order_count: number; subscription_count: number; namespace_count: number
  grant_count: number; request_count: number
}

const relationshipSummarySql = `
  SELECT (SELECT COUNT(*) FROM orders WHERE domain_id=?) AS order_count,
         (SELECT COUNT(*) FROM subscriptions WHERE domain_id=?) AS subscription_count,
         (SELECT COUNT(*) FROM domain_namespaces WHERE domain_id=?) AS namespace_count,
         (SELECT COUNT(*) FROM root_domain_grants WHERE domain_id=?) AS grant_count,
         (SELECT COUNT(*) FROM dns_change_requests WHERE domain_id=?) AS request_count`

async function removeOnConnection(connection: PoolConnection, publicId: string, sourceId: number, actorId: number | null) {
  await connection.beginTransaction()
  try {
    const [rows] = await connection.query<LockedDomain[]>(
      `SELECT d.id, d.source_id, d.name, d.customer_id, d.subscription_id, d.record_count, d.removed_at,
              s.provider, s.status AS source_status
       FROM domains d JOIN domain_sources s ON s.id=d.source_id
       WHERE d.public_id=? LIMIT 1 FOR UPDATE`, [publicId])
    const domain = rows[0]
    if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
    if (domain.source_id !== sourceId) throw new ApiError(409, 'DOMAIN_SOURCE_CHANGED', '域名来源正在变更，请稍后重试')
    if (domain.removed_at) {
      await connection.commit()
      return
    }

    const [summary] = await connection.query<RelationshipSummary[]>(relationshipSummarySql, [domain.id, domain.id, domain.id, domain.id, domain.id])
    const detail = {
      name: domain.name,
      sourceId,
      dnsAction: 'preserve',
      recordCount: Number(domain.record_count),
      relationships: {
        orders: Number(summary[0]?.order_count),
        subscriptions: Number(summary[0]?.subscription_count),
        namespaces: Number(summary[0]?.namespace_count),
        grants: Number(summary[0]?.grant_count),
        requests: Number(summary[0]?.request_count),
      },
    }
    await connection.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'domain.removed', 'domain', ?, ?)", [actorId, publicId, JSON.stringify(detail)])
    const [updated] = await connection.query<ResultSetHeader>('UPDATE domains SET removed_at=UTC_TIMESTAMP(6) WHERE id=? AND removed_at IS NULL', [domain.id])
    if (updated.affectedRows !== 1) throw new ApiError(409, 'DOMAIN_CHANGED', '域名已发生变化，请重试')
    await connection.commit()
  } catch (error) {
    await connection.rollback()
    throw error
  }
}

export async function removeDomainAsset(db: Pool, publicId: string, actorId: number | null): Promise<void> {
  const [rows] = await db.query<SourceLookup[]>('SELECT source_id FROM domains WHERE public_id=? LIMIT 1', [publicId])
  const domain = rows[0]
  if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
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
