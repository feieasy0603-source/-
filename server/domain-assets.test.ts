import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { removeDomainAsset } from './routes/domain-assets.js'

const clearDependencies = {
  has_orders: 0, has_subscriptions: 0, has_namespaces: 0,
  has_grants: 0, has_requests: 0, has_records: 0,
}

function fixture(overrides: {
  source?: Array<{ source_id: number; provider: string; source_status: string }>
  domain?: Partial<{ id: number; source_id: number; provider: string; source_status: string; name: string; customer_id: number | null; subscription_id: number | null }>
  dependencies?: Partial<typeof clearDependencies>
  affectedRows?: number
} = {}) {
  const sql: string[] = []
  const domain = { id: 11, source_id: 7, provider: 'aliyun', source_status: 'connected', name: 'remove.example', customer_id: null, subscription_id: null, ...overrides.domain }
  const connection = {
    beginTransaction: vi.fn(async () => undefined), commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined),
    release: vi.fn(), destroy: vi.fn(),
    query: vi.fn(async (statement: string) => {
      sql.push(statement)
      if (statement.includes('GET_LOCK')) return [[{ acquired: 1 }], []]
      if (statement.includes('RELEASE_LOCK')) return [[{ released: 1 }], []]
      if (statement.includes('FOR UPDATE')) return [[domain], []]
      if (statement.includes('has_orders')) return [[{ ...clearDependencies, ...overrides.dependencies }], []]
      if (statement.startsWith('DELETE FROM domains')) return [{ affectedRows: overrides.affectedRows ?? 1 }, []]
      return [[], []]
    }),
  }
  const db = {
    query: vi.fn(async () => [overrides.source ?? [{ source_id: 7, provider: 'aliyun', source_status: 'connected' }], []]),
    getConnection: vi.fn(async () => connection),
  } as unknown as Pool
  return { db, connection, sql }
}

describe('domain asset removal', () => {
  it('deletes only the local domain under its source lock', async () => {
    const { db, connection, sql } = fixture()

    await removeDomainAsset(db, 'domain/remove-me', 3)

    const lockIndex = sql.findIndex(statement => statement.includes('GET_LOCK'))
    const lockedDomainIndex = sql.findIndex(statement => statement.includes('FOR UPDATE'))
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    expect(lockIndex).toBeLessThan(lockedDomainIndex)
    expect(sql.find(statement => statement.includes('FROM domains d'))).toContain('FOR UPDATE')
    expect(sql.some(statement => statement.startsWith('DELETE FROM domains'))).toBe(true)
    expect(sql.some(statement => statement.includes('INSERT INTO audit_logs'))).toBe(true)
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it('deletes an unreferenced disabled legacy manual domain under its source lock', async () => {
    const { db, connection, sql } = fixture({
      source: [{ source_id: 7, provider: 'manual', source_status: 'disabled' }],
      domain: { provider: 'manual', source_status: 'disabled' },
    })

    await expect(removeDomainAsset(db, 'legacy-unused', 3)).resolves.toBeUndefined()
    expect(sql.some(statement => statement.startsWith('DELETE FROM domains'))).toBe(true)
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it('rejects an active manual source before starting a source operation', async () => {
    await expect(removeDomainAsset(fixture({
      source: [{ source_id: 7, provider: 'manual', source_status: 'connected' }],
    }).db, 'manual-active', 3)).rejects.toMatchObject({ code: 'DOMAIN_NOT_REMOVABLE' })
  })

  it.each([
    ['has_orders', '订单'], ['has_subscriptions', '订阅'],
    ['has_namespaces', '二级域名'], ['has_grants', '主域名授权'],
    ['has_requests', 'DNS 申请'], ['has_records', '解析记录'],
  ] as const)('rejects a domain with %s', async (field, label) => {
    const { db, connection } = fixture({ dependencies: { [field]: 1 } })

    await expect(removeDomainAsset(db, 'domain-1', 3)).rejects.toMatchObject({
      status: 409, code: 'DOMAIN_IN_USE', message: expect.stringContaining(label),
    })
    expect(connection.rollback).toHaveBeenCalledOnce()
  })

  it('rejects direct ownership and source changes', async () => {
    await expect(removeDomainAsset(fixture({ domain: { customer_id: 2 } }).db, 'domain-1', 3)).rejects.toMatchObject({ code: 'DOMAIN_IN_USE' })
    await expect(removeDomainAsset(fixture({ domain: { subscription_id: 4 } }).db, 'domain-1', 3)).rejects.toMatchObject({ code: 'DOMAIN_IN_USE' })
    await expect(removeDomainAsset(fixture({ source: [] }).db, 'missing', 3)).rejects.toMatchObject({ code: 'DOMAIN_NOT_FOUND' })
    await expect(removeDomainAsset(fixture({ source: [{ source_id: 7, provider: 'manual', source_status: 'connected' }] }).db, 'manual', 3)).rejects.toMatchObject({ code: 'DOMAIN_NOT_REMOVABLE' })
    await expect(removeDomainAsset(fixture({ domain: { source_id: 8 } }).db, 'changed', 3)).rejects.toMatchObject({ code: 'DOMAIN_SOURCE_CHANGED' })
    await expect(removeDomainAsset(fixture({ affectedRows: 0 }).db, 'changed', 3)).rejects.toMatchObject({ code: 'DOMAIN_CHANGED' })
  })
})
