import { describe, expect, it } from 'vitest'
import { activateRootGrantAfterPayment, approveRootGrant, mapNamespaceHost, normalizeNamespace, releaseExpiredReservations, requestRootGrant, reserveNamespace, type NamespaceState, type RootGrantState } from './namespace-rules.js'

function expectCode(action: () => unknown, code: string) {
  try { action(); throw new Error('Expected action to throw') }
  catch (error) { expect(error).toMatchObject({ code }) }
}

describe('namespace rules', () => {
  it('normalizes IDN labels and rejects invalid prefixes', () => {
    expect(normalizeNamespace(' Shop ')).toBe('shop')
    expect(normalizeNamespace('商城')).toBe('xn--czru2d')
    expectCode(() => normalizeNamespace('-shop'), 'INVALID_NAMESPACE')
    expectCode(() => normalizeNamespace('www.shop'), 'INVALID_NAMESPACE')
  })

  it('reserves a prefix once and releases it after 30 minutes', () => {
    const state: NamespaceState = new Map()
    expect(reserveNamespace(state, 'domain-1', ' Shop ', 1, new Date('2026-07-21T10:00:00Z'))).toMatchObject({ status: 'reserved', prefix: 'shop' })
    expect(reserveNamespace(state, 'domain-1', 'shop', 2, new Date('2026-07-21T10:01:00Z'))).toMatchObject({ status: 'occupied' })

    expect(releaseExpiredReservations(state, new Date('2026-07-21T10:30:00Z'))).toEqual(['shop'])
    expect(reserveNamespace(state, 'domain-1', 'SHOP', 2, new Date('2026-07-21T10:30:01Z'))).toMatchObject({ status: 'reserved', customerId: 2 })
  })

  it('maps customer hosts to records inside the purchased namespace', () => {
    expect(mapNamespaceHost('shop', '@')).toBe('shop')
    expect(mapNamespaceHost('shop', 'www')).toBe('www.shop')
    expect(mapNamespaceHost('shop', 'api.v2')).toBe('api.v2.shop')
    expect(mapNamespaceHost('shop', 'www.shop')).toBe('www.shop')
    expect(mapNamespaceHost('shop', '*')).toBe('*.shop')
    expect(mapNamespaceHost('shop', '_acme-challenge')).toBe('_acme-challenge.shop')
    expect(mapNamespaceHost('shop', '_sip._tcp')).toBe('_sip._tcp.shop')
    expectCode(() => mapNamespaceHost('shop', 'other.example.com', 'example.com'), 'HOST_OUTSIDE_NAMESPACE')
    expectCode(() => mapNamespaceHost('shop', 'www.*'), 'INVALID_HOST')
  })
})

describe('root-domain grant rules', () => {
  it('keeps an approved main domain exclusive to one customer', () => {
    const state: RootGrantState = new Map()
    const first = requestRootGrant(state, 'domain-1', 1, '企业官网', 'customer@example.com')
    expect(approveRootGrant(state, first.id, 9).status).toBe('approved')
    expect(activateRootGrantAfterPayment(state, first.id).status).toBe('active')
    expectCode(() => requestRootGrant(state, 'domain-1', 2, '新项目', 'other@example.com'), 'ROOT_DOMAIN_OCCUPIED')
  })
})
