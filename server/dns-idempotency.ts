import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { ApiError } from './errors.js'

type Queryable = Pick<Pool | PoolConnection, 'query'>
export type DnsOperationAction = 'create' | 'update' | 'delete'
export type DnsOperationScope = 'admin' | 'namespace' | 'root_grant'
export type DnsResponseMode = 'admin_compact' | 'admin_full' | 'portal'
export type DnsOperationStatus = 'processing' | 'dispatching' | 'remote_applied' | 'succeeded' | 'failed' | 'reconcile_required' | 'reconciling' | 'manual_review'

interface OperationRow extends RowDataPacket {
  id: number
  public_id: string
  request_hash: string
  status: DnsOperationStatus
  source_id: number | null
  remote_record_id: string | null
  http_status: number | null
  response_body: unknown
  record_public_id: string
}

interface ActiveOperationRow extends RowDataPacket { status: DnsOperationStatus; kind?: 'dns' | 'domain_removal' }

export interface DnsOperationInput {
  key: string | null | undefined
  actorScope: string
  domainId: number
  namespaceId?: number | null
  operationScope?: DnsOperationScope
  resourceId?: number | null
  responseMode?: DnsResponseMode
  action: DnsOperationAction
  recordPublicId: string
  payload?: unknown
}

export interface DnsOperationSnapshot {
  sourceId: number
  zoneRemoteId: string
  zoneName: string
  targetRemoteRecordId?: string | null
  previousPayload?: unknown
  baselineRemoteIds?: string[]
  localRecordUpdatedAt?: Date | string | null
}

export interface DnsOperation {
  readonly enabled: boolean
  readonly id: number | null
  readonly recordPublicId: string
  prepare(snapshot: DnsOperationSnapshot): Promise<void>
  dispatching(): Promise<void>
  remoteApplied(remoteRecordId: string): Promise<void>
  compensated(): Promise<void>
  manualReview(message: string): Promise<void>
  renewLease(): Promise<void>
  complete(connection: Queryable, httpStatus: number, responseBody?: unknown): Promise<void>
  fail(error: unknown): Promise<void>
}

export type DnsOperationStart =
  | { kind: 'execute'; operation: DnsOperation }
  | { kind: 'replay'; httpStatus: number; responseBody: unknown }

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stableValue(item)]))
  return value
}

function requestHash(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(stableValue(input))).digest('hex')
}

function parseJson(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (Buffer.isBuffer(value)) return JSON.parse(value.toString('utf8'))
  if (typeof value === 'string') return JSON.parse(value)
  return value
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1000)
}

function operationContext(input: DnsOperationInput) {
  const key = input.key?.trim() ?? ''
  if (!key) throw new ApiError(428, 'IDEMPOTENCY_KEY_REQUIRED', 'DNS 写操作必须提供 Idempotency-Key')
  if (key.length < 8 || key.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(key)) throw new ApiError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key 格式无效')
  if (!/^(?:admin|user):[1-9]\d*$/.test(input.actorScope)) throw new ApiError(401, 'UNAUTHORIZED', '无法识别 DNS 操作者')
  const adminActor = input.actorScope.startsWith('admin:')
  const scope = input.operationScope ?? (adminActor ? 'admin' : input.namespaceId ? 'namespace' : 'root_grant')
  const responseMode = input.responseMode ?? (adminActor ? 'admin_full' : 'portal')
  const resourceId = input.resourceId ?? input.namespaceId ?? null
  const valid = adminActor
    ? scope === 'admin' && responseMode !== 'portal' && resourceId === null
    : scope !== 'admin' && responseMode === 'portal' && Number.isSafeInteger(resourceId) && Number(resourceId) > 0 && (scope !== 'namespace' || resourceId === input.namespaceId)
  if (!valid) throw new ApiError(400, 'INVALID_DNS_OPERATION_CONTEXT', 'DNS 操作上下文无效')
  return { key, scope, responseMode, resourceId }
}

function operation(db: Pool, row: Pick<OperationRow, 'id' | 'record_public_id'>): DnsOperation & { completed: boolean } {
  const state = {
    enabled: true,
    id: row.id,
    recordPublicId: row.record_public_id,
    completed: false,
    async prepare(snapshot: DnsOperationSnapshot) {
      const [result] = await db.query<ResultSetHeader>(
        "UPDATE dns_operations SET target_remote_record_id=?, previous_payload=?, baseline_remote_ids=?, local_record_updated_at=?, last_error=NULL WHERE id=? AND status='processing' AND source_id=? AND zone_remote_id=? AND zone_name=?",
        [snapshot.targetRemoteRecordId ?? null, snapshot.previousPayload === undefined ? null : JSON.stringify(snapshot.previousPayload), JSON.stringify(snapshot.baselineRemoteIds ?? []), snapshot.localRecordUpdatedAt ?? null, row.id, snapshot.sourceId, snapshot.zoneRemoteId, snapshot.zoneName],
      )
      if (result.affectedRows !== 1) throw new ApiError(409, 'DNS_OPERATION_CONTEXT_CHANGED', '域名或 DNS 操作上下文已变化，请刷新后重试')
    },
    async dispatching() {
      try {
        const [result] = await db.query<ResultSetHeader>("UPDATE dns_operations SET status='dispatching', dispatch_started_at=UTC_TIMESTAMP(6), last_error=NULL WHERE id=? AND status='processing'", [row.id])
        if (result.affectedRows !== 1) throw new ApiError(409, 'DNS_OPERATION_CHANGED', 'DNS 操作状态已变化，请刷新后重试')
      } catch (error) {
        if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw new ApiError(409, 'DNS_RECONCILIATION_PENDING', '该域名存在未完成的 DNS 对账，完成前不能执行新的写操作')
        throw error
      }
    },
    async remoteApplied(remoteRecordId: string) {
      const [result] = await db.query<ResultSetHeader>("UPDATE dns_operations SET status='remote_applied', remote_record_id=?, last_error=NULL WHERE id=? AND status='dispatching'", [remoteRecordId, row.id])
      if (result.affectedRows !== 1) throw new ApiError(409, 'DNS_OPERATION_CHANGED', 'DNS 操作状态已变化，请刷新后重试')
    },
    async compensated() {
      const [result] = await db.query<ResultSetHeader>("UPDATE dns_operations SET status='failed', remote_record_id=NULL, last_error='Remote DNS change was compensated', dispatch_started_at=NULL WHERE id=? AND status='remote_applied'", [row.id])
      if (result.affectedRows !== 1) throw new ApiError(409, 'DNS_OPERATION_CHANGED', 'DNS 操作状态已变化，请刷新后重试')
    },
    async manualReview(message: string) {
      await db.query("UPDATE dns_operations SET status='manual_review', last_error=?, next_reconcile_at=NULL WHERE id=? AND status IN ('processing','dispatching','remote_applied','reconcile_required')", [message.slice(0, 1000), row.id])
      await db.query("UPDATE domains d JOIN dns_operations o ON o.domain_id=d.id SET d.status='error', d.error_source='dns' WHERE o.id=? AND o.status='manual_review'", [row.id])
    },
    async renewLease() {
      await db.query("UPDATE dns_operations SET updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status IN ('processing','dispatching','remote_applied')", [row.id])
    },
    async complete(connection: Queryable, httpStatus: number, responseBody?: unknown) {
      const serialized = responseBody === undefined ? null : JSON.stringify(responseBody)
      const [result] = await connection.query<ResultSetHeader>("UPDATE dns_operations SET status='succeeded', http_status=?, response_body=?, last_error=NULL, reconcile_token=NULL, reconcile_lease_until=NULL, next_reconcile_at=NULL, reconciled_at=COALESCE(reconciled_at, UTC_TIMESTAMP(6)) WHERE id=? AND status='remote_applied'", [httpStatus, serialized, row.id])
      if (result.affectedRows !== 1) throw new ApiError(409, 'DNS_OPERATION_CHANGED', 'DNS 操作状态已变化，请刷新后重试')
      state.completed = true
    },
    async fail(error: unknown) {
      if (state.completed) return
      await db.query("UPDATE dns_operations SET status=CASE WHEN status='processing' THEN 'failed' ELSE 'reconcile_required' END, last_error=?, next_reconcile_at=CASE WHEN status='processing' THEN NULL ELSE UTC_TIMESTAMP(6) END WHERE id=? AND status IN ('processing','dispatching','remote_applied')", [errorMessage(error), row.id])
      await db.query("UPDATE domains d JOIN dns_operations o ON o.domain_id=d.id SET d.status='error', d.error_source='dns' WHERE o.id=? AND o.status='reconcile_required'", [row.id])
    },
  }
  return state
}

async function existingOperation(db: Pool, actorScope: string, key: string): Promise<OperationRow | undefined> {
  const [rows] = await db.query<OperationRow[]>('SELECT id, public_id, request_hash, status, source_id, remote_record_id, http_status, response_body, record_public_id FROM dns_operations WHERE actor_scope=? AND idempotency_key=? LIMIT 1', [actorScope, key])
  return rows[0]
}

async function activeDomainOperation(db: Pool, domainId: number): Promise<ActiveOperationRow | undefined> {
  const [rows] = await db.query<ActiveOperationRow[]>(`SELECT status, kind FROM (
    SELECT status, 'dns' AS kind FROM dns_operations WHERE active_domain_id=?
    UNION ALL
    SELECT status, 'domain_removal' AS kind FROM domain_removal_jobs WHERE domain_id=? AND status IN ('pending','processing')
  ) active LIMIT 1`, [domainId, domainId])
  return rows[0]
}

function activeOperationError(status: DnsOperationStatus, kind?: ActiveOperationRow['kind']): ApiError {
  if (kind === 'domain_removal') return new ApiError(409, 'DOMAIN_REMOVAL_PENDING', '该域名正在执行远端删除，完成前不能修改 DNS')
  if (['processing', 'dispatching'].includes(status)) return new ApiError(409, 'DNS_OPERATION_IN_PROGRESS', '该域名已有 DNS 请求正在处理中')
  return new ApiError(409, 'DNS_RECONCILIATION_PENDING', '该域名存在未完成的 DNS 对账，完成前不能执行新的写操作')
}

export async function beginDnsOperation(db: Pool, input: DnsOperationInput): Promise<DnsOperationStart> {
  const context = operationContext(input)
  const hash = requestHash({ domainId: input.domainId, namespaceId: input.namespaceId ?? null, operationScope: context.scope, resourceId: context.resourceId, responseMode: context.responseMode, action: input.action, recordPublicId: input.action === 'create' ? null : input.recordPublicId, payload: input.payload ?? null })
  const activeBeforeInsert = await activeDomainOperation(db, input.domainId)
  if (activeBeforeInsert) {
    if (activeBeforeInsert.kind === 'domain_removal') throw activeOperationError(activeBeforeInsert.status, activeBeforeInsert.kind)
    const sameKey = await existingOperation(db, input.actorScope, context.key)
    if (sameKey?.request_hash !== undefined && sameKey.request_hash !== hash) throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', '该 Idempotency-Key 已用于其他 DNS 请求')
    if (sameKey?.status === 'succeeded') return { kind: 'replay', httpStatus: Number(sameKey.http_status ?? 200), responseBody: parseJson(sameKey.response_body) }
    throw activeOperationError(activeBeforeInsert.status, activeBeforeInsert.kind)
  }
  try {
    const [result] = await db.query<ResultSetHeader>(
      'INSERT INTO dns_operations (public_id, actor_scope, idempotency_key, request_hash, domain_id, namespace_id, operation_scope, resource_id, response_mode, source_id, zone_remote_id, zone_name, action, record_public_id, payload) SELECT ?, ?, ?, ?, d.id, ?, ?, ?, ?, d.source_id, d.remote_id, d.name, ?, ?, ? FROM domains d WHERE d.id=? AND d.removed_at IS NULL',
      [`dns-operation-${randomUUID()}`, input.actorScope, context.key, hash, input.namespaceId ?? null, context.scope, context.resourceId, context.responseMode, input.action, input.recordPublicId, input.payload === undefined ? null : JSON.stringify(input.payload), input.domainId],
    )
    if (!result.insertId) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
    return { kind: 'execute', operation: operation(db, { id: result.insertId, record_public_id: input.recordPublicId }) }
  } catch (error) {
    if ((error as { code?: string }).code !== 'ER_DUP_ENTRY') throw error
  }

  let existing = await existingOperation(db, input.actorScope, context.key)
  if (!existing) {
    const active = await activeDomainOperation(db, input.domainId)
    if (active) throw activeOperationError(active.status, active.kind)
    throw new ApiError(409, 'DNS_OPERATION_CHANGED', 'DNS 操作状态已变化，请刷新后重试')
  }
  if (existing.request_hash !== hash) throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', '该 Idempotency-Key 已用于其他 DNS 请求')
  if (existing.status === 'succeeded') return { kind: 'replay', httpStatus: Number(existing.http_status ?? 200), responseBody: parseJson(existing.response_body) }
  if (existing.status === 'failed' && existing.source_id !== null) {
    try {
      const [result] = await db.query<ResultSetHeader>("UPDATE dns_operations o JOIN domains d ON d.id=o.domain_id AND d.removed_at IS NULL SET o.status='processing', o.source_id=d.source_id, o.zone_remote_id=d.remote_id, o.zone_name=d.name, o.target_remote_record_id=NULL, o.previous_payload=NULL, o.baseline_remote_ids=NULL, o.local_record_updated_at=NULL, o.remote_record_id=NULL, o.dispatch_started_at=NULL, o.attempts=o.attempts+1, o.last_error=NULL, o.reconcile_token=NULL, o.reconcile_lease_until=NULL, o.next_reconcile_at=NULL, o.observation_hash=NULL, o.observation_count=0 WHERE o.id=? AND o.status='failed'", [existing.id])
      if (result.affectedRows === 1) return { kind: 'execute', operation: operation(db, existing) }
    } catch (error) {
      if ((error as { code?: string }).code !== 'ER_DUP_ENTRY') throw error
      const active = await activeDomainOperation(db, input.domainId)
      if (active) throw activeOperationError(active.status, active.kind)
    }
    existing = await existingOperation(db, input.actorScope, context.key)
    if (existing?.status === 'succeeded') return { kind: 'replay', httpStatus: Number(existing.http_status ?? 200), responseBody: parseJson(existing.response_body) }
  }
  if (!existing) throw new ApiError(409, 'DNS_OPERATION_CHANGED', 'DNS 操作状态已变化，请刷新后重试')
  if (existing.status === 'processing' || existing.status === 'dispatching') throw activeOperationError(existing.status)
  throw new ApiError(409, 'DNS_RECONCILIATION_REQUIRED', '该 DNS 请求需要完成远端对账后才能重试')
}

export async function runDnsOperation<T>(start: DnsOperationStart, httpStatus: number, work: (operation: DnsOperation) => Promise<T>, completion?: Queryable): Promise<{ httpStatus: number; responseBody: T; replayed: boolean }> {
  if (start.kind === 'replay') return { httpStatus: start.httpStatus, responseBody: start.responseBody as T, replayed: true }
  let renewal = Promise.resolve()
  const timer = setInterval(() => { renewal = renewal.then(() => start.operation.renewLease()).catch(() => undefined) }, 60_000)
  timer.unref()
  try {
    const responseBody = await work(start.operation)
    if (start.operation.enabled && !(start.operation as DnsOperation & { completed?: boolean }).completed) {
      if (!completion) throw new Error('DNS idempotency operation was not completed in the local DNS transaction')
      await start.operation.complete(completion, httpStatus, responseBody)
    }
    return { httpStatus, responseBody, replayed: false }
  } catch (error) {
    await start.operation.fail(error)
    throw error
  } finally {
    clearInterval(timer)
    await renewal
  }
}

export async function markDnsOperationsForReconciliation(db: Pool): Promise<number> {
  const [safe] = await db.query<ResultSetHeader>("UPDATE dns_operations SET status='failed', last_error=COALESCE(last_error, 'DNS operation stopped before provider dispatch'), next_reconcile_at=NULL WHERE status='processing' AND source_id IS NOT NULL AND updated_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE)")
  const [legacy] = await db.query<ResultSetHeader>("UPDATE dns_operations o JOIN domains d ON d.id=o.domain_id SET o.status='manual_review', o.last_error=COALESCE(o.last_error, 'Legacy DNS operation lacks a dispatch snapshot'), d.status='error', d.error_source='dns' WHERE o.status IN ('processing','failed') AND o.source_id IS NULL AND o.updated_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE)")
  const [uncertain] = await db.query<ResultSetHeader>("UPDATE dns_operations o JOIN domains d ON d.id=o.domain_id SET o.status='reconcile_required', o.last_error=CASE WHEN o.status='dispatching' THEN 'DNS operation stopped after provider dispatch began' ELSE COALESCE(o.last_error, 'DNS operation requires reconciliation') END, o.reconcile_token=NULL, o.reconcile_lease_until=NULL, o.next_reconcile_at=UTC_TIMESTAMP(6), d.status='error', d.error_source='dns' WHERE (o.status IN ('dispatching','remote_applied') AND o.updated_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE)) OR (o.status='reconciling' AND o.reconcile_lease_until<UTC_TIMESTAMP(6))")
  return safe.affectedRows + legacy.affectedRows + uncertain.affectedRows
}
