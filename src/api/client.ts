import type { DnsRecord, Order, PlatformState, PlanKind } from '../domain/types'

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

  return {
    getSession: () => request<{ user: { id: number; email?: string } }>('/api/me'),
    login: (email: string, password: string) => request<{ user: { id: number; email: string } }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
    logout: () => request<void>('/api/auth/logout', { method: 'POST' }),
    getBootstrap: () => request<PlatformState>('/api/bootstrap'),
    syncDomains: () => request<PlatformState>('/api/domains/sync', { method: 'POST' }),
    addManualDomains: (domains: string[]) => request<PlatformState>('/api/domains/manual', { method: 'POST', body: JSON.stringify({ domains }) }),
    createOrder: (order: Order) => request<PlatformState>('/api/orders', { method: 'POST', body: JSON.stringify(order) }),
    submitProof: (orderId: string, proof: string) => request<PlatformState>(`/api/my/orders/${encodeURIComponent(orderId)}/payment-proof`, { method: 'POST', body: JSON.stringify({ proof }) }),
    confirmPayment: (orderId: string) => request<PlatformState>(`/api/orders/${encodeURIComponent(orderId)}/payment-confirm`, { method: 'POST' }),
    toggleRenewal: (subscriptionId: string) => request<PlatformState>(`/api/my/subscriptions/${encodeURIComponent(subscriptionId)}/renewal`, { method: 'PATCH' }),
    saveRecord: (record: DnsRecord) => request<PlatformState>(record.remoteId.startsWith('mock-') ? `/api/domains/${encodeURIComponent(record.domainId)}/records` : `/api/domains/${encodeURIComponent(record.domainId)}/records/${encodeURIComponent(record.id)}`, { method: record.remoteId.startsWith('mock-') ? 'POST' : 'PATCH', body: JSON.stringify(record) }),
    deleteRecord: async (domainId: string, recordId: string) => { await request<void>(`/api/domains/${encodeURIComponent(domainId)}/records/${encodeURIComponent(recordId)}`, { method: 'DELETE' }); return request<PlatformState>('/api/bootstrap') },
    updatePlan: (plan: PlanKind, monthlyPrice: number, yearlyPrice: number) => request<PlatformState>(`/api/plans/${plan}`, { method: 'PATCH', body: JSON.stringify({ monthlyPrice, yearlyPrice }) }),
  }
}

export const api = createApiClient()
