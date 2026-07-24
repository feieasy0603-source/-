import { randomUUID } from 'node:crypto'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { CredentialVault, maskAccessKeyId, type CredentialEnvelope } from './credential-vault.js'
import { ApiError } from './errors.js'
import type { AliyunProviderFactory, DnsProvider, DnsProviderResolver } from './provider.js'

export interface AliyunAccountSummary {
  id: string
  name: string
  status: 'connected' | 'error' | 'disabled'
  maskedAccessKeyId: string
  dnsManagementAvailable: boolean
  domainCount: number
  lastSyncAt?: string
  lastError?: string
}

interface AccountRow extends RowDataPacket {
  id: string
  name: string
  status: AliyunAccountSummary['status']
  domain_count: number | string
  last_sync_at: Date | string | null
  last_error: string | null
  key_id: string
  ciphertext: string
  iv: string
  auth_tag: string
}

interface SourceCredentialRow extends RowDataPacket {
  id: number
  provider: string
  status: AliyunAccountSummary['status']
  key_id: string | null
  ciphertext: string | null
  iv: string | null
  auth_tag: string | null
}

interface LockedAccountRow extends RowDataPacket {
  id: number
  public_id: string
  provider: string
  name: string
  status: AliyunAccountSummary['status']
  last_sync_at: Date | string | null
  last_error: string | null
  key_id: string
  ciphertext: string
  iv: string
  auth_tag: string
}

function envelope(row: { key_id: string | null; ciphertext: string | null; iv: string | null; auth_tag: string | null }): CredentialEnvelope {
  return { keyId: row.key_id ?? '', ciphertext: row.ciphertext ?? '', iv: row.iv ?? '', authTag: row.auth_tag ?? '' }
}

function timestamp(value: Date | string | null): string | undefined {
  if (!value) return undefined
  return value instanceof Date ? value.toISOString() : value
}

function credentialsUnavailable(): ApiError {
  return new ApiError(503, 'CREDENTIALS_UNAVAILABLE', '阿里云账号凭据暂不可用')
}

export class MySqlAliyunAccountRepository {
  constructor(private readonly db: Pool, private readonly vault: CredentialVault) {}

  async list(): Promise<AliyunAccountSummary[]> {
    const [rows] = await this.db.query<AccountRow[]>(`
      SELECT s.public_id AS id, s.name, s.status, s.last_sync_at, s.last_error,
             COUNT(d.id) AS domain_count, c.key_id, c.ciphertext, c.iv, c.auth_tag
      FROM domain_sources s
      JOIN domain_source_credentials c ON c.source_id=s.id
      LEFT JOIN domains d ON d.source_id=s.id
      WHERE s.provider='aliyun'
      GROUP BY s.id, s.public_id, s.name, s.status, s.last_sync_at, s.last_error,
               c.key_id, c.ciphertext, c.iv, c.auth_tag
      ORDER BY s.id
    `)
    return rows.map(row => {
      let accessKeyId: string | undefined
      try { accessKeyId = this.vault.decrypt(envelope(row)).accessKeyId } catch { accessKeyId = undefined }
      const lastSyncAt = timestamp(row.last_sync_at)
      return {
        id: row.id,
        name: row.name,
        status: row.status,
        maskedAccessKeyId: accessKeyId ? maskAccessKeyId(accessKeyId) : '凭据不可用',
        dnsManagementAvailable: Boolean(accessKeyId && row.status === 'connected'),
        domainCount: Number(row.domain_count),
        ...(lastSyncAt ? { lastSyncAt } : {}),
        ...(row.last_error ? { lastError: row.last_error } : {}),
      }
    })
  }

  async internalId(publicId: string): Promise<number> {
    const [rows] = await this.db.query<(RowDataPacket & { id: number })[]>("SELECT id FROM domain_sources WHERE public_id=? AND provider='aliyun' LIMIT 1", [publicId])
    if (!rows[0]) throw new ApiError(404, 'SOURCE_NOT_FOUND', '阿里云账号不存在')
    return rows[0].id
  }

  async create(name: string, credentials: CredentialEnvelope, actorId: number | null): Promise<AliyunAccountSummary> {
    const connection = await this.db.getConnection()
    const publicId = `source-${randomUUID()}`
    try {
      await connection.beginTransaction()
      const [result] = await connection.query<ResultSetHeader>("INSERT INTO domain_sources (public_id, provider, name, config_summary, status, last_sync_at) VALUES (?, 'aliyun', ?, JSON_OBJECT('credentials','encrypted'), 'connected', UTC_TIMESTAMP(6))", [publicId, name])
      await connection.query('INSERT INTO domain_source_credentials (source_id, key_id, ciphertext, iv, auth_tag) VALUES (?, ?, ?, ?, ?)', [result.insertId, credentials.keyId, credentials.ciphertext, credentials.iv, credentials.authTag])
      await this.audit(connection, actorId, publicId, 'created')
      await connection.commit()
      const decrypted = this.vault.decrypt(credentials)
      return { id: publicId, name, status: 'connected', maskedAccessKeyId: maskAccessKeyId(decrypted.accessKeyId), dnsManagementAvailable: true, domainCount: 0 }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  async rename(connection: PoolConnection, sourceId: number, name: string, actorId: number | null): Promise<AliyunAccountSummary> {
    return this.transaction(connection, async () => {
      const source = await this.lockedSource(connection, sourceId)
      await connection.query('UPDATE domain_sources SET name=? WHERE id=?', [name, sourceId])
      await this.audit(connection, actorId, source.public_id, 'renamed')
      return this.summary(connection, { ...source, name })
    })
  }

  async replaceCredentials(connection: PoolConnection, sourceId: number, credentials: CredentialEnvelope, actorId: number | null): Promise<AliyunAccountSummary> {
    return this.transaction(connection, async () => {
      const source = await this.lockedSource(connection, sourceId)
      await connection.query('UPDATE domain_source_credentials SET key_id=?, ciphertext=?, iv=?, auth_tag=? WHERE source_id=?', [credentials.keyId, credentials.ciphertext, credentials.iv, credentials.authTag, sourceId])
      await connection.query("UPDATE domain_sources SET status=IF(status='disabled','disabled','connected'), last_sync_at=UTC_TIMESTAMP(6), last_error=NULL WHERE id=?", [sourceId])
      await this.audit(connection, actorId, source.public_id, 'credentials_replaced')
      const status = source.status === 'disabled' ? 'disabled' : 'connected'
      return this.summary(connection, { ...source, status, last_sync_at: new Date(), last_error: null, key_id: credentials.keyId, ciphertext: credentials.ciphertext, iv: credentials.iv, auth_tag: credentials.authTag })
    })
  }

  async loadCredentials(connection: PoolConnection, sourceId: number) {
    return this.vault.decrypt(envelope(await this.lockedSource(connection, sourceId)))
  }

  async setStatus(connection: PoolConnection, sourceId: number, status: 'connected' | 'disabled', actorId: number | null): Promise<AliyunAccountSummary> {
    return this.transaction(connection, async () => {
      const source = await this.lockedSource(connection, sourceId)
      if (status === 'disabled') {
        await connection.query("UPDATE domains SET status='error', error_source='sync' WHERE source_id=? AND status='available'", [sourceId])
        await connection.query("UPDATE domain_sources SET status='disabled' WHERE id=?", [sourceId])
      } else {
        await connection.query("UPDATE domains SET status=IF(customer_id IS NULL,'available','assigned'), error_source=NULL WHERE source_id=? AND status='error' AND error_source='sync'", [sourceId])
        await connection.query("UPDATE domain_sources SET status='connected', last_sync_at=UTC_TIMESTAMP(6), last_error=NULL WHERE id=?", [sourceId])
      }
      const action = status === 'disabled' ? 'disabled' : 'enabled'
      await this.audit(connection, actorId, source.public_id, action)
      return this.summary(connection, { ...source, status, ...(status === 'connected' ? { last_sync_at: new Date(), last_error: null } : {}) })
    })
  }

  async recordTest(connection: PoolConnection, sourceId: number, actorId: number | null): Promise<AliyunAccountSummary> {
    return this.transaction(connection, async () => {
      const source = await this.lockedSource(connection, sourceId)
      await connection.query("UPDATE domain_sources SET status=IF(status='disabled','disabled','connected'), last_sync_at=UTC_TIMESTAMP(6), last_error=NULL WHERE id=?", [sourceId])
      await this.audit(connection, actorId, source.public_id, 'tested')
      const status = source.status === 'disabled' ? 'disabled' : 'connected'
      return this.summary(connection, { ...source, status, last_sync_at: new Date(), last_error: null })
    })
  }

  async remove(connection: PoolConnection, sourceId: number, actorId: number | null): Promise<void> {
    await this.transaction(connection, async () => {
      const source = await this.lockedSource(connection, sourceId)
      const [domains] = await connection.query<RowDataPacket[]>('SELECT id FROM domains WHERE source_id=? LIMIT 1', [sourceId])
      if (domains[0]) throw new ApiError(409, 'SOURCE_HAS_DOMAINS', '该阿里云账号仍有关联域名，不能删除')
      await this.audit(connection, actorId, source.public_id, 'deleted')
      await connection.query('DELETE FROM domain_sources WHERE id=?', [sourceId])
    })
  }

  private async lockedSource(connection: PoolConnection, sourceId: number): Promise<LockedAccountRow> {
    const [rows] = await connection.query<LockedAccountRow[]>(`
      SELECT s.id, s.public_id, s.provider, s.name, s.status, s.last_sync_at, s.last_error,
             c.key_id, c.ciphertext, c.iv, c.auth_tag
      FROM domain_sources s
      JOIN domain_source_credentials c ON c.source_id=s.id
      WHERE s.id=?
      LIMIT 1 FOR UPDATE
    `, [sourceId])
    const source = rows[0]
    if (!source) throw new ApiError(404, 'SOURCE_NOT_FOUND', '阿里云账号不存在')
    if (source.provider !== 'aliyun') throw new ApiError(409, 'SOURCE_UNMANAGED', '该域名来源不受阿里云账号管理')
    return source
  }

  private async summary(connection: PoolConnection, source: LockedAccountRow): Promise<AliyunAccountSummary> {
    const [rows] = await connection.query<(RowDataPacket & { domain_count: number | string })[]>('SELECT COUNT(*) AS domain_count FROM domains WHERE source_id=?', [source.id])
    const credentials = this.vault.decrypt(envelope(source))
    const lastSyncAt = timestamp(source.last_sync_at)
    return {
      id: source.public_id,
      name: source.name,
      status: source.status,
      maskedAccessKeyId: maskAccessKeyId(credentials.accessKeyId),
      dnsManagementAvailable: Boolean(credentials.accessKeyId && source.status === 'connected'),
      domainCount: Number(rows[0]?.domain_count ?? 0),
      ...(lastSyncAt ? { lastSyncAt } : {}),
      ...(source.last_error ? { lastError: source.last_error } : {}),
    }
  }

  private async audit(connection: PoolConnection, actorId: number | null, publicId: string, action: string): Promise<void> {
    await connection.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, ?, 'domain_source', ?, ?)", [actorId, `aliyun_source.${action}`, publicId, JSON.stringify({ sourceId: publicId, action })])
  }

  private async transaction<T>(connection: PoolConnection, work: () => Promise<T>): Promise<T> {
    await connection.beginTransaction()
    try {
      const result = await work()
      await connection.commit()
      return result
    } catch (error) {
      await connection.rollback()
      throw error
    }
  }
}

export async function assertStoredCredentialKeysAvailable(db: Pool, vault: CredentialVault): Promise<void> {
  const [rows] = await db.query<(RowDataPacket & { key_id: string })[]>('SELECT DISTINCT key_id FROM domain_source_credentials')
  if (rows.some(row => !vault.hasKey(row.key_id))) throw credentialsUnavailable()
}

export async function withSourceOperationLock<T>(db: Pool, sourceId: number, work: (connection: PoolConnection) => Promise<T>): Promise<T> {
  const connection = await db.getConnection()
  const lockName = `aliyun-source:${sourceId}`
  let acquired = false
  let reusable = true
  try {
    const [rows] = await connection.query<(RowDataPacket & { acquired: number })[]>('SELECT GET_LOCK(?, 10) AS acquired', [lockName])
    acquired = rows[0]?.acquired === 1
    if (!acquired) throw new ApiError(409, 'SOURCE_OPERATION_BUSY', '阿里云账号正在执行其他操作，请稍后重试')
    return await work(connection)
  } finally {
    if (acquired) {
      try {
        const [rows] = await connection.query<(RowDataPacket & { released: number | null })[]>('SELECT RELEASE_LOCK(?) AS released', [lockName])
        if (rows[0]?.released !== 1) {
          reusable = false
          connection.destroy()
        }
      }
      catch {
        reusable = false
        connection.destroy()
      }
    }
    if (reusable) connection.release()
  }
}

export class MySqlDnsProviderResolver implements DnsProviderResolver {
  constructor(private readonly db: Pool, private readonly vault: CredentialVault, private readonly factory: AliyunProviderFactory) {}

  async withDomainProvider<T>(domainId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T> {
    let sourceId = await this.sourceIdForDomain(this.db, domainId)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const resolved = await withSourceOperationLock(this.db, sourceId, async connection => {
        const currentSourceId = await this.sourceIdForDomain(connection, domainId)
        if (currentSourceId !== sourceId) return { changed: true as const, sourceId: currentSourceId }
        return { changed: false as const, value: await this.withSourceProviderOnConnection(connection, sourceId, work) }
      })
      if (!resolved.changed) return resolved.value
      sourceId = resolved.sourceId
    }
    throw new ApiError(409, 'DOMAIN_SOURCE_CHANGED', '域名来源正在变更，请稍后重试')
  }

  async withSourceProvider<T>(sourceId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T> {
    return withSourceOperationLock(this.db, sourceId, connection => this.withSourceProviderOnConnection(connection, sourceId, work))
  }

  private async sourceIdForDomain(db: Pool | PoolConnection, domainId: number): Promise<number> {
    const [rows] = await db.query<(RowDataPacket & { source_id: number })[]>('SELECT source_id FROM domains WHERE id=?', [domainId])
    const sourceId = rows[0]?.source_id
    if (sourceId === undefined) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
    return sourceId
  }

  private async withSourceProviderOnConnection<T>(connection: PoolConnection, sourceId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T> {
    const [rows] = await connection.query<SourceCredentialRow[]>(`
        SELECT s.id, s.provider, s.status, c.key_id, c.ciphertext, c.iv, c.auth_tag
        FROM domain_sources s
        LEFT JOIN domain_source_credentials c ON c.source_id=s.id
        WHERE s.id=?
      `, [sourceId])
    const source = rows[0]
    if (!source) throw new ApiError(404, 'SOURCE_NOT_FOUND', '域名来源不存在')
    if (source.provider !== 'aliyun') throw new ApiError(409, 'SOURCE_UNMANAGED', '该域名来源不受阿里云账号管理')
    if (source.status === 'disabled') throw new ApiError(409, 'SOURCE_DISABLED', '阿里云账号已停用')
    if (source.status !== 'connected') throw new ApiError(409, 'SOURCE_UNAVAILABLE', '阿里云账号暂不可用')
    const credentials = this.vault.decrypt(envelope(source))
    return work(this.factory(credentials.accessKeyId, credentials.accessKeySecret))
  }
}

export class FixedDnsProviderResolver implements DnsProviderResolver {
  constructor(private readonly provider: DnsProvider) {}
  async withDomainProvider<T>(_domainId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T> { return work(this.provider) }
  async withSourceProvider<T>(_sourceId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T> { return work(this.provider) }
}
