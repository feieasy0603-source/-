import type { AdminOrderInput, AliyunAccount, AliyunZoneChoice, BillingCycle, DnsRecord, DnsRecordInput, DomainRemovalDnsAction, ImportDomainsResult, PaymentCapabilities, PlatformState, PlanKind, PortalDomain, PortalNamespace, PortalOrder, PortalRecord, RootGrant } from '../domain/types'

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly fields?: Record<string, string>) { super(message) }
}

export function createApiClient(fetcher: typeof fetch = fetch) {
  async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const response = await fetcher(path, { ...options, credentials: 'include', headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers } })
    if (response.status === 204) return undefined as T
    if (response.ok && !(response.headers.get('content-type') ?? '').includes('application/json')) throw new Error('API unavailable')
    const body = await response.json().catch(() => ({})) as { error?: { code?: string; message?: string; fields?: Record<string, string> } }
    if (!response.ok) throw new ApiError(response.status, body.error?.code ?? 'REQUEST_FAILED', body.error?.message ?? '请求失败', body.error?.fields)
    return body as T
  }

  const createAdminOrder = ({ customerId, domainId, plan, cycle, prefix, amount }: AdminOrderInput) => request<PlatformState>('/api/orders', { method: 'POST', body: JSON.stringify({ customerId, domainId, plan, cycle, prefix, amount }) })

  return {
    getSession: () => request<{ user: { id: number; email?: string } }>('/api/me'),
    login: (email: string, password: string) => request<{ user: { id: number; email: string } }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
    logout: () => request<void>('/api/auth/logout', { method: 'POST' }),
    getBootstrap: () => request<PlatformState>('/api/bootstrap'),
    listAliyunAccounts: async () => (await request<{ accounts: AliyunAccount[] }>('/api/domain-sources/aliyun')).accounts,
    createAliyunAccount: async (input: { name: string; accessKeyId: string; accessKeySecret: string }) => (await request<{ account: AliyunAccount }>('/api/domain-sources/aliyun', { method: 'POST', body: JSON.stringify(input) })).account,
    updateAliyunAccount: async (id: string, input: { name: string } | { accessKeyId: string; accessKeySecret: string }) => (await request<{ account: AliyunAccount }>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) })).account,
    testAliyunAccount: async (id: string) => (await request<{ ok: true; account: AliyunAccount }>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}/test`, { method: 'POST' })).account,
    setAliyunAccountStatus: async (id: string, status: 'connected' | 'disabled') => (await request<{ account: AliyunAccount }>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status }) })).account,
    deleteAliyunAccount: (id: string) => request<void>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    listAliyunZones: async (id: string) => (await request<{ zones: AliyunZoneChoice[] }>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}/zones`)).zones,
    importAliyunDomains: (id: string, remoteIds: string[]) => request<ImportDomainsResult>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}/import`, { method: 'POST', body: JSON.stringify({ remoteIds }) }),
    syncAliyunAccount: (id: string) => request<{ synced: number; missing: number; conflicts: number }>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}/sync`, { method: 'POST' }),
    removeDomainAsset: (domainId: string, dns?: DomainRemovalDnsAction) => request<void>(`/api/domains/${encodeURIComponent(domainId)}${dns ? `?dns=${dns}` : ''}`, { method: 'DELETE' }),
    createAdminOrder,
    cancelOrder: (orderId: string) => request<PlatformState>(`/api/orders/${encodeURIComponent(orderId)}/cancel`, { method: 'POST' }),
    submitProof: (orderId: string, proof: string) => request<PlatformState>(`/api/my/orders/${encodeURIComponent(orderId)}/payment-proof`, { method: 'POST', body: JSON.stringify({ proof }) }),
    confirmPayment: (orderId: string) => request<PlatformState>(`/api/orders/${encodeURIComponent(orderId)}/payment-confirm`, { method: 'POST' }),
    toggleRenewal: (subscriptionId: string) => request<PlatformState>(`/api/my/subscriptions/${encodeURIComponent(subscriptionId)}/renewal`, { method: 'PATCH' }),
    saveRecord: (record: DnsRecord) => request<PlatformState>(record.remoteId.startsWith('mock-') ? `/api/domains/${encodeURIComponent(record.domainId)}/records` : `/api/domains/${encodeURIComponent(record.domainId)}/records/${encodeURIComponent(record.id)}`, { method: record.remoteId.startsWith('mock-') ? 'POST' : 'PATCH', body: JSON.stringify(record) }),
    deleteRecord: async (domainId: string, recordId: string) => { await request<void>(`/api/domains/${encodeURIComponent(domainId)}/records/${encodeURIComponent(recordId)}`, { method: 'DELETE' }); return request<PlatformState>('/api/bootstrap') },
    updatePlan: (plan: PlanKind, monthlyPrice: number, yearlyPrice: number) => request<PlatformState>(`/api/plans/${plan}`, { method: 'PATCH', body: JSON.stringify({ monthlyPrice, yearlyPrice }) }),
    getRootGrants: () => request<RootGrant[]>('/api/root-grants'),
    updateRootGrant: (id: string, action: 'approve' | 'reject' | 'suspend' | 'revoke') => request<{ id: string; status: string }>(`/api/root-grants/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ action }) }),
    portalSession: () => request<{ user: { id: number; customerId: number } }>('/api/portal/me'),
    portalRegister: (email: string, password: string) => request<{ user: { id: string; email: string }; message: string }>('/api/portal/auth/register', { method: 'POST', body: JSON.stringify({ email, password }) }),
    portalVerifyEmail: (email: string, code: string) => request('/api/portal/auth/verify-email', { method: 'POST', body: JSON.stringify({ email, code }) }),
    portalLogin: (email: string, password: string) => request<{ user: { id: string; email: string } }>('/api/portal/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
    portalLogout: () => request<void>('/api/portal/auth/logout', { method: 'POST' }),
    portalForgotPassword: (email: string) => request('/api/portal/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),
    portalResetPassword: (email: string, code: string, password: string) => request('/api/portal/auth/reset-password', { method: 'POST', body: JSON.stringify({ email, code, password }) }),
    portalCapabilities: () => request<PaymentCapabilities>('/api/portal/capabilities'),
    portalDomains: () => request<PortalDomain[]>('/api/portal/domains'),
    portalAvailability: (domainId: string, prefix: string) => request<{ available: boolean; prefix: string; fqdn: string }>(`/api/portal/domains/${encodeURIComponent(domainId)}/availability?prefix=${encodeURIComponent(prefix)}`),
    portalCreateOrder: (domainId: string, prefix: string, cycle: BillingCycle, paymentMethod: 'alipay' | 'offline') => request<{ order: PortalOrder & { namespaceId: string; expiresInSeconds: number } }>('/api/portal/domains/orders', { method: 'POST', body: JSON.stringify({ domainId, prefix, cycle, paymentMethod }) }),
    portalOrders: () => request<PortalOrder[]>('/api/portal/domains/orders/mine'),
    portalSubmitOfflineProof: (orderId: string, proof: string) => request(`/api/portal/domains/orders/${encodeURIComponent(orderId)}/offline-proof`, { method: 'POST', body: JSON.stringify({ proof }) }),
    portalCreateAlipayPayment: (orderId: string) => request<{ paymentUrl: string }>(`/api/portal/payments/alipay/${encodeURIComponent(orderId)}`, { method: 'POST' }),
    portalNamespaces: () => request<PortalNamespace[]>('/api/portal/domains/namespaces/mine'),
    portalNamespaceRecords: (namespaceId: string) => request<{ namespace: { id: string; fqdn: string }; records: PortalRecord[] }>(`/api/portal/domains/namespaces/${encodeURIComponent(namespaceId)}/records`),
    portalCreateRecord: (namespaceId: string, record: DnsRecordInput) => request<{ record: PortalRecord }>(`/api/portal/domains/namespaces/${encodeURIComponent(namespaceId)}/records`, { method: 'POST', body: JSON.stringify(record) }),
    portalUpdateRecord: (namespaceId: string, recordId: string, record: DnsRecordInput) => request<{ record: PortalRecord }>(`/api/portal/domains/namespaces/${encodeURIComponent(namespaceId)}/records/${encodeURIComponent(recordId)}`, { method: 'PATCH', body: JSON.stringify(record) }),
    portalDeleteRecord: (namespaceId: string, recordId: string) => request<void>(`/api/portal/domains/namespaces/${encodeURIComponent(namespaceId)}/records/${encodeURIComponent(recordId)}`, { method: 'DELETE' }),
    portalSetRenewal: (namespaceId: string, enabled: boolean) => request<{ autoRenew: boolean }>(`/api/portal/domains/namespaces/${encodeURIComponent(namespaceId)}/renewal`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
    portalGrants: () => request<RootGrant[]>('/api/portal/root-grants'),
    portalRequestGrant: (domainId: string, useCase: string, contact: string, cycle: BillingCycle, paymentMethod: 'alipay' | 'offline') => request<{ grant: RootGrant }>('/api/portal/root-grants', { method: 'POST', body: JSON.stringify({ domainId, useCase, contact, cycle, paymentMethod }) }),
    portalGrantRecords: (grantId: string) => request<{ domain: { name: string }; records: PortalRecord[] }>(`/api/portal/root-grants/${encodeURIComponent(grantId)}/records`),
    portalCreateGrantRecord: (grantId: string, record: DnsRecordInput) => request<{ record: PortalRecord }>(`/api/portal/root-grants/${encodeURIComponent(grantId)}/records`, { method: 'POST', body: JSON.stringify(record) }),
    portalUpdateGrantRecord: (grantId: string, recordId: string, record: DnsRecordInput) => request<{ record: PortalRecord }>(`/api/portal/root-grants/${encodeURIComponent(grantId)}/records/${encodeURIComponent(recordId)}`, { method: 'PATCH', body: JSON.stringify(record) }),
    portalDeleteGrantRecord: (grantId: string, recordId: string) => request<void>(`/api/portal/root-grants/${encodeURIComponent(grantId)}/records/${encodeURIComponent(recordId)}`, { method: 'DELETE' }),
  }
}

export const api = createApiClient()
