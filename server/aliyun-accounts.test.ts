import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  assertStoredCredentialKeysAvailable,
  FixedDnsProviderResolver,
  MySqlAliyunAccountRepository,
  MySqlDnsProviderResolver,
  withSourceOperationLock,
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
      if (sql.includes('SELECT source_id FROM domains')) return [[{ source_id: source.id ?? 7 }], []]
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
      query: vi.fn(async () => [[
        {
          id: 'source-a', name: 'Account A', status: 'connected', domain_count: 2,
          last_sync_at: new Date('2026-07-22T08:30:00.000Z'), last_error: null,
          key_id: envelope.keyId, ciphertext: envelope.ciphertext, iv: envelope.iv, auth_tag: envelope.authTag,
        },
        {
          id: 'source-unavailable', name: 'Unavailable Account', status: 'connected', domain_count: 0,
          last_sync_at: null, last_error: null,
          key_id: 'retired-key', ciphertext: envelope.ciphertext, iv: envelope.iv, auth_tag: envelope.authTag,
        },
      ], []]),
    } as unknown as Pool

    const accounts = await new MySqlAliyunAccountRepository(db, vault).list()

    expect(accounts).toEqual([
      {
        id: 'source-a', name: 'Account A', status: 'connected', maskedAccessKeyId: 'LTAI******7890',
        dnsManagementAvailable: true, domainCount: 2, lastSyncAt: '2026-07-22T08:30:00.000Z',
      },
      {
        id: 'source-unavailable', name: 'Unavailable Account', status: 'connected', maskedAccessKeyId: '凭据不可用',
        dnsManagementAvailable: false, domainCount: 0,
      },
    ])
    expect(accounts).toContainEqual(expect.objectContaining({
      id: 'source-unavailable',
      maskedAccessKeyId: '凭据不可用',
      dnsManagementAvailable: false,
    }))
    expect(JSON.stringify(accounts)).not.toContain('secret-value')
    expect(JSON.stringify(accounts)).not.toContain(envelope.ciphertext)
    expect(JSON.stringify(accounts)).not.toContain(envelope.iv)
    expect(JSON.stringify(accounts)).not.toContain(envelope.authTag)
  })

  it('reports DNS management only for non-empty decrypted credentials on summaries', async () => {
    const envelope = vault.encrypt({ accessKeyId: '', accessKeySecret: 'secret-value' })
    const sourceRow = {
      id: 11, public_id: 'source-empty', provider: 'aliyun', name: 'Empty AccessKey', status: 'connected',
      last_sync_at: null, last_error: null, key_id: envelope.keyId, ciphertext: envelope.ciphertext,
      iv: envelope.iv, auth_tag: envelope.authTag,
    }
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string) => sql.includes('FROM domain_sources') ? [[sourceRow], []] : sql.includes('COUNT(*)') ? [[{ domain_count: 0 }], []] : [{ affectedRows: 1 }, []]),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
    } as unknown as import('mysql2/promise').PoolConnection

    const account = await new MySqlAliyunAccountRepository({} as Pool, vault).rename(connection, 11, 'Renamed', 7)

    expect(account).toMatchObject({ maskedAccessKeyId: '********', dnsManagementAvailable: false })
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
  it.each([
    ['zero', [{ released: 0 }]],
    ['NULL', [{ released: null }]],
    ['missing row', []],
  ])('destroys the connection when RELEASE_LOCK returns %s', async (_label, releaseRows) => {
    const events: string[] = []
    const connection = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('GET_LOCK')) { events.push('get-lock'); return [[{ acquired: 1 }], []] }
        events.push('release-lock')
        return [releaseRows, []]
      }),
      destroy: vi.fn(() => { events.push('destroy') }),
      release: vi.fn(() => { events.push('pool-release') }),
    }
    const db = { getConnection: vi.fn(async () => connection) } as unknown as Pool

    await withSourceOperationLock(db, 7, async () => { events.push('work') })

    expect(events).toEqual(['get-lock', 'work', 'release-lock', 'destroy'])
    expect(connection.destroy).toHaveBeenCalledOnce()
    expect(connection.release).not.toHaveBeenCalled()
  })

  it('destroys the connection when RELEASE_LOCK throws', async () => {
    const events: string[] = []
    const connection = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('GET_LOCK')) { events.push('get-lock'); return [[{ acquired: 1 }], []] }
        events.push('release-lock')
        throw new Error('release failed')
      }),
      destroy: vi.fn(() => { events.push('destroy') }),
      release: vi.fn(() => { events.push('pool-release') }),
    }
    const db = { getConnection: vi.fn(async () => connection) } as unknown as Pool

    await withSourceOperationLock(db, 7, async () => { events.push('work') })

    expect(events).toEqual(['get-lock', 'work', 'release-lock', 'destroy'])
    expect(connection.destroy).toHaveBeenCalledOnce()
    expect(connection.release).not.toHaveBeenCalled()
  })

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

  it('retries with the current source when a domain is reassigned before locking', async () => {
    const sourceA = vault.encrypt({ accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' })
    const sourceB = vault.encrypt({ accessKeyId: 'LTAI-account-b', accessKeySecret: 'secret-b' })
    const events: string[] = []
    const connection = (lockedSourceId: number, currentSourceId: number, stored = sourceB) => ({
      query: vi.fn(async (sql: string) => {
        if (sql.includes('GET_LOCK')) { events.push(`lock-${lockedSourceId}`); return [[{ acquired: 1 }], []] }
        if (sql.includes('FROM domain_sources')) return [[{
          id: currentSourceId, provider: 'aliyun', status: 'connected', key_id: stored.keyId,
          ciphertext: stored.ciphertext, iv: stored.iv, auth_tag: stored.authTag,
        }], []]
        if (sql.includes('FROM domains')) { events.push(`domain-${currentSourceId}`); return [[{ source_id: currentSourceId }], []] }
        events.push(`release-${lockedSourceId}`)
        return [[{ released: 1 }], []]
      }),
      destroy: vi.fn(),
      release: vi.fn(() => events.push(`pool-release-${lockedSourceId}`)),
    })
    const first = connection(7, 8, sourceA)
    const second = connection(8, 8)
    const db = {
      query: vi.fn(async () => [[{ source_id: 7 }], []]),
      getConnection: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second),
    } as unknown as Pool
    const providers = new Map([
      ['LTAI-account-a', provider()],
      ['LTAI-account-b', provider()],
    ])
    const factory = vi.fn((id: string) => providers.get(id)!)
    const work = vi.fn(async () => undefined)

    await new MySqlDnsProviderResolver(db, vault, factory).withDomainProvider(42, work)

    expect(events).toEqual(['lock-7', 'domain-8', 'release-7', 'pool-release-7', 'lock-8', 'domain-8', 'release-8', 'pool-release-8'])
    expect(factory).toHaveBeenCalledOnce()
    expect(factory).toHaveBeenCalledWith('LTAI-account-b', 'secret-b')
    expect(work).toHaveBeenCalledWith(providers.get('LTAI-account-b'))
  })

  it('stops retrying when a domain source keeps changing', async () => {
    const releases: number[] = []
    const connections = [
      [7, 8],
      [8, 9],
      [9, 10],
    ].map(([locked, current]) => ({
      query: vi.fn(async (sql: string) => {
        if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }], []]
        if (sql.includes('FROM domains')) return [[{ source_id: current }], []]
        return [[{ released: 1 }], []]
      }),
      destroy: vi.fn(),
      release: vi.fn(() => releases.push(locked)),
    }))
    const db = {
      query: vi.fn(async () => [[{ source_id: 7 }], []]),
      getConnection: vi.fn()
        .mockResolvedValueOnce(connections[0])
        .mockResolvedValueOnce(connections[1])
        .mockResolvedValueOnce(connections[2]),
    } as unknown as Pool
    const work = vi.fn(async () => undefined)

    await expect(new MySqlDnsProviderResolver(db, vault, () => provider()).withDomainProvider(42, work))
      .rejects.toMatchObject({ status: 409, code: 'DOMAIN_SOURCE_CHANGED' })

    expect(work).not.toHaveBeenCalled()
    expect(releases).toEqual([7, 8, 9])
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

  it('rejects unavailable sources before decrypting credentials or invoking DNS work', async () => {
    const { db, connection, queries } = resolverDb({ status: 'error' })
    const decrypt = vi.spyOn(vault, 'decrypt')
    const factory = vi.fn(() => provider())
    const work = vi.fn(async () => undefined)
    const resolver = new MySqlDnsProviderResolver(db, vault, factory)

    await expect(resolver.withDomainProvider(42, work)).rejects.toMatchObject({
      status: 409,
      code: 'SOURCE_UNAVAILABLE',
      message: '阿里云账号暂不可用',
    })

    expect(decrypt).not.toHaveBeenCalled()
    expect(factory).not.toHaveBeenCalled()
    expect(work).not.toHaveBeenCalled()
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
