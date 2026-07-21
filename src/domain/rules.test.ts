import { describe, expect, it } from 'vitest'
import { nextExpiry, parseDomainList, priceFor, serviceNameFor, validateDnsRecord } from './rules'

describe('commercial DNS rules', () => {
  it('prices both plans for month and year', () => {
    expect(priceFor('subdomain', 'monthly')).toBe(6)
    expect(priceFor('subdomain', 'yearly')).toBe(60)
    expect(priceFor('root', 'monthly')).toBe(29)
    expect(priceFor('root', 'yearly')).toBe(299)
  })

  it('advances monthly and yearly expiries', () => {
    expect(nextExpiry('2026-07-20', 'monthly')).toBe('2026-08-20')
    expect(nextExpiry('2026-07-20', 'yearly')).toBe('2027-07-20')
  })

  it.each([
    ['A', '1.1.1.1'],
    ['AAAA', '2001:db8::1'],
    ['CNAME', 'target.example.com'],
    ['MX', 'mail.example.com'],
    ['TXT', 'v=spf1 include:_spf.example.com ~all'],
    ['NS', 'ns1.example.com'],
    ['CAA', '0 issue letsencrypt.org'],
  ])('accepts a valid %s record', (type, value) => {
    expect(validateDnsRecord({ type, host: '@', value, ttl: 600, priority: type === 'MX' ? 10 : undefined })).toEqual({})
  })

  it.each(['*', '*.www', '_acme-challenge', '_sip._tcp', '测试'])('accepts the legal DNS owner name %s', host => {
    expect(validateDnsRecord({ type: 'TXT', host, value: 'verification', ttl: 600 })).toEqual({})
  })

  it.each(['www.*', 'foo*', '_*', 'bad..host'])('rejects the invalid DNS owner name %s', host => {
    expect(validateDnsRecord({ type: 'TXT', host, value: 'verification', ttl: 600 })).toMatchObject({ host: expect.any(String) })
  })

  it('returns field errors for invalid records', () => {
    expect(validateDnsRecord({ type: 'A', host: '', value: '999.1.1.1', ttl: 1 })).toEqual({
      host: '请输入主机记录',
      value: '请输入有效的 IPv4 地址',
      ttl: '请选择有效的 TTL',
    })
  })

  it('builds distinct root and subdomain service names', () => {
    expect(serviceNameFor('root', '', 'example.cn')).toBe('example.cn')
    expect(serviceNameFor('subdomain', 'docs', 'example.cn')).toBe('docs.example.cn')
  })

  it('parses a deduplicated manual domain list and reports invalid values', () => {
    expect(parseDomainList('Example.cn\napi.example.com, example.cn\ninvalid')).toEqual({
      domains: ['example.cn', 'api.example.com'],
      invalid: ['invalid'],
    })
  })
})
