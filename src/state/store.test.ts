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

  it('keeps domain record counts in sync with compact DNS changes', () => {
    const state = createDemoState()
    const domain = state.domains[0]
    const record = { ...state.records.find(item => item.domainId === domain.id)!, id: 'record-compact-change', remoteId: 'remote-compact-change' }
    const saved = reduceState(state, { type: 'save-record', record, recordCount: 9 })
    const deleted = reduceState(saved, { type: 'delete-record', recordId: record.id, domainId: domain.id, recordCount: 8 })

    expect(saved.domains.find(item => item.id === domain.id)?.recordCount).toBe(9)
    expect(deleted.domains.find(item => item.id === domain.id)?.recordCount).toBe(8)
    expect(deleted.records.some(item => item.id === record.id)).toBe(false)
  })

  it('falls back to demo state when persisted JSON is corrupt', () => {
    const storage = { getItem: () => '{broken', setItem: () => undefined }
    expect(loadState(storage).domains.length).toBeGreaterThan(0)
  })

  it('falls back to demo state when persisted data predates dashboard metrics', () => {
    const { dashboard: _dashboard, ...legacyState } = createDemoState()
    const storage = { getItem: () => JSON.stringify(legacyState), setItem: () => undefined }

    expect(loadState(storage).dashboard).toEqual(createDemoState().dashboard)
  })
})
