import { describe, expect, it, vi } from 'vitest'
import { AliyunDnsProvider } from './aliyun-provider.js'

describe('Aliyun DNS provider', () => {
  it('maps DescribeDomains responses without exposing credentials', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ Domains: { Domain: [{ DomainId: 'ali-1', DomainName: 'example.cn' }] } }), { status: 200 }))
    const provider = new AliyunDnsProvider('key-id', 'key-secret', fetcher)
    await expect(provider.listZones()).resolves.toEqual([{ remoteId: 'ali-1', name: 'example.cn' }])
    const [, request] = fetcher.mock.calls[0]
    expect(String(request.body)).toContain('Signature=')
    expect(String(request.body)).not.toContain('key-secret')
  })

  it('rejects provider calls when credentials are missing', async () => {
    await expect(new AliyunDnsProvider('', '').listZones()).rejects.toMatchObject({ code: 'PROVIDER_NOT_CONFIGURED', status: 503 })
  })
})
