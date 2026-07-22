import { describe, expect, it } from 'vitest'
import { createDemoState } from '../../data/seed'
import { dnsEligibilityReason, dnsEligibleDomains } from './dnsEligibility'

describe('administrator DNS eligibility', () => {
  it('includes every status from a connected Aliyun source', () => {
    const base = createDemoState().domains[0]
    const domains = ['available', 'assigned', 'syncing', 'error'].map(status => ({ ...base, id: status, status: status as typeof base.status, sourceProvider: 'aliyun' as const, sourceStatus: 'connected' as const }))

    expect(dnsEligibleDomains(domains).map(domain => domain.id)).toEqual(['available', 'assigned', 'syncing', 'error'])
  })

  it('rejects manual, disabled, and abnormal sources while preserving an allowed-ID subset', () => {
    const base = createDemoState().domains[0]
    const domains = [
      { ...base, id: 'eligible', sourceProvider: 'aliyun' as const, sourceStatus: 'connected' as const },
      { ...base, id: 'manual', sourceProvider: 'manual' as const, sourceStatus: 'connected' as const },
      { ...base, id: 'disabled', sourceProvider: 'aliyun' as const, sourceStatus: 'disabled' as const },
      { ...base, id: 'error', sourceProvider: 'aliyun' as const, sourceStatus: 'error' as const },
    ]

    expect(dnsEligibleDomains(domains, ['eligible', 'manual']).map(domain => domain.id)).toEqual(['eligible'])
    expect(dnsEligibilityReason(domains[1])).toContain('阿里云')
    expect(dnsEligibilityReason(domains[2])).toContain('停用')
    expect(dnsEligibilityReason(domains[3])).toContain('异常')
  })
})
