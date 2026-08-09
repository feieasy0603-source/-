import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { ApiError } from './errors.js'
import type { DnsProvider, DnsProviderResolver } from './provider.js'
import { domainProfileInput, domainRemovalDnsAction, removeDomainAsset } from './routes/domain-assets.js'

describe('domain catalog profile', () => {
  it('normalizes filed and unfiled profile data', () => {
    expect(domainProfileInput({ registrationStatus: 'filed', icpNumber: ' 粤ICP备12345678号 ', registrationNote: ' 企业主体 ', portalVisible: true })).toEqual({ registrationStatus: 'filed', icpNumber: '粤ICP备12345678号', registrationNote: '企业主体', portalVisible: true })
    expect(domainProfileInput({ registrationStatus: 'filed', registrationNote: '', portalVisible: true })).toEqual({ registrationStatus: 'filed', icpNumber: null, registrationNote: null, portalVisible: true })
    expect(domainProfileInput({ registrationStatus: 'unfiled', icpNumber: 'should-clear', registrationNote: '', portalVisible: false })).toEqual({ registrationStatus: 'unfiled', icpNumber: null, registrationNote: null, portalVisible: false })
    expect(domainProfileInput({ registrationStatus: 'unknown', portalVisible: true })).toEqual({ registrationStatus: 'unknown', icpNumber: null, registrationNote: null, portalVisible: true })
  })

  it('rejects invalid states and oversized ICP numbers', () => {
    expect(() => domainProfileInput({ registrationStatus: 'invalid', portalVisible: true })).toThrowError(expect.objectContaining({ code: 'INVALID_DOMAIN_PROFILE' }))
    expect(() => domainProfileInput({ registrationStatus: 'unknown', portalVisible: 'yes' })).toThrowError(expect.objectContaining({ code: 'INVALID_DOMAIN_PROFILE' }))
    expect(() => domainProfileInput({ registrationStatus: 'filed', icpNumber: 'x'.repeat(121), portalVisible: true })).toThrowError(expect.objectContaining({ code: 'INVALID_DOMAIN_PROFILE' }))
  })
})

const clearRelationships = {
  order_count: 0, subscription_count: 0, namespace_count: 0,
  grant_count: 0, request_count: 0,
}

function fixture(overrides: {
  source?: Array<{ id: number; source_id: number; remote_id: string; name: string; removed_at: Date | null }>
  refreshedSource?: Array<{ id: number; source_id: number; remote_id: string; name: string; removed_at: Date | null }>
  domain?: Partial<{ id: number; source_id: number; remote_id: string; provider: string; source_status: string; name: string; customer_id: number | null; subscription_id: number | null; record_count: number; removed_at: Date | null }>
  relationships?: Partial<typeof clearRelationships>
  pendingStatus?: string
  affectedRows?: number
} = {}) {
  const sql: string[] = []
  const calls: Array<{ statement: string; values: unknown[] }> = []
  const domain = { id: 11, source_id: 7, remote_id: 'remote-domain-1', provider: 'aliyun', source_status: 'connected', name: 'remove.example', customer_id: null, subscription_id: null, record_count: 3, removed_at: null, ...overrides.domain }
  let job: Record<string, unknown> | null = null
  const query = vi.fn(async (statement: string, values: unknown[] = []) => {
    calls.push({ statement, values })
    sql.push(statement)
    if (statement.includes('GET_LOCK')) return [[{ acquired: 1 }], []]
    if (statement.includes('RELEASE_LOCK')) return [[{ released: 1 }], []]
    if (statement.includes('FROM domain_removal_jobs')) return [job ? [job] : [], []]
    if (statement.startsWith('INSERT INTO domain_removal_jobs')) {
      job = { id: 501, public_id: values[0], domain_id: domain.id, actor_admin_id: values[2], source_id: values[3], zone_remote_id: values[4], zone_name: values[5], status: 'pending', attempts: 0, lease_token: null, remote_record_count: 0, deleted_records: 0, last_error: null }
      return [{ affectedRows: 1, insertId: 501 }, []]
    }
    if (statement.includes('FOR UPDATE')) return [[domain], []]
    if (statement.includes('active_domain_id')) return [overrides.pendingStatus ? [{ status: overrides.pendingStatus }] : [], []]
    if (statement.includes('order_count')) return [[{ ...clearRelationships, ...overrides.relationships }], []]
    if (statement.startsWith('UPDATE domains SET removed_at')) return [{ affectedRows: overrides.affectedRows ?? 1 }, []]
    return [[], []]
  })
  const connection = {
    beginTransaction: vi.fn(async () => undefined), commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined),
    release: vi.fn(), destroy: vi.fn(),
    query,
  }
  const db = {
    query: vi.fn(async (statement: string, values: unknown[] = []) => {
      if (statement.includes('active_domain_id')) return [overrides.pendingStatus ? [{ status: overrides.pendingStatus }] : [], []]
      if (statement.includes('FROM domains WHERE public_id')) {
        const initial = overrides.source ?? [{ id: domain.id, source_id: domain.source_id, remote_id: domain.remote_id, name: domain.name, removed_at: domain.removed_at }]
        return [initial, []]
      }
      if (statement.includes('FROM domains WHERE id=')) {
        const current = overrides.refreshedSource ?? overrides.source ?? [{ id: domain.id, source_id: domain.source_id, remote_id: domain.remote_id, name: domain.name, removed_at: domain.removed_at }]
        return [current, []]
      }
      if (statement.startsWith('SELECT id, public_id FROM domain_removal_jobs')) return [job && job.status === 'pending' ? [{ id: job.id, public_id: job.public_id }] : [], []]
      if (statement.startsWith('SELECT public_id FROM domain_removal_jobs')) return [job ? [{ public_id: job.public_id }] : [], []]
      if (statement.includes('FROM domain_removal_jobs j JOIN domains d')) return [job ? [{ ...job, domain_public_id: 'domain-1', removed_at: domain.removed_at }] : [], []]
      if (statement.startsWith("UPDATE domain_removal_jobs SET status='processing'")) {
        if (!job || job.status !== 'pending') return [{ affectedRows: 0 }, []]
        job = { ...job, status: 'processing', attempts: Number(job.attempts) + 1, lease_token: values[0] }
        return [{ affectedRows: 1 }, []]
      }
      if (statement.startsWith('UPDATE domain_removal_jobs SET remote_record_count')) {
        if (job) job = { ...job, remote_record_count: Math.max(Number(job.remote_record_count), Number(job.deleted_records) + Number(values[0])) }
        return [{ affectedRows: 1 }, []]
      }
      if (statement.startsWith('UPDATE domain_removal_jobs SET deleted_records')) {
        if (job) job = { ...job, deleted_records: Number(job.deleted_records) + 1 }
        return [{ affectedRows: 1 }, []]
      }
      if (statement.startsWith("UPDATE domain_removal_jobs SET status='succeeded'")) { if (job) job = { ...job, status: 'succeeded' }; return [{ affectedRows: 1 }, []] }
      if (statement.startsWith("UPDATE domain_removal_jobs SET status='pending'")) { if (job) job = { ...job, status: 'pending', last_error: values[1] }; return [{ affectedRows: 1 }, []] }
      if (statement.startsWith('SELECT remote_record_count')) return [job ? [{ remote_record_count: job.remote_record_count, deleted_records: job.deleted_records }] : [], []]
      if (statement.startsWith('UPDATE domains SET status=')) return [{ affectedRows: 1 }, []]
      const initial = overrides.source ?? [{ id: domain.id, source_id: domain.source_id, remote_id: domain.remote_id, name: domain.name, removed_at: domain.removed_at }]
      return [initial, []]
    }),
    getConnection: vi.fn(async () => connection),
  } as unknown as Pool
  return { db, connection, sql, calls }
}

function provider(overrides: Partial<DnsProvider> = {}): DnsProvider {
  return {
    listZones: vi.fn(async () => []),
    listRecords: vi.fn(async () => []),
    createRecord: vi.fn(),
    updateRecord: vi.fn(),
    deleteRecord: vi.fn(async () => undefined),
    ...overrides,
  } as DnsProvider
}

function providerResolver(dns = provider()): DnsProviderResolver {
  return {
    withDomainProvider: vi.fn(async (_domainId, work) => work(dns)),
    withSourceProvider: vi.fn(async (_sourceId, work) => work(dns)),
  }
}

describe('domain asset removal', () => {
  it('validates the DNS action', () => {
    expect(domainRemovalDnsAction(undefined)).toBe('preserve')
    expect(domainRemovalDnsAction('preserve')).toBe('preserve')
    expect(domainRemovalDnsAction('delete')).toBe('delete')
    expect(() => domainRemovalDnsAction('unknown')).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
  })

  it('soft-removes only the local domain under its source lock', async () => {
    const { db, calls, connection, sql } = fixture()

    await removeDomainAsset(db, providerResolver(), 'domain/remove-me', 3, 'preserve')

    const lockIndex = sql.findIndex(statement => statement.includes('GET_LOCK'))
    const lockedDomainIndex = sql.findIndex(statement => statement.includes('FOR UPDATE'))
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    expect(lockIndex).toBeLessThan(lockedDomainIndex)
    expect(sql.find(statement => statement.includes('FROM domains d'))).toContain('FOR UPDATE')
    expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(true)
    expect(sql.some(statement => statement.startsWith('DELETE FROM domains'))).toBe(false)
    expect(sql.some(statement => statement.includes('INSERT INTO audit_logs'))).toBe(true)
    const audit = calls.find(call => call.statement.includes('INSERT INTO audit_logs'))
    expect(JSON.parse(String(audit?.values.at(-1)))).toMatchObject({
      name: 'remove.example', sourceId: 7, dnsAction: 'preserve', recordCount: 3,
      relationships: { orders: 0, subscriptions: 0, namespaces: 0, grants: 0, requests: 0 },
    })
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it.each([
    ['order_count'], ['subscription_count'], ['namespace_count'], ['grant_count'], ['request_count'],
  ] as const)('soft-removes a domain even when %s is present', async field => {
    const { db, connection, sql } = fixture({ relationships: { [field]: 1 } })

    await expect(removeDomainAsset(db, providerResolver(), 'domain-1', 3, 'preserve')).resolves.toEqual({ deletedRecords: 0 })
    expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(true)
    expect(sql.some(statement => statement.startsWith('DELETE FROM domains'))).toBe(false)
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it('soft-removes an active manual domain without provider access', async () => {
    const { db, sql } = fixture({ domain: { provider: 'manual', source_status: 'connected' } })

    await removeDomainAsset(db, providerResolver(), 'manual-active', 3, 'preserve')

    expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(true)
  })

  it('treats an already removed domain as an idempotent success', async () => {
    const { db, connection, sql } = fixture({ domain: { removed_at: new Date() } })

    await removeDomainAsset(db, providerResolver(), 'already-removed', 3, 'preserve')

    expect(sql.some(statement => statement.includes('INSERT INTO audit_logs'))).toBe(false)
    expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(false)
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it('rejects missing domains, source changes, and concurrent updates', async () => {
    await expect(removeDomainAsset(fixture({ source: [] }).db, providerResolver(), 'missing', 3, 'preserve')).rejects.toMatchObject({ code: 'DOMAIN_NOT_FOUND' })
    await expect(removeDomainAsset(fixture({ domain: { source_id: 8 }, source: [{ id: 11, source_id: 7, remote_id: 'remote-domain-1', name: 'remove.example', removed_at: null }] }).db, providerResolver(), 'changed', 3, 'preserve')).rejects.toMatchObject({ code: 'DOMAIN_SOURCE_CHANGED' })
    await expect(removeDomainAsset(fixture({ affectedRows: 0 }).db, providerResolver(), 'changed', 3, 'preserve')).rejects.toMatchObject({ code: 'DOMAIN_CHANGED' })
  })

  it('preserves DNS without resolving a provider', async () => {
    const { db } = fixture()
    const providers = providerResolver()

    await removeDomainAsset(db, providers, 'domain-1', 3, 'preserve')

    expect(providers.withDomainProvider).not.toHaveBeenCalled()
  })

  it.each(['preserve', 'delete'] as const)('blocks %s removal while DNS reconciliation is pending', async dnsAction => {
    const { db, sql } = fixture({ pendingStatus: 'manual_review' })
    const dns = provider()

    await expect(removeDomainAsset(db, providerResolver(dns), 'domain-1', 3, dnsAction)).rejects.toMatchObject({ code: 'DNS_RECONCILIATION_PENDING' })

    expect(dns.listRecords).not.toHaveBeenCalled()
    expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(false)
  })

  it('deletes fresh remote records sequentially before soft-removing the domain', async () => {
    const { db, calls, sql } = fixture()
    let activeDeletes = 0
    let maxActiveDeletes = 0
    const dns = provider({
      listRecords: vi.fn(async () => [
        { remoteId: 'rr-1', type: 'A', host: '@', value: '192.0.2.1', ttl: 600 },
        { remoteId: 'rr-2', type: 'TXT', host: '@', value: 'verify', ttl: 600 },
      ]),
      deleteRecord: vi.fn(async () => {
        activeDeletes += 1
        maxActiveDeletes = Math.max(maxActiveDeletes, activeDeletes)
        await Promise.resolve()
        activeDeletes -= 1
      }),
    })

    await expect(removeDomainAsset(db, providerResolver(dns), 'domain-1', 3, 'delete')).resolves.toEqual({ deletedRecords: 2 })

    expect(dns.listRecords).toHaveBeenCalledWith({ remoteId: 'remote-domain-1', name: 'remove.example' })
    expect(dns.deleteRecord).toHaveBeenCalledTimes(2)
    expect(maxActiveDeletes).toBe(1)
    expect(calls.filter(call => call.statement.startsWith('DELETE FROM dns_records'))).toHaveLength(3)
    expect(calls.filter(call => call.statement.startsWith('UPDATE domains SET record_count'))).toHaveLength(3)
    expect(sql.some(statement => statement.includes('GET_LOCK'))).toBe(true)
    expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(true)
    const audit = calls.find(call => call.statement.includes('INSERT INTO audit_logs'))
    expect(JSON.parse(String(audit?.values.at(-1)))).toMatchObject({
      dnsAction: 'delete', remoteRecordCount: 2, deletedRecords: 2,
    })
  })

  it('queues a retry and keeps the domain in-pool when a later remote deletion fails', async () => {
    const { db, calls, sql } = fixture()
    const dns = provider({
      listRecords: vi.fn(async () => [
        { remoteId: 'rr-1', type: 'A', host: '@', value: '192.0.2.1', ttl: 600 },
        { remoteId: 'rr-2', type: 'TXT', host: '@', value: 'verify', ttl: 600 },
      ]),
      deleteRecord: vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new ApiError(502, 'PROVIDER_ERROR', 'delete failed')),
    })

    await expect(removeDomainAsset(db, providerResolver(dns), 'domain-1', 3, 'delete'))
      .resolves.toMatchObject({ deletedRecords: 1, queued: true, operationId: expect.stringMatching(/^domain-removal-/) })

    expect(calls.filter(call => call.statement.startsWith('DELETE FROM dns_records'))).toHaveLength(1)
    expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(false)
  })

  it('purges stale local records when a previous attempt already removed the remote records', async () => {
    const { db, calls, sql } = fixture()
    const dns = provider({ listRecords: vi.fn(async () => []) })

    await expect(removeDomainAsset(db, providerResolver(dns), 'domain-1', 3, 'delete')).resolves.toEqual({ deletedRecords: 0 })

    expect(calls).toContainEqual({ statement: 'DELETE FROM dns_records WHERE domain_id=?', values: [11] })
    expect(calls).toContainEqual({ statement: 'UPDATE domains SET record_count=0 WHERE id=?', values: [11] })
    expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(true)
  })

  it('defers a source change without listing remote records', async () => {
    const dns = provider()
    const { db } = fixture({
      source: [{ id: 11, source_id: 7, remote_id: 'old-zone', name: 'remove.example', removed_at: null }],
      refreshedSource: [{ id: 11, source_id: 8, remote_id: 'new-zone', name: 'remove.example', removed_at: null }],
    })

    await expect(removeDomainAsset(db, providerResolver(dns), 'domain-1', 3, 'delete'))
      .resolves.toMatchObject({ queued: true, operationId: expect.stringMatching(/^domain-removal-/) })
    expect(dns.listRecords).not.toHaveBeenCalled()
  })
})
