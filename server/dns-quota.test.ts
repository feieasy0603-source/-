import { describe, expect, it, vi } from 'vitest'
import type { PoolConnection } from 'mysql2/promise'
import { assertDnsHostDepth, assertDnsRecordCapacity, dnsQuotaLockId, lockDomainRecordCount, syncDomainRecordCount } from './dns-quota.js'

describe('DNS quota and record count helpers', () => {
  it('rejects a namespace at its configured record limit', async () => {
    const query = vi.fn(async (sql: string) => sql.includes('JOIN plans') ? [[{ record_limit: 10, max_host_depth: 2 }], []] : [[{ current_count: 10 }], []])

    await expect(assertDnsRecordCapacity({ query } as unknown as PoolConnection, 'namespace', 7)).rejects.toMatchObject({ status: 409, code: 'RECORD_LIMIT_REACHED' })
    expect(query).toHaveBeenCalledWith('SELECT COUNT(*) AS current_count FROM dns_records WHERE namespace_id=?', [7])
    expect(dnsQuotaLockId('namespace', 7)).toBe('quota:namespace:7')
  })

  it('counts only root records for a root grant and permits remaining capacity', async () => {
    const query = vi.fn(async (sql: string) => sql.includes('JOIN plans') ? [[{ record_limit: 100, max_host_depth: null }], []] : [[{ current_count: 99 }], []])

    await expect(assertDnsRecordCapacity({ query } as unknown as PoolConnection, 'root', 11)).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledWith('SELECT COUNT(*) AS current_count FROM dns_records WHERE domain_id=? AND namespace_id IS NULL', [11])
  })

  it('does not count records for an unlimited plan', async () => {
    const query = vi.fn(async () => [[{ record_limit: null, max_host_depth: null }], []])

    await expect(assertDnsRecordCapacity({ query } as unknown as PoolConnection, 'namespace', 8, 'a.b.c')).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('rejects hosts deeper than the selected plan allows', async () => {
    const query = vi.fn(async () => [[{ record_limit: null, max_host_depth: 1 }], []])

    await expect(assertDnsHostDepth({ query } as unknown as PoolConnection, 'root', 12, 'api.internal')).rejects.toMatchObject({ status: 409, code: 'HOST_DEPTH_REACHED' })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('checks an edited host without counting record capacity', async () => {
    const query = vi.fn(async () => [[{ record_limit: 1, max_host_depth: 2 }], []])

    await expect(assertDnsHostDepth({ query } as unknown as PoolConnection, 'namespace', 9, 'api.internal')).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('locks the domain row before synchronizing its cached count', async () => {
    const query = vi.fn(async () => [[], []])
    const connection = { query } as unknown as PoolConnection

    await lockDomainRecordCount(connection, 13)
    await syncDomainRecordCount(connection, 13)

    expect(query.mock.calls.map(call => call[0])).toEqual([
      'SELECT id FROM domains WHERE id=? LIMIT 1 FOR UPDATE',
      'UPDATE domains SET record_count=(SELECT COUNT(*) FROM dns_records WHERE domain_id=?) WHERE id=?',
    ])
  })
})
