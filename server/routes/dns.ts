import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import { Router as createRouter } from 'express'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { ApiError } from '../errors.js'
import { compensateCreate, compensateDelete, compensateUpdate } from '../dns-change.js'
import { loadPlatformState } from '../platform-data.js'
import type { DnsProvider, RecordPayload, RemoteZone } from '../provider.js'

interface DomainRow extends RowDataPacket { id: number; public_id: string; remote_id: string; name: string }
interface RecordRow extends RowDataPacket { id: number; public_id: string; remote_id: string; domain_id: number; remote_domain_id: string; domain_name: string; type: string; host: string; value: string; ttl: number; priority: number | null }

function validDnsName(value: string): boolean {
  try {
    const name = value.endsWith('.') ? value.slice(0, -1) : value
    const ascii = domainToASCII(name)
    return Boolean(ascii) && ascii.length <= 253 && ascii.split('.').every(label => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))
  } catch { return false }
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
  const validHost = record.host.length <= 253 && (record.host === '@' || validDnsName(record.host))
  const validPriority = record.type !== 'MX' || (body.priority !== undefined && body.priority !== null && body.priority !== '' && Number.isInteger(priority) && priority >= 0 && priority <= 65535)
  if (!validHost || !validRecordValue(record.type, record.value) || !['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'CAA'].includes(record.type) || ![60, 600, 1800, 3600, 43200, 86400].includes(record.ttl) || !validPriority) throw new ApiError(400, 'INVALID_DNS_RECORD', '解析记录格式无效')
  if (record.type === 'MX') record.priority = priority
  return record
}

export function dnsRoutes(db: Pool | null, provider: DnsProvider) {
  const router = createRouter()
  const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }
  const zone = async (database: Pool, publicId: string): Promise<{ row: DomainRow; remote: RemoteZone }> => { const [rows] = await database.query<DomainRow[]>('SELECT id, public_id, remote_id, name FROM domains WHERE public_id = ? LIMIT 1', [publicId]); if (!rows[0]) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在'); return { row: rows[0], remote: { remoteId: rows[0].remote_id, name: rows[0].name } } }

  router.get('/:domainId/records', async (request, response, next) => { try { const state = await loadPlatformState(requireDb()); response.json(state.records.filter(record => record.domainId === request.params.domainId)) } catch (error) { next(error) } })
  router.post('/:domainId/records', async (request, response, next) => { try { const database = requireDb(); const target = await zone(database, request.params.domainId); const input = parseRecordPayload(request.body ?? {}); const state = await compensateCreate({ provider, zone: target.remote, input, persist: async remote => { await database.query('INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, priority, enabled, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, ?)', [`record-${randomUUID()}`, target.row.id, remote.remoteId, input.type, input.host, input.value, input.ttl, input.priority ?? null, 'platform']); await database.query('UPDATE domains SET record_count = (SELECT COUNT(*) FROM dns_records WHERE domain_id = ?) WHERE id = ?', [target.row.id, target.row.id]); return loadPlatformState(database) }, markError: async () => { await database.query("UPDATE domains SET status='error' WHERE id=?", [target.row.id]) } }); response.status(201).json(state) } catch (error) { next(error) } })
  router.patch('/:domainId/records/:recordId', async (request, response, next) => { try { const database = requireDb(); const input = parseRecordPayload(request.body ?? {}); const [rows] = await database.query<RecordRow[]>('SELECT r.id, r.public_id, r.remote_id, r.domain_id, r.type, r.host, r.value, r.ttl, r.priority, d.remote_id AS remote_domain_id, d.name AS domain_name FROM dns_records r JOIN domains d ON d.id=r.domain_id WHERE r.public_id=? AND d.public_id=? LIMIT 1', [request.params.recordId, request.params.domainId]); const row = rows[0]; if (!row) throw new ApiError(404, 'RECORD_NOT_FOUND', '解析记录不存在'); const remoteZone = { remoteId: row.remote_domain_id, name: row.domain_name }; const state = await compensateUpdate({ provider, zone: remoteZone, remoteId: row.remote_id, input, previous: payload(row), persist: async () => { await database.query('UPDATE dns_records SET type=?, host=?, value=?, ttl=?, priority=?, source=? WHERE id=?', [input.type, input.host, input.value, input.ttl, input.priority ?? null, 'platform', row.id]); return loadPlatformState(database) }, markError: async () => { await database.query("UPDATE domains SET status='error' WHERE id=?", [row.domain_id]) } }); response.json(state) } catch (error) { next(error) } })
  router.delete('/:domainId/records/:recordId', async (request, response, next) => { try { const database = requireDb(); const [rows] = await database.query<RecordRow[]>('SELECT r.id, r.public_id, r.remote_id, r.domain_id, r.type, r.host, r.value, r.ttl, r.priority, d.remote_id AS remote_domain_id, d.name AS domain_name FROM dns_records r JOIN domains d ON d.id=r.domain_id WHERE r.public_id=? AND d.public_id=? LIMIT 1', [request.params.recordId, request.params.domainId]); const row = rows[0]; if (!row) throw new ApiError(404, 'RECORD_NOT_FOUND', '解析记录不存在'); const remoteZone = { remoteId: row.remote_domain_id, name: row.domain_name }; await compensateDelete({ provider, zone: remoteZone, remoteId: row.remote_id, previous: payload(row), remove: async () => { await database.query('DELETE FROM dns_records WHERE id=?', [row.id]); await database.query('UPDATE domains SET record_count = (SELECT COUNT(*) FROM dns_records WHERE domain_id = ?) WHERE id = ?', [row.domain_id, row.domain_id]) }, restoreRemoteId: async remoteId => { await database.query('UPDATE dns_records SET remote_id=? WHERE id=?', [remoteId, row.id]) }, markError: async () => { await database.query("UPDATE domains SET status='error' WHERE id=?", [row.domain_id]) } }); response.status(204).end() } catch (error) { next(error) } })
  return router
}

function payload(row: RecordRow): RecordPayload { return { type: row.type, host: row.host, value: row.value, ttl: Number(row.ttl), priority: row.priority === null ? undefined : Number(row.priority) } }
