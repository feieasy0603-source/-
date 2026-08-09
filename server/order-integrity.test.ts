import { describe, expect, it, vi } from 'vitest'
import type { PoolConnection } from 'mysql2/promise'
import {
  CHECKOUT_HOLD_MINUTES,
  REVIEW_HOLD_MINUTES,
  createCustomerSubdomainOrder,
  isReservationOrder,
  paymentMethods,
  reviewReservationSql,
} from './order-integrity.js'

describe('order integrity policy', () => {
  it('uses a 30 minute checkout hold and a 24 hour review hold', () => {
    expect(CHECKOUT_HOLD_MINUTES).toBe(30)
    expect(REVIEW_HOLD_MINUTES).toBe(24 * 60)
    expect(reviewReservationSql()).toBe('DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1440 MINUTE)')
  })

  it('does not reserve new inventory for renewals', () => {
    expect(isReservationOrder({ source: 'customer', plan: 'subdomain', renewalOf: null })).toBe(true)
    expect(isReservationOrder({ source: 'admin', plan: 'root', renewalOf: null })).toBe(true)
    expect(isReservationOrder({ source: 'renewal', plan: 'root', renewalOf: 11 })).toBe(false)
  })

  it('only exposes Alipay when configured', () => {
    expect(paymentMethods(false)).toEqual(['offline'])
    expect(paymentMethods(true)).toEqual(['alipay', 'offline'])
  })

  it('does not allow a customer to order a domain hidden from the portal', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM domains d')) return [[{ id: 1, name: 'hidden.example', status: 'available', customer_id: null, subscription_id: null, portal_visible: 0, provider: 'aliyun', source_status: 'connected' }], []]
      throw new Error(`unexpected query: ${sql}`)
    })
    const connection = { query } as unknown as PoolConnection

    await expect(createCustomerSubdomainOrder(connection, { customerId: 9, domainPublicId: 'domain-hidden', prefix: 'www', cycle: 'monthly', paymentMethod: 'offline' })).rejects.toMatchObject({ status: 404, code: 'DOMAIN_NOT_FOUND' })
    expect(query).toHaveBeenCalledTimes(1)
  })
})
