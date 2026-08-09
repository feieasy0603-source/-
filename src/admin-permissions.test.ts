import { describe, expect, it } from 'vitest'
import { adminCapabilities, adminPageVisible } from './admin-permissions'

describe('administrator capabilities', () => {
  it('keeps readonly administrators read-only', () => {
    expect(Object.values(adminCapabilities('readonly')).some(Boolean)).toBe(false)
    expect(adminPageVisible('readonly', 'orders')).toBe(true)
    expect(adminPageVisible('readonly', 'operations')).toBe(false)
  })

  it('aligns specialist roles with server permissions', () => {
    expect(adminCapabilities('finance')).toMatchObject({ manageOrders: true, viewPaymentSensitive: true, manageDns: false })
    expect(adminCapabilities('support')).toMatchObject({ manageCustomers: true, manageGrants: true, viewPaymentSensitive: false })
    expect(adminCapabilities('dns_operator')).toMatchObject({ manageDns: true, manageDomains: true, manageOrders: false })
  })
})
