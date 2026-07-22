import { describe, expect, it } from 'vitest'
import {
  CHECKOUT_HOLD_MINUTES,
  REVIEW_HOLD_MINUTES,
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
})
