import express, { type NextFunction, type Request, type Response } from 'express'
import type { Pool, PoolConnection } from 'mysql2/promise'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { MySqlAliyunAccountRepository, type AliyunAccountSummary } from './aliyun-accounts.js'
import { CredentialVault, type CredentialEnvelope } from './credential-vault.js'
import { ApiError } from './errors.js'
import type { AliyunProviderFactory, DnsProvider, DnsProviderResolver } from './provider.js'
import { requireAdmin } from './routes/auth.js'
import { domainSourceRoutes, normalizeDomainSourceError } from './routes/domain-sources.js'

const encryptionKey = Buffer.alloc(32, 9).toString('base64')
const vault = new CredentialVault({ v1: encryptionKey }, 'v1')
const validBody = { name: 'Production', accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' }

function dnsProvider() {
  return {
    listZones: vi.fn(async () => []),
    listRecords: vi.fn(async () => []),
    createRecord: vi.fn(),
    updateRecord: vi.fn(),
    deleteRecord: vi.fn(),
  } as unknown as DnsProvider & { listZones: ReturnType<typeof vi.fn> }
}

function duplicateError(): Error & { code: string; sqlMessage: string } {
  return Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY', sqlMessage: 'secret SQL detail' })
}

function account(id: string, name: string, status: AliyunAccountSummary['status'] = 'connected'): AliyunAccountSummary {
  return { id, name, status, maskedAccessKeyId: id === 'source-b' ? 'LTAI*****nt-b' : 'LTAI*****nt-a', dnsManagementAvailable: status === 'connected', domainCount: 0 }
}

interface StoredAccount {
  internalId: number
  summary: AliyunAccountSummary
  credentials: { accessKeyId: string; accessKeySecret: string }
}

function memoryRepository(initial: StoredAccount[] = []) {
  const rows = new Map(initial.map(item => [item.summary.id, item]))
  const audits: Array<{ sourceId: string; action: string }> = []
  let nextId = 20
  const byInternalId = (id: number) => [...rows.values()].find(item => item.internalId === id)
  const required = (id: number) => {
    const row = byInternalId(id)
    if (!row) throw new ApiError(404, 'SOURCE_NOT_FOUND', 'missing')
    return row
  }
  const ensureUnique = (name: string, exceptId?: number) => {
    if ([...rows.values()].some(item => item.internalId !== exceptId && item.summary.name === name)) throw duplicateError()
  }
  const repository = {
    list: vi.fn(async () => [...rows.values()].map(item => item.summary)),
    internalId: vi.fn(async (publicId: string) => {
      const row = rows.get(publicId)
      if (!row) throw new ApiError(404, 'SOURCE_NOT_FOUND', 'missing')
      return row.internalId
    }),
    create: vi.fn(async (name: string, envelope: CredentialEnvelope, actorId: number | null) => {
      await Promise.resolve()
      ensureUnique(name)
      const id = `source-${nextId}`
      const credentials = vault.decrypt(envelope)
      const row = { internalId: nextId++, summary: { ...account(id, name), maskedAccessKeyId: 'LTAI******nt-a' }, credentials }
      rows.set(id, row)
      audits.push({ sourceId: id, action: 'created' })
      return row.summary
    }),
    rename: vi.fn(async (_connection: PoolConnection, id: number, name: string, _actorId: number | null) => {
      await Promise.resolve()
      ensureUnique(name, id)
      const row = required(id)
      row.summary = { ...row.summary, name }
      audits.push({ sourceId: row.summary.id, action: 'renamed' })
      return row.summary
    }),
    replaceCredentials: vi.fn(async (_connection: PoolConnection, id: number, envelope: CredentialEnvelope, _actorId: number | null) => {
      const row = required(id)
      row.credentials = vault.decrypt(envelope)
      row.summary = { ...row.summary, maskedAccessKeyId: 'LTAI******nt-b', status: row.summary.status === 'disabled' ? 'disabled' : 'connected', dnsManagementAvailable: row.summary.status !== 'disabled' }
      audits.push({ sourceId: row.summary.id, action: 'credentials_replaced' })
      return row.summary
    }),
    loadCredentials: vi.fn(async (_connection: PoolConnection, id: number) => required(id).credentials),
    setStatus: vi.fn(async (_connection: PoolConnection, id: number, status: 'connected' | 'disabled', _actorId: number | null) => {
      const row = required(id)
      row.summary = { ...row.summary, status, dnsManagementAvailable: status === 'connected' }
      audits.push({ sourceId: row.summary.id, action: status === 'disabled' ? 'disabled' : 'enabled' })
      return row.summary
    }),
    recordTest: vi.fn(async (_connection: PoolConnection, id: number, _actorId: number | null) => {
      const row = required(id)
      row.summary = { ...row.summary, status: row.summary.status === 'disabled' ? 'disabled' : 'connected', dnsManagementAvailable: row.summary.status !== 'disabled' }
      audits.push({ sourceId: row.summary.id, action: 'tested' })
      return row.summary
    }),
    remove: vi.fn(async (_connection: PoolConnection, id: number, _actorId: number | null) => {
      const row = required(id)
      if (row.summary.domainCount > 0) throw new ApiError(409, 'SOURCE_HAS_DOMAINS', 'in use')
      rows.delete(row.summary.id)
      audits.push({ sourceId: row.summary.id, action: 'deleted' })
    }),
  }
  return { repository: repository as unknown as MySqlAliyunAccountRepository, methods: repository, rows, audits }
}

function routeFixture(initial: StoredAccount[] = [], provider = dnsProvider(), localDomains: Array<Record<string, unknown>> = [], localRecords: Array<Record<string, unknown>> = []) {
  const memory = memoryRepository(initial)
  const lockEvents: string[] = []
  const connection = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('GET_LOCK')) { lockEvents.push(`lock:${String(params?.[0])}`); return [[{ acquired: 1 }], []] }
      if (sql.includes('RELEASE_LOCK')) { lockEvents.push(`unlock:${String(params?.[0])}`); return [[{ released: 1 }], []] }
      if (sql.includes('SELECT id, provider, status FROM domain_sources')) return [[{ id: Number(params?.[0]), provider: 'aliyun', status: 'connected' }], []]
      if (sql.includes('FROM domains d') && sql.includes('JOIN domain_sources s')) return [localDomains, []]
      if (sql.includes('SELECT remote_id FROM dns_records')) return [localRecords, []]
      return [[], []]
    }),
    beginTransaction: vi.fn(async () => undefined),
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    release: vi.fn(),
    destroy: vi.fn(),
  } as unknown as PoolConnection
  const db = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM sessions')) return [[{ admin_id: 7 }], []]
      if (sql.includes('FROM domains d') && sql.includes('JOIN domain_sources s')) return [localDomains, []]
      return [[], []]
    }),
    getConnection: vi.fn(async () => connection),
  } as unknown as Pool
  const providers: DnsProviderResolver = {
    withDomainProvider: vi.fn(),
    withSourceProvider: vi.fn(async (_sourceId, work) => work(provider)),
  }
  const providerFactory: AliyunProviderFactory = vi.fn(() => provider)
  const app = express()
  app.use(express.json())
  app.use('/api/domain-sources/aliyun', requireAdmin(db, 'test-secret'), domainSourceRoutes({
    db, repository: memory.repository, vault, providerFactory, providers,
  }))
  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    if (error instanceof ApiError) return response.status(error.status).json({ error: { code: error.code, message: error.message } })
    response.status(500).json({ error: { code: 'INTERNAL_ERROR', message: String(error) } })
  })
  const admin = () => ({
    get: (path: string) => request(app).get(path).set('Cookie', 'chengyu_session=admin-token'),
    post: (path: string) => request(app).post(path).set('Cookie', 'chengyu_session=admin-token'),
    patch: (path: string) => request(app).patch(path).set('Cookie', 'chengyu_session=admin-token'),
    delete: (path: string) => request(app).delete(path).set('Cookie', 'chengyu_session=admin-token'),
  })
  return { app, admin, db, connection, provider, providerFactory, providers, lockEvents, ...memory }
}

describe('Aliyun domain source routes', () => {
  it('requires an authenticated administrator', async () => {
    const { app, methods } = routeFixture()
    const response = await request(app).get('/api/domain-sources/aliyun')
    expect(response.status).toBe(401)
    expect(response.body.error.code).toBe('UNAUTHORIZED')
    expect(methods.list).not.toHaveBeenCalled()
  })

  it('lists masked account summaries without serializing credentials', async () => {
    const { admin } = routeFixture([{ internalId: 11, summary: account('source-a', 'Production'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }])
    const response = await admin().get('/api/domain-sources/aliyun')
    expect(response.status).toBe(200)
    expect(response.body.accounts).toEqual([account('source-a', 'Production')])
    expect(JSON.stringify(response.body)).not.toContain('LTAI-account-a')
    expect(JSON.stringify(response.body)).not.toContain('secret-a')
  })

  it('previews selectable zones with imported, removed, legacy, and conflicting ownership states', async () => {
    const provider = dnsProvider()
    provider.listZones.mockResolvedValue([
      { remoteId: 'zone-new', name: 'new.example' },
      { remoteId: 'zone-imported', name: 'imported.example' },
      { remoteId: 'zone-renamed', name: 'renamed.example' },
      { remoteId: 'zone-removed', name: 'removed.example' },
      { remoteId: 'zone-legacy', name: 'legacy.example' },
      { remoteId: 'zone-conflict', name: 'conflict.example' },
    ])
    const { admin, providers } = routeFixture(
      [{ internalId: 11, summary: account('source-a', 'Production'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }],
      provider,
      [
        { id: 101, source_id: 11, remote_id: 'zone-imported', name: 'old-imported.example', provider: 'aliyun', source_name: 'Production', removed_at: null },
        { id: 104, source_id: 12, remote_id: 'zone-other-imported', name: 'imported.example', provider: 'aliyun', source_name: 'Other account', removed_at: null },
        { id: 105, source_id: 11, remote_id: 'zone-renamed', name: 'old-renamed.example', provider: 'aliyun', source_name: 'Production', removed_at: null },
        { id: 106, source_id: 11, remote_id: 'zone-removed', name: 'removed.example', provider: 'aliyun', source_name: 'Production', removed_at: new Date() },
        { id: 102, source_id: 21, remote_id: 'manual:legacy', name: 'legacy.example.', provider: 'manual', source_name: 'Legacy inventory', removed_at: null },
        { id: 103, source_id: 12, remote_id: 'zone-conflict', name: 'CONFLICT.example', provider: 'aliyun', source_name: 'Other account', removed_at: null },
      ],
    )

    const response = await admin().get('/api/domain-sources/aliyun/source-a/zones')

    expect(response.status).toBe(200)
    expect(response.body.zones).toEqual([
      { remoteId: 'zone-new', name: 'new.example', state: 'eligible' },
      { remoteId: 'zone-imported', name: 'imported.example', state: 'conflict', sourceName: 'Other account' },
      { remoteId: 'zone-renamed', name: 'renamed.example', state: 'imported' },
      { remoteId: 'zone-removed', name: 'removed.example', state: 'removed' },
      { remoteId: 'zone-legacy', name: 'legacy.example', state: 'legacy' },
      { remoteId: 'zone-conflict', name: 'conflict.example', state: 'conflict', sourceName: 'Other account' },
    ])
    expect(providers.withSourceProvider).toHaveBeenCalledWith(11, expect.any(Function))
  })

  it('treats a same-name tombstone with a different remote ID as a new import', async () => {
    const provider = dnsProvider()
    provider.listZones.mockResolvedValue([{ remoteId: 'zone-recreated', name: 'recreated.example' }])
    const { admin } = routeFixture(
      [{ internalId: 11, summary: account('source-a', 'Production'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }],
      provider,
      [{ id: 106, source_id: 11, remote_id: 'zone-old', name: 'recreated.example', provider: 'aliyun', source_name: 'Production', removed_at: new Date() }],
    )

    const response = await admin().get('/api/domain-sources/aliyun/source-a/zones')

    expect(response.status).toBe(200)
    expect(response.body.zones).toEqual([{ remoteId: 'zone-recreated', name: 'recreated.example', state: 'eligible' }])
  })

  it.each([
    ['remote IDs', [
      { remoteId: 'zone-duplicate', name: 'first.example' },
      { remoteId: 'zone-duplicate', name: 'second.example' },
    ]],
    ['normalized names', [
      { remoteId: 'zone-idn', name: 'BÜCHER.Example.' },
      { remoteId: 'zone-ascii', name: 'xn--bcher-kva.example' },
    ]],
  ])('rejects provider snapshots with duplicate %s', async (_label, zones) => {
    const provider = dnsProvider()
    provider.listZones.mockResolvedValue(zones)
    const fixture = routeFixture(
      [{ internalId: 11, summary: account('source-a', 'Production'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }],
      provider,
    )

    const response = await fixture.admin().get('/api/domain-sources/aliyun/source-a/zones')

    expect(response.status).toBe(502)
    expect(response.body.error.code).toBe('PROVIDER_ERROR')
    expect(fixture.db.query).not.toHaveBeenCalledWith(expect.stringContaining('FROM domains d'), expect.anything())
  })

  it.each([
    ['a non-array response', 'invalid'],
    ['an oversized remote ID', [{ remoteId: 'x'.repeat(129), name: 'valid.example' }]],
  ])('rejects provider snapshots containing %s', async (_label, zones) => {
    const provider = dnsProvider()
    provider.listZones.mockResolvedValue(zones)
    const fixture = routeFixture(
      [{ internalId: 11, summary: account('source-a', 'Production'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }],
      provider,
    )

    const response = await fixture.admin().get('/api/domain-sources/aliyun/source-a/zones')

    expect(response.status).toBe(502)
    expect(response.body.error.code).toBe('PROVIDER_ERROR')
  })

  it('refetches the trusted zone snapshot and rejects stale remote IDs before writing', async () => {
    const provider = dnsProvider()
    provider.listZones.mockResolvedValue([{ remoteId: 'zone-current', name: 'current.example' }])
    const fixture = routeFixture(
      [{ internalId: 11, summary: account('source-a', 'Production'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }],
      provider,
    )

    const response = await fixture.admin().post('/api/domain-sources/aliyun/source-a/import').send({ remoteIds: ['zone-stale'] })

    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('INVALID_ZONE_SELECTION')
    expect(provider.listZones).toHaveBeenCalledOnce()
    expect(fixture.methods.internalId).toHaveBeenCalledWith('source-a')
    expect(fixture.providers.withSourceProvider).toHaveBeenCalledWith(11, expect.any(Function))
    expect(fixture.db.getConnection).not.toHaveBeenCalled()
  })

  it('reconciles restored DNS records by remote ID without clearing namespace ownership', async () => {
    const provider = dnsProvider()
    provider.listZones.mockResolvedValue([{ remoteId: 'zone-restored', name: 'restored.example' }])
    provider.listRecords.mockResolvedValue([
      { remoteId: 'record-owned', type: 'TXT', host: 'app', value: 'remote-value', ttl: 300, priority: 10 },
      { remoteId: 'record-root', type: 'A', host: '@', value: '192.0.2.8', ttl: 600 },
    ])
    const fixture = routeFixture(
      [{ internalId: 11, summary: account('source-a', 'Production'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }],
      provider,
      [{ id: 106, source_id: 11, remote_id: 'zone-restored', name: 'restored.example', provider: 'aliyun', source_name: 'Production', removed_at: new Date() }],
      [{ remote_id: 'record-owned' }, { remote_id: 'record-removed' }],
    )

    const response = await fixture.admin().post('/api/domain-sources/aliyun/source-a/import').send({ remoteIds: ['zone-restored'] })

    expect(response.status).toBe(200)
    expect(fixture.connection.query).toHaveBeenCalledWith('SELECT remote_id FROM dns_records WHERE domain_id=? FOR UPDATE', [106])
    const writes = fixture.connection.query.mock.calls as Array<[string, unknown[] | undefined]>
    const recordUpserts = writes.filter(([sql]) => sql.startsWith('INSERT INTO dns_records'))
    expect(recordUpserts).toHaveLength(2)
    const upsertSql = recordUpserts[0][0]
    expect(upsertSql).toContain('namespace_id, created_by_user_id')
    expect(upsertSql).toContain("NULL, NULL) ON DUPLICATE KEY UPDATE type=VALUES(type)")
    expect(upsertSql).not.toContain('public_id=VALUES')
    expect(upsertSql).not.toContain('namespace_id=VALUES')
    expect(upsertSql).not.toContain('created_by_user_id=VALUES')
    expect(recordUpserts[0][1]).toEqual([expect.stringMatching(/^record-/), 106, 'record-owned', 'TXT', 'app', 'remote-value', 300, 10])
    expect(recordUpserts[1][1]).toEqual([expect.stringMatching(/^record-/), 106, 'record-root', 'A', '@', '192.0.2.8', 600, null])
    expect(writes).toContainEqual([
      'DELETE FROM dns_records WHERE domain_id=? AND remote_id IN (?)',
      [106, 'record-removed'],
    ])
    expect(writes).not.toContainEqual(['DELETE FROM dns_records WHERE domain_id=?', [106]])
    expect(writes).toContainEqual([
      'UPDATE domains SET record_count=(SELECT COUNT(*) FROM dns_records WHERE domain_id=?) WHERE id=?',
      [106, 106],
    ])
  })

  it.each([
    {},
    { remoteIds: [] },
    { remoteIds: ['zone-1', 'zone-1'] },
    { remoteIds: [1] },
    { remoteIds: ['zone-1'], extra: true },
  ])('rejects an invalid remote ID selection before provider access', async body => {
    const fixture = routeFixture([{ internalId: 11, summary: account('source-a', 'Production'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }])

    const response = await fixture.admin().post('/api/domain-sources/aliyun/source-a/import').send(body)

    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('INVALID_ZONE_SELECTION')
    expect(fixture.provider.listZones).not.toHaveBeenCalled()
    expect(fixture.methods.internalId).not.toHaveBeenCalled()
  })

  it('tests and stores a new encrypted account without returning secrets', async () => {
    const { admin, provider, methods, audits } = routeFixture()
    const response = await admin().post('/api/domain-sources/aliyun').send({ ...validBody, name: '  Production  ' })
    expect(response.status).toBe(201)
    expect(response.body.account).toMatchObject({ name: 'Production', maskedAccessKeyId: 'LTAI******nt-a', status: 'connected' })
    expect(JSON.stringify(response.body)).not.toContain('LTAI-account-a')
    expect(JSON.stringify(response.body)).not.toContain('secret-a')
    expect(provider.listZones).toHaveBeenCalledOnce()
    expect(methods.create).toHaveBeenCalledOnce()
    expect(vault.decrypt(methods.create.mock.calls[0][1])).toEqual({ accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' })
    expect(audits).toEqual([{ sourceId: response.body.account.id, action: 'created' }])
  })

  it('does not persist invalid credentials', async () => {
    const provider = dnsProvider()
    provider.listZones.mockRejectedValue(new ApiError(502, 'PROVIDER_ERROR', 'denied'))
    const { admin, methods } = routeFixture([], provider)
    const response = await admin().post('/api/domain-sources/aliyun').send(validBody)
    expect(response.status).toBe(502)
    expect(response.body.error.code).toBe('PROVIDER_ERROR')
    expect(methods.create).not.toHaveBeenCalled()
  })

  it.each([
    [{ ...validBody, name: ' ' }],
    [{ ...validBody, name: 'x'.repeat(121) }],
    [{ ...validBody, accessKeyId: 'too-short' }],
    [{ ...validBody, accessKeyId: 'x'.repeat(129) }],
    [{ ...validBody, accessKeySecret: '' }],
    [{ ...validBody, accessKeySecret: 'x'.repeat(257) }],
    [{ ...validBody, extra: true }],
  ])('rejects invalid create input before provider access or writes', async body => {
    const { admin, provider, methods } = routeFixture()
    const response = await admin().post('/api/domain-sources/aliyun').send(body)
    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('INVALID_INPUT')
    expect(provider.listZones).not.toHaveBeenCalled()
    expect(methods.create).not.toHaveBeenCalled()
  })

  it('renames without requiring credentials and re-reads under the source lock', async () => {
    const { admin, methods, lockEvents } = routeFixture([{ internalId: 11, summary: account('source-a', 'Old'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }])
    const response = await admin().patch('/api/domain-sources/aliyun/source-a').send({ name: ' New ' })
    expect(response.status).toBe(200)
    expect(response.body.account.name).toBe('New')
    expect(methods.internalId).toHaveBeenCalledWith('source-a')
    expect(methods.rename).toHaveBeenCalledWith(expect.anything(), 11, 'New', 7)
    expect(lockEvents).toEqual(['lock:aliyun-source:11', 'unlock:aliyun-source:11'])
  })

  it.each([
    [{ accessKeyId: 'LTAI-account-b' }],
    [{ accessKeySecret: 'secret-b' }],
    [{ name: 'Mixed', accessKeyId: 'LTAI-account-b', accessKeySecret: 'secret-b' }],
    [{ status: 'disabled', name: 'Mixed' }],
    [{ status: 'error' }],
    [{ unknown: true }],
  ])('rejects incomplete, unknown, or mixed patch shapes', async body => {
    const { admin, methods } = routeFixture([{ internalId: 11, summary: account('source-a', 'Old'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }])
    const response = await admin().patch('/api/domain-sources/aliyun/source-a').send(body)
    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('INVALID_INPUT')
    expect(methods.internalId).not.toHaveBeenCalled()
  })

  it('verifies both replacement credentials before locking and storing them', async () => {
    const provider = dnsProvider()
    const { admin, methods, providerFactory, lockEvents } = routeFixture([{ internalId: 11, summary: account('source-a', 'Old'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }], provider)
    const response = await admin().patch('/api/domain-sources/aliyun/source-a').send({ accessKeyId: 'LTAI-account-b', accessKeySecret: 'secret-b' })
    expect(response.status).toBe(200)
    expect(response.body.account.maskedAccessKeyId).toBe('LTAI******nt-b')
    expect(providerFactory).toHaveBeenCalledWith('LTAI-account-b', 'secret-b')
    expect(provider.listZones).toHaveBeenCalledOnce()
    expect(methods.replaceCredentials).toHaveBeenCalledOnce()
    expect(lockEvents).toEqual(['lock:aliyun-source:11', 'unlock:aliyun-source:11'])
  })

  it('tests stored credentials on one locked connection without returning them', async () => {
    const { admin, provider, providerFactory, methods, lockEvents } = routeFixture([{ internalId: 11, summary: account('source-a', 'Production'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }])
    const events: string[] = []
    provider.listZones = vi.fn(async () => { events.push('provider') })
    const recordTest = methods.recordTest.getMockImplementation()!
    methods.recordTest.mockImplementation(async (...args) => { events.push('record'); return recordTest(...args) })
    const response = await admin().post('/api/domain-sources/aliyun/source-a/test').send()
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ ok: true, account: { id: 'source-a', status: 'connected' } })
    expect(JSON.stringify(response.body)).not.toContain('secret-a')
    expect(methods.loadCredentials).toHaveBeenCalledWith(expect.anything(), 11)
    expect(providerFactory).toHaveBeenCalledWith('LTAI-account-a', 'secret-a')
    expect(provider.listZones).toHaveBeenCalledOnce()
    expect(methods.recordTest).toHaveBeenCalledWith(expect.anything(), 11, 7)
    expect(events).toEqual(['provider', 'record'])
    expect(lockEvents).toEqual(['lock:aliyun-source:11', 'unlock:aliyun-source:11'])
  })

  it('disables and enables an account, verifying stored credentials before enable', async () => {
    const initial = [{ internalId: 11, summary: account('source-a', 'Production'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }]
    const { admin, methods, providerFactory, provider } = routeFixture(initial)
    const disabled = await admin().patch('/api/domain-sources/aliyun/source-a').send({ status: 'disabled' })
    expect(disabled.status).toBe(200)
    expect(disabled.body.account.status).toBe('disabled')
    expect(methods.setStatus).toHaveBeenLastCalledWith(expect.anything(), 11, 'disabled', 7)
    expect(provider.listZones).not.toHaveBeenCalled()

    const enabled = await admin().patch('/api/domain-sources/aliyun/source-a').send({ status: 'connected' })
    expect(enabled.status).toBe(200)
    expect(enabled.body.account.status).toBe('connected')
    expect(methods.loadCredentials).toHaveBeenCalledWith(expect.anything(), 11)
    expect(providerFactory).toHaveBeenCalledWith('LTAI-account-a', 'secret-a')
    expect(provider.listZones).toHaveBeenCalledOnce()
    expect(methods.setStatus).toHaveBeenLastCalledWith(expect.anything(), 11, 'connected', 7)
  })

  it('maps duplicate create and concurrent rename attempts without leaking SQL detail', async () => {
    const fixture = routeFixture([
      { internalId: 11, summary: account('source-a', 'Account A'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } },
      { internalId: 12, summary: account('source-b', 'Account B'), credentials: { accessKeyId: 'LTAI-account-b', accessKeySecret: 'secret-b' } },
    ])
    const duplicateCreate = await fixture.admin().post('/api/domain-sources/aliyun').send({ ...validBody, name: 'Account A' })
    expect(duplicateCreate.status).toBe(409)
    expect(duplicateCreate.body.error.code).toBe('SOURCE_NAME_TAKEN')
    expect(JSON.stringify(duplicateCreate.body)).not.toContain('secret SQL detail')

    const [renameA, renameB] = await Promise.all([
      fixture.admin().patch('/api/domain-sources/aliyun/source-a').send({ name: 'Shared' }),
      fixture.admin().patch('/api/domain-sources/aliyun/source-b').send({ name: 'Shared' }),
    ])
    expect([renameA.status, renameB.status].sort()).toEqual([200, 409])
    expect([renameA.body.error?.code, renameB.body.error?.code]).toContain('SOURCE_NAME_TAKEN')
  })

  it('allows only one of two concurrent creates with the same label', async () => {
    const fixture = routeFixture()
    const [first, second] = await Promise.all([
      fixture.admin().post('/api/domain-sources/aliyun').send(validBody),
      fixture.admin().post('/api/domain-sources/aliyun').send(validBody),
    ])
    expect([first.status, second.status].sort()).toEqual([201, 409])
  })

  it('prevents deletion when domains reference the account', async () => {
    const used = account('source-a', 'Production')
    used.domainCount = 1
    const { admin, rows } = routeFixture([{ internalId: 11, summary: used, credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }])
    const response = await admin().delete('/api/domain-sources/aliyun/source-a')
    expect(response.status).toBe(409)
    expect(response.body.error.code).toBe('SOURCE_HAS_DOMAINS')
    expect(rows.has('source-a')).toBe(true)
  })

  it('deletes an unused account under the source lock', async () => {
    const { admin, rows, lockEvents } = routeFixture([{ internalId: 11, summary: account('source-a', 'Production'), credentials: { accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' } }])
    const response = await admin().delete('/api/domain-sources/aliyun/source-a')
    expect(response.status).toBe(204)
    expect(rows.has('source-a')).toBe(false)
    expect(lockEvents).toEqual(['lock:aliyun-source:11', 'unlock:aliyun-source:11'])
  })
})

describe('Aliyun account repository lifecycle SQL', () => {
  it('redacts provider and database error details', () => {
    const accessKeyId = 'LTAI-account-a'
    const ciphertext = vault.encrypt({ accessKeyId, accessKeySecret: 'secret-a' }).ciphertext
    const providerError = normalizeDomainSourceError(new ApiError(502, 'PROVIDER_ERROR', `denied ${accessKeyId}`))
    const databaseError = normalizeDomainSourceError(Object.assign(new Error(`write failed ${ciphertext}`), { code: 'ER_QUERY_INTERRUPTED' }))

    expect(providerError).toMatchObject({ status: 502, code: 'PROVIDER_ERROR' })
    expect(String(providerError)).not.toContain(accessKeyId)
    expect(databaseError).toMatchObject({ status: 500, code: 'DOMAIN_SOURCE_ERROR' })
    expect(String(databaseError)).not.toContain(ciphertext)
  })

  it('creates source, encrypted envelope, and secret-free audit atomically', async () => {
    const envelope = vault.encrypt({ accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' })
    const queries: Array<{ sql: string; params?: unknown[] }> = []
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string, params?: unknown[]) => { queries.push({ sql, params }); return [{ insertId: 11, affectedRows: 1 }, []] }),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
    }
    const db = { getConnection: vi.fn(async () => connection) } as unknown as Pool
    const repository = new MySqlAliyunAccountRepository(db, vault)

    const created = await repository.create('Production', envelope, 7)

    expect(created).toMatchObject({ name: 'Production', status: 'connected', maskedAccessKeyId: 'LTAI******nt-a', domainCount: 0 })
    expect(connection.beginTransaction).toHaveBeenCalledOnce()
    expect(connection.commit).toHaveBeenCalledOnce()
    expect(connection.rollback).not.toHaveBeenCalled()
    expect(connection.release).toHaveBeenCalledOnce()
    const credentialWrite = queries.find(item => item.sql.includes('INSERT INTO domain_source_credentials'))
    expect(credentialWrite?.params).toContain(envelope.ciphertext)
    const auditWrite = queries.find(item => item.sql.includes('INSERT INTO audit_logs'))
    const auditText = JSON.stringify(auditWrite?.params)
    expect(auditText).not.toContain('LTAI-account-a')
    expect(auditText).not.toContain('secret-a')
    expect(auditText).not.toContain(envelope.ciphertext)
    expect(JSON.parse(String(auditWrite?.params?.at(-1)))).toEqual({ sourceId: created.id, action: 'created' })
  })

  it('uses exact domain status transitions while preserving DNS errors', async () => {
    const queries: string[] = []
    const stored = vault.encrypt({ accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' })
    const sourceRow = { id: 11, public_id: 'source-a', provider: 'aliyun', name: 'Production', status: 'connected', domain_count: 2, last_sync_at: null, last_error: null, key_id: stored.keyId, ciphertext: stored.ciphertext, iv: stored.iv, auth_tag: stored.authTag }
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string) => { queries.push(sql); return sql.includes('FROM domain_sources') ? [[sourceRow], []] : [{ affectedRows: 1 }, []] }),
      commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined),
    } as unknown as PoolConnection
    const repository = new MySqlAliyunAccountRepository({} as Pool, vault)

    await repository.setStatus(connection, 11, 'disabled', 7)
    await repository.setStatus(connection, 11, 'connected', 7)

    expect(queries.some(sql => sql.includes("status='available'"))).toBe(true)
    expect(queries.some(sql => sql.includes("error_source='sync'"))).toBe(true)
    expect(queries.some(sql => sql.includes("customer_id IS NULL") && sql.includes("error_source='sync'"))).toBe(true)
    expect(queries.join('\n')).not.toContain("error_source='dns'")
  })

  it('records a credential test on the already locked connection', async () => {
    const stored = vault.encrypt({ accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' })
    const sourceRow = { id: 11, public_id: 'source-a', provider: 'aliyun', name: 'Production', status: 'connected', last_sync_at: null, last_error: null, key_id: stored.keyId, ciphertext: stored.ciphertext, iv: stored.iv, auth_tag: stored.authTag }
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string) => sql.includes('FROM domain_sources') ? [[sourceRow], []] : sql.includes('COUNT(*)') ? [[{ domain_count: 0 }], []] : [{ affectedRows: 1 }, []]),
      commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined),
    } as unknown as PoolConnection
    const db = { getConnection: vi.fn() } as unknown as Pool

    await new MySqlAliyunAccountRepository(db, vault).recordTest(connection, 11, 7)

    expect(db.getConnection).not.toHaveBeenCalled()
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it('keeps a disabled account disabled when credentials are replaced', async () => {
    const previous = vault.encrypt({ accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' })
    const replacement = vault.encrypt({ accessKeyId: 'LTAI-account-b', accessKeySecret: 'secret-b' })
    const sourceRow = { id: 11, public_id: 'source-a', provider: 'aliyun', name: 'Production', status: 'disabled', last_sync_at: null, last_error: null, key_id: previous.keyId, ciphertext: previous.ciphertext, iv: previous.iv, auth_tag: previous.authTag }
    const queries: string[] = []
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string) => {
        queries.push(sql)
        if (sql.includes('FROM domain_sources')) return [[sourceRow], []]
        if (sql.includes('COUNT(*)')) return [[{ domain_count: 0 }], []]
        return [{ affectedRows: 1 }, []]
      }),
      commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined),
    } as unknown as PoolConnection

    const account = await new MySqlAliyunAccountRepository({} as Pool, vault).replaceCredentials(connection, 11, replacement, 7)

    expect(account.status).toBe('disabled')
    expect(queries.some(sql => sql.includes("SET status='connected'"))).toBe(false)
  })
})
