import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import { Router as createRouter, type Request } from 'express'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { ApiError } from '../errors.js'
import { compensateCreate, compensateDelete, compensateUpdate } from '../dns-change.js'
import { dnsCreateLockId, dnsTransactionOnConnection, withDnsRecordLock } from '../dns-transaction.js'
import { beginDnsOperation, runDnsOperation } from '../dns-idempotency.js'
import { prepareDnsCreate, prepareDnsMutation } from '../dns-operation-snapshot.js'
import { loadPlatformState } from '../platform-data.js'
import type { DnsProviderResolver, RecordPayload, RemoteZone } from '../provider.js'
import { requestedPage, routePageResult } from './pagination.js'

interface DomainRow extends RowDataPacket { id: number; public_id: string; source_id: number; remote_id: string; name: string }
interface RecordRow extends RowDataPacket { id: number; public_id: string; source_id: number; remote_id: string; domain_id: number; remote_domain_id: string; domain_name: string; type: string; host: string; value: string; ttl: number; priority: number | null; updated_at: Date | string }
interface PresentedRecordRow extends RowDataPacket { id: string; domainId: string; remoteId: string; type: string; host: string; value: string; ttl: number; priority: number | null; enabled: number; updatedAt: string; source: 'platform' | 'aliyun' }
type AdminDnsRequest = Request<{ domainId: string; recordId: string }> & { adminId?: number }

function validDnsName(value: string): boolean {
  try {
    const name = value.endsWith('.') ? value.slice(0, -1) : value
    const ascii = domainToASCII(name)
    return Boolean(ascii) && ascii.length <= 253 && ascii.split('.').every(label => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))
  } catch { return false }
}

function validDnsOwnerName(value: string): boolean {
  if (value === '@') return true
  const name = value.endsWith('.') ? value.slice(0, -1) : value
  const labels = name.split('.')
  if (!name || labels.some(label => !label)) return false
  const asciiLabels = labels.map((label, index) => {
    if (label === '*') return index === 0 ? label : ''
    if (label.startsWith('_')) return /^_[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?$/i.test(label) ? label : ''
    return domainToASCII(label)
  })
  return asciiLabels.every(label => label && label.length <= 63 && (label === '*' || label.startsWith('_') || /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))) && asciiLabels.join('.').length <= 253
}

function validRecordValue(type: string, value: string): boolean {
  if (!value || value.length > 2000) return false
  if (type === 'A') return isIP(value) === 4
  if (type === 'AAAA') return isIP(value) === 6
  if (['CNAME', 'MX', 'NS'].includes(type)) return validDnsName(value)
  if (type === 'CAA') {
    const match = value.match(/^(\d{1,3})\s+([a-z0-9][a-z0-9-]{0,14})\s+(\S.*)$/i)
    return Boolean(match && Number(match[1]) <= 255 && match[3].trim())
  }
  return type === 'TXT'
}

export function parseRecordPayload(body: Record<string, unknown>): RecordPayload {
  const record: RecordPayload = { host: String(body.host ?? '').trim(), type: String(body.type ?? '').toUpperCase(), value: String(body.value ?? '').trim(), ttl: Number(body.ttl), priority: undefined }
  const priority = Number(body.priority)
  const validHost = validDnsOwnerName(record.host)
  const validPriority = record.type !== 'MX' || (body.priority !== undefined && body.priority !== null && body.priority !== '' && Number.isInteger(priority) && priority >= 0 && priority <= 65535)
  if (!validHost || !validRecordValue(record.type, record.value) || !['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'CAA'].includes(record.type) || ![60, 600, 1800, 3600, 43200, 86400].includes(record.ttl) || !validPriority) throw new ApiError(400, 'INVALID_DNS_RECORD', '解析记录格式无效')
  if (record.type === 'MX') record.priority = priority
  return record
}

export function dnsRoutes(db: Pool | null, providers: DnsProviderResolver) {
  const router = createRouter()
  const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }
  const zone = async (database: Pool | PoolConnection, publicId: string): Promise<{ row: DomainRow; remote: RemoteZone }> => { const [rows] = await database.query<DomainRow[]>('SELECT id, public_id, source_id, remote_id, name FROM domains WHERE public_id = ? AND removed_at IS NULL LIMIT 1', [publicId]); if (!rows[0]) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在'); return { row: rows[0], remote: { remoteId: rows[0].remote_id, name: rows[0].name } } }
  const record = async (database: Pool | PoolConnection, domainId: string, recordId: string): Promise<RecordRow> => { const [rows] = await database.query<RecordRow[]>("SELECT r.id, r.public_id, r.remote_id, r.domain_id, r.type, r.host, r.value, r.ttl, r.priority, DATE_FORMAT(r.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at, d.source_id, d.remote_id AS remote_domain_id, d.name AS domain_name FROM dns_records r JOIN domains d ON d.id=r.domain_id WHERE r.public_id=? AND d.public_id=? AND d.removed_at IS NULL LIMIT 1", [recordId, domainId]); if (!rows[0]) throw new ApiError(404, 'RECORD_NOT_FOUND', '解析记录不存在'); return rows[0] }
  const presentRecord = async (database: Pool | PoolConnection, domainId: string, recordId: string) => {
    const [rows] = await database.query<(PresentedRecordRow & { recordCount: number })[]>("SELECT r.public_id AS id, d.public_id AS domainId, r.remote_id AS remoteId, r.type, r.host, r.value, r.ttl, r.priority, r.enabled, DATE_FORMAT(r.updated_at, '%Y-%m-%d %H:%i') AS updatedAt, r.source, d.record_count AS recordCount FROM dns_records r JOIN domains d ON d.id=r.domain_id WHERE r.public_id=? AND d.public_id=? AND d.removed_at IS NULL LIMIT 1", [recordId, domainId])
    if (!rows[0]) throw new ApiError(404, 'RECORD_NOT_FOUND', '解析记录不存在')
    return { record: serializeRecord(rows[0]), recordCount: Number(rows[0].recordCount) }
  }
  const recordCount = async (database: Pool | PoolConnection, domainId: string) => {
    const [rows] = await database.query<(RowDataPacket & { recordCount: number })[]>('SELECT record_count AS recordCount FROM domains WHERE public_id=? AND removed_at IS NULL LIMIT 1', [domainId])
    if (!rows[0]) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
    return Number(rows[0].recordCount)
  }
  const compact = (request: { query: Record<string, unknown> }) => request.query.compact === '1'

  router.get('/:domainId/records', async (request, response, next) => {
    try {
      const database = requireDb(); const paging = requestedPage(request.query); const query = String(request.query.query ?? '').trim().slice(0, 100); const like = `${query}%`
      const filter = query ? ' AND (r.host LIKE ? OR r.type LIKE ? OR r.value LIKE ?)' : ''
      const values = query ? [like, like, like] : []
      const [[rows], [counts]] = await Promise.all([
        database.query<PresentedRecordRow[]>("SELECT r.public_id AS id, d.public_id AS domainId, r.remote_id AS remoteId, r.type, r.host, r.value, r.ttl, r.priority, r.enabled, DATE_FORMAT(r.updated_at, '%Y-%m-%d %H:%i') AS updatedAt, r.source FROM dns_records r JOIN domains d ON d.id=r.domain_id WHERE d.public_id=? AND d.removed_at IS NULL" + filter + ' ORDER BY r.updated_at DESC LIMIT ? OFFSET ?', [request.params.domainId, ...values, paging.pageSize, paging.offset]),
        database.query<(RowDataPacket & { total: number })[]>("SELECT COUNT(*) AS total FROM dns_records r JOIN domains d ON d.id=r.domain_id WHERE d.public_id=? AND d.removed_at IS NULL" + filter, [request.params.domainId, ...values]),
      ])
      response.json(routePageResult(rows.map(serializeRecord), paging, Number(counts[0]?.total ?? 0)))
    } catch (error) { next(error) }
  })
  router.post('/:domainId/records', async (request: AdminDnsRequest, response, next) => {
    try {
      const database = requireDb(); const initial = await zone(database, request.params.domainId); const input = parseRecordPayload(request.body ?? {}); const recordId = `record-${randomUUID()}`; const compactResponse = compact(request)
      const started = await beginDnsOperation(database, { key: request.get('Idempotency-Key'), actorScope: `admin:${request.adminId ?? 0}`, domainId: initial.row.id, operationScope: 'admin', responseMode: compactResponse ? 'admin_compact' : 'admin_full', action: 'create', recordPublicId: recordId, payload: input })
      const result = await runDnsOperation(started, 201, async operation => {
        const change = await providers.withDomainProvider(initial.row.id, provider => withDnsRecordLock(database, dnsCreateLockId(initial.row.id, input.type, input.host), async connection => {
          const target = await zone(connection, request.params.domainId)
          await prepareDnsCreate(operation, provider, input, { sourceId: target.row.source_id, zone: target.remote })
          return compensateCreate({
            provider,
            zone: target.remote,
            input,
            beforeRemote: () => operation.dispatching(),
            remoteApplied: remote => operation.remoteApplied(remote.remoteId),
            compensated: () => operation.compensated(),
            persist: remote => dnsTransactionOnConnection(connection, async local => {
              await local.query('INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, priority, enabled, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, ?)', [operation.recordPublicId, target.row.id, remote.remoteId, input.type, input.host, input.value, input.ttl, input.priority ?? null, 'platform'])
              await local.query('UPDATE domains SET record_count = (SELECT COUNT(*) FROM dns_records WHERE domain_id = ?) WHERE id = ?', [target.row.id, target.row.id])
              const body = compactResponse ? await presentRecord(local, request.params.domainId, operation.recordPublicId) : await loadPlatformState(local)
              await operation.complete(local, 201, body)
              return body
            }),
            markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [target.row.id]) },
          })
        }))
        return change
      }, database)
      response.status(result.httpStatus).json(result.responseBody)
    } catch (error) { next(error) }
  })
  router.patch('/:domainId/records/:recordId', async (request: AdminDnsRequest, response, next) => {
    try {
      const database = requireDb(); const initial = await zone(database, request.params.domainId); const input = parseRecordPayload(request.body ?? {}); const compactResponse = compact(request)
      const started = await beginDnsOperation(database, { key: request.get('Idempotency-Key'), actorScope: `admin:${request.adminId ?? 0}`, domainId: initial.row.id, operationScope: 'admin', responseMode: compactResponse ? 'admin_compact' : 'admin_full', action: 'update', recordPublicId: request.params.recordId, payload: input })
      const operationResult = await runDnsOperation(started, 200, async operation => {
        const change = await providers.withDomainProvider(initial.row.id, provider => withDnsRecordLock(database, request.params.recordId, async connection => {
          const row = await record(connection, request.params.domainId, request.params.recordId)
          const previous = payload(row); const remote = { remoteId: row.remote_domain_id, name: row.domain_name }
          await prepareDnsMutation(operation, provider, { sourceId: row.source_id, zone: remote, remoteId: row.remote_id, previous, localRecordUpdatedAt: row.updated_at })
          return compensateUpdate({ provider, zone: remote, remoteId: row.remote_id, input, previous, beforeRemote: () => operation.dispatching(), remoteApplied: applied => operation.remoteApplied(applied.remoteId), compensated: () => operation.compensated(), persist: () => dnsTransactionOnConnection(connection, async local => { const [result] = await local.query<ResultSetHeader>('UPDATE dns_records SET type=?, host=?, value=?, ttl=?, priority=?, source=? WHERE id=?', [input.type, input.host, input.value, input.ttl, input.priority ?? null, 'platform', row.id]); if (result.affectedRows !== 1) throw new ApiError(409, 'RECORD_CHANGED', '解析记录已发生变化，请重试'); const body = compactResponse ? await presentRecord(local, request.params.domainId, request.params.recordId) : await loadPlatformState(local); await operation.complete(local, 200, body); return body }), markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [row.domain_id]) } })
        }))
        return change
      }, database)
      response.status(operationResult.httpStatus).json(operationResult.responseBody)
    } catch (error) { next(error) }
  })
  router.delete('/:domainId/records/:recordId', async (request: AdminDnsRequest, response, next) => {
    try {
      const database = requireDb()
      const initial = await zone(database, request.params.domainId)
      const compactResponse = compact(request)
      const started = await beginDnsOperation(database, { key: request.get('Idempotency-Key'), actorScope: `admin:${request.adminId ?? 0}`, domainId: initial.row.id, operationScope: 'admin', responseMode: compactResponse ? 'admin_compact' : 'admin_full', action: 'delete', recordPublicId: request.params.recordId })
      const operationResult = await runDnsOperation(started, compactResponse ? 200 : 204, async operation => providers.withDomainProvider(initial.row.id, provider => withDnsRecordLock(database, request.params.recordId, async connection => {
        const row = await record(connection, request.params.domainId, request.params.recordId)
        const previous = payload(row); const remote = { remoteId: row.remote_domain_id, name: row.domain_name }
        await prepareDnsMutation(operation, provider, { sourceId: row.source_id, zone: remote, remoteId: row.remote_id, previous, localRecordUpdatedAt: row.updated_at })
        return compensateDelete({ provider, zone: remote, remoteId: row.remote_id, previous, beforeRemote: () => operation.dispatching(), remoteApplied: applied => operation.remoteApplied(applied.remoteId), compensated: () => operation.compensated(), remove: () => dnsTransactionOnConnection(connection, async local => { const [result] = await local.query<ResultSetHeader>('DELETE FROM dns_records WHERE id=?', [row.id]); if (result.affectedRows !== 1) throw new ApiError(409, 'RECORD_CHANGED', '解析记录已发生变化，请重试'); await local.query('UPDATE domains SET record_count = (SELECT COUNT(*) FROM dns_records WHERE domain_id = ?) WHERE id = ?', [row.domain_id, row.domain_id]); const body = compactResponse ? { deletedId: request.params.recordId, domainId: request.params.domainId, recordCount: await recordCount(local, request.params.domainId) } : undefined; await operation.complete(local, compactResponse ? 200 : 204, body); return body }), restoreRemoteId: async remoteId => { await database.query('UPDATE dns_records SET remote_id=? WHERE id=?', [remoteId, row.id]) }, markError: async () => { await database.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [row.domain_id]) } })
      })), database)
      if (operationResult.httpStatus === 204) return response.status(204).end()
      response.status(operationResult.httpStatus).json(operationResult.responseBody)
    } catch (error) { next(error) }
  })
  return router
}

function serializeRecord(row: PresentedRecordRow) { return { id: row.id, domainId: row.domainId, remoteId: row.remoteId, type: row.type, host: row.host, value: row.value, ttl: Number(row.ttl), priority: row.priority === null ? undefined : Number(row.priority), enabled: Boolean(row.enabled), updatedAt: row.updatedAt, source: row.source } }
function payload(row: RecordRow): RecordPayload { return { type: row.type, host: row.host, value: row.value, ttl: Number(row.ttl), priority: row.priority === null ? undefined : Number(row.priority) } }
