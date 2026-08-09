import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { loadDashboardSnapshot, loadDomainsPage, loadOrdersPage, loadPlatformBootstrap } from './platform-data.js'

function dashboardDb() {
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('error_domain_count')) return [[{
        review_order_count: 2,
        active_subscription_count: 4,
        active_domain_count: 3,
        expiring_subscription_count: 5,
        expired_subscription_count: 1,
        confirmed_revenue: '188.50',
        error_domain_count: 12,
        latest_sync_at: new Date('2026-08-03T10:20:00Z'),
      }], []]
      if (sql.includes("WHERE status='error'")) return [[{ name: 'a.example' }, { name: 'b.example' }], []]
      if (sql.includes('FROM plans')) return [[{ kind: 'subdomain', name: '二级域名解析', description: '测试', monthly_price: '6', yearly_price: '60', record_limit: 10 }], []]
      if (sql.includes('FROM activities')) return [[{ id: 1, type: 'sync', title: '同步完成', detail: '测试', created_at: new Date('2026-08-03T10:00:00Z') }], []]
      throw new Error(`unexpected query: ${sql}`)
    }),
  } as unknown as Pool
}

describe('platform data loading', () => {
  it('keeps the full domain-error count while returning only an error sample', async () => {
    const snapshot = await loadDashboardSnapshot(dashboardDb())

    expect(snapshot).toEqual({
      lastSyncAt: '2026-08-03 10:20',
      dashboard: {
        reviewOrderCount: 2,
        activeSubscriptionCount: 4,
        activeDomainCount: 3,
        expiringSubscriptionCount: 5,
        expiredSubscriptionCount: 1,
        confirmedRevenue: 188.5,
        errorDomainCount: 12,
        errorDomains: ['a.example', 'b.example'],
      },
    })
  })

  it('does not prefetch paginated lists or DNS records for the admin bootstrap', async () => {
    const db = dashboardDb()
    const state = await loadPlatformBootstrap(db)
    const statements = (db.query as ReturnType<typeof vi.fn>).mock.calls.map(([sql]) => String(sql))

    expect(state).toMatchObject({ customers: [], domains: [], orders: [], subscriptions: [], records: [] })
    expect(statements.some(sql => sql.includes('FROM dns_records'))).toBe(false)
    expect(statements.some(sql => sql.includes('FROM customers'))).toBe(false)
    expect(statements.some(sql => sql.includes('FROM orders o'))).toBe(false)
  })

  it('applies the same order status filter to page rows and totals', async () => {
    const query = vi.fn(async (sql: string) => sql.startsWith('SELECT COUNT(*)') ? [[{ total: 2 }], []] : [[], []])
    const result = await loadOrdersPage({ query } as unknown as Pool, { page: 2, pageSize: 25, query: 'Acme', status: 'review' })

    expect(result).toMatchObject({ page: 2, total: 2 })
    expect(query.mock.calls[0][1]).toEqual(['Acme%', 'Acme%', 'Acme%', 'Acme%', 'Acme%', 'Acme%', 'Acme%', 'review', 25, 25])
    expect(query.mock.calls[1][1]).toEqual(['Acme%', 'Acme%', 'Acme%', 'Acme%', 'Acme%', 'Acme%', 'Acme%', 'review'])
    expect(query.mock.calls.every(([sql]) => String(sql).includes('o.status=?'))).toBe(true)
    expect(query.mock.calls.every(([sql]) => !String(sql).includes('CONCAT('))).toBe(true)
  })

  it('applies domain status filters before pagination and counting', async () => {
    const query = vi.fn(async (sql: string) => sql.startsWith('SELECT COUNT(*)') ? [[{ total: 26 }], []] : [[], []])
    const result = await loadDomainsPage({ query } as unknown as Pool, { page: 2, pageSize: 25, query: 'example', status: 'assigned' })

    expect(result).toMatchObject({ page: 2, total: 26 })
    expect(query.mock.calls[0][1]).toEqual(['example%', 'assigned', 25, 25])
    expect(query.mock.calls[1][1]).toEqual(['example%', 'assigned'])
    expect(query.mock.calls.every(([sql]) => String(sql).includes('d.status=?'))).toBe(true)
  })

  it('exposes an active domain-removal outbox state on the domain page', async () => {
    const query = vi.fn(async (sql: string) => sql.startsWith('SELECT COUNT(*)') ? [[{ total: 1 }], []] : [[{ public_id: 'domain-1', remote_id: 'zone-1', name: 'example.com', status: 'error', record_count: 2, synced_at: null, source_public_id: 'source-1', source_name: 'Primary', source_provider: 'aliyun', source_status: 'connected', removal_status: 'pending', removal_last_error: 'provider unavailable', order_count: 0, subscription_count: 0 }], []])

    const result = await loadDomainsPage({ query } as unknown as Pool, { page: 1, pageSize: 25, query: '' })

    expect(result.items[0]).toMatchObject({ id: 'domain-1', removalStatus: 'pending', removalLastError: 'provider unavailable' })
    expect(query.mock.calls[0][0]).toContain('LEFT JOIN domain_removal_jobs')
  })
})
