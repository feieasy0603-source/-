import { createHash, randomUUID } from 'node:crypto'
import { domainToASCII } from 'node:url'
import { Router as createRouter, type Request, type Router } from 'express'
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import { MySqlAliyunAccountRepository, withSourceOperationLock } from '../aliyun-accounts.js'
import { CredentialVault } from '../credential-vault.js'
import { ApiError } from '../errors.js'
import type { AliyunProviderFactory, DnsProvider, DnsProviderResolver, RemoteZone } from '../provider.js'

interface RouteOptions {
  db: Pool | null
  repository: MySqlAliyunAccountRepository
  vault: CredentialVault
  providerFactory: AliyunProviderFactory
  providers: DnsProviderResolver
}

type Patch =
  | { kind: 'rename'; name: string }
  | { kind: 'credentials'; accessKeyId: string; accessKeySecret: string }
  | { kind: 'status'; status: 'connected' | 'disabled' }

export interface AliyunZoneChoice {
  remoteId: string
  name: string
  state: 'eligible' | 'imported' | 'removed' | 'legacy' | 'conflict'
  sourceName?: string
}

export interface ImportDomainsResult {
  imported: string[]
  reconnected: string[]
  restored: string[]
  alreadyImported: string[]
  conflicts: Array<{ remoteId: string; name: string; sourceName: string }>
}

interface LocalDomainRow extends RowDataPacket {
  id: number
  source_id: number
  remote_id: string
  name: string
  provider: string
  source_name: string
  removed_at: Date | null
}

interface TrustedZone {
  remoteId: string
  name: string
  normalizedName: string
}

interface SourceRow extends RowDataPacket {
  id: number
  provider: string
  status: string
}

interface SyncDomainRow extends RowDataPacket {
  remote_id: string
}

interface LocalRecordRow extends RowDataPacket {
  remote_id: string
}

type ZoneOwnership =
  | { state: 'eligible' }
  | { state: 'imported'; domain: LocalDomainRow }
  | { state: 'removed'; domain: LocalDomainRow }
  | { state: 'legacy'; domain: LocalDomainRow }
  | { state: 'conflict'; sourceName: string }

function invalid(): ApiError {
  return new ApiError(400, 'INVALID_INPUT', '阿里云账号信息无效')
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort()
  return actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index])
}

function name(value: unknown): string {
  if (typeof value !== 'string') throw invalid()
  const trimmed = value.trim()
  if (trimmed.length < 1 || trimmed.length > 120) throw invalid()
  return trimmed
}

function credentials(accessKeyIdValue: unknown, accessKeySecretValue: unknown) {
  if (typeof accessKeyIdValue !== 'string' || typeof accessKeySecretValue !== 'string') throw invalid()
  const accessKeyId = accessKeyIdValue.trim()
  if (accessKeyId.length < 12 || accessKeyId.length > 128 || accessKeySecretValue.length < 1 || accessKeySecretValue.length > 256) throw invalid()
  return { accessKeyId, accessKeySecret: accessKeySecretValue }
}

function createInput(value: unknown) {
  const input = object(value)
  if (!exactKeys(input, ['name', 'accessKeyId', 'accessKeySecret'])) throw invalid()
  return { name: name(input.name), ...credentials(input.accessKeyId, input.accessKeySecret) }
}

function patchInput(value: unknown): Patch {
  const input = object(value)
  if (exactKeys(input, ['name'])) return { kind: 'rename', name: name(input.name) }
  if (exactKeys(input, ['accessKeyId', 'accessKeySecret'])) return { kind: 'credentials', ...credentials(input.accessKeyId, input.accessKeySecret) }
  if (exactKeys(input, ['status']) && (input.status === 'connected' || input.status === 'disabled')) return { kind: 'status', status: input.status }
  throw invalid()
}

export function normalizeDomainSourceError(error: unknown): ApiError {
  if ((error as { code?: string })?.code === 'ER_DUP_ENTRY') return new ApiError(409, 'SOURCE_NAME_TAKEN', '阿里云账号名称已存在')
  if (error instanceof ApiError) {
    if (error.code === 'PROVIDER_ERROR') return new ApiError(error.status, error.code, '阿里云账号验证失败，请检查凭据和权限')
    return error
  }
  return new ApiError(500, 'DOMAIN_SOURCE_ERROR', '阿里云账号操作失败')
}

function actorId(request: Request): number | null {
  return (request as Request & { adminId?: number }).adminId ?? null
}

function invalidZoneResponse(): ApiError {
  return new ApiError(502, 'PROVIDER_ERROR', '阿里云返回了无效的域名列表')
}

function invalidZoneSelection(): ApiError {
  return new ApiError(400, 'INVALID_ZONE_SELECTION', '请选择当前阿里云账号可见的域名')
}

function normalizeDomainName(value: unknown): string {
  if (typeof value !== 'string') throw invalidZoneResponse()
  const input = value.trim().replace(/\.$/, '')
  const ascii = domainToASCII(input).toLowerCase()
  if (!ascii || ascii.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(ascii)) throw invalidZoneResponse()
  return ascii
}

function trustedZones(zones: unknown): TrustedZone[] {
  if (!Array.isArray(zones)) throw invalidZoneResponse()
  const remoteIds = new Set<string>()
  const names = new Set<string>()
  return zones.map(zone => {
    if (!zone || typeof zone !== 'object' || Array.isArray(zone)) throw invalidZoneResponse()
    const remote = zone as Partial<RemoteZone>
    if (typeof remote.remoteId !== 'string' || !remote.remoteId.trim() || remote.remoteId.trim().length > 128 || typeof remote.name !== 'string') throw invalidZoneResponse()
    const remoteId = remote.remoteId.trim()
    const normalizedName = normalizeDomainName(remote.name)
    if (remoteIds.has(remoteId) || names.has(normalizedName)) throw invalidZoneResponse()
    remoteIds.add(remoteId)
    names.add(normalizedName)
    return { remoteId, name: normalizedName, normalizedName }
  })
}

function selectedRemoteIds(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidZoneSelection()
  const input = value as Record<string, unknown>
  if (!exactKeys(input, ['remoteIds']) || !Array.isArray(input.remoteIds) || input.remoteIds.length < 1 || input.remoteIds.length > 1000) throw invalidZoneSelection()
  const remoteIds = input.remoteIds.map(remoteId => typeof remoteId === 'string' ? remoteId.trim() : '')
  if (remoteIds.some(remoteId => !remoteId) || new Set(remoteIds).size !== remoteIds.length) throw invalidZoneSelection()
  return remoteIds
}

function selectedZones(zones: RemoteZone[], remoteIds: string[]): TrustedZone[] {
  const byRemoteId = new Map(trustedZones(zones).map(zone => [zone.remoteId, zone]))
  const selected = remoteIds.map(remoteId => byRemoteId.get(remoteId))
  if (selected.some((zone): zone is undefined => !zone)) throw invalidZoneSelection()
  return (selected as TrustedZone[]).sort((first, second) => first.normalizedName.localeCompare(second.normalizedName))
}

async function localDomains(db: Pool | PoolConnection): Promise<LocalDomainRow[]> {
  const [rows] = await db.query<LocalDomainRow[]>(`
    SELECT d.id, d.source_id, d.remote_id, d.name, d.removed_at, s.provider, s.name AS source_name
    FROM domains d
    JOIN domain_sources s ON s.id=d.source_id
  `)
  return rows
}

function domainsByName(domains: LocalDomainRow[]): Map<string, LocalDomainRow[]> {
  const byName = new Map<string, LocalDomainRow[]>()
  for (const domain of domains) {
    let normalizedName: string
    try { normalizedName = normalizeDomainName(domain.name) }
    catch { continue }
    byName.set(normalizedName, [...(byName.get(normalizedName) ?? []), domain])
  }
  return byName
}

function ownership(sourceId: number, remoteId: string, matching: LocalDomainRow[], domains: LocalDomainRow[]): ZoneOwnership {
  const exactRemote = domains.find(domain => domain.source_id === sourceId && domain.remote_id === remoteId)
  const activeMatching = matching.filter(domain => !domain.removed_at)
  if (exactRemote) {
    const competing = activeMatching.find(domain => domain.id !== exactRemote.id)
    if (competing) return { state: 'conflict', sourceName: competing.source_name }
    return exactRemote.removed_at ? { state: 'removed', domain: exactRemote } : { state: 'imported', domain: exactRemote }
  }
  const imported = activeMatching.find(domain => domain.source_id === sourceId)
  if (imported) {
    const competing = activeMatching.find(domain => domain.id !== imported.id)
    return competing ? { state: 'conflict', sourceName: competing.source_name } : { state: 'imported', domain: imported }
  }
  const foreignAliyun = activeMatching.find(domain => domain.provider === 'aliyun')
  if (foreignAliyun) return { state: 'conflict', sourceName: foreignAliyun.source_name }
  const legacy = activeMatching.find(domain => domain.provider === 'manual')
  if (legacy) return { state: 'legacy', domain: legacy }
  return activeMatching[0] ? { state: 'conflict', sourceName: activeMatching[0].source_name } : { state: 'eligible' }
}

function zoneChoices(sourceId: number, zones: TrustedZone[], domains: LocalDomainRow[]): AliyunZoneChoice[] {
  const byName = domainsByName(domains)
  return zones.map(zone => {
    const state = ownership(sourceId, zone.remoteId, byName.get(zone.normalizedName) ?? [], domains)
    return state.state === 'conflict'
      ? { remoteId: zone.remoteId, name: zone.name, state: state.state, sourceName: state.sourceName }
      : { remoteId: zone.remoteId, name: zone.name, state: state.state }
  })
}

function importLockName(name: string): string {
  return `domain-import:${createHash('sha256').update(name).digest('hex').slice(0, 48)}`
}

async function withDomainNameLocks<T>(db: Pool, names: string[], work: (connection: PoolConnection) => Promise<T>): Promise<T> {
  const connection = await db.getConnection()
  const locks = [...new Set(names)].sort().map(importLockName)
  const acquired: string[] = []
  let reusable = true
  try {
    for (const lock of locks) {
      const [rows] = await connection.query<(RowDataPacket & { acquired: number })[]>('SELECT GET_LOCK(?, 10) AS acquired', [lock])
      if (rows[0]?.acquired !== 1) throw new ApiError(409, 'DOMAIN_IMPORT_BUSY', '域名导入正在进行，请稍后重试')
      acquired.push(lock)
    }
    return await work(connection)
  } finally {
    for (const lock of acquired.reverse()) {
      try {
        const [rows] = await connection.query<(RowDataPacket & { released: number | null })[]>('SELECT RELEASE_LOCK(?) AS released', [lock])
        if (rows[0]?.released !== 1) { reusable = false; connection.destroy(); break }
      } catch { reusable = false; connection.destroy(); break }
    }
    if (reusable) connection.release()
  }
}

async function writableSource(connection: PoolConnection, sourceId: number): Promise<void> {
  const [rows] = await connection.query<SourceRow[]>('SELECT id, provider, status FROM domain_sources WHERE id=? LIMIT 1 FOR UPDATE', [sourceId])
  const source = rows[0]
  if (!source) throw new ApiError(404, 'SOURCE_NOT_FOUND', '阿里云账号不存在')
  if (source.provider !== 'aliyun') throw new ApiError(409, 'SOURCE_UNMANAGED', '该域名来源不受阿里云账号管理')
  if (source.status === 'disabled') throw new ApiError(409, 'SOURCE_DISABLED', '阿里云账号已停用')
}

async function refreshLocalRecords(connection: PoolConnection, provider: DnsProvider, domainId: number, zone: TrustedZone): Promise<void> {
  const records = await provider.listRecords({ remoteId: zone.remoteId, name: zone.name })
  const [localRows] = await connection.query<LocalRecordRow[]>('SELECT remote_id FROM dns_records WHERE domain_id=? FOR UPDATE', [domainId])
  const remoteIds = new Set(records.map(record => record.remoteId))
  for (const record of records) {
    await connection.query(
      "INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, priority, enabled, source, namespace_id, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'aliyun', NULL, NULL) ON DUPLICATE KEY UPDATE type=VALUES(type), host=VALUES(host), value=VALUES(value), ttl=VALUES(ttl), priority=VALUES(priority), enabled=VALUES(enabled)",
      [`record-${randomUUID()}`, domainId, record.remoteId, record.type, record.host, record.value, record.ttl, record.priority ?? null],
    )
  }
  const missingRemoteIds = localRows.map(record => record.remote_id).filter(remoteId => !remoteIds.has(remoteId))
  if (missingRemoteIds.length) {
    await connection.query(`DELETE FROM dns_records WHERE domain_id=? AND remote_id IN (${missingRemoteIds.map(() => '?').join(',')})`, [domainId, ...missingRemoteIds])
  }
  await connection.query('UPDATE domains SET record_count=(SELECT COUNT(*) FROM dns_records WHERE domain_id=?) WHERE id=?', [domainId, domainId])
}

async function importSelectedDomains(db: Pool, sourceId: number, zones: TrustedZone[], provider: DnsProvider): Promise<ImportDomainsResult> {
  return withDomainNameLocks(db, zones.map(zone => zone.normalizedName), async connection => {
    await connection.beginTransaction()
    try {
      await writableSource(connection, sourceId)
      const domains = await localDomains(connection)
      const byName = domainsByName(domains)
      const result: ImportDomainsResult = { imported: [], reconnected: [], restored: [], alreadyImported: [], conflicts: [] }
      for (const zone of zones) {
        const state = ownership(sourceId, zone.remoteId, byName.get(zone.normalizedName) ?? [], domains)
        if (state.state === 'conflict') {
          result.conflicts.push({ remoteId: zone.remoteId, name: zone.name, sourceName: state.sourceName })
        } else if (state.state === 'removed') {
          await connection.query("UPDATE domains SET removed_at=NULL, remote_id=?, name=?, synced_at=UTC_TIMESTAMP(6), status=IF(error_source='dns' OR EXISTS (SELECT 1 FROM dns_operations pending WHERE pending.active_domain_id=domains.id),'error',IF(customer_id IS NULL,'available','assigned')), error_source=IF(error_source='dns' OR EXISTS (SELECT 1 FROM dns_operations pending WHERE pending.active_domain_id=domains.id),'dns',NULL) WHERE id=?", [zone.remoteId, zone.name, state.domain.id])
          await refreshLocalRecords(connection, provider, state.domain.id, zone)
          result.restored.push(zone.name)
        } else if (state.state === 'imported') {
          if (state.domain.remote_id === zone.remoteId) result.alreadyImported.push(zone.name)
          else {
            await connection.query("UPDATE domains SET remote_id=?, name=?, synced_at=UTC_TIMESTAMP(6), status=IF(error_source='dns','error',IF(customer_id IS NULL,'available','assigned')), error_source=IF(error_source='dns','dns',NULL) WHERE id=?", [zone.remoteId, zone.name, state.domain.id])
            result.imported.push(zone.name)
          }
        } else if (state.state === 'legacy') {
          await connection.query("UPDATE domains SET source_id=?, remote_id=?, name=?, synced_at=UTC_TIMESTAMP(6), status=IF(error_source='dns','error',IF(customer_id IS NULL,'available','assigned')), error_source=IF(error_source='dns','dns',NULL) WHERE id=?", [sourceId, zone.remoteId, zone.name, state.domain.id])
          result.reconnected.push(zone.name)
        } else {
          await connection.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, synced_at) VALUES (?, ?, ?, ?, 'available', UTC_TIMESTAMP(6))", [`domain-${randomUUID()}`, sourceId, zone.remoteId, zone.name])
          result.imported.push(zone.name)
        }
      }
      await connection.query("UPDATE domain_sources SET status='connected', last_sync_at=UTC_TIMESTAMP(6), last_error=NULL WHERE id=?", [sourceId])
      await connection.query('INSERT INTO activities (type, title, detail) VALUES (?, ?, ?)', ['sync', '阿里云域名已导入', `导入 ${result.imported.length} 个域名，重连 ${result.reconnected.length} 个域名`])
      await connection.commit()
      return result
    } catch (error) {
      await connection.rollback()
      throw error
    }
  })
}

async function syncImportedDomains(db: Pool, sourceId: number, zones: TrustedZone[]): Promise<{ synced: number; missing: number; conflicts: number }> {
  const [attachedRows] = await db.query<SyncDomainRow[]>('SELECT remote_id FROM domains WHERE source_id=? AND removed_at IS NULL', [sourceId])
  const attached = new Set(attachedRows.map(domain => domain.remote_id))
  const visible = zones.filter(zone => attached.has(zone.remoteId))
  return withDomainNameLocks(db, visible.map(zone => zone.normalizedName), async connection => {
    await connection.beginTransaction()
    try {
      await writableSource(connection, sourceId)
      const domains = await localDomains(connection)
      const activeDomains = domains.filter(domain => !domain.removed_at)
      const byName = domainsByName(activeDomains)
      const owned = new Map(activeDomains.filter(domain => domain.source_id === sourceId).map(domain => [domain.remote_id, domain]))
      let synced = 0
      let conflicts = 0
      for (const zone of visible) {
        const domain = owned.get(zone.remoteId)
        if (!domain) continue
        const competing = (byName.get(zone.normalizedName) ?? []).find(candidate => candidate.id !== domain.id)
        if (competing) {
          await connection.query("UPDATE domains SET status='error', error_source='sync' WHERE id=? AND removed_at IS NULL AND (error_source IS NULL OR error_source<>'dns')", [domain.id])
          conflicts += 1
          continue
        }
        await connection.query("UPDATE domains SET name=?, synced_at=UTC_TIMESTAMP(6), status=IF(error_source='dns','error',IF(customer_id IS NULL,'available','assigned')), error_source=IF(error_source='dns','dns',NULL) WHERE id=? AND removed_at IS NULL", [zone.name, domain.id])
        synced += 1
      }
      const visibleIds = new Set(visible.map(zone => zone.remoteId))
      const missing = attachedRows.filter(domain => !visibleIds.has(domain.remote_id))
      if (visibleIds.size) {
        await connection.query(`UPDATE domains SET status='error', error_source='sync' WHERE source_id=? AND removed_at IS NULL AND remote_id NOT IN (${[...visibleIds].map(() => '?').join(',')}) AND (error_source IS NULL OR error_source<>'dns')`, [sourceId, ...visibleIds])
      } else {
        await connection.query("UPDATE domains SET status='error', error_source='sync' WHERE source_id=? AND removed_at IS NULL AND (error_source IS NULL OR error_source<>'dns')", [sourceId])
      }
      await connection.query("UPDATE domain_sources SET status='connected', last_sync_at=UTC_TIMESTAMP(6), last_error=NULL WHERE id=?", [sourceId])
      await connection.query('INSERT INTO activities (type, title, detail) VALUES (?, ?, ?)', ['sync', '阿里云域名池同步完成', `同步 ${synced} 个域名，缺失 ${missing.length} 个域名，冲突 ${conflicts} 个域名`])
      await connection.commit()
      return { synced, missing: missing.length, conflicts }
    } catch (error) {
      await connection.rollback()
      throw error
    }
  })
}

export function domainSourceRoutes(options: RouteOptions): Router {
  const router = createRouter()
  const database = () => {
    if (!options.db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用')
    return options.db
  }
  const sourceId = (value: unknown) => options.repository.internalId(String(value))

  router.get('/', async (_request, response, next) => {
    try { response.json({ accounts: await options.repository.list() }) }
    catch (error) { next(normalizeDomainSourceError(error)) }
  })

  router.get('/:sourceId/zones', async (request, response, next) => {
    try {
      const id = await sourceId(request.params.sourceId)
      const zones = await options.providers.withSourceProvider(id, async provider => trustedZones(await provider.listZones()))
      response.json({ zones: zoneChoices(id, zones, await localDomains(database())) })
    } catch (error) { next(normalizeDomainSourceError(error)) }
  })

  router.post('/:sourceId/import', async (request, response, next) => {
    try {
      const remoteIds = selectedRemoteIds(request.body)
      const id = await sourceId(request.params.sourceId)
      const result = await options.providers.withSourceProvider(id, async provider => importSelectedDomains(database(), id, selectedZones(await provider.listZones(), remoteIds), provider))
      response.json(result)
    } catch (error) { next(normalizeDomainSourceError(error)) }
  })

  router.post('/:sourceId/sync', async (request, response, next) => {
    try {
      const id = await sourceId(request.params.sourceId)
      const result = await options.providers.withSourceProvider(id, async provider => syncImportedDomains(database(), id, trustedZones(await provider.listZones())))
      response.json(result)
    } catch (error) { next(normalizeDomainSourceError(error)) }
  })

  router.post('/', async (request, response, next) => {
    try {
      database()
      const input = createInput(request.body)
      await options.providerFactory(input.accessKeyId, input.accessKeySecret).listZones()
      const account = await options.repository.create(input.name, options.vault.encrypt({ accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret }), actorId(request))
      response.status(201).json({ account })
    } catch (error) { next(normalizeDomainSourceError(error)) }
  })

  router.patch('/:sourceId', async (request, response, next) => {
    try {
      const input = patchInput(request.body)
      const id = await sourceId(request.params.sourceId)
      if (input.kind === 'credentials') await options.providerFactory(input.accessKeyId, input.accessKeySecret).listZones()
      const account = await withSourceOperationLock(database(), id, async connection => {
        if (input.kind === 'rename') return options.repository.rename(connection, id, input.name, actorId(request))
        if (input.kind === 'credentials') return options.repository.replaceCredentials(connection, id, options.vault.encrypt({ accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret }), actorId(request))
        if (input.status === 'connected') {
          const stored = await options.repository.loadCredentials(connection, id)
          await options.providerFactory(stored.accessKeyId, stored.accessKeySecret).listZones()
        }
        return options.repository.setStatus(connection, id, input.status, actorId(request))
      })
      response.json({ account })
    } catch (error) { next(normalizeDomainSourceError(error)) }
  })

  router.post('/:sourceId/test', async (request, response, next) => {
    try {
      const id = await sourceId(request.params.sourceId)
      const account = await withSourceOperationLock(database(), id, async connection => {
        const stored = await options.repository.loadCredentials(connection, id)
        await options.providerFactory(stored.accessKeyId, stored.accessKeySecret).listZones()
        return options.repository.recordTest(connection, id, actorId(request))
      })
      response.json({ ok: true, account })
    } catch (error) { next(normalizeDomainSourceError(error)) }
  })

  router.delete('/:sourceId', async (request, response, next) => {
    try {
      const id = await sourceId(request.params.sourceId)
      await withSourceOperationLock(database(), id, connection => options.repository.remove(connection, id, actorId(request)))
      response.status(204).end()
    } catch (error) { next(normalizeDomainSourceError(error)) }
  })

  return router
}
