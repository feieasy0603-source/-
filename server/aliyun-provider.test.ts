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

  it('maps transport failures to a provider error', async () => {
    const fetcher = vi.fn(async () => { throw new TypeError('fetch failed') })

    await expect(new AliyunDnsProvider('key-id', 'key-secret', fetcher).listZones()).rejects.toMatchObject({ code: 'PROVIDER_ERROR', status: 502 })
  })

  it('maps invalid provider JSON to a provider error', async () => {
    const fetcher = vi.fn(async () => new Response('<html>bad gateway</html>', { status: 502 }))

    await expect(new AliyunDnsProvider('key-id', 'key-secret', fetcher).listZones()).rejects.toMatchObject({ code: 'PROVIDER_ERROR', status: 502 })
  })

  it.each([null, {}, [], 'ok'])('rejects a malformed successful zone response: %j', async payload => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }))

    await expect(new AliyunDnsProvider('key-id', 'key-secret', fetcher).listZones()).rejects.toMatchObject({ code: 'PROVIDER_ERROR', status: 502 })
  })

  it('rejects a create response without a record id', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 200 }))

    await expect(new AliyunDnsProvider('key-id', 'key-secret', fetcher).createRecord({ remoteId: 'zone-1', name: 'example.cn' }, { type: 'A', host: '@', value: '192.0.2.1', ttl: 600 })).rejects.toMatchObject({ code: 'PROVIDER_ERROR', status: 502 })
  })

  it('rejects update and delete responses without a record id', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 200 }))
    const provider = new AliyunDnsProvider('key-id', 'key-secret', fetcher)
    const zone = { remoteId: 'zone-1', name: 'example.cn' }

    await expect(provider.updateRecord(zone, 'rr-1', { type: 'A', host: '@', value: '192.0.2.1', ttl: 600 })).rejects.toMatchObject({ code: 'PROVIDER_ERROR', status: 502 })
    await expect(provider.deleteRecord(zone, 'rr-1')).rejects.toMatchObject({ code: 'PROVIDER_ERROR', status: 502 })
  })
})
