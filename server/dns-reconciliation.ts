import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { DnsOperationStatus } from './dns-idempotency.js'
import { dnsPayloadEqual } from './dns-operation-snapshot.js'
import { dnsTransactionOnConnection, withDnsRecordLock } from './dns-transaction.js'
import { loadPlatformState } from './platform-data.js'
import type { DnsProviderResolver, RecordPayload, RemoteRecord } from './provider.js'

type Queryable = Pick<Pool | PoolConnection, 'query'>
type Action = 'create' | 'update' | 'delete'
type Scope = 'admin' | 'namespace' | 'root_grant'
type ResponseMode = 'admin_compact' | 'admin_full' | 'portal'

interface OperationRow extends RowDataPacket {
  id: number
  public_id: string
  actor_scope: string
  domain_id: number
  domain_public_id: string
  domain_name: string
  namespace_id: number | null
  operation_scope: Scope | null
  resource_id: number | null
  response_mode: ResponseMode | null
  source_id: number | null
  zone_remote_id: string | null
  zone_name: string | null
  target_remote_record_id: string | null
  action: Action
  record_public_id: string
  payload: unknown
  previous_payload: unknown
  baseline_remote_ids: unknown
  local_record_updated_at: Date | string | null
  remote_record_id: string | null
  status: DnsOperationStatus
  reconcile_token: string | null
  observation_hash: string | null
  observation_count: number
}

interface LocalRecordRow extends RowDataPacket {
  id: number
  public_id: string
  namespace_id: number | null
  remote_id: string
  type: string
  host: string
  value: string
  ttl: number
  priority: number | null
  updated_at: string
}

interface SummaryRow extends RowDataPacket {
  id: string
  domainId: string
  domainName: string
  action: Action
  recordId: string
  scope: Scope | null
  status: DnsOperationStatus
  attempts: number
  reconcileAttempts: number
  lastError: string | null
  createdAt: string
  updatedAt: string
  nextReconcileAt: string | null
}

export interface DnsOperationSummary {
  id: string
  domainId: string
  domainName: string
  action: Action
  recordId: string
  scope: Scope | null
  status: DnsOperationStatus
  attempts: number
  reconcileAttempts: number
  lastError?: string
  createdAt: string
  updatedAt: string
  nextReconcileAt?: string
}

export interface DnsReconciliationResult {
  processed: number
  succeeded: number
  retryable: number
  manualReview: number
  deferred: number
}

function parseJson<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null
  if (Buffer.isBuffer(value)) return JSON.parse(value.toString('utf8')) as T
  if (typeof value === 'string') return JSON.parse(value) as T
  return value as T
}

function payload(row: LocalRecordRow): RecordPayload {
  return { type: row.type, host: row.host, value: row.value, ttl: Number(row.ttl), priority: row.priority === null ? undefined : Number(row.priority) }
}

function actorId(scope: string): number | null {
  const match = scope.match(/^user:([1-9]\d*)$/)
  return match ? Number(match[1]) : null
}

function summary(row: SummaryRow): DnsOperationSummary {
  return {
    id: row.id,
    domainId: row.domainId,
    domainName: row.domainName,
    action: row.action,
    recordId: row.recordId,
    scope: row.scope,
    status: row.status,
    attempts: Number(row.attempts),
    reconcileAttempts: Number(row.reconcileAttempts),
    ...(row.lastError ? { lastError: row.lastError } : {}),
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    ...(row.nextReconcileAt ? { nextReconcileAt: String(row.nextReconcileAt) } : {}),
  }
}

const summarySelect = `SELECT o.public_id AS id, d.public_id AS domainId, d.name AS domainName,
  o.action, o.record_public_id AS recordId, o.operation_scope AS scope, o.status,
  o.attempts, o.reconcile_attempts AS reconcileAttempts, o.last_error AS lastError,
  DATE_FORMAT(o.created_at, '%Y-%m-%d %H:%i:%s') AS createdAt,
  DATE_FORMAT(o.updated_at, '%Y-%m-%d %H:%i:%s') AS updatedAt,
  DATE_FORMAT(o.next_reconcile_at, '%Y-%m-%d %H:%i:%s') AS nextReconcileAt
  FROM dns_operations o JOIN domains d ON d.id=o.domain_id`

export async function listDnsOperations(db: Pool, input: { page: number; pageSize: number; status?: string; query?: string }) {
  const offset = (input.page - 1) * input.pageSize
  const query = String(input.query ?? '').trim().slice(0, 100)
  const like = `%${query}%`
  const allowed = ['reconcile_required', 'reconciling', 'manual_review']
  const status = allowed.includes(String(input.status)) ? String(input.status) : null
  const statusSql = status ? 'o.status=?' : "o.status IN ('reconcile_required','reconciling','manual_review')"
  const filters = status ? [status, query, like, like, like] : [query, like, like, like]
  const where = ` WHERE ${statusSql} AND (?='' OR d.name LIKE ? OR o.record_public_id LIKE ? OR COALESCE(o.last_error,'') LIKE ?)`
  const [[rows], [counts]] = await Promise.all([
    db.query<SummaryRow[]>(`${summarySelect}${where} ORDER BY o.updated_at DESC LIMIT ? OFFSET ?`, [...filters, input.pageSize, offset]),
    db.query<(RowDataPacket & { total: number })[]>(`SELECT COUNT(*) AS total FROM dns_operations o JOIN domains d ON d.id=o.domain_id${where}`, filters),
  ])
  const total = Number(counts[0]?.total ?? 0)
  return { items: rows.map(summary), page: input.page, pageSize: input.pageSize, total, totalPages: Math.max(1, Math.ceil(total / input.pageSize)) }
}

export async function getDnsOperation(db: Pool, publicId: string): Promise<DnsOperationSummary | null> {
  const [rows] = await db.query<SummaryRow[]>(`${summarySelect} WHERE o.public_id=? LIMIT 1`, [publicId])
  return rows[0] ? summary(rows[0]) : null
}

async function claim(db: Pool, publicId?: string): Promise<OperationRow | null> {
  let id: number | undefined
  if (publicId) {
    const [rows] = await db.query<(RowDataPacket & { id: number })[]>("SELECT id FROM dns_operations WHERE public_id=? AND status IN ('reconcile_required','manual_review') LIMIT 1", [publicId])
    id = rows[0]?.id
  } else {
    const [rows] = await db.query<(RowDataPacket & { id: number })[]>("SELECT id FROM dns_operations WHERE status='reconcile_required' AND (next_reconcile_at IS NULL OR next_reconcile_at<=UTC_TIMESTAMP(6)) ORDER BY updated_at LIMIT 1", [])
    id = rows[0]?.id
  }
  if (!id) return null
  const token = randomUUID()
  const [claimed] = await db.query<ResultSetHeader>("UPDATE dns_operations SET status='reconciling', reconcile_token=?, reconcile_lease_until=DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE), reconcile_attempts=reconcile_attempts+1, last_error=NULL WHERE id=? AND status IN ('reconcile_required','manual_review')", [token, id])
  if (claimed.affectedRows !== 1) return null
  const [rows] = await db.query<OperationRow[]>(`SELECT o.id, o.public_id, o.actor_scope, o.domain_id, d.public_id AS domain_public_id, d.name AS domain_name,
    o.namespace_id, o.operation_scope, o.resource_id, o.response_mode, o.source_id, o.zone_remote_id, o.zone_name,
    o.action, o.record_public_id, o.payload, o.target_remote_record_id, o.previous_payload, o.baseline_remote_ids,
    DATE_FORMAT(o.local_record_updated_at, '%Y-%m-%d %H:%i:%s.%f') AS local_record_updated_at,
    o.remote_record_id, o.status, o.reconcile_token, o.observation_hash, o.observation_count
    FROM dns_operations o JOIN domains d ON d.id=o.domain_id WHERE o.id=? AND o.reconcile_token=? LIMIT 1`, [id, token])
  return rows[0] ?? null
}

async function release(db: Queryable, operation: OperationRow, status: 'reconcile_required' | 'manual_review', message: string, delaySeconds?: number): Promise<void> {
  await db.query(
    `UPDATE dns_operations SET status=?, last_error=?, reconcile_token=NULL, reconcile_lease_until=NULL, next_reconcile_at=${delaySeconds ? `DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ${Math.min(3600, Math.max(1, delaySeconds))} SECOND)` : 'NULL'} WHERE id=? AND status='reconciling' AND reconcile_token=?`,
    [status, message.slice(0, 1000), operation.id, operation.reconcile_token],
  )
  if (status === 'manual_review') await db.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [operation.domain_id])
}

async function validateContext(db: Pool, operation: OperationRow): Promise<string | null> {
  if (!operation.operation_scope || !operation.response_mode || !operation.source_id || !operation.zone_remote_id || !operation.zone_name) return 'Legacy DNS operation is missing an immutable dispatch snapshot'
  const [domains] = await db.query<(RowDataPacket & { source_id: number; remote_id: string; name: string; removed_at: Date | null })[]>('SELECT source_id, remote_id, name, removed_at FROM domains WHERE id=? LIMIT 1', [operation.domain_id])
  const domain = domains[0]
  if (!domain || domain.removed_at || domain.source_id !== operation.source_id || domain.remote_id !== operation.zone_remote_id || domain.name !== operation.zone_name) return 'Domain source or remote zone changed after provider dispatch'
  if (operation.operation_scope === 'admin') return operation.actor_scope.startsWith('admin:') ? null : 'DNS operation actor and scope do not match'
  const userId = actorId(operation.actor_scope)
  if (!userId || !operation.resource_id) return 'DNS operation user or resource snapshot is invalid'
  if (operation.operation_scope === 'namespace') {
    const [rows] = await db.query<RowDataPacket[]>("SELECT n.id FROM domain_namespaces n JOIN users u ON u.customer_id=n.customer_id WHERE n.id=? AND n.id=? AND n.domain_id=? AND n.status='active' AND u.id=? LIMIT 1", [operation.resource_id, operation.namespace_id, operation.domain_id, userId])
    return rows[0] ? null : 'Namespace ownership or status changed after provider dispatch'
  }
  const [rows] = await db.query<RowDataPacket[]>("SELECT g.id FROM root_domain_grants g JOIN users u ON u.customer_id=g.customer_id WHERE g.id=? AND g.domain_id=? AND g.status='active' AND u.id=? LIMIT 1", [operation.resource_id, operation.domain_id, userId])
  return rows[0] ? null : 'Root domain grant ownership or status changed after provider dispatch'
}

function localSnapshotMatches(operation: OperationRow, local: LocalRecordRow | undefined, previous: RecordPayload): boolean {
  return Boolean(local
    && local.remote_id === operation.target_remote_record_id
    && local.updated_at === String(operation.local_record_updated_at)
    && dnsPayloadEqual(payload(local), previous))
}

async function responseBody(connection: PoolConnection, operation: OperationRow, desired: RecordPayload | null, recordCount: number): Promise<{ httpStatus: number; body?: unknown }> {
  const httpStatus = operation.action === 'create' ? 201 : operation.action === 'update' ? 200 : operation.response_mode === 'admin_compact' ? 200 : 204
  if (httpStatus === 204) return { httpStatus }
  if (operation.response_mode === 'admin_full') return { httpStatus, body: await loadPlatformState(connection) }
  if (operation.response_mode === 'portal') return { httpStatus, body: { record: { id: operation.record_public_id, ...(desired ?? {}) } } }
  if (operation.action === 'delete') return { httpStatus, body: { deletedId: operation.record_public_id, domainId: operation.domain_public_id, recordCount } }
  const [rows] = await connection.query<(RowDataPacket & { id: string; domainId: string; remoteId: string; type: string; host: string; value: string; ttl: number; priority: number | null; enabled: number; updatedAt: string; source: string })[]>("SELECT r.public_id AS id, d.public_id AS domainId, r.remote_id AS remoteId, r.type, r.host, r.value, r.ttl, r.priority, r.enabled, DATE_FORMAT(r.updated_at, '%Y-%m-%d %H:%i') AS updatedAt, r.source FROM dns_records r JOIN domains d ON d.id=r.domain_id WHERE r.public_id=? LIMIT 1", [operation.record_public_id])
  const record = rows[0]
  return { httpStatus, body: { record: record ? { ...record, ttl: Number(record.ttl), priority: record.priority === null ? undefined : Number(record.priority), enabled: Boolean(record.enabled) } : null, recordCount } }
}

async function finishSuccess(connection: PoolConnection, operation: OperationRow, desired: RecordPayload | null, remoteId: string | null): Promise<void> {
  const [counts] = await connection.query<(RowDataPacket & { total: number })[]>('SELECT COUNT(*) AS total FROM dns_records WHERE domain_id=?', [operation.domain_id])
  const count = Number(counts[0]?.total ?? 0)
  await connection.query('UPDATE domains SET record_count=? WHERE id=?', [count, operation.domain_id])
  const response = await responseBody(connection, operation, desired, count)
  const [updated] = await connection.query<ResultSetHeader>("UPDATE dns_operations SET status='succeeded', remote_record_id=COALESCE(?, remote_record_id), http_status=?, response_body=?, last_error=NULL, reconcile_token=NULL, reconcile_lease_until=NULL, next_reconcile_at=NULL, observation_hash=NULL, observation_count=0, reconciled_at=UTC_TIMESTAMP(6) WHERE id=? AND status='reconciling' AND reconcile_token=?", [remoteId, response.httpStatus, response.body === undefined ? null : JSON.stringify(response.body), operation.id, operation.reconcile_token])
  if (updated.affectedRows !== 1) throw new Error('DNS reconciliation lease changed before success was persisted')
  await connection.query("UPDATE domains d SET d.status=IF(d.customer_id IS NULL,'available','assigned'), d.error_source=NULL WHERE d.id=? AND d.removed_at IS NULL AND d.error_source='dns' AND NOT EXISTS (SELECT 1 FROM dns_operations pending WHERE pending.active_domain_id=d.id)", [operation.domain_id])
}

async function markNotApplied(connection: PoolConnection, operation: OperationRow, observation: string): Promise<'retryable' | 'deferred'> {
  const hash = createHash('sha256').update(observation).digest('hex')
  const confirmed = operation.observation_hash === hash && Number(operation.observation_count) >= 1
  if (confirmed) {
    const [updated] = await connection.query<ResultSetHeader>("UPDATE dns_operations SET status='failed', remote_record_id=NULL, last_error='Remote DNS change was confirmed not applied', reconcile_token=NULL, reconcile_lease_until=NULL, next_reconcile_at=NULL, observation_hash=NULL, observation_count=0, reconciled_at=UTC_TIMESTAMP(6) WHERE id=? AND status='reconciling' AND reconcile_token=?", [operation.id, operation.reconcile_token])
    if (updated.affectedRows !== 1) throw new Error('DNS reconciliation lease changed before retryable state was persisted')
    await connection.query("UPDATE domains d SET d.status=IF(d.customer_id IS NULL,'available','assigned'), d.error_source=NULL WHERE d.id=? AND d.removed_at IS NULL AND d.error_source='dns' AND NOT EXISTS (SELECT 1 FROM dns_operations pending WHERE pending.active_domain_id=d.id)", [operation.domain_id])
    return 'retryable'
  }
  await connection.query("UPDATE dns_operations SET status='reconcile_required', last_error='Remote change not observed; waiting for a second consistent check', reconcile_token=NULL, reconcile_lease_until=NULL, next_reconcile_at=DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 SECOND), observation_hash=?, observation_count=1 WHERE id=? AND status='reconciling' AND reconcile_token=?", [hash, operation.id, operation.reconcile_token])
  return 'deferred'
}

async function reconcileLocal(connection: PoolConnection, operation: OperationRow, records: RemoteRecord[]): Promise<'succeeded' | 'retryable' | 'manual_review' | 'deferred'> {
  return dnsTransactionOnConnection(connection, async local => {
    const [leases] = await local.query<(RowDataPacket & { id: number })[]>("SELECT id FROM dns_operations WHERE id=? AND status='reconciling' AND reconcile_token=? LIMIT 1 FOR UPDATE", [operation.id, operation.reconcile_token])
    if (!leases[0]) throw new Error('DNS reconciliation lease is no longer active')
    const [localRows] = await local.query<LocalRecordRow[]>("SELECT id, public_id, namespace_id, remote_id, type, host, value, ttl, priority, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at FROM dns_records WHERE public_id=? AND domain_id=? LIMIT 1 FOR UPDATE", [operation.record_public_id, operation.domain_id])
    const localRecord = localRows[0]
    const desired = parseJson<RecordPayload>(operation.payload)
    const previous = parseJson<RecordPayload>(operation.previous_payload)
    const targetId = operation.target_remote_record_id

    if (operation.action === 'create') {
      if (!desired) { await release(local, operation, 'manual_review', 'Create operation has no desired payload'); return 'manual_review' }
      const baseline = new Set(parseJson<string[]>(operation.baseline_remote_ids) ?? [])
      const returned = operation.remote_record_id ? records.find(record => record.remoteId === operation.remote_record_id) : undefined
      if (returned && !dnsPayloadEqual(returned, desired)) { await release(local, operation, 'manual_review', 'Created remote record differs from the desired payload'); return 'manual_review' }
      const newMatches = records.filter(record => dnsPayloadEqual(record, desired) && !baseline.has(record.remoteId))
      const applied = returned ?? (newMatches.length === 1 ? newMatches[0] : undefined)
      if (!returned && newMatches.length > 1) { await release(local, operation, 'manual_review', 'Multiple new remote records match the create operation'); return 'manual_review' }
      if (applied) {
        if (localRecord && (localRecord.remote_id !== applied.remoteId || !dnsPayloadEqual(payload(localRecord), desired))) { await release(local, operation, 'manual_review', 'Local record conflicts with the applied remote create'); return 'manual_review' }
        if (!localRecord) await local.query("INSERT INTO dns_records (public_id, domain_id, namespace_id, remote_id, type, host, value, ttl, priority, enabled, source, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'platform', ?)", [operation.record_public_id, operation.domain_id, operation.operation_scope === 'namespace' ? operation.namespace_id : null, applied.remoteId, desired.type, desired.host, desired.value, desired.ttl, desired.priority ?? null, actorId(operation.actor_scope)])
        await finishSuccess(local, operation, desired, applied.remoteId)
        return 'succeeded'
      }
      if (localRecord) { await release(local, operation, 'manual_review', 'Local create exists but no matching remote record was found'); return 'manual_review' }
      return markNotApplied(local, operation, JSON.stringify({ action: 'create', baseline: [...baseline].sort(), current: records.filter(record => dnsPayloadEqual(record, desired)).map(record => record.remoteId).sort() }))
    }

    if (!targetId || !previous) { await release(local, operation, 'manual_review', 'Mutation operation is missing its target or previous payload'); return 'manual_review' }
    const remote = records.find(record => record.remoteId === targetId)
    if (operation.action === 'update') {
      if (!desired) { await release(local, operation, 'manual_review', 'Update operation has no desired payload'); return 'manual_review' }
      if (remote && dnsPayloadEqual(remote, desired)) {
        if (!localRecord) { await release(local, operation, 'manual_review', 'Local update target no longer exists'); return 'manual_review' }
        if (!dnsPayloadEqual(payload(localRecord), desired)) {
          if (!localSnapshotMatches(operation, localRecord, previous)) { await release(local, operation, 'manual_review', 'Local update target changed after provider dispatch'); return 'manual_review' }
          await local.query("UPDATE dns_records SET type=?, host=?, value=?, ttl=?, priority=?, source='platform' WHERE id=?", [desired.type, desired.host, desired.value, desired.ttl, desired.priority ?? null, localRecord.id])
        }
        await finishSuccess(local, operation, desired, targetId)
        return 'succeeded'
      }
      if (!remote || !dnsPayloadEqual(remote, previous) || !localSnapshotMatches(operation, localRecord, previous)) { await release(local, operation, 'manual_review', 'Remote or local update target drifted from both snapshots'); return 'manual_review' }
      return markNotApplied(local, operation, JSON.stringify({ action: 'update', remoteId: targetId, payload: previous }))
    }

    if (!remote) {
      if (localRecord) {
        if (!localSnapshotMatches(operation, localRecord, previous)) { await release(local, operation, 'manual_review', 'Local delete target changed after provider dispatch'); return 'manual_review' }
        await local.query('DELETE FROM dns_records WHERE id=?', [localRecord.id])
      }
      await finishSuccess(local, operation, null, targetId)
      return 'succeeded'
    }
    if (!dnsPayloadEqual(remote, previous) || !localSnapshotMatches(operation, localRecord, previous)) { await release(local, operation, 'manual_review', 'Remote or local delete target drifted from its snapshot'); return 'manual_review' }
    return markNotApplied(local, operation, JSON.stringify({ action: 'delete', remoteId: targetId, payload: previous }))
  })
}

async function reconcileClaimed(db: Pool, providers: DnsProviderResolver, operation: OperationRow): Promise<'succeeded' | 'retryable' | 'manual_review' | 'deferred'> {
  const contextError = await validateContext(db, operation)
  if (contextError) { await release(db, operation, 'manual_review', contextError); return 'manual_review' }
  try {
    return await providers.withSourceProvider(operation.source_id!, async provider => {
      const records = await provider.listRecords({ remoteId: operation.zone_remote_id!, name: operation.zone_name! })
      return withDnsRecordLock(db, operation.record_public_id, connection => reconcileLocal(connection, operation, records))
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await release(db, operation, 'reconcile_required', message, 60)
    return 'deferred'
  }
}

export async function reconcileDnsOperation(db: Pool, providers: DnsProviderResolver, publicId: string): Promise<DnsOperationSummary | null> {
  const operation = await claim(db, publicId)
  if (!operation) return getDnsOperation(db, publicId)
  await reconcileClaimed(db, providers, operation)
  return getDnsOperation(db, publicId)
}

export async function runDnsReconciliationBatch(db: Pool, providers: DnsProviderResolver, limit = 10): Promise<DnsReconciliationResult> {
  const result: DnsReconciliationResult = { processed: 0, succeeded: 0, retryable: 0, manualReview: 0, deferred: 0 }
  for (let index = 0; index < Math.max(1, Math.min(50, limit)); index += 1) {
    const operation = await claim(db)
    if (!operation) break
    result.processed += 1
    const outcome = await reconcileClaimed(db, providers, operation)
    if (outcome === 'succeeded') result.succeeded += 1
    else if (outcome === 'retryable') result.retryable += 1
    else if (outcome === 'manual_review') result.manualReview += 1
    else result.deferred += 1
  }
  return result
}
