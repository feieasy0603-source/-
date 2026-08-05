import { describe, expect, it, vi } from 'vitest'
import { ApiError, createApiClient } from './client'

describe('frontend API client', () => {
  it('normalizes API errors and sends cookies', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: '请先登录' } }), { status: 401 }))
    const client = createApiClient(fetcher)
    await expect(client.getSession()).rejects.toBeInstanceOf(ApiError)
    expect(fetcher).toHaveBeenCalledWith('/api/me', expect.objectContaining({ credentials: 'include' }))
  })

  it('uses the verification resend endpoint with CSRF protection', async () => {
    const fetcher = vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path === '/api/csrf' ? { token: 'csrf-test-token' } : { message: '验证码已重发' }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const client = createApiClient(fetcher)

    await expect(client.portalResendVerification('customer@example.com')).resolves.toEqual({ message: '验证码已重发' })
    expect(fetcher).toHaveBeenCalledWith('/api/portal/auth/resend-verification', expect.objectContaining({ method: 'POST', body: JSON.stringify({ email: 'customer@example.com' }), headers: expect.objectContaining({ 'x-csrf-token': 'csrf-test-token' }) }))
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

  it('returns a queued durable domain removal without treating 202 as an error', async () => {
    const fetcher = vi.fn().mockImplementation((path: string) => Promise.resolve(path === '/api/csrf'
      ? new Response(JSON.stringify({ token: 'csrf-token' }), { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response(JSON.stringify({ queued: true, operationId: 'domain-removal-1', message: 'queued' }), { status: 202, headers: { 'content-type': 'application/json' } })))
    const client = createApiClient(fetcher)

    await expect(client.removeDomainAsset('domain/a', 'delete')).resolves.toEqual({ queued: true, operationId: 'domain-removal-1', message: 'queued' })
    expect(fetcher).toHaveBeenCalledWith('/api/domains/domain%2Fa?dns=delete', expect.objectContaining({ method: 'DELETE' }))
  })

  it('uses compact DNS mutation responses for the administration workspace', async () => {
    const fetcher = vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path === '/api/csrf' ? { token: 'csrf-test-token' } : { record: { id: 'record-1', domainId: 'domain/a' }, deletedId: 'record-1', domainId: 'domain/a', recordCount: 3 }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const client = createApiClient(fetcher)

    const saved = await client.saveAdminDomainRecord({ id: 'record-1', domainId: 'domain/a', remoteId: 'remote-1', type: 'TXT', host: '@', value: 'verified', ttl: 600, enabled: true, updatedAt: '2026-08-03 12:00', source: 'platform' })
    const deleted = await client.deleteAdminDomainRecord('domain/a', 'record/1')

    expect(saved).toMatchObject({ record: { id: 'record-1', domainId: 'domain/a' }, recordCount: 3 })
    expect(deleted).toMatchObject({ deletedId: 'record-1', domainId: 'domain/a', recordCount: 3 })
    expect(fetcher).toHaveBeenCalledWith('/api/domains/domain%2Fa/records/record-1?compact=1', expect.objectContaining({ method: 'PATCH', headers: expect.objectContaining({ 'x-csrf-token': 'csrf-test-token', 'Idempotency-Key': expect.stringMatching(/^[0-9a-f-]{36}$/) }) }))
    expect(fetcher).toHaveBeenCalledWith('/api/domains/domain%2Fa/records/record%2F1?compact=1', expect.objectContaining({ method: 'DELETE' }))
    const mutationHeaders = fetcher.mock.calls.filter(([path]) => path !== '/api/csrf').map(([, options]) => (options as RequestInit).headers as Record<string, string>)
    expect(mutationHeaders[0]['Idempotency-Key']).not.toBe(mutationHeaders[1]['Idempotency-Key'])
  })

  it('uses payment capabilities and server-owned order endpoints', async () => {
    const fetcher = vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path === '/api/csrf' ? { token: 'csrf-test-token' } : { paymentMethods: ['offline'] }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const client = createApiClient(fetcher)

    await client.portalCapabilities()
    await client.cancelOrder('order/a')
    const adminInput = { customerId: 'customer-1', domainId: 'domain-1', plan: 'subdomain' as const, cycle: 'monthly' as const, prefix: 'shop', amount: 6, serviceName: 'forged.example', source: 'customer' }
    await client.createAdminOrder(adminInput)

    expect(fetcher).toHaveBeenCalledWith('/api/portal/capabilities', expect.objectContaining({ credentials: 'include' }))
    expect(fetcher).toHaveBeenCalledWith('/api/orders/order%2Fa/cancel?compact=1', expect.objectContaining({ method: 'POST' }))
    expect(fetcher).toHaveBeenCalledWith('/api/orders?compact=1', expect.objectContaining({ method: 'POST', body: JSON.stringify({ customerId: 'customer-1', domainId: 'domain-1', plan: 'subdomain', cycle: 'monthly', prefix: 'shop', amount: 6 }) }))
    expect(fetcher).toHaveBeenCalledWith('/api/orders?compact=1', expect.objectContaining({ headers: expect.objectContaining({ 'x-csrf-token': 'csrf-test-token' }) }))
  })

  it('uses the safe plan deletion endpoint', async () => {
    const fetcher = vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path === '/api/csrf' ? { token: 'csrf-test-token' } : { plans: [] }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const client = createApiClient(fetcher)

    await expect(client.deletePlan('plan/root')).resolves.toEqual({ plans: [] })
    expect(fetcher).toHaveBeenCalledWith('/api/plans/plan%2Froot', expect.objectContaining({ method: 'DELETE', headers: expect.objectContaining({ 'x-csrf-token': 'csrf-test-token' }) }))
  })

  it('routes automatic renewal settings for namespaces and root grants', async () => {
    const fetcher = vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path === '/api/csrf' ? { token: 'csrf-test-token' } : { autoRenew: true }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const client = createApiClient(fetcher)

    await client.portalSetRenewal('namespace', 'namespace/a', true)
    await client.portalSetRenewal('grant', 'grant/a', true)

    const expected = expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ enabled: true }), headers: expect.objectContaining({ 'x-csrf-token': 'csrf-test-token' }) })
    expect(fetcher).toHaveBeenCalledWith('/api/portal/domains/namespaces/namespace%2Fa/renewal', expected)
    expect(fetcher).toHaveBeenCalledWith('/api/portal/root-grants/grant%2Fa/renewal', expected)
  })

  it('updates site appearance through an authenticated request', async () => {
    const settings = { brandName: '测试 DNS', brandMark: '测', adminTitle: '测试管理端', portalTitle: '测试门户', faviconUrl: '/test.ico', themeMode: 'dark' as const }
    const fetcher = vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path === '/api/csrf' ? { token: 'csrf-test-token' } : settings), { status: 200, headers: { 'content-type': 'application/json' } })))
    const client = createApiClient(fetcher)

    await expect(client.updateSiteSettings(settings)).resolves.toEqual(settings)
    expect(fetcher).toHaveBeenCalledWith('/api/site-settings', expect.objectContaining({ method: 'PUT', body: JSON.stringify(settings), headers: expect.objectContaining({ 'x-csrf-token': 'csrf-test-token' }) }))
  })

  it('uses bounded searches and paginated portal collection endpoints', async () => {
    const page = { items: [], page: 2, pageSize: 25, total: 26, totalPages: 2 }
    const fetcher = vi.fn().mockImplementation((path: string) => Promise.resolve(new Response(JSON.stringify(path.includes('/records?') ? { namespace: {}, domain: {}, records: page } : page), { status: 200, headers: { 'content-type': 'application/json' } })))
    const client = createApiClient(fetcher)

    await client.adminOrderOptions('示例 / test', 'customers', 20)
    await client.adminOrders(2, 'Acme', 'review')
    await client.portalOrders(2)
    await client.portalGrants(2)
    await client.portalNamespaceRecords('namespace/a', 2)
    await client.portalGrantRecords('grant/a', 2)

    expect(fetcher).toHaveBeenCalledWith('/api/order-options?query=%E7%A4%BA%E4%BE%8B%20%2F%20test&kind=customers&limit=20', expect.any(Object))
    expect(fetcher).toHaveBeenCalledWith('/api/orders?page=2&pageSize=25&query=Acme&status=review', expect.any(Object))
    expect(fetcher).toHaveBeenCalledWith('/api/portal/domains/orders/mine?page=2&pageSize=25', expect.any(Object))
    expect(fetcher).toHaveBeenCalledWith('/api/portal/root-grants/grant%2Fa/records?page=2&pageSize=25', expect.any(Object))
  })

  it('recovers paginated collections from a page that became empty', async () => {
    const fetcher = vi.fn().mockImplementation((path: string) => {
      const stale = path.includes('page=2')
      const page = { items: stale ? [] : [{ id: 'item-1' }], page: stale ? 2 : 1, pageSize: 25, total: 1, totalPages: 1 }
      const body = path.includes('/records?') ? { namespace: { id: 'namespace-1' }, records: page } : page
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }))
    })
    const client = createApiClient(fetcher)

    const orders = await client.adminOrders(2)
    const records = await client.portalNamespaceRecords('namespace-1', 2)

    expect(orders.page).toBe(1)
    expect(records.records.page).toBe(1)
    expect(fetcher).toHaveBeenCalledWith('/api/orders?page=1&pageSize=25&query=&status=all', expect.any(Object))
    expect(fetcher).toHaveBeenCalledWith('/api/portal/domains/namespaces/namespace-1/records?page=1&pageSize=25', expect.any(Object))
  })

  it('refreshes a stale CSRF token and retries a write only once', async () => {
    let csrfCalls = 0
    let writeCalls = 0
    const fetcher = vi.fn().mockImplementation((path: string, options?: RequestInit) => {
      if (path === '/api/csrf') {
        csrfCalls += 1
        return Promise.resolve(new Response(JSON.stringify({ token: csrfCalls === 1 ? 'stale-token' : 'fresh-token' }), { status: 200, headers: { 'content-type': 'application/json' } }))
      }
      writeCalls += 1
      if (writeCalls === 1) return Promise.resolve(new Response(JSON.stringify({ error: { code: 'CSRF_TOKEN_INVALID', message: '令牌已失效' } }), { status: 403, headers: { 'content-type': 'application/json' } }))
      return Promise.resolve(new Response(null, { status: 204 }))
    })
    const client = createApiClient(fetcher)

    await client.logout()

    expect(csrfCalls).toBe(2)
    expect(writeCalls).toBe(2)
    expect(fetcher).toHaveBeenLastCalledWith('/api/auth/logout', expect.objectContaining({ headers: expect.objectContaining({ 'x-csrf-token': 'fresh-token' }) }))
  })

  it('does not loop when a refreshed CSRF token is also rejected', async () => {
    const fetcher = vi.fn().mockImplementation((path: string) => Promise.resolve(path === '/api/csrf'
      ? new Response(JSON.stringify({ token: 'token' }), { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response(JSON.stringify({ error: { code: 'CSRF_TOKEN_INVALID', message: '令牌已失效' } }), { status: 403, headers: { 'content-type': 'application/json' } })))
    const client = createApiClient(fetcher)

    await expect(client.logout()).rejects.toMatchObject({ code: 'CSRF_TOKEN_INVALID' })
    expect(fetcher).toHaveBeenCalledTimes(4)
  })
})
