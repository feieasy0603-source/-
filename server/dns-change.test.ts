import { describe, expect, it, vi } from 'vitest'
import type { DnsProvider, RecordPayload, RemoteRecord, RemoteZone } from './provider.js'
import { compensateCreate, compensateDelete, compensateUpdate, DnsCommitUncertainError } from './dns-change.js'
import { dnsCreateLockId } from './dns-transaction.js'

const zone: RemoteZone = { remoteId: 'zone-1', name: 'example.com' }
const input: RecordPayload = { type: 'A', host: 'www', value: '192.0.2.10', ttl: 600 }
const previous: RecordPayload = { type: 'A', host: 'www', value: '192.0.2.9', ttl: 600 }

function provider(overrides: Partial<DnsProvider> = {}): DnsProvider {
  return {
    listZones: vi.fn(),
    listRecords: vi.fn(),
    createRecord: vi.fn(async (_zone, record) => ({ remoteId: 'remote-new', ...record })),
    updateRecord: vi.fn(async (_zone, remoteId, record) => ({ remoteId, ...record })),
    deleteRecord: vi.fn(async () => undefined),
    ...overrides,
  }
}

describe('DNS change compensation', () => {
  it('uses one canonical create lock for equivalent owner names', () => {
    expect(dnsCreateLockId(7, 'txt', 'WWW.Example.')).toBe(dnsCreateLockId(7, 'TXT', 'www.example'))
  })

  it('deletes a newly created remote record when the local insert fails', async () => {
    const dns = provider()
    const localError = new Error('insert failed')
    const markError = vi.fn(async () => undefined)

    await expect(compensateCreate({ provider: dns, zone, input, persist: async () => { throw localError }, markError })).rejects.toBe(localError)

    expect(dns.deleteRecord).toHaveBeenCalledWith(zone, 'remote-new')
    expect(markError).not.toHaveBeenCalled()
  })

  it('restores the previous remote value when the local update fails', async () => {
    const dns = provider()
    const localError = new Error('update failed')

    await expect(compensateUpdate({ provider: dns, zone, remoteId: 'remote-1', input, previous, persist: async () => { throw localError }, markError: vi.fn() })).rejects.toBe(localError)

    expect(dns.updateRecord).toHaveBeenNthCalledWith(1, zone, 'remote-1', input)
    expect(dns.updateRecord).toHaveBeenNthCalledWith(2, zone, 'remote-1', previous)
  })

  it('recreates a deleted remote record and stores its replacement id when the local delete fails', async () => {
    const dns = provider({ createRecord: vi.fn(async (_zone, record): Promise<RemoteRecord> => ({ remoteId: 'remote-replacement', ...record })) })
    const restoreRemoteId = vi.fn(async () => undefined)
    const localError = new Error('delete failed')

    await expect(compensateDelete({ provider: dns, zone, remoteId: 'remote-1', previous, remove: async () => { throw localError }, restoreRemoteId, markError: vi.fn() })).rejects.toBe(localError)

    expect(dns.createRecord).toHaveBeenCalledWith(zone, previous)
    expect(restoreRemoteId).toHaveBeenCalledWith('remote-replacement')
  })

  it('marks the domain erroneous when remote compensation also fails', async () => {
    const localError = new Error('insert failed')
    const compensationError = new Error('provider rollback failed')
    const dns = provider({ deleteRecord: vi.fn(async () => { throw compensationError }) })
    const markError = vi.fn(async () => undefined)
    const logger = vi.fn()

    await expect(compensateCreate({ provider: dns, zone, input, persist: async () => { throw localError }, markError, logger })).rejects.toBe(localError)

    expect(markError).toHaveBeenCalledOnce()
    expect(logger).toHaveBeenCalledWith(expect.any(AggregateError))
  })

  it('marks an uncertain commit without compensating the remote change', async () => {
    const dns = provider()
    const commitError = new DnsCommitUncertainError(new Error('connection lost during commit'))
    const markError = vi.fn(async () => undefined)

    await expect(compensateCreate({ provider: dns, zone, input, persist: async () => { throw commitError }, markError })).rejects.toBe(commitError)

    expect(dns.deleteRecord).not.toHaveBeenCalled()
    expect(markError).toHaveBeenCalledOnce()
  })
})
