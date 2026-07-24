import { describe, expect, it, vi } from 'vitest'
import { ApiError, createApiClient } from './client'

describe('frontend API client', () => {
  it('normalizes API errors and sends cookies', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: '请先登录' } }), { status: 401 }))
    const client = createApiClient(fetcher)
    await expect(client.getSession()).rejects.toBeInstanceOf(ApiError)
    expect(fetcher).toHaveBeenCalledWith('/api/me', expect.objectContaining({ credentials: 'include' }))
  })

  it('uses per-account Aliyun lifecycle and selectable-domain endpoints', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ accounts: [], account: {}, zones: [], imported: [], reconnected: [], restored: [], alreadyImported: [], conflicts: [] }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const client = createApiClient(fetcher)

    await client.listAliyunAccounts()
    await client.createAliyunAccount({ name: '生产账号', accessKeyId: 'id', accessKeySecret: 'secret' })
    await client.updateAliyunAccount('source/a', { name: '主账号' })
    await client.testAliyunAccount('source/a')
    await client.setAliyunAccountStatus('source/a', 'disabled')
    await client.deleteAliyunAccount('source/a')
    await client.listAliyunZones('source/a')
    await client.importAliyunDomains('source/a', ['zone-1'])
    await client.syncAliyunAccount('source/a')

    expect(fetcher).toHaveBeenCalledWith('/api/domain-sources/aliyun', expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: '生产账号', accessKeyId: 'id', accessKeySecret: 'secret' }) }))
    expect(fetcher).toHaveBeenCalledWith('/api/domain-sources/aliyun/source%2Fa/import', expect.objectContaining({ method: 'POST', body: JSON.stringify({ remoteIds: ['zone-1'] }) }))
    expect(fetcher).toHaveBeenCalledWith('/api/domain-sources/aliyun/source%2Fa/sync', expect.objectContaining({ method: 'POST' }))
    expect(fetcher).toHaveBeenCalledWith('/api/domain-sources/aliyun/source%2Fa', expect.objectContaining({ method: 'DELETE' }))
    expect('syncDomains' in client).toBe(false)
    expect('addManualDomains' in client).toBe(false)
  })

  it('removes a domain asset with an encoded DELETE request', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    const client = createApiClient(fetcher)

    await client.removeDomainAsset('domain/a')

    expect(fetcher).toHaveBeenCalledWith('/api/domains/domain%2Fa', expect.objectContaining({ method: 'DELETE' }))
  })

  it('uses payment capabilities and server-owned order endpoints', async () => {
    const fetcher = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ paymentMethods: ['offline'] }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const client = createApiClient(fetcher)

    await client.portalCapabilities()
    await client.cancelOrder('order/a')
    const adminInput = { customerId: 'customer-1', domainId: 'domain-1', plan: 'subdomain' as const, cycle: 'monthly' as const, prefix: 'shop', amount: 6, serviceName: 'forged.example', source: 'customer' }
    await client.createAdminOrder(adminInput)

    expect(fetcher).toHaveBeenCalledWith('/api/portal/capabilities', expect.objectContaining({ credentials: 'include' }))
    expect(fetcher).toHaveBeenCalledWith('/api/orders/order%2Fa/cancel', expect.objectContaining({ method: 'POST' }))
    expect(fetcher).toHaveBeenCalledWith('/api/orders', expect.objectContaining({ method: 'POST', body: JSON.stringify({ customerId: 'customer-1', domainId: 'domain-1', plan: 'subdomain', cycle: 'monthly', prefix: 'shop', amount: 6 }) }))
  })
})
