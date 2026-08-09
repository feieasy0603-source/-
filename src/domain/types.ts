export type ViewMode = 'admin' | 'customer'
export type AdminRole = 'super_admin' | 'finance' | 'support' | 'dns_operator' | 'readonly'
export interface AdminAccount { id: number; email: string; status: 'active' | 'disabled'; role: AdminRole; lastLoginAt?: string; createdAt: string }
export type PlanKind = 'subdomain' | 'root'
export type BillingCycle = 'monthly' | 'yearly'
export type OrderSource = 'customer' | 'admin' | 'renewal'
export type OrderStatus = 'pending' | 'review' | 'active' | 'cancelled'
export type SubscriptionStatus = 'active' | 'expiring' | 'expired'
export type DnsRecordType = 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'NS' | 'CAA'
export type DomainRemovalDnsAction = 'preserve' | 'delete'
export interface DomainRemovalResult { queued: boolean; operationId?: string; message?: string }

export interface Plan {
  id: string
  kind: PlanKind
  name: string
  description: string
  monthlyPrice: number
  yearlyPrice: number
  recordLimit: number | null
  maxHostDepth: number | null
  status: 'active' | 'disabled'
  sortOrder: number
}

export interface Customer {
  id: string
  name: string
  company: string
  email: string
  phone: string
  status: 'active' | 'paused'
  createdAt: string
  domainCount?: number
  orderCount?: number
  adminIdentity?: boolean
}

export interface AuditLog {
  id: number
  actorType: 'user' | 'admin' | 'system'
  actorLabel: string
  customerId?: string
  customerName?: string
  action: string
  resourceType: string
  resourceId?: string
  detail?: Record<string, unknown> | string | null
  createdAt: string
}

export interface DomainAsset {
  id: string
  remoteId: string
  name: string
  status: 'available' | 'assigned' | 'syncing' | 'error'
  customerId?: string
  customerCompany?: string
  subscriptionId?: string
  recordCount: number
  syncedAt: string
  sourceId?: string
  sourceName?: string
  sourceProvider?: 'aliyun' | 'manual'
  sourceStatus?: 'connected' | 'error' | 'disabled'
  removalStatus?: 'pending' | 'processing'
  removalLastError?: string
  orderCount?: number
  subscriptionCount?: number
  registrationStatus: 'unknown' | 'unfiled' | 'filed'
  icpNumber?: string
  registrationNote?: string
  portalVisible: boolean
}

export interface AliyunAccount {
  id: string
  name: string
  status: 'connected' | 'error' | 'disabled'
  maskedAccessKeyId: string
  dnsManagementAvailable: boolean
  domainCount: number
  lastSyncAt?: string
  lastError?: string
}

export interface AliyunZoneChoice {
  remoteId: string
  name: string
  state: 'eligible' | 'imported' | 'removed' | 'legacy' | 'conflict'
  sourceName?: string
}

export interface ImportDomainsResult {
  imported: string[]
  reconnected: string[]
  restored: string[]
  alreadyImported: string[]
  conflicts: Array<{ remoteId: string; name: string; sourceName: string }>
}

export interface Order {
  id: string
  number: string
  customerId: string
  domainId: string
  serviceName: string
  plan: PlanKind
  planId?: string
  planName?: string
  cycle: BillingCycle
  amount: number
  source: OrderSource
  status: OrderStatus
  paymentMethod?: 'alipay' | 'offline'
  paymentStatus?: 'unpaid' | 'pending' | 'paid' | 'failed' | 'refunded'
  reservationExpiresAt?: string
  paymentTransactionStatus?: 'success' | 'failed' | 'refunded' | 'manual_review'
  createdAt: string
  paymentProof?: string
  renewalOf?: string
  customerName?: string
  customerCompany?: string
  domainName?: string
}

export interface PaymentTransactionDetail { id: string; provider: 'alipay' | 'offline'; providerTradeNo: string; status: 'success' | 'failed' | 'refunded' | 'manual_review'; amount: number; refundedAmount: number; paidAt?: string; createdAt: string }
export interface PaymentRefundDetail { id: string; tradeNumber: string; requestNumber: string; status: string; amount: number | null; receivedAt: string }
export interface PaymentEventDetail { id: string; provider: 'alipay' | 'offline'; eventType: string; status: string; providerTradeNo?: string; amount?: number; requestId?: string; detail?: Record<string, unknown>; createdAt: string }
export interface OrderDetail { order: Order & { customerName: string; customerCompany: string; email: string; phone: string; domainName: string; updatedAt: string }; transactions: PaymentTransactionDetail[]; refunds: PaymentRefundDetail[]; events: PaymentEventDetail[]; history: Array<{ action: string; detail?: Record<string, unknown>; createdAt: string }> }

export interface PageResult<T> {
  items: T[]
  page: number
  pageSize: number
  total: number
  totalPages: number
}

export type DnsOperationStatus = 'processing' | 'dispatching' | 'remote_applied' | 'succeeded' | 'failed' | 'reconcile_required' | 'reconciling' | 'manual_review'

export interface DnsOperationSummary {
  id: string
  domainId: string
  domainName: string
  action: 'create' | 'update' | 'delete'
  recordId: string
  scope?: 'admin' | 'namespace' | 'root_grant'
  status: DnsOperationStatus
  attempts: number
  reconcileAttempts: number
  lastError?: string
  createdAt: string
  updatedAt: string
  nextReconcileAt?: string
}

export interface DnsDifferenceRecord { id?: string; remoteId: string; type: string; host: string; value: string; ttl: number; priority?: number; enabled?: boolean }
export interface DnsDifference { key: string; kind: 'local_only' | 'remote_only' | 'changed'; ignored: boolean; ignoredNote?: string; local?: DnsDifferenceRecord; remote?: DnsDifferenceRecord; changedFields: string[] }
export interface DnsDifferenceSnapshot { domain: { id: string; name: string }; checkedAt: string; summary: { localOnly: number; remoteOnly: number; changed: number; ignored: number }; differences: DnsDifference[] }

export interface BackgroundJob { jobName: string; running: boolean; stale: boolean; lastStartedAt?: string; lastFinishedAt?: string; lastSucceededAt?: string; lastError?: string; consecutiveFailures: number; lastProcessedCount: number; lastDurationMs: number; lastDetail?: Record<string, unknown>; updatedAt: string }
export interface OperationsAlertSettings { enabled: boolean; failureThreshold: number; backlogThreshold: number; cooldownMinutes: number; webhookConfigured: boolean; lastAlertAt?: string; lastAlertKey?: string; lastDeliveryError?: string; updatedAt?: string }
export interface OperationsSnapshot { jobs: BackgroundJob[]; backlog: { pendingNotifications: number; dnsReconciliationBacklog: number; domainRemovalBacklog: number; expiringSubscriptions: number; expiredSubscriptions: number; unpaidRenewals: number }; alertSettings: OperationsAlertSettings }

export interface Subscription {
  id: string
  orderId: string
  customerId: string
  domainId: string
  serviceName: string
  plan: PlanKind
  cycle: BillingCycle
  status: SubscriptionStatus
  startedAt: string
  expiresAt: string
  autoRenew: boolean
}

export interface DnsRecordInput {
  type: DnsRecordType | string
  host: string
  value: string
  ttl: number
  priority?: number
}

export interface DnsRecord extends DnsRecordInput {
  id: string
  domainId: string
  type: DnsRecordType
  remoteId: string
  enabled: boolean
  updatedAt: string
  source: 'platform' | 'aliyun'
}

export interface Activity {
  id: string
  type: 'payment' | 'sync' | 'dns' | 'order' | 'customer'
  title: string
  detail: string
  createdAt: string
}

export interface DashboardSummary {
  reviewOrderCount: number
  activeSubscriptionCount: number
  activeDomainCount: number
  expiringSubscriptionCount: number
  expiredSubscriptionCount: number
  confirmedRevenue: number
  errorDomainCount: number
  errorDomains: string[]
}

export interface PlatformState {
  plans: Plan[]
  customers: Customer[]
  domains: DomainAsset[]
  orders: Order[]
  subscriptions: Subscription[]
  records: DnsRecord[]
  activities: Activity[]
  lastSyncAt: string
  dashboard: DashboardSummary
}

export interface AdminOrderInput {
  customerId: string
  domainId: string
  plan: PlanKind
  planId?: string
  cycle: BillingCycle
  prefix?: string
  amount?: number
}

export interface PaymentCapabilities {
  paymentMethods: Array<'alipay' | 'offline'>
}

export interface SiteSettings {
  brandName: string
  brandMark: string
  adminTitle: string
  portalTitle: string
  faviconUrl: string
  themeMode: 'light' | 'dark'
}

export interface EmailSettings {
  host: string
  port: number
  secure: boolean
  user: string
  from: string
  passwordConfigured: boolean
  source: 'database' | 'environment'
}

export interface NotificationTemplate {
  key: string
  name: string
  subject: string
  body: string
  enabled: boolean
  variables: string[]
  updatedAt?: string
}

export interface NotificationAdminSettings { settings: EmailSettings; templates: NotificationTemplate[] }

export interface AlipaySettings {
  enabled: boolean
  appId: string
  sellerId: string
  gateway: string
  publicBaseUrl: string
  credentialsConfigured: boolean
  available: boolean
  source: 'database' | 'environment'
  notifyUrl: string
  returnUrl: string
  messageUrl: string
}

export interface PortalDomain {
  id: string
  name: string
  status: string
  registrationStatus: 'unknown' | 'unfiled' | 'filed'
  icpNumber?: string
  registrationNote?: string
  monthlyPrice?: number
  yearlyPrice?: number
  rootMonthlyPrice?: number
  rootYearlyPrice?: number
}
export interface PortalOrder { id: string; number: string; serviceName: string; cycle: BillingCycle; amount: number; status: OrderStatus; paymentMethod?: 'alipay' | 'offline'; paymentStatus?: 'unpaid' | 'pending' | 'paid' | 'failed' | 'refunded'; reservationExpiresAt?: string; paymentProof?: string; createdAt?: string }
export interface PortalNamespace { id: string; domainId: string; prefix: string; fqdn: string; status: string; expiresAt?: string; autoRenew: boolean }
export interface PortalDnsResource { key: string; sourceId: string; kind: 'namespace' | 'grant'; fqdn: string; status: string; expiresAt?: string; autoRenew: boolean }
export interface PortalRecord { id: string; type: DnsRecordType; host: string; value: string; ttl: number; priority?: number; enabled?: boolean; updatedAt?: string }
export interface RootGrant { id: string; domainId?: string; domainName: string; customerId?: string; customerName?: string; status: 'requested' | 'approved' | 'active' | 'rejected' | 'suspended' | 'revoked'; useCase: string; contact: string; cycle?: BillingCycle; paymentMethod?: 'alipay' | 'offline'; createdAt?: string; reviewedAt?: string }

export type PlatformAction =
  | { type: 'create-order'; order: Order }
  | { type: 'submit-proof'; orderId: string; proof: string }
  | { type: 'confirm-payment'; orderId: string }
  | { type: 'toggle-renewal'; subscriptionId: string }
  | { type: 'save-record'; record: DnsRecord; recordCount?: number }
  | { type: 'delete-record'; recordId: string; domainId?: string; recordCount?: number }
  | { type: 'update-plan'; plan: string; monthlyPrice: number; yearlyPrice: number }
  | { type: 'reset'; state: PlatformState }
