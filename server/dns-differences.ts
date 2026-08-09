import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import { ApiError } from './errors.js'
import type { DnsProviderResolver, RecordPayload, RemoteRecord } from './provider.js'

interface DomainRow extends RowDataPacket { id: number; public_id: string; source_id: number; remote_id: string; name: string }
interface LocalRow extends RowDataPacket { id: number; public_id: string; remote_id: string; type: string; host: string; value: string; ttl: number; priority: number | null; enabled: number }
export type DnsDifferenceKind = 'local_only' | 'remote_only' | 'changed'
export interface DnsDifference { key: string; kind: DnsDifferenceKind; ignored: boolean; ignoredNote?: string; local?: RecordPayload & { id: string; remoteId: string; enabled: boolean }; remote?: RemoteRecord; changedFields: string[] }

function localPayload(row: LocalRow): RecordPayload & { id: string; remoteId: string; enabled: boolean } {
  return { id: row.public_id, remoteId: row.remote_id, type: row.type, host: row.host, value: row.value, ttl: Number(row.ttl), ...(row.priority === null ? {} : { priority: Number(row.priority) }), enabled: Boolean(row.enabled) }
}

export function dnsDifferenceKey(kind: DnsDifferenceKind, local?: ReturnType<typeof localPayload>, remote?: RemoteRecord): string {
  const identity = local?.remoteId || remote?.remoteId || `${local?.type ?? remote?.type}:${local?.host ?? remote?.host}`
  const normalize = (record: (RecordPayload & { remoteId?: string; enabled?: boolean }) | undefined) => record ? {
    remoteId: record.remoteId ?? '',
    type: String(record.type).trim().toUpperCase(),
    host: String(record.host).trim().replace(/\.$/, '').toLowerCase(),
    value: String(record.value).trim(),
    ttl: Number(record.ttl),
    priority: record.priority === undefined ? null : Number(record.priority),
    enabled: record.enabled === undefined ? null : Boolean(record.enabled),
  } : null
  return createHash('sha256').update(JSON.stringify({ kind, identity, local: normalize(local), remote: normalize(remote) })).digest('hex')
}

function changedFields(local: ReturnType<typeof localPayload>, remote: RemoteRecord): string[] {
  const fields: string[] = []
  for (const name of ['type', 'host', 'value', 'ttl', 'priority'] as const) if ((local[name] ?? null) !== (remote[name] ?? null)) fields.push(name)
  return fields
}

async function domain(db: Pick<Pool | PoolConnection, 'query'>, publicId: string): Promise<DomainRow> {
  const [rows] = await db.query<DomainRow[]>('SELECT id, public_id, source_id, remote_id, name FROM domains WHERE public_id=? AND removed_at IS NULL LIMIT 1', [publicId])
  if (!rows[0]) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
  return rows[0]
}

async function currentDifferences(db: Pool, providers: DnsProviderResolver, target: DomainRow): Promise<DnsDifference[]> {
  const [[locals], remote] = await Promise.all([
    db.query<LocalRow[]>('SELECT id, public_id, remote_id, type, host, value, ttl, priority, enabled FROM dns_records WHERE domain_id=? ORDER BY id', [target.id]),
    providers.withDomainProvider(target.id, provider => provider.listRecords({ remoteId: target.remote_id, name: target.name })),
  ])
  const localByRemote = new Map(locals.filter(row => row.remote_id).map(row => [row.remote_id, row]))
  const remoteById = new Map(remote.map(row => [row.remoteId, row]))
  const differences: DnsDifference[] = []
  for (const row of locals) {
    const local = localPayload(row); const remoteRecord = remoteById.get(row.remote_id)
    if (!remoteRecord) differences.push({ key: dnsDifferenceKey('local_only', local), kind: 'local_only', ignored: false, local, changedFields: [] })
    else {
      const fields = changedFields(local, remoteRecord)
      if (fields.length) differences.push({ key: dnsDifferenceKey('changed', local, remoteRecord), kind: 'changed', ignored: false, local, remote: remoteRecord, changedFields: fields })
    }
  }
  for (const record of remote) if (!localByRemote.has(record.remoteId)) differences.push({ key: dnsDifferenceKey('remote_only', undefined, record), kind: 'remote_only', ignored: false, remote: record, changedFields: [] })
  if (!differences.length) return differences
  const [ignored] = await db.query<(RowDataPacket & { difference_key: string; note: string })[]>(`SELECT difference_key, note FROM dns_difference_ignores WHERE domain_id=? AND difference_key IN (${differences.map(() => '?').join(',')})`, [target.id, ...differences.map(item => item.key)])
  const notes = new Map(ignored.map(item => [item.difference_key, item.note]))
  return differences.map(item => notes.has(item.key) ? { ...item, ignored: true, ignoredNote: notes.get(item.key) } : item)
}

export async function listDnsDifferences(db: Pool, providers: DnsProviderResolver, domainPublicId: string) {
  const target = await domain(db, domainPublicId)
  const differences = await currentDifferences(db, providers, target)
  return { domain: { id: target.public_id, name: target.name }, checkedAt: new Date().toISOString(), summary: { localOnly: differences.filter(item => item.kind === 'local_only').length, remoteOnly: differences.filter(item => item.kind === 'remote_only').length, changed: differences.filter(item => item.kind === 'changed').length, ignored: differences.filter(item => item.ignored).length }, differences }
}

export async function resolveDnsDifference(db: Pool, providers: DnsProviderResolver, input: { domainPublicId: string; key: string; strategy: 'use_local' | 'use_remote' | 'ignore'; note?: string; adminId?: number | null; requestId?: string }) {
  const lock = await db.getConnection(); let acquired = false; let lockName = ''
  try {
    const target = await domain(lock, input.domainPublicId)
    lockName = `chengyu:dns-difference:${target.id}`
    const [locks] = await lock.query<(RowDataPacket & { acquired: number })[]>('SELECT GET_LOCK(?, 10) AS acquired', [lockName])
    if (Number(locks[0]?.acquired) !== 1) throw new ApiError(409, 'DNS_DIFFERENCE_BUSY', '该域名正在进行其他对账操作，请稍后重试')
    acquired = true
    const differences = await currentDifferences(db, providers, target)
    const difference = differences.find(item => item.key === input.key)
    if (!difference) throw new ApiError(409, 'DNS_DIFFERENCE_CHANGED', '差异已经变化，请刷新后重试')
    if (input.strategy === 'ignore') {
      const note = String(input.note ?? '').trim().slice(0, 500)
      if (!note) throw new ApiError(400, 'DNS_DIFFERENCE_NOTE_REQUIRED', '忽略差异时必须填写原因')
      await db.query('INSERT INTO dns_difference_ignores (domain_id, difference_key, note, ignored_by) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE note=VALUES(note), ignored_by=VALUES(ignored_by), created_at=UTC_TIMESTAMP(6)', [target.id, difference.key, note, input.adminId ?? null])
    } else {
      await providers.withDomainProvider(target.id, async provider => {
        const zone = { remoteId: target.remote_id, name: target.name }
        if (input.strategy === 'use_local') {
          if (difference.kind === 'local_only' && difference.local) {
            const created = await provider.createRecord(zone, difference.local)
            await db.query("UPDATE dns_records SET remote_id=?, source='platform', updated_at=UTC_TIMESTAMP(6) WHERE domain_id=? AND public_id=?", [created.remoteId, target.id, difference.local.id])
          } else if (difference.kind === 'changed' && difference.local && difference.remote) await provider.updateRecord(zone, difference.remote.remoteId, difference.local)
          else if (difference.kind === 'remote_only' && difference.remote) await provider.deleteRecord(zone, difference.remote.remoteId)
        } else {
          if (difference.kind === 'local_only' && difference.local) await db.query('DELETE FROM dns_records WHERE domain_id=? AND public_id=?', [target.id, difference.local.id])
          else if (difference.kind === 'changed' && difference.local && difference.remote) await db.query("UPDATE dns_records SET type=?, host=?, value=?, ttl=?, priority=?, source='aliyun', updated_at=UTC_TIMESTAMP(6) WHERE domain_id=? AND public_id=?", [difference.remote.type, difference.remote.host, difference.remote.value, difference.remote.ttl, difference.remote.priority ?? null, target.id, difference.local.id])
          else if (difference.kind === 'remote_only' && difference.remote) await db.query("INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, priority, enabled, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'aliyun')", [`record-${randomUUID()}`, target.id, difference.remote.remoteId, difference.remote.type, difference.remote.host, difference.remote.value, difference.remote.ttl, difference.remote.priority ?? null])
        }
      })
      await db.query('DELETE FROM dns_difference_ignores WHERE domain_id=? AND difference_key=?', [target.id, difference.key])
      await db.query('UPDATE domains SET record_count=(SELECT COUNT(*) FROM dns_records WHERE domain_id=?), synced_at=UTC_TIMESTAMP(6) WHERE id=?', [target.id, target.id])
    }
    await db.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'dns.difference.resolved', 'domain', ?, ?)", [input.adminId ?? null, target.public_id, JSON.stringify({ requestId: input.requestId, key: difference.key, kind: difference.kind, strategy: input.strategy, changedFields: difference.changedFields, note: input.strategy === 'ignore' ? String(input.note ?? '').slice(0, 500) : undefined })])
    return listDnsDifferences(db, providers, target.public_id)
  } finally {
    try { if (acquired) await lock.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => undefined) } finally { lock.release() }
  }
}
