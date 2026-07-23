import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { runMaintenanceJobs } from './jobs.js'
import { releaseExpiredReservations } from './order-integrity.js'

describe('expired order reservations', () => {
  it('releases an expired review reservation', async () => {
    const queries: string[] = []
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
      query: vi.fn(async (sql: string) => {
        queries.push(sql)
        if (sql.startsWith('SELECT id, public_id')) return [[{ id: 8, public_id: 'order-8', customer_id: 3, domain_id: 7, namespace_id: 11, plan_kind: 'subdomain', source: 'admin', renewal_of: null, status: 'review', payment_status: 'pending' }], []]
        return [{ affectedRows: 1 }, []]
      }),
    }
    const db = { getConnection: vi.fn(async () => connection) } as unknown as Pool

    expect(await releaseExpiredReservations(db)).toBe(1)
    expect(queries[0]).toContain("status IN ('pending','review')")
    expect(queries.some(sql => sql.startsWith('UPDATE domain_namespaces SET status=\'released\''))).toBe(true)
    expect(queries.some(sql => sql.startsWith('UPDATE orders SET status=\'cancelled\''))).toBe(true)
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it('does not select paid active orders for release', async () => {
    const queries: string[] = []
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
      query: vi.fn(async (sql: string) => { queries.push(sql); return [[], []] }),
    }
    const db = { getConnection: vi.fn(async () => connection) } as unknown as Pool

    expect(await releaseExpiredReservations(db)).toBe(0)
    expect(queries[0]).toContain("status IN ('pending','review')")
    expect(queries.some(sql => sql.startsWith('UPDATE orders'))).toBe(false)
  })
})

describe('maintenance subscription policy', () => {
  it('uses a 30 day expiring window', async () => {
    const queries: string[] = []
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
      query: vi.fn(async () => [[], []]),
    }
    const db = {
      getConnection: vi.fn(async () => connection),
      query: vi.fn(async (sql: string) => { queries.push(sql); return [[], []] }),
    } as unknown as Pool

    await runMaintenanceJobs(db)

    const subscriptionUpdate = queries.find(sql => sql.startsWith('UPDATE subscriptions SET status='))
    expect(subscriptionUpdate).toContain('INTERVAL 30 DAY')
    expect(subscriptionUpdate).not.toContain('INTERVAL 7 DAY')
  })
})
