import { describe, expect, it, vi } from 'vitest'
import { AliyunDnsProvider } from './aliyun-provider.js'

describe('Aliyun DNS provider', () => {
  it('paginates DescribeDomains responses without exposing credentials', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ DomainId: `ali-${index + 1}`, DomainName: `example-${index + 1}.cn` }))
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ Domains: { Domain: firstPage } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ Domains: { Domain: [{ DomainId: 'ali-101', DomainName: 'example-101.cn' }] } }), { status: 200 }))
    const provider = new AliyunDnsProvider('key-id', 'key-secret', fetcher)
    const zones = await provider.listZones()

    expect(zones).toHaveLength(101)
    expect(zones.at(-1)).toEqual({ remoteId: 'ali-101', name: 'example-101.cn' })
    expect(fetcher).toHaveBeenCalledTimes(2)
    const [, request] = fetcher.mock.calls[0]
    expect(String(request.body)).toContain('Signature=')
    expect(String(request.body)).not.toContain('key-secret')
    expect(new URLSearchParams(String(fetcher.mock.calls[1][1].body)).get('PageNumber')).toBe('2')
  })

  it('paginates DescribeDomainRecords responses', async () => {
    const firstPage = Array.from({ length: 500 }, (_, index) => ({ RecordId: `rr-${index + 1}`, RR: `host-${index + 1}`, Type: 'A', Value: '192.0.2.1', TTL: 600 }))
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ DomainRecords: { Record: firstPage } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ DomainRecords: { Record: [{ RecordId: 'rr-501', RR: 'last', Type: 'A', Value: '192.0.2.2', TTL: 600 }] } }), { status: 200 }))
    const provider = new AliyunDnsProvider('key-id', 'key-secret', fetcher)
    const records = await provider.listRecords({ remoteId: 'zone-1', name: 'example.cn' })

    expect(records).toHaveLength(501)
    expect(records.at(-1)?.remoteId).toBe('rr-501')
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(new URLSearchParams(String(fetcher.mock.calls[1][1].body)).get('PageNumber')).toBe('2')
  })

  it('rejects provider calls when credentials are missing', async () => {
    await expect(new AliyunDnsProvider('', '').listZones()).rejects.toMatchObject({ code: 'PROVIDER_NOT_CONFIGURED', status: 503 })
  })
})
