import type { AdminAccount, AdminOrderInput, AdminRole, AlipaySettings, AliyunAccount, AliyunZoneChoice, AuditLog, BillingCycle, Customer, DnsDifferenceSnapshot, DnsOperationSummary, DnsRecord, DnsRecordInput, DomainAsset, DomainRemovalDnsAction, DomainRemovalResult, EmailSettings, ImportDomainsResult, NotificationAdminSettings, NotificationTemplate, OperationsSnapshot, Order, OrderDetail, PageResult, PaymentCapabilities, Plan, PlatformState, PortalDnsResource, PortalDomain, PortalNamespace, PortalOrder, PortalRecord, RootGrant, SiteSettings } from '../domain/types'

type OrderMutationResponse = Partial<Pick<PlatformState, 'dashboard' | 'lastSyncAt'>> & { order: { id: string; status: string; number?: string; serviceName?: string; amount?: number } }

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly fields?: Record<string, string>) { super(message) }
}

export function createApiClient(fetcher: typeof fetch = fetch) {
  let csrfToken = ''
  let csrfRequest: Promise<string> | null = null
  async function getCsrfToken(): Promise<string> {
    if (csrfToken) return csrfToken
    csrfRequest ??= fetcher('/api/csrf', { credentials: 'include' }).then(async response => {
      if (!response.ok) throw new Error('无法初始化安全会话')
      const body = await response.json().catch(() => ({})) as { token?: string }
      csrfToken = body.token ?? ''
      return csrfToken
    }).finally(() => { csrfRequest = null })
    return csrfRequest
  }
  async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const method = (options.method ?? 'GET').toUpperCase()
    const safe = ['GET', 'HEAD', 'OPTIONS'].includes(method)
    async function send(retried: boolean): Promise<T> {
      const token = safe ? '' : await getCsrfToken()
      const response = await fetcher(path, { ...options, credentials: 'include', headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(token ? { 'x-csrf-token': token } : {}), ...options.headers } })
      if (response.status === 204) return undefined as T
      if (response.ok && !(response.headers.get('content-type') ?? '').includes('application/json')) throw new Error('API unavailable')
      const body = await response.json().catch(() => ({})) as { error?: { code?: string; message?: string; fields?: Record<string, string> } }
      if (!response.ok) {
        if (!safe && !retried && response.status === 403 && body.error?.code === 'CSRF_TOKEN_INVALID') {
          csrfToken = ''
          csrfRequest = null
          return send(true)
        }
        throw new ApiError(response.status, body.error?.code ?? 'REQUEST_FAILED', body.error?.message ?? '请求失败', body.error?.fields)
      }
      return body as T
    }
    return send(false)
  }

  function dnsMutation<T>(path: string, options: RequestInit): Promise<T> {
    const key = globalThis.crypto.randomUUID()
    return request<T>(path, { ...options, headers: { 'Idempotency-Key': key, ...options.headers } })
  }

  async function pageRequest<T>(page: number, path: (targetPage: number) => string): Promise<PageResult<T>> {
    const result = await request<PageResult<T>>(path(page))
    return result.page > result.totalPages ? request<PageResult<T>>(path(Math.max(1, result.totalPages))) : result
  }

  async function recordPageRequest<T extends { records: PageResult<PortalRecord> }>(page: number, path: (targetPage: number) => string): Promise<T> {
    const result = await request<T>(path(page))
    return result.records.page > result.records.totalPages ? request<T>(path(Math.max(1, result.records.totalPages))) : result
  }

  const createAdminOrder = ({ customerId, domainId, plan, planId, cycle, prefix, amount }: AdminOrderInput) => request<OrderMutationResponse>('/api/orders?compact=1', { method: 'POST', body: JSON.stringify({ customerId, domainId, plan, planId, cycle, prefix, amount }) })

  return {
    installationStatus: () => request<{ required: boolean }>('/api/installation/status'),
    installDatabase: (input: { setupToken: string; host: string; port: number; database: string; user: string; password: string }) => request<{ message: string; restarting: boolean }>('/api/installation/database', { method: 'POST', body: JSON.stringify(input) }),
    setupStatus: () => request<{ required: boolean }>('/api/setup/status'),
    setupAdmin: (setupToken: string, email: string, password: string) => request<{ admin: { email: string }; message: string }>('/api/setup/admin', { method: 'POST', body: JSON.stringify({ setupToken, email, password }) }),
    getSession: () => request<{ user: { id: number; email?: string; role: AdminRole } }>('/api/me'),
    listAdmins: () => request<{ admins: AdminAccount[] }>('/api/admins').then(result => result.admins),
    createAdmin: (input: { email: string; password: string; role: AdminRole }) => request<{ admins: AdminAccount[] }>('/api/admins', { method: 'POST', body: JSON.stringify(input) }).then(result => result.admins),
    updateAdmin: (id: number, input: { role?: AdminRole; status?: 'active' | 'disabled' }) => request<{ admins: AdminAccount[] }>(`/api/admins/${id}`, { method: 'PATCH', body: JSON.stringify(input) }).then(result => result.admins),
    login: (email: string, password: string) => request<{ user: { id: number; email: string; canAccessPortal: boolean } }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
    logout: () => request<void>('/api/auth/logout', { method: 'POST' }),
    getBootstrap: () => request<PlatformState>('/api/bootstrap?compact=1'),
    adminCustomers: (page = 1, query = '') => pageRequest<Customer>(page, target => `/api/customers?page=${target}&pageSize=25&query=${encodeURIComponent(query)}`),
    updateCustomerStatus: (customerId: string, status: 'active' | 'paused') => request<{ customer: Pick<Customer, 'id' | 'status'> }>(`/api/customers/${encodeURIComponent(customerId)}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),
    deleteCustomer: (customerId: string) => request<void>(`/api/customers/${encodeURIComponent(customerId)}`, { method: 'DELETE' }),
    revealCustomer: (customerId: string) => request<{ email: string; phone: string }>(`/api/customers/${encodeURIComponent(customerId)}/reveal`, { method: 'POST', body: JSON.stringify({ confirm: true }) }),
    adminAuditLogs: (page = 1, query = '', actorType: 'user' | 'admin' | 'system' | 'all' = 'user') => pageRequest<AuditLog>(page, target => `/api/audit-logs?page=${target}&pageSize=25&query=${encodeURIComponent(query)}&actorType=${actorType}`),
    adminDomains: (page = 1, query = '', status = 'all') => pageRequest<DomainAsset>(page, target => `/api/domains?page=${target}&pageSize=25&query=${encodeURIComponent(query)}&status=${encodeURIComponent(status)}`),
    updateDomainProfile: (domainId: string, profile: Pick<DomainAsset, 'registrationStatus' | 'icpNumber' | 'registrationNote' | 'portalVisible'>) => request<{ domain: Pick<DomainAsset, 'id' | 'registrationStatus' | 'icpNumber' | 'registrationNote' | 'portalVisible'> }>(`/api/domains/${encodeURIComponent(domainId)}/profile`, { method: 'PATCH', body: JSON.stringify(profile) }),
    adminOrders: (page = 1, query = '', status = 'all') => pageRequest<Order>(page, target => `/api/orders?page=${target}&pageSize=25&query=${encodeURIComponent(query)}&status=${encodeURIComponent(status)}`),
    adminOrderDetail: (orderId: string) => request<OrderDetail>(`/api/orders/${encodeURIComponent(orderId)}`),
    revealPaymentProof: (orderId: string) => request<{ proof: string | null }>(`/api/orders/${encodeURIComponent(orderId)}/payment-proof/reveal`, { method: 'POST', body: JSON.stringify({ confirm: true }) }),
    adminOrderOptions: (query = '', kind: 'all' | 'customers' | 'domains' = 'all', limit = 25) => request<{ customers: Customer[]; domains: DomainAsset[] }>(`/api/order-options?query=${encodeURIComponent(query)}&kind=${kind}&limit=${limit}`),
    adminDomainRecords: (domainId: string, page = 1, query = '') => pageRequest<DnsRecord>(page, target => `/api/domains/${encodeURIComponent(domainId)}/records?page=${target}&pageSize=25&query=${encodeURIComponent(query)}`),
    adminDnsOperations: (page = 1, query = '', status = 'pending') => pageRequest<DnsOperationSummary>(page, target => `/api/dns-operations?page=${target}&pageSize=25&query=${encodeURIComponent(query)}&status=${encodeURIComponent(status)}`),
    reconcileDnsOperation: (operationId: string) => request<{ operation: DnsOperationSummary }>(`/api/dns-operations/${encodeURIComponent(operationId)}/reconcile`, { method: 'POST' }),
    dnsDifferences: (domainId: string) => request<DnsDifferenceSnapshot>(`/api/dns-operations/domains/${encodeURIComponent(domainId)}/differences`),
    resolveDnsDifference: (domainId: string, key: string, strategy: 'use_local' | 'use_remote' | 'ignore', note = '') => request<DnsDifferenceSnapshot>(`/api/dns-operations/domains/${encodeURIComponent(domainId)}/differences/${encodeURIComponent(key)}`, { method: 'POST', body: JSON.stringify({ strategy, note }) }),
    operations: () => request<OperationsSnapshot>('/api/operations/jobs'),
    runOperation: (name: string) => request<OperationsSnapshot>(`/api/operations/jobs/${encodeURIComponent(name)}/run`, { method: 'POST' }),
    updateOperationsAlerts: (input: { enabled: boolean; failureThreshold: number; backlogThreshold: number; cooldownMinutes: number; webhookUrl?: string; clearWebhook?: boolean }) => request<OperationsSnapshot>('/api/operations/alerts', { method: 'PATCH', body: JSON.stringify(input) }),
    testOperationsAlert: () => request<void>('/api/operations/alerts/test', { method: 'POST' }),
    saveAdminDomainRecord: async (record: DnsRecord) => {
      const creating = record.remoteId.startsWith('mock-')
      const path = creating
        ? `/api/domains/${encodeURIComponent(record.domainId)}/records?compact=1`
        : `/api/domains/${encodeURIComponent(record.domainId)}/records/${encodeURIComponent(record.id)}?compact=1`
      return dnsMutation<{ record: DnsRecord; recordCount: number }>(path, { method: creating ? 'POST' : 'PATCH', body: JSON.stringify(record) })
    },
    deleteAdminDomainRecord: (domainId: string, recordId: string) => dnsMutation<{ deletedId: string; domainId: string; recordCount: number }>(`/api/domains/${encodeURIComponent(domainId)}/records/${encodeURIComponent(recordId)}?compact=1`, { method: 'DELETE' }),
    listAliyunAccounts: async () => (await request<{ accounts: AliyunAccount[] }>('/api/domain-sources/aliyun')).accounts,
    createAliyunAccount: async (input: { name: string; accessKeyId: string; accessKeySecret: string }) => (await request<{ account: AliyunAccount }>('/api/domain-sources/aliyun', { method: 'POST', body: JSON.stringify(input) })).account,
    updateAliyunAccount: async (id: string, input: { name: string } | { accessKeyId: string; accessKeySecret: string }) => (await request<{ account: AliyunAccount }>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) })).account,
    testAliyunAccount: async (id: string) => (await request<{ ok: true; account: AliyunAccount }>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}/test`, { method: 'POST' })).account,
    setAliyunAccountStatus: async (id: string, status: 'connected' | 'disabled') => (await request<{ account: AliyunAccount }>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status }) })).account,
    deleteAliyunAccount: (id: string) => request<void>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    listAliyunZones: async (id: string) => (await request<{ zones: AliyunZoneChoice[] }>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}/zones`)).zones,
    importAliyunDomains: (id: string, remoteIds: string[]) => request<ImportDomainsResult>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}/import`, { method: 'POST', body: JSON.stringify({ remoteIds }) }),
    syncAliyunAccount: (id: string) => request<{ synced: number; missing: number; conflicts: number }>(`/api/domain-sources/aliyun/${encodeURIComponent(id)}/sync`, { method: 'POST' }),
    removeDomainAsset: async (domainId: string, dns?: DomainRemovalDnsAction): Promise<DomainRemovalResult> => (await request<DomainRemovalResult | undefined>(`/api/domains/${encodeURIComponent(domainId)}${dns ? `?dns=${dns}` : ''}`, { method: 'DELETE' })) ?? { queued: false },
    createAdminOrder,
    cancelOrder: (orderId: string) => request<OrderMutationResponse>(`/api/orders/${encodeURIComponent(orderId)}/cancel?compact=1`, { method: 'POST' }),
    submitProof: (orderId: string, proof: string) => request<PlatformState>(`/api/my/orders/${encodeURIComponent(orderId)}/payment-proof`, { method: 'POST', body: JSON.stringify({ proof }) }),
    confirmPayment: (orderId: string) => request<OrderMutationResponse>(`/api/orders/${encodeURIComponent(orderId)}/payment-confirm?compact=1`, { method: 'POST' }),
    toggleRenewal: (subscriptionId: string) => request<PlatformState>(`/api/my/subscriptions/${encodeURIComponent(subscriptionId)}/renewal`, { method: 'PATCH' }),
    saveRecord: (record: DnsRecord) => dnsMutation<PlatformState>(record.remoteId.startsWith('mock-') ? `/api/domains/${encodeURIComponent(record.domainId)}/records` : `/api/domains/${encodeURIComponent(record.domainId)}/records/${encodeURIComponent(record.id)}`, { method: record.remoteId.startsWith('mock-') ? 'POST' : 'PATCH', body: JSON.stringify(record) }),
    deleteRecord: async (domainId: string, recordId: string) => { await dnsMutation<void>(`/api/domains/${encodeURIComponent(domainId)}/records/${encodeURIComponent(recordId)}`, { method: 'DELETE' }); return request<PlatformState>('/api/bootstrap') },
    createPlan: (plan: Omit<Plan, 'id'>) => request<{ plans: Plan[] }>('/api/plans', { method: 'POST', body: JSON.stringify(plan) }),
    updatePlan: (plan: Plan) => request<{ plans: Plan[] }>(`/api/plans/${encodeURIComponent(plan.id)}`, { method: 'PATCH', body: JSON.stringify(plan) }),
    deletePlan: (planId: string) => request<{ plans: Plan[] }>(`/api/plans/${encodeURIComponent(planId)}`, { method: 'DELETE' }),
    getSiteSettings: () => request<SiteSettings>('/api/site-settings'),
    updateSiteSettings: (settings: SiteSettings) => request<SiteSettings>('/api/site-settings', { method: 'PUT', body: JSON.stringify(settings) }),
    getNotificationSettings: () => request<NotificationAdminSettings>('/api/notification-settings'),
    getAlipaySettings: () => request<{ settings: AlipaySettings }>('/api/payment-settings').then(result => result.settings),
    updateAlipaySettings: (settings: { enabled: boolean; appId: string; sellerId: string; gateway: string; publicBaseUrl: string; privateKey?: string; alipayPublicKey?: string; clearCredentials?: boolean }) => request<{ settings: AlipaySettings }>('/api/payment-settings', { method: 'PATCH', body: JSON.stringify(settings) }).then(result => result.settings),
    updateEmailSettings: (settings: Pick<EmailSettings, 'host' | 'port' | 'secure' | 'user' | 'from'> & { password?: string; clearPassword?: boolean }) => request<EmailSettings>('/api/notification-settings', { method: 'PATCH', body: JSON.stringify(settings) }),
    updateNotificationTemplate: (template: Pick<NotificationTemplate, 'key' | 'subject' | 'body' | 'enabled'>) => request<NotificationTemplate>(`/api/notification-templates/${encodeURIComponent(template.key)}`, { method: 'PATCH', body: JSON.stringify(template) }),
    sendTestNotification: (email: string, templateKey: string) => request<{ message: string }>('/api/notification-test', { method: 'POST', body: JSON.stringify({ email, templateKey }) }),
    changeAdminPassword: (currentPassword: string, newPassword: string) => request<{ message: string }>('/api/admin/password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }),
    getRootGrants: (page = 1, query = '') => pageRequest<RootGrant>(page, target => `/api/root-grants?page=${target}&pageSize=25&query=${encodeURIComponent(query)}`),
    updateRootGrant: (id: string, action: 'approve' | 'reject' | 'suspend' | 'resume' | 'revoke') => request<{ id: string; status: string }>(`/api/root-grants/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ action }) }),
    portalSession: () => request<{ user: { id: number; customerId: number; email: string; canAccessAdmin: boolean } }>('/api/portal/me'),
    portalRegister: (email: string, password: string) => request<{ user: { email: string }; message: string }>('/api/portal/auth/register', { method: 'POST', body: JSON.stringify({ email, password }) }),
    portalResendVerification: (email: string) => request<{ message: string }>('/api/portal/auth/resend-verification', { method: 'POST', body: JSON.stringify({ email }) }),
    portalVerifyEmail: (email: string, code: string) => request('/api/portal/auth/verify-email', { method: 'POST', body: JSON.stringify({ email, code }) }),
    portalLogin: (email: string, password: string) => request<{ user: { id: string; email: string; canAccessAdmin: boolean } }>('/api/portal/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
    portalLogout: () => request<void>('/api/portal/auth/logout', { method: 'POST' }),
    portalForgotPassword: (email: string) => request('/api/portal/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),
    portalResetPassword: (email: string, code: string, password: string) => request('/api/portal/auth/reset-password', { method: 'POST', body: JSON.stringify({ email, code, password }) }),
    portalCapabilities: () => request<PaymentCapabilities>('/api/portal/capabilities'),
    portalPlans: () => request<Plan[]>('/api/portal/plans'),
    portalDomains: (page = 1, query = '') => pageRequest<PortalDomain>(page, target => `/api/portal/domains?page=${target}&pageSize=25&query=${encodeURIComponent(query)}`),
    portalAvailability: (domainId: string, prefix: string) => request<{ available: boolean; prefix: string; fqdn: string }>(`/api/portal/domains/${encodeURIComponent(domainId)}/availability?prefix=${encodeURIComponent(prefix)}`),
    portalCreateOrder: (domainId: string, prefix: string, planId: string, cycle: BillingCycle, paymentMethod: 'alipay' | 'offline') => request<{ order: PortalOrder & { namespaceId: string; expiresInSeconds: number } }>('/api/portal/domains/orders', { method: 'POST', body: JSON.stringify({ domainId, prefix, planId, cycle, paymentMethod }) }),
    portalOrders: (page = 1) => pageRequest<PortalOrder>(page, target => `/api/portal/domains/orders/mine?page=${target}&pageSize=25`),
    portalSubmitOfflineProof: (orderId: string, proof: string) => request(`/api/portal/domains/orders/${encodeURIComponent(orderId)}/offline-proof`, { method: 'POST', body: JSON.stringify({ proof }) }),
    portalCreateAlipayPayment: (orderId: string) => request<{ paymentUrl: string }>(`/api/portal/payments/alipay/${encodeURIComponent(orderId)}`, { method: 'POST' }),
    portalNamespaces: (page = 1) => pageRequest<PortalNamespace>(page, target => `/api/portal/domains/namespaces/mine?page=${target}&pageSize=25`),
    portalDnsResources: (page = 1) => pageRequest<PortalDnsResource>(page, target => `/api/portal/domains/resources/mine?page=${target}&pageSize=25`),
    portalNamespaceRecords: (namespaceId: string, page = 1) => recordPageRequest<{ namespace: { id: string; fqdn: string }; records: PageResult<PortalRecord> }>(page, target => `/api/portal/domains/namespaces/${encodeURIComponent(namespaceId)}/records?page=${target}&pageSize=25`),
    portalCreateRecord: (namespaceId: string, record: DnsRecordInput) => dnsMutation<{ record: PortalRecord }>(`/api/portal/domains/namespaces/${encodeURIComponent(namespaceId)}/records`, { method: 'POST', body: JSON.stringify(record) }),
    portalUpdateRecord: (namespaceId: string, recordId: string, record: DnsRecordInput) => dnsMutation<{ record: PortalRecord }>(`/api/portal/domains/namespaces/${encodeURIComponent(namespaceId)}/records/${encodeURIComponent(recordId)}`, { method: 'PATCH', body: JSON.stringify(record) }),
    portalDeleteRecord: (namespaceId: string, recordId: string) => dnsMutation<void>(`/api/portal/domains/namespaces/${encodeURIComponent(namespaceId)}/records/${encodeURIComponent(recordId)}`, { method: 'DELETE' }),
    portalSetRenewal: (kind: PortalDnsResource['kind'], sourceId: string, enabled: boolean) => request<{ autoRenew: boolean }>(kind === 'namespace' ? `/api/portal/domains/namespaces/${encodeURIComponent(sourceId)}/renewal` : `/api/portal/root-grants/${encodeURIComponent(sourceId)}/renewal`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
    portalGrants: (page = 1) => pageRequest<RootGrant>(page, target => `/api/portal/root-grants?page=${target}&pageSize=25`),
    portalGrantResources: (page = 1) => pageRequest<Pick<RootGrant, 'id' | 'domainId' | 'domainName' | 'status'>>(page, target => `/api/portal/root-grants/resources?page=${target}&pageSize=25`),
    portalRequestGrant: (domainId: string, planId: string, useCase: string, contact: string, cycle: BillingCycle, paymentMethod: 'alipay' | 'offline') => request<{ grant: RootGrant }>('/api/portal/root-grants', { method: 'POST', body: JSON.stringify({ domainId, planId, useCase, contact, cycle, paymentMethod }) }),
    portalGrantRecords: (grantId: string, page = 1) => recordPageRequest<{ domain: { name: string }; records: PageResult<PortalRecord> }>(page, target => `/api/portal/root-grants/${encodeURIComponent(grantId)}/records?page=${target}&pageSize=25`),
    portalCreateGrantRecord: (grantId: string, record: DnsRecordInput) => dnsMutation<{ record: PortalRecord }>(`/api/portal/root-grants/${encodeURIComponent(grantId)}/records`, { method: 'POST', body: JSON.stringify(record) }),
    portalUpdateGrantRecord: (grantId: string, recordId: string, record: DnsRecordInput) => dnsMutation<{ record: PortalRecord }>(`/api/portal/root-grants/${encodeURIComponent(grantId)}/records/${encodeURIComponent(recordId)}`, { method: 'PATCH', body: JSON.stringify(record) }),
    portalDeleteGrantRecord: (grantId: string, recordId: string) => dnsMutation<void>(`/api/portal/root-grants/${encodeURIComponent(grantId)}/records/${encodeURIComponent(recordId)}`, { method: 'DELETE' }),
  }
}

export const api = createApiClient()
