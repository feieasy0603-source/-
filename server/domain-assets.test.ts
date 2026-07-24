import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { removeDomainAsset } from './routes/domain-assets.js'

const clearRelationships = {
  order_count: 0, subscription_count: 0, namespace_count: 0,
  grant_count: 0, request_count: 0,
}

function fixture(overrides: {
  source?: Array<{ source_id: number }>
  domain?: Partial<{ id: number; source_id: number; provider: string; source_status: string; name: string; customer_id: number | null; subscription_id: number | null; record_count: number; removed_at: Date | null }>
  relationships?: Partial<typeof clearRelationships>
  affectedRows?: number
} = {}) {
  const sql: string[] = []
  const calls: Array<{ statement: string; values: unknown[] }> = []
  const domain = { id: 11, source_id: 7, provider: 'aliyun', source_status: 'connected', name: 'remove.example', customer_id: null, subscription_id: null, record_count: 3, removed_at: null, ...overrides.domain }
  const query = vi.fn(async (statement: string, values: unknown[] = []) => {
    calls.push({ statement, values })
    sql.push(statement)
    if (statement.includes('GET_LOCK')) return [[{ acquired: 1 }], []]
    if (statement.includes('RELEASE_LOCK')) return [[{ released: 1 }], []]
    if (statement.includes('FOR UPDATE')) return [[domain], []]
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
    query: vi.fn(async () => [overrides.source ?? [{ source_id: 7 }], []]),
    getConnection: vi.fn(async () => connection),
  } as unknown as Pool
  return { db, connection, sql, calls }
}

describe('domain asset removal', () => {
  it('soft-removes only the local domain under its source lock', async () => {
    const { db, calls, connection, sql } = fixture()

    await removeDomainAsset(db, 'domain/remove-me', 3)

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

    await expect(removeDomainAsset(db, 'domain-1', 3)).resolves.toBeUndefined()
    expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(true)
    expect(sql.some(statement => statement.startsWith('DELETE FROM domains'))).toBe(false)
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it('soft-removes an active manual domain without provider access', async () => {
    const { db, sql } = fixture({ domain: { provider: 'manual', source_status: 'connected' } })

    await removeDomainAsset(db, 'manual-active', 3)

    expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(true)
  })

  it('treats an already removed domain as an idempotent success', async () => {
    const { db, connection, sql } = fixture({ domain: { removed_at: new Date() } })

    await removeDomainAsset(db, 'already-removed', 3)

    expect(sql.some(statement => statement.includes('INSERT INTO audit_logs'))).toBe(false)
    expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(false)
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it('rejects missing domains, source changes, and concurrent updates', async () => {
    await expect(removeDomainAsset(fixture({ source: [] }).db, 'missing', 3)).rejects.toMatchObject({ code: 'DOMAIN_NOT_FOUND' })
    await expect(removeDomainAsset(fixture({ domain: { source_id: 8 } }).db, 'changed', 3)).rejects.toMatchObject({ code: 'DOMAIN_SOURCE_CHANGED' })
    await expect(removeDomainAsset(fixture({ affectedRows: 0 }).db, 'changed', 3)).rejects.toMatchObject({ code: 'DOMAIN_CHANGED' })
  })
})
