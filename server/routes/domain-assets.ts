import { Router as createRouter, type Request } from 'express'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { withSourceOperationLock } from '../aliyun-accounts.js'
import { compensateDelete } from '../dns-change.js'
import { dnsTransactionOnConnection } from '../dns-transaction.js'
import { ApiError } from '../errors.js'
import type { DnsProviderResolver } from '../provider.js'

export type DomainRemovalDnsAction = 'preserve' | 'delete'

interface DomainLookup extends RowDataPacket {
  id: number; source_id: number; remote_id: string; name: string; removed_at: Date | null
}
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

export function domainRemovalDnsAction(value: unknown): DomainRemovalDnsAction {
  if (value === undefined || value === 'preserve') return 'preserve'
  if (value === 'delete') return 'delete'
  throw new ApiError(400, 'INVALID_INPUT', '解析处理方式无效')
}

async function removeOnConnection(
  connection: PoolConnection,
  publicId: string,
  sourceId: number,
  actorId: number | null,
  dnsAction: DomainRemovalDnsAction,
  remoteRecordCount = 0,
  deletedRecords = 0,
) {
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
      dnsAction,
      recordCount: Number(domain.record_count),
      ...(dnsAction === 'delete' ? { remoteRecordCount, deletedRecords } : {}),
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

async function deleteLocalRecord(db: Pool, domainId: number, remoteId: string): Promise<void> {
  const connection = await db.getConnection()
  try {
    await dnsTransactionOnConnection(connection, async local => {
      await local.query('DELETE FROM dns_records WHERE domain_id=? AND remote_id=?', [domainId, remoteId])
      await local.query('UPDATE domains SET record_count=(SELECT COUNT(*) FROM dns_records WHERE domain_id=?) WHERE id=?', [domainId, domainId])
    })
  } finally {
    connection.release()
  }
}

async function restoreLocalRemoteId(db: Pool, domainId: number, previousRemoteId: string, replacementRemoteId: string): Promise<void> {
  await db.query('UPDATE dns_records SET remote_id=? WHERE domain_id=? AND remote_id=?', [replacementRemoteId, domainId, previousRemoteId])
}

async function markDomainDnsError(db: Pool, domainId: number): Promise<void> {
  await db.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [domainId])
}

async function softRemoveAfterProviderLock(
  db: Pool,
  publicId: string,
  sourceId: number,
  actorId: number | null,
  dnsAction: DomainRemovalDnsAction,
  remoteRecordCount: number,
  deletedRecords: number,
): Promise<void> {
  const connection = await db.getConnection()
  try {
    await removeOnConnection(connection, publicId, sourceId, actorId, dnsAction, remoteRecordCount, deletedRecords)
  } finally {
    connection.release()
  }
}

export async function removeDomainAsset(
  db: Pool,
  providers: DnsProviderResolver,
  publicId: string,
  actorId: number | null,
  dnsAction: DomainRemovalDnsAction,
): Promise<{ deletedRecords: number }> {
  const [rows] = await db.query<DomainLookup[]>('SELECT id, source_id, remote_id, name, removed_at FROM domains WHERE public_id=? LIMIT 1', [publicId])
  const domain = rows[0]
  if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
  if (dnsAction === 'preserve') {
    await withSourceOperationLock(db, domain.source_id, connection => removeOnConnection(connection, publicId, domain.source_id, actorId, dnsAction))
    return { deletedRecords: 0 }
  }

  return providers.withDomainProvider(domain.id, async provider => {
    const [currentRows] = await db.query<DomainLookup[]>('SELECT id, source_id, remote_id, name, removed_at FROM domains WHERE id=? LIMIT 1', [domain.id])
    const current = currentRows[0]
    if (!current) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
    if (current.source_id !== domain.source_id) throw new ApiError(409, 'DOMAIN_SOURCE_CHANGED', '域名来源正在变更，请稍后重试')
    if (current.removed_at) return { deletedRecords: 0 }

    const zone = { remoteId: current.remote_id, name: current.name }
    const records = await provider.listRecords(zone)
    let deletedRecords = 0
    for (const record of records) {
      await compensateDelete({
        provider,
        zone,
        remoteId: record.remoteId,
        previous: record,
        remove: () => deleteLocalRecord(db, current.id, record.remoteId),
        restoreRemoteId: replacementId => restoreLocalRemoteId(db, current.id, record.remoteId, replacementId),
        markError: () => markDomainDnsError(db, current.id),
      })
      deletedRecords += 1
    }
    await softRemoveAfterProviderLock(db, publicId, current.source_id, actorId, dnsAction, records.length, deletedRecords)
    return { deletedRecords }
  })
}

export function domainAssetRoutes(db: Pool | null, providers: DnsProviderResolver) {
  const router = createRouter()
  router.delete('/:domainId', async (request, response, next) => {
    try {
      if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用')
      await removeDomainAsset(db, providers, String(request.params.domainId), (request as Request & { adminId?: number }).adminId ?? null, domainRemovalDnsAction(request.query.dns))
      response.status(204).end()
    } catch (error) { next(error) }
  })
  return router
}
