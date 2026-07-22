import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  assertStoredCredentialKeysAvailable,
  FixedDnsProviderResolver,
  MySqlAliyunAccountRepository,
  MySqlDnsProviderResolver,
} from './aliyun-accounts.js'
import { CredentialVault } from './credential-vault.js'
import type { DnsProvider } from './provider.js'
import { createApp } from './app.js'

const key = Buffer.alloc(32, 7).toString('base64')
const vault = new CredentialVault({ v1: key }, 'v1')

function provider(): DnsProvider {
  return {
    listZones: vi.fn(async () => []),
    listRecords: vi.fn(async () => []),
    createRecord: vi.fn(),
    updateRecord: vi.fn(),
    deleteRecord: vi.fn(),
  } as unknown as DnsProvider
}

function resolverDb(source: { id?: number; provider?: string; status?: string } = {}) {
  const envelope = vault.encrypt({ accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' })
  const queries: string[] = []
  const connection = {
    query: vi.fn(async (sql: string) => {
      queries.push(sql)
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }], []]
      if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }], []]
      return [[{
        id: source.id ?? 7,
        provider: source.provider ?? 'aliyun',
        status: source.status ?? 'connected',
        key_id: envelope.keyId,
        ciphertext: envelope.ciphertext,
        iv: envelope.iv,
        auth_tag: envelope.authTag,
      }], []]
    }),
    release: vi.fn(),
  }
  const db = {
    query: vi.fn(async (sql: string) => sql.includes('FROM domains') ? [[{ source_id: source.id ?? 7 }], []] : [[], []]),
    getConnection: vi.fn(async () => connection),
  } as unknown as Pool
  return { db, connection, queries }
}

describe('Aliyun account repository', () => {
  it('serializes masked account summaries without returning credential envelopes', async () => {
    const envelope = vault.encrypt({ accessKeyId: 'LTAI1234567890', accessKeySecret: 'secret-value' })
    const db = {
      query: vi.fn(async () => [[{
        id: 'source-a', name: 'Account A', status: 'connected', domain_count: 2,
        last_sync_at: new Date('2026-07-22T08:30:00.000Z'), last_error: null,
        key_id: envelope.keyId, ciphertext: envelope.ciphertext, iv: envelope.iv, auth_tag: envelope.authTag,
      }], []]),
    } as unknown as Pool

    const accounts = await new MySqlAliyunAccountRepository(db, vault).list()

    expect(accounts).toEqual([{
      id: 'source-a', name: 'Account A', status: 'connected', maskedAccessKeyId: 'LTAI******7890',
      domainCount: 2, lastSyncAt: '2026-07-22T08:30:00.000Z',
    }])
    expect(JSON.stringify(accounts)).not.toContain('secret-value')
    expect(JSON.stringify(accounts)).not.toContain(envelope.ciphertext)
    expect(JSON.stringify(accounts)).not.toContain(envelope.iv)
    expect(JSON.stringify(accounts)).not.toContain(envelope.authTag)
  })

  it('checks only distinct stored key ids at startup', async () => {
    const query = vi.fn(async () => [[{ key_id: 'v1' }], []])
    await expect(assertStoredCredentialKeysAvailable({ query } as unknown as Pool, vault)).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledWith('SELECT DISTINCT key_id FROM domain_source_credentials')
  })

  it('rejects startup when a stored key is unavailable without exposing its id', async () => {
    const db = { query: vi.fn(async () => [[{ key_id: 'retired-secret-key-name' }], []]) } as unknown as Pool
    let caught: unknown
    try { await assertStoredCredentialKeysAvailable(db, vault) } catch (error) { caught = error }
    expect(caught).toMatchObject({ status: 503, code: 'CREDENTIALS_UNAVAILABLE' })
    expect(String(caught)).not.toContain('retired-secret-key-name')
  })
})

describe('DNS provider resolver', () => {
  it('resolves a provider using the target domain source credentials', async () => {
    const { db, connection, queries } = resolverDb()
    const resolvedProvider = provider()
    const factory = vi.fn(() => resolvedProvider)
    const resolver = new MySqlDnsProviderResolver(db, vault, factory)

    await resolver.withDomainProvider(42, async resolved => resolved.listZones())

    expect(db.query).toHaveBeenCalledWith('SELECT source_id FROM domains WHERE id=?', [42])
    expect(factory).toHaveBeenCalledWith('LTAI-account-a', 'secret-a')
    expect(queries.findIndex(sql => sql.includes('GET_LOCK'))).toBeLessThan(queries.findIndex(sql => sql.includes('FROM domain_sources')))
    expect(connection.release).toHaveBeenCalledOnce()
  })

  it.each([
    ['disabled', { status: 'disabled' }, 'SOURCE_DISABLED'],
    ['manual', { provider: 'manual' }, 'SOURCE_UNMANAGED'],
  ])('rejects %s sources', async (_label, source, code) => {
    const { db, connection, queries } = resolverDb(source)
    const resolver = new MySqlDnsProviderResolver(db, vault, vi.fn())
    await expect(resolver.withSourceProvider(7, async () => undefined)).rejects.toMatchObject({ status: 409, code })
    expect(queries.at(-1)).toContain('RELEASE_LOCK')
    expect(connection.release).toHaveBeenCalledOnce()
  })

  it('holds the source lock through the callback and releases it before the connection', async () => {
    const { db, connection, queries } = resolverDb()
    const resolver = new MySqlDnsProviderResolver(db, vault, () => provider())

    await resolver.withSourceProvider(7, async () => {
      expect(queries.some(sql => sql.includes('RELEASE_LOCK'))).toBe(false)
      expect(connection.release).not.toHaveBeenCalled()
    })

    expect(queries.at(-1)).toContain('RELEASE_LOCK')
    expect(connection.release).toHaveBeenCalledOnce()
  })

  it('returns a stable conflict when the source lock times out', async () => {
    const connection = {
      query: vi.fn(async () => [[{ acquired: 0 }], []]),
      release: vi.fn(),
    }
    const db = { getConnection: vi.fn(async () => connection) } as unknown as Pool
    const work = vi.fn(async () => undefined)

    await expect(new MySqlDnsProviderResolver(db, vault, () => provider()).withSourceProvider(7, work))
      .rejects.toMatchObject({ status: 409, code: 'SOURCE_OPERATION_BUSY' })
    expect(work).not.toHaveBeenCalled()
    expect(connection.query).toHaveBeenCalledTimes(1)
    expect(connection.release).toHaveBeenCalledOnce()
  })

  it('uses a fixed provider without acquiring a database lock', async () => {
    const fixed = provider()
    const resolver = new FixedDnsProviderResolver(fixed)
    const work = vi.fn(async resolved => resolved.listZones())

    await resolver.withDomainProvider(42, work)
    await resolver.withSourceProvider(7, work)

    expect(work).toHaveBeenNthCalledWith(1, fixed)
    expect(work).toHaveBeenNthCalledWith(2, fixed)
  })
})

describe('application resolver wiring', () => {
  it('prefers an explicit resolver and keeps the Aliyun factory independently injectable', () => {
    const explicitResolver = new FixedDnsProviderResolver(provider())
    const factory = vi.fn(() => provider())
    const app = createApp({ db: null, providerResolver: explicitResolver, aliyunProviderFactory: factory })

    expect(app.locals.providerResolver).toBe(explicitResolver)
    expect(app.locals.aliyunProviderFactory).toBe(factory)
  })

  it('wraps an injected legacy DNS provider in a fixed resolver', async () => {
    const fixed = provider()
    const app = createApp({ db: null, dnsProvider: fixed })

    expect(app.locals.providerResolver).toBeInstanceOf(FixedDnsProviderResolver)
    await app.locals.providerResolver.withSourceProvider(7, async (resolved: DnsProvider) => {
      expect(resolved).toBe(fixed)
    })
  })

  it('constructs the MySQL resolver by default', () => {
    const db = {} as Pool
    const app = createApp({ db })
    expect(app.locals.providerResolver).toBeInstanceOf(MySqlDnsProviderResolver)
  })
})
