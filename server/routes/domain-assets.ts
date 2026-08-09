import { randomUUID } from 'node:crypto'
import { Router as createRouter, type Request } from 'express'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { withSourceOperationLock } from '../aliyun-accounts.js'
import { compensateDelete } from '../dns-change.js'
import { dnsTransactionOnConnection } from '../dns-transaction.js'
import { ApiError } from '../errors.js'
import type { DnsProviderResolver } from '../provider.js'

export type DomainRemovalDnsAction = 'preserve' | 'delete'
export type DomainRegistrationStatus = 'unknown' | 'unfiled' | 'filed'

interface DomainLookup extends RowDataPacket {
  id: number; source_id: number; remote_id: string; name: string; removed_at: Date | null
}
interface LockedDomain extends RowDataPacket {
  id: number; source_id: number; remote_id: string; provider: string; source_status: string; name: string
  customer_id: number | null; subscription_id: number | null
  record_count: number; removed_at: Date | null
}
interface RelationshipSummary extends RowDataPacket {
  order_count: number; subscription_count: number; namespace_count: number
  grant_count: number; request_count: number
}
interface PendingDnsOperation extends RowDataPacket { status: string }
type DomainRemovalJobStatus = 'pending' | 'processing' | 'succeeded'
interface DomainRemovalJobRow extends RowDataPacket {
  id: number; public_id: string; domain_id: number; domain_public_id: string; actor_admin_id: number | null
  source_id: number; zone_remote_id: string; zone_name: string; status: DomainRemovalJobStatus
  attempts: number; lease_token: string | null; removed_at: Date | null
  remote_record_count: number; deleted_records: number; last_error: string | null
}

export interface DomainRemovalResult { deletedRecords: number; queued?: boolean; operationId?: string }
export interface DomainRemovalBatchResult { processed: number; succeeded: number; deferred: number }

export function domainProfileInput(value: Record<string, unknown>) {
  const registrationStatus = String(value.registrationStatus ?? '') as DomainRegistrationStatus
  const portalVisible = value.portalVisible
  const icpNumber = String(value.icpNumber ?? '').trim()
  const registrationNote = String(value.registrationNote ?? '').trim()
  if (!['unknown', 'unfiled', 'filed'].includes(registrationStatus) || typeof portalVisible !== 'boolean') throw new ApiError(400, 'INVALID_DOMAIN_PROFILE', '请选择有效的备案状态和门户展示状态')
  if (icpNumber.length > 120) throw new ApiError(400, 'INVALID_DOMAIN_PROFILE', '备案号不能超过 120 个字符')
  if (registrationNote.length > 255) throw new ApiError(400, 'INVALID_DOMAIN_PROFILE', '备案说明不能超过 255 个字符')
  return { registrationStatus, icpNumber: registrationStatus === 'filed' && icpNumber ? icpNumber : null, registrationNote: registrationNote || null, portalVisible }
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

async function assertNoPendingDnsOperation(db: Pick<Pool | PoolConnection, 'query'>, domainId: number): Promise<void> {
  const [rows] = await db.query<PendingDnsOperation[]>('SELECT status FROM dns_operations WHERE active_domain_id=? LIMIT 1', [domainId])
  if (rows[0]) throw new ApiError(409, 'DNS_RECONCILIATION_PENDING', '该域名存在未完成的 DNS 对账，完成前不能移出域名池')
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
      `SELECT d.id, d.source_id, d.remote_id, d.name, d.customer_id, d.subscription_id, d.record_count, d.removed_at,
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
    await assertNoPendingDnsOperation(connection, domain.id)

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
    if (dnsAction === 'preserve') await connection.query("UPDATE domain_removal_jobs SET status='succeeded', lease_token=NULL, lease_until=NULL, next_attempt_at=NULL, last_error='Cancelled by preserve-DNS removal', completed_at=UTC_TIMESTAMP(6) WHERE domain_id=? AND status IN ('pending','processing')", [domain.id])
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

async function purgeLocalRecords(db: Pool, domainId: number): Promise<void> {
  const connection = await db.getConnection()
  try {
    await dnsTransactionOnConnection(connection, async local => {
      await local.query('DELETE FROM dns_records WHERE domain_id=?', [domainId])
      await local.query('UPDATE domains SET record_count=0 WHERE id=?', [domainId])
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

async function enqueueDomainRemoval(db: Pool, domain: DomainLookup, actorId: number | null): Promise<{ publicId: string; status: DomainRemovalJobStatus }> {
  return withSourceOperationLock(db, domain.source_id, async connection => {
    await connection.beginTransaction()
    try {
      const [domains] = await connection.query<DomainLookup[]>('SELECT id, source_id, remote_id, name, removed_at FROM domains WHERE id=? LIMIT 1 FOR UPDATE', [domain.id])
      const current = domains[0]
      if (!current) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
      if (current.source_id !== domain.source_id) throw new ApiError(409, 'DOMAIN_SOURCE_CHANGED', '域名来源正在变更，请稍后重试')
      if (current.removed_at) { await connection.commit(); return { publicId: '', status: 'succeeded' } }
      await assertNoPendingDnsOperation(connection, current.id)
      const [jobs] = await connection.query<DomainRemovalJobRow[]>('SELECT id, public_id, status FROM domain_removal_jobs WHERE domain_id=? LIMIT 1 FOR UPDATE', [current.id])
      const existing = jobs[0]
      if (existing?.status === 'processing') { await connection.commit(); return { publicId: existing.public_id, status: existing.status } }
      const publicId = existing?.status === 'pending' ? existing.public_id : `domain-removal-${randomUUID()}`
      if (existing) {
        await connection.query("UPDATE domain_removal_jobs SET public_id=?, actor_admin_id=?, source_id=?, zone_remote_id=?, zone_name=?, attempts=IF(status='succeeded',0,attempts), remote_record_count=IF(status='succeeded',0,remote_record_count), deleted_records=IF(status='succeeded',0,deleted_records), status='pending', lease_token=NULL, lease_until=NULL, next_attempt_at=UTC_TIMESTAMP(6), last_error=NULL, completed_at=NULL WHERE id=?", [publicId, actorId, current.source_id, current.remote_id, current.name, existing.id])
      } else {
        await connection.query("INSERT INTO domain_removal_jobs (public_id, domain_id, actor_admin_id, source_id, zone_remote_id, zone_name, status, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', UTC_TIMESTAMP(6))", [publicId, current.id, actorId, current.source_id, current.remote_id, current.name])
      }
      await connection.commit()
      return { publicId, status: 'pending' }
    } catch (error) {
      await connection.rollback()
      throw error
    }
  })
}

async function getDomainRemovalJob(db: Pool, publicId: string): Promise<DomainRemovalJobRow | null> {
  const [rows] = await db.query<DomainRemovalJobRow[]>(`SELECT j.id, j.public_id, j.domain_id, d.public_id AS domain_public_id, j.actor_admin_id,
    j.source_id, j.zone_remote_id, j.zone_name, j.status, j.attempts, j.lease_token, d.removed_at,
    j.remote_record_count, j.deleted_records, j.last_error
    FROM domain_removal_jobs j JOIN domains d ON d.id=j.domain_id WHERE j.public_id=? LIMIT 1`, [publicId])
  return rows[0] ?? null
}

async function claimDomainRemovalJob(db: Pool, publicId?: string): Promise<DomainRemovalJobRow | null> {
  const token = randomUUID()
  const force = Boolean(publicId)
  const [candidates] = await db.query<(RowDataPacket & { id: number; public_id: string })[]>(publicId
    ? "SELECT id, public_id FROM domain_removal_jobs WHERE public_id=? AND (status='pending' OR (status='processing' AND lease_until<UTC_TIMESTAMP(6))) LIMIT 1"
    : "SELECT id, public_id FROM domain_removal_jobs WHERE (status='pending' AND (next_attempt_at IS NULL OR next_attempt_at<=UTC_TIMESTAMP(6))) OR (status='processing' AND lease_until<UTC_TIMESTAMP(6)) ORDER BY updated_at LIMIT 1", publicId ? [publicId] : [])
  const candidate = candidates[0]
  const id = candidate?.id
  if (!id) return null
  const due = force ? "status='pending'" : "(status='pending' AND (next_attempt_at IS NULL OR next_attempt_at<=UTC_TIMESTAMP(6)))"
  const [claimed] = await db.query<ResultSetHeader>(`UPDATE domain_removal_jobs SET status='processing', attempts=attempts+1, lease_token=?, lease_until=DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE), next_attempt_at=NULL, last_error=NULL WHERE id=? AND (${due} OR (status='processing' AND lease_until<UTC_TIMESTAMP(6)))`, [token, id])
  if (claimed.affectedRows !== 1) return null
  return getDomainRemovalJob(db, candidate.public_id)
}

async function finishDomainRemovalJob(db: Pool, job: DomainRemovalJobRow): Promise<void> {
  await db.query("UPDATE domain_removal_jobs SET status='succeeded', lease_token=NULL, lease_until=NULL, next_attempt_at=NULL, last_error=NULL, completed_at=UTC_TIMESTAMP(6) WHERE id=? AND status='processing' AND lease_token=?", [job.id, job.lease_token])
}

async function deferDomainRemovalJob(db: Pool, job: DomainRemovalJobRow, error: unknown): Promise<void> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000)
  const delay = Math.min(3600, 15 * 2 ** Math.min(8, Math.max(0, Number(job.attempts) - 1)))
  await db.query("UPDATE domain_removal_jobs SET status='pending', lease_token=NULL, lease_until=NULL, next_attempt_at=DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ? SECOND), last_error=? WHERE id=? AND status='processing' AND lease_token=?", [delay, message, job.id, job.lease_token])
  await markDomainDnsError(db, job.domain_id)
}

async function executeDomainRemovalJob(db: Pool, providers: DnsProviderResolver, job: DomainRemovalJobRow): Promise<'succeeded' | 'deferred'> {
  if (job.removed_at) { await finishDomainRemovalJob(db, job); return 'succeeded' }
  try {
    await providers.withSourceProvider(job.source_id, async provider => {
      const [domains] = await db.query<DomainLookup[]>('SELECT id, source_id, remote_id, name, removed_at FROM domains WHERE id=? LIMIT 1', [job.domain_id])
      const current = domains[0]
      if (!current) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
      if (current.removed_at) return
      if (current.source_id !== job.source_id || current.remote_id !== job.zone_remote_id || current.name !== job.zone_name) throw new ApiError(409, 'DOMAIN_SOURCE_CHANGED', '域名来源或远端 Zone 在删除任务创建后发生变化')
      await assertNoPendingDnsOperation(db, current.id)
      const zone = { remoteId: job.zone_remote_id, name: job.zone_name }
      const records = await provider.listRecords(zone)
      await db.query("UPDATE domain_removal_jobs SET remote_record_count=GREATEST(remote_record_count, deleted_records+?), lease_until=DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE) WHERE id=? AND status='processing' AND lease_token=?", [records.length, job.id, job.lease_token])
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
        await db.query("UPDATE domain_removal_jobs SET deleted_records=deleted_records+1, lease_until=DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE) WHERE id=? AND status='processing' AND lease_token=?", [job.id, job.lease_token])
      }
      await purgeLocalRecords(db, current.id)
      const [metrics] = await db.query<(RowDataPacket & { remote_record_count: number; deleted_records: number })[]>('SELECT remote_record_count, deleted_records FROM domain_removal_jobs WHERE id=?', [job.id])
      await softRemoveAfterProviderLock(db, job.domain_public_id, current.source_id, job.actor_admin_id, 'delete', Number(metrics[0]?.remote_record_count ?? records.length), Number(metrics[0]?.deleted_records ?? records.length))
    })
    await finishDomainRemovalJob(db, job)
    return 'succeeded'
  } catch (error) {
    await deferDomainRemovalJob(db, job, error)
    return 'deferred'
  }
}

export async function processDomainRemovalJob(db: Pool, providers: DnsProviderResolver, publicId: string): Promise<{ status: DomainRemovalJobStatus; deletedRecords: number }> {
  const job = await claimDomainRemovalJob(db, publicId)
  if (job) await executeDomainRemovalJob(db, providers, job)
  const current = await getDomainRemovalJob(db, publicId)
  return { status: current?.status ?? 'succeeded', deletedRecords: Number(current?.deleted_records ?? 0) }
}

export async function runDomainRemovalOutboxBatch(db: Pool, providers: DnsProviderResolver, limit = 5): Promise<DomainRemovalBatchResult> {
  const result: DomainRemovalBatchResult = { processed: 0, succeeded: 0, deferred: 0 }
  for (let index = 0; index < Math.max(1, Math.min(25, limit)); index += 1) {
    const job = await claimDomainRemovalJob(db)
    if (!job) break
    result.processed += 1
    const outcome = await executeDomainRemovalJob(db, providers, job)
    if (outcome === 'succeeded') result.succeeded += 1
    else result.deferred += 1
  }
  return result
}

export async function removeDomainAsset(
  db: Pool,
  providers: DnsProviderResolver,
  publicId: string,
  actorId: number | null,
  dnsAction: DomainRemovalDnsAction,
): Promise<DomainRemovalResult> {
  const [rows] = await db.query<DomainLookup[]>('SELECT id, source_id, remote_id, name, removed_at FROM domains WHERE public_id=? LIMIT 1', [publicId])
  const domain = rows[0]
  if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
  if (dnsAction === 'preserve') {
    await withSourceOperationLock(db, domain.source_id, connection => removeOnConnection(connection, publicId, domain.source_id, actorId, dnsAction))
    return { deletedRecords: 0 }
  }

  if (domain.removed_at) return { deletedRecords: 0 }
  const job = await enqueueDomainRemoval(db, domain, actorId)
  if (!job.publicId) return { deletedRecords: 0 }
  const processed = await processDomainRemovalJob(db, providers, job.publicId)
  return processed.status === 'succeeded'
    ? { deletedRecords: processed.deletedRecords }
    : { deletedRecords: processed.deletedRecords, queued: true, operationId: job.publicId }
}

export function domainAssetRoutes(db: Pool | null, providers: DnsProviderResolver) {
  const router = createRouter()
  router.patch('/:domainId/profile', async (request, response, next) => {
    if (!db) return next(new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'))
    const profile = domainProfileInput(request.body ?? {})
    const connection = await db.getConnection()
    try {
      await connection.beginTransaction()
      const [domains] = await connection.query<(RowDataPacket & { id: number; name: string })[]>('SELECT id, name FROM domains WHERE public_id=? AND removed_at IS NULL LIMIT 1 FOR UPDATE', [request.params.domainId])
      const domain = domains[0]
      if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
      await connection.query('UPDATE domains SET registration_status=?, icp_number=?, registration_note=?, portal_visible=? WHERE id=?', [profile.registrationStatus, profile.icpNumber, profile.registrationNote, profile.portalVisible, domain.id])
      await connection.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'domain.profile.updated', 'domain', ?, ?)", [(request as Request & { adminId?: number }).adminId ?? null, request.params.domainId, JSON.stringify({ name: domain.name, ...profile })])
      await connection.commit()
      response.json({ domain: { id: request.params.domainId, ...profile, icpNumber: profile.icpNumber ?? undefined, registrationNote: profile.registrationNote ?? undefined } })
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  router.delete('/:domainId', async (request, response, next) => {
    try {
      if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用')
      const result = await removeDomainAsset(db, providers, String(request.params.domainId), (request as Request & { adminId?: number }).adminId ?? null, domainRemovalDnsAction(request.query.dns))
      if (result.queued) return response.status(202).json({ queued: true, operationId: result.operationId, message: '远端删除已进入后台重试队列' })
      response.status(204).end()
    } catch (error) { next(error) }
  })
  return router
}
