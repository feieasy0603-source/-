import { describe, expect, it } from 'vitest'
import { dnsDifferenceKey } from './dns-differences.js'

const local = { id: 'record-1', remoteId: 'remote-1', type: 'A', host: 'WWW', value: '1.1.1.1', ttl: 600, enabled: true }
const remote = { remoteId: 'remote-1', type: 'A', host: 'www', value: '2.2.2.2', ttl: 600 }

describe('DNS difference identity', () => {
  it('is stable for semantically normalized content', () => {
    expect(dnsDifferenceKey('changed', local, remote)).toBe(dnsDifferenceKey('changed', { ...local, host: 'www.' }, { ...remote, host: 'WWW.' }))
  })

  it('changes when either side changes so stale ignores expire', () => {
    const key = dnsDifferenceKey('changed', local, remote)
    expect(dnsDifferenceKey('changed', { ...local, ttl: 120 }, remote)).not.toBe(key)
    expect(dnsDifferenceKey('changed', local, { ...remote, value: '3.3.3.3' })).not.toBe(key)
    expect(dnsDifferenceKey('changed', { ...local, enabled: false }, remote)).not.toBe(key)
  })
})
