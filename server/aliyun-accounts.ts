import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import { CredentialVault, maskAccessKeyId, type CredentialEnvelope } from './credential-vault.js'
import { ApiError } from './errors.js'
import type { AliyunProviderFactory, DnsProvider, DnsProviderResolver } from './provider.js'

export interface AliyunAccountSummary {
  id: string
  name: string
  status: 'connected' | 'error' | 'disabled'
  maskedAccessKeyId: string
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
      const credentials = this.vault.decrypt(envelope(row))
      const lastSyncAt = timestamp(row.last_sync_at)
      return {
        id: row.id,
        name: row.name,
        status: row.status,
        maskedAccessKeyId: maskAccessKeyId(credentials.accessKeyId),
        domainCount: Number(row.domain_count),
        ...(lastSyncAt ? { lastSyncAt } : {}),
        ...(row.last_error ? { lastError: row.last_error } : {}),
      }
    })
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
      try { await connection.query('SELECT RELEASE_LOCK(?)', [lockName]) }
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
    const [rows] = await this.db.query<(RowDataPacket & { source_id: number })[]>('SELECT source_id FROM domains WHERE id=?', [domainId])
    const sourceId = rows[0]?.source_id
    if (sourceId === undefined) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
    return this.withSourceProvider(sourceId, work)
  }

  async withSourceProvider<T>(sourceId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T> {
    return withSourceOperationLock(this.db, sourceId, async connection => {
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
      const credentials = this.vault.decrypt(envelope(source))
      return work(this.factory(credentials.accessKeyId, credentials.accessKeySecret))
    })
  }
}

export class FixedDnsProviderResolver implements DnsProviderResolver {
  constructor(private readonly provider: DnsProvider) {}
  async withDomainProvider<T>(_domainId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T> { return work(this.provider) }
  async withSourceProvider<T>(_sourceId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T> { return work(this.provider) }
}
