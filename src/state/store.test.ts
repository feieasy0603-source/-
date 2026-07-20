import { describe, expect, it } from 'vitest'
import { createDemoState } from '../data/seed'
import { loadState, reduceState } from './store'

describe('platform state transitions', () => {
  it('moves proof-submitted orders to active service after payment confirmation', () => {
    const state = createDemoState()
    const next = reduceState(state, { type: 'confirm-payment', orderId: 'ord-review-1' })
    expect(next.orders.find(order => order.id === 'ord-review-1')?.status).toBe('active')
    expect(next.subscriptions.some(subscription => subscription.orderId === 'ord-review-1')).toBe(true)
    expect(next.domains.find(domain => domain.id === 'domain-3')?.status).toBe('assigned')
  })

  it('imports newly synced Aliyun zones without duplicating existing zones', () => {
    const state = createDemoState()
    const next = reduceState(state, { type: 'sync-domains', domains: [{ remoteId: 'ali-1', name: 'nimbus.cn' }, { remoteId: 'ali-9', name: 'newzone.cn' }] })
    expect(next.domains.filter(domain => domain.name === 'nimbus.cn')).toHaveLength(1)
    expect(next.domains.some(domain => domain.name === 'newzone.cn')).toBe(true)
  })

  it('submits a payment proof without activating service early', () => {
    const state = createDemoState()
    const next = reduceState(state, { type: 'submit-proof', orderId: 'ord-pending-1', proof: '银行转账尾号 8206' })
    expect(next.orders.find(order => order.id === 'ord-pending-1')).toMatchObject({ status: 'review', paymentProof: '银行转账尾号 8206' })
    expect(next.subscriptions.some(subscription => subscription.orderId === 'ord-pending-1')).toBe(false)
  })

  it('activates a subdomain service without reserving the whole parent zone', () => {
    const state = createDemoState()
    const withProof = reduceState(state, { type: 'submit-proof', orderId: 'ord-pending-1', proof: '银行转账尾号 8206' })
    const next = reduceState(withProof, { type: 'confirm-payment', orderId: 'ord-pending-1' })
    expect(next.subscriptions.find(item => item.orderId === 'ord-pending-1')?.serviceName).toBe('docs.tealops.cn')
    expect(next.domains.find(item => item.id === 'domain-5')?.status).toBe('available')
  })

  it('falls back to demo state when persisted JSON is corrupt', () => {
    const storage = { getItem: () => '{broken', setItem: () => undefined }
    expect(loadState(storage).domains.length).toBeGreaterThan(0)
  })
})
