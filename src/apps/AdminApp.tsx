import { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, AlertTriangle, BellRing, CircleDollarSign, CloudCog, ContactRound, KeyRound, LayoutDashboard, Palette, ReceiptText, RotateCcw, ScrollText, ServerCog, Store } from 'lucide-react'
import { api, ApiError } from '../api/client'
import { AppShell, type NavItem } from '../components/AppShell'
import { LoginScreen } from '../components/LoginScreen'
import { AdminSetupScreen } from '../components/AdminSetupScreen'
import { DatabaseSetupScreen, type DatabaseSetupInput } from '../components/DatabaseSetupScreen'
import { Button, Toast } from '../components/Ui'
import { createDemoState } from '../data/seed'
import type { AdminOrderInput, AdminRole, AliyunAccount, AliyunZoneChoice, AuditLog, Customer, DnsOperationSummary, DnsRecord, DomainAsset, DomainRemovalDnsAction, ImportDomainsResult, OperationsSnapshot, Plan, PlatformState, RootGrant, SiteSettings } from '../domain/types'
import { AdminAuditLogs } from '../pages/admin/AdminAuditLogs'
import { AdminCustomers } from '../pages/admin/AdminCustomers'
import { AdminDashboard } from '../pages/admin/AdminDashboard'
import { AdminDns } from '../pages/admin/AdminDns'
import { AdminDnsOperations } from '../pages/admin/AdminDnsOperations'
import { AdminDomains, type AccountDraft } from '../pages/admin/AdminDomains'
import { AdminGrants } from '../pages/admin/AdminGrants'
import { AdminOrders } from '../pages/admin/AdminOrders'
import { AdminPlans, type PlanDraft } from '../pages/admin/AdminPlans'
import { AdminSiteSettings } from '../pages/admin/AdminSiteSettings'
import { AdminNotificationSettings } from '../pages/admin/AdminNotificationSettings'
import { AdminOperations } from '../pages/admin/AdminOperations'
import { mutateThenRefresh } from '../pages/admin/accountSelection'
import { reduceState } from '../state/store'
import { applySiteSettings } from '../site-branding'
import { adminCapabilities, adminPageVisible } from '../admin-permissions'

const items: NavItem[] = [
  { id: 'dashboard', label: '经营总览', icon: <LayoutDashboard size={17} /> }, { id: 'domains', label: '域名资产', icon: <CloudCog size={17} /> },
  { id: 'orders', label: '订单管理', icon: <ReceiptText size={17} /> }, { id: 'customers', label: '客户管理', icon: <ContactRound size={17} /> },
  { id: 'dns', label: 'DNS 解析', icon: <ServerCog size={17} /> }, { id: 'grants', label: '主域名授权', icon: <KeyRound size={17} /> },
  { id: 'dns-operations', label: 'DNS 对账', icon: <AlertTriangle size={17} /> },
  { id: 'audit-logs', label: '行为日志', icon: <ScrollText size={17} /> },
  { id: 'operations', label: '后台任务', icon: <Activity size={17} /> },
  { id: 'plans', label: '套餐计费', icon: <CircleDollarSign size={17} /> },
  { id: 'site-settings', label: '站点外观', icon: <Palette size={17} /> },
  { id: 'notifications-security', label: '通知与安全', icon: <BellRing size={17} /> },
]
const meta: Record<string, { title: string; subtitle: string }> = {
  dashboard: { title: '经营总览', subtitle: '聚焦待办、收入与解析服务运行状态。' }, domains: { title: '域名资产', subtitle: '管理多账号域名来源与已选入池的云解析 DNS 域名。' },
  orders: { title: '订单管理', subtitle: '处理客户订单、在线支付状态与线下收款确认。' }, customers: { title: '客户管理', subtitle: '查看客户资料、服务与交易关系。' },
  dns: { title: 'DNS 解析', subtitle: '维护主域名记录并追踪同步来源。' }, grants: { title: '主域名授权', subtitle: '审批客户申请，并维护主域名独占授权状态。' },
  'dns-operations': { title: 'DNS 对账', subtitle: '处理远端结果不确定、提交中断和本地状态漂移。' },
  'audit-logs': { title: '行为日志', subtitle: '查看客户登录、订单、付款与 DNS 变更记录。' },
  operations: { title: '后台任务', subtitle: '查看续费、通知、DNS 对账和域名移除任务的运行状态与积压。' },
  plans: { title: '套餐计费', subtitle: '管理月付、年付默认价格与记录额度。' },
  'site-settings': { title: '站点外观', subtitle: '统一管理品牌、网页标题、Favicon 与 Light / 暗黑模式。' },
  'notifications-security': { title: '通知与安全', subtitle: '管理邮件发送、通知模板与管理员登录密码。' },
}

type PageMeta = { page: number; totalPages: number; total: number }
const emptyPage: PageMeta = { page: 1, totalPages: 1, total: 0 }

export function removeDomainFromState(state: PlatformState, domainId: string): PlatformState {
  return { ...state, domains: state.domains.filter(domain => domain.id !== domainId) }
}

export function AdminApp({ initialState }: { initialState?: PlatformState }) {
  const [state, setState] = useState(() => initialState ?? createDemoState())
  const [authStatus, setAuthStatus] = useState<'checking' | 'database-setup' | 'setup' | 'demo' | 'unauthenticated' | 'authenticated'>(initialState ? 'demo' : 'checking')
  const [loginError, setLoginError] = useState(''); const [page, setPage] = useState('dashboard'); const [selectedDomainId, setSelectedDomainId] = useState<string>()
  const [adminRole, setAdminRole] = useState<AdminRole>('super_admin')
  const [toast, setToast] = useState(''); const [mobileOpen, setMobileOpen] = useState(false); const [grants, setGrants] = useState<RootGrant[]>([]); const [accounts, setAccounts] = useState<AliyunAccount[]>([])
  const [grantPage, setGrantPage] = useState<PageMeta>(emptyPage); const [dnsPage, setDnsPage] = useState<PageMeta>(emptyPage)
  const [dnsOperations, setDnsOperations] = useState<DnsOperationSummary[]>([]); const [dnsOperationPage, setDnsOperationPage] = useState<PageMeta>(emptyPage)
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]); const [auditPage, setAuditPage] = useState<PageMeta>(emptyPage); const [auditActorType, setAuditActorType] = useState<'user' | 'admin' | 'system' | 'all'>('user')
  const [orderOptions, setOrderOptions] = useState(() => ({ customers: initialState?.customers ?? [], domains: initialState?.domains ?? [] }))
  const [operations, setOperations] = useState<OperationsSnapshot | null>(null)
  const collectionRequests = useRef({ customers: 0, domains: 0, orders: 0 })
  const grantRequest = useRef(0); const dnsRequest = useRef(0); const dnsCriteria = useRef({ domainId: '', page: 1, query: '' })
  const dnsOperationRequest = useRef(0); const dnsOperationCriteria = useRef({ page: 1, query: '', status: 'pending' })
  const auditRequest = useRef(0); const auditCriteria = useRef({ page: 1, query: '', actorType: 'user' as 'user' | 'admin' | 'system' | 'all' })
  const orderCriteria = useRef({ query: '', status: 'all' }); const domainCriteria = useRef({ page: 1, query: '', status: 'all' })
  const [pages, setPages] = useState<Record<'customers' | 'domains' | 'orders', PageMeta>>(() => ({ customers: initialState ? { page: 1, totalPages: 1, total: initialState.customers.length } : emptyPage, domains: initialState ? { page: 1, totalPages: 1, total: initialState.domains.length } : emptyPage, orders: initialState ? { page: 1, totalPages: 1, total: initialState.orders.length } : emptyPage }))
  useEffect(() => { if (initialState) return; let active = true; void (async () => {
    try {
      const installation = await api.installationStatus()
      if (!active) return
      if (installation.required) { setAuthStatus('database-setup'); return }
      const setup = await api.setupStatus()
      if (!active) return
      if (setup.required) { setAuthStatus('setup'); return }
      const session = await api.getSession(); const role = session.user.role ?? 'super_admin'
      const [remote, sources, customers, domains, orders, options] = await Promise.all([api.getBootstrap(), api.listAliyunAccounts(), api.adminCustomers(), api.adminDomains(), api.adminOrders(), ['super_admin', 'finance'].includes(role) ? api.adminOrderOptions() : Promise.resolve({ customers: [], domains: [] })])
      if (active) { setAdminRole(role); setState({ ...remote, customers: customers.items, domains: domains.items, orders: orders.items }); setPages({ customers, domains, orders }); setOrderOptions(options); setAccounts(sources); setAuthStatus('authenticated') }
    } catch (error) {
      if (active) { setLoginError(error instanceof ApiError && error.status === 401 ? '' : '管理服务暂时不可用，请稍后重试'); setAuthStatus('unauthenticated') }
    }
  })(); return () => { active = false } }, [initialState])
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(''), 3200); return () => window.clearTimeout(timer) }, [toast])
  const loadGrants = useCallback(async (targetPage: number, query = '') => { const requestId = ++grantRequest.current; try { const result = await api.getRootGrants(targetPage, query); if (requestId !== grantRequest.current) return; setGrants(result.items); setGrantPage(result) } catch (error) { if (requestId === grantRequest.current) setToast(error instanceof Error ? error.message : '授权列表加载失败') } }, [])
  const loadDns = useCallback(async (domainId: string, targetPage = 1, query = '') => { dnsCriteria.current = { domainId, page: targetPage, query }; const requestId = ++dnsRequest.current; try { const result = await api.adminDomainRecords(domainId, targetPage, query); if (requestId !== dnsRequest.current) return; setState(current => ({ ...current, records: [...current.records.filter(record => record.domainId !== domainId), ...result.items] })); setDnsPage(result) } catch (error) { if (requestId === dnsRequest.current) setToast(error instanceof Error ? error.message : '解析记录加载失败') } }, [])
  const loadDnsOperations = useCallback(async (targetPage = 1, query = '', status = 'pending') => { dnsOperationCriteria.current = { page: targetPage, query, status }; const requestId = ++dnsOperationRequest.current; try { const result = await api.adminDnsOperations(targetPage, query, status); if (requestId !== dnsOperationRequest.current) return; dnsOperationCriteria.current.page = result.page; setDnsOperations(result.items); setDnsOperationPage(result) } catch (error) { if (requestId === dnsOperationRequest.current) setToast(error instanceof Error ? error.message : 'DNS 对账列表加载失败') } }, [])
  const loadAuditLogs = useCallback(async (targetPage = 1, query = '', actorType: 'user' | 'admin' | 'system' | 'all' = 'user') => { auditCriteria.current = { page: targetPage, query, actorType }; setAuditActorType(actorType); const requestId = ++auditRequest.current; try { const result = await api.adminAuditLogs(targetPage, query, actorType); if (requestId !== auditRequest.current) return; auditCriteria.current.page = result.page; setAuditLogs(result.items); setAuditPage(result) } catch (error) { if (requestId === auditRequest.current) setToast(error instanceof Error ? error.message : '行为日志加载失败') } }, [])
  useEffect(() => { if (authStatus === 'authenticated' && page === 'grants') void loadGrants(1) }, [authStatus, page, loadGrants])
  useEffect(() => { if (authStatus === 'authenticated' && page === 'domains') api.listAliyunAccounts().then(setAccounts).catch(error => setToast(error instanceof Error ? error.message : '账号列表加载失败')) }, [authStatus, page])
  useEffect(() => { if (authStatus === 'authenticated' && page === 'audit-logs') void loadAuditLogs(1) }, [authStatus, page, loadAuditLogs])
  useEffect(() => { if (authStatus === 'authenticated' && page === 'operations') void api.operations().then(setOperations).catch(error => setToast(error instanceof Error ? error.message : '后台任务状态加载失败')) }, [authStatus, page])
  const mergeSnapshot = (next: PlatformState) => setState(current => ({ ...next, customers: current.customers, domains: current.domains, orders: current.orders }))
  const mergeDashboard = (next: Pick<PlatformState, 'dashboard' | 'lastSyncAt'>) => setState(current => ({ ...current, dashboard: next.dashboard, lastSyncAt: next.lastSyncAt }))
  const mergeOrderDashboard = (next: Partial<Pick<PlatformState, 'dashboard' | 'lastSyncAt'>>) => { if (next.dashboard && next.lastSyncAt !== undefined) mergeDashboard({ dashboard: next.dashboard, lastSyncAt: next.lastSyncAt }) }
  async function dispatch(action: Parameters<typeof reduceState>[1], message?: string) { if (authStatus === 'demo') { setState(current => reduceState(current, action)); if (message) setToast(message); return } if (authStatus !== 'authenticated') { setToast('管理服务未连接，操作未执行'); return } try { if (action.type === 'save-record') { const change = await api.saveAdminDomainRecord(action.record); setState(current => reduceState(current, { type: 'save-record', ...change })); const criteria = dnsCriteria.current; if (criteria.domainId === action.record.domainId) await loadDns(action.record.domainId, criteria.page, criteria.query) } else if (action.type === 'delete-record') { const record = state.records.find(item => item.id === action.recordId); if (record) { const change = await api.deleteAdminDomainRecord(record.domainId, record.id); setState(current => reduceState(current, { type: 'delete-record', recordId: change.deletedId, domainId: change.domainId, recordCount: change.recordCount })); const criteria = dnsCriteria.current; if (criteria.domainId === record.domainId) await loadDns(record.domainId, criteria.page, criteria.query) } } else if (action.type === 'update-plan') { const plan = state.plans.find(item => item.id === action.plan); if (plan) { const result = await api.updatePlan({ ...plan, monthlyPrice: action.monthlyPrice, yearlyPrice: action.yearlyPrice }); setState(current => ({ ...current, plans: result.plans })) } } if (message) setToast(message) } catch (error) { setToast(error instanceof Error ? error.message : '操作失败，请重试') } }
  async function savePlan(plan: Plan) { if (authStatus === 'demo') { setState(current => ({ ...current, plans: current.plans.map(item => item.id === plan.id ? plan : item) })); setToast('套餐已更新'); return } const result = await api.updatePlan(plan); setState(current => ({ ...current, plans: result.plans })); setToast('套餐已更新') }
  async function createPlan(plan: PlanDraft) { if (authStatus === 'demo') { setState(current => ({ ...current, plans: [...current.plans, { ...plan, id: `plan-demo-${Date.now()}` }] })); setToast('套餐已创建'); return } const result = await api.createPlan(plan); setState(current => ({ ...current, plans: result.plans })); setToast('套餐已创建') }
  async function deletePlan(plan: Plan) { if (authStatus === 'demo') { setState(current => ({ ...current, plans: current.plans.filter(item => item.id !== plan.id) })); setToast('套餐已删除'); return } const result = await api.deletePlan(plan.id); setState(current => ({ ...current, plans: result.plans })); setToast('套餐已删除') }
  async function saveSiteSettings(settings: SiteSettings) { const saved = authStatus === 'demo' ? settings : await api.updateSiteSettings(settings); applySiteSettings(saved, 'admin'); setToast('网站外观已更新') }
  async function createAdminOrder(input: AdminOrderInput) { if (authStatus !== 'authenticated') { const error = new Error('当前未连接管理服务，无法创建订单'); setToast(error.message); throw error } try { const next = await api.createAdminOrder(input); mergeOrderDashboard(next); const refreshed = await loadCollection('orders', 1, orderCriteria.current.query, orderCriteria.current.status); setToast(refreshed ? '代客订单已创建，等待确认收款' : '代客订单已创建，但订单列表刷新失败') } catch (error) { setToast(error instanceof Error ? error.message : '订单创建失败'); throw error } }
  async function confirmOrder(orderId: string) { if (authStatus !== 'authenticated') { const error = new Error('当前未连接管理服务，无法确认收款'); setToast(error.message); throw error } try { const next = await api.confirmPayment(orderId); mergeOrderDashboard(next); const refreshed = await loadCollection('orders', pages.orders.page, orderCriteria.current.query, orderCriteria.current.status); setToast(refreshed ? '收款已确认，解析服务已生效' : '收款已确认，但订单列表刷新失败') } catch (error) { setToast(error instanceof Error ? error.message : '确认收款失败'); throw error } }
  async function cancelOrder(orderId: string) { if (authStatus !== 'authenticated') { const error = new Error('当前未连接管理服务，无法取消订单'); setToast(error.message); throw error } try { const next = await api.cancelOrder(orderId); mergeOrderDashboard(next); const refreshed = await loadCollection('orders', pages.orders.page, orderCriteria.current.query, orderCriteria.current.status); setToast(refreshed ? '订单已取消，已释放未付款资源' : '订单已取消，但订单列表刷新失败') } catch (error) { setToast(error instanceof Error ? error.message : '取消订单失败'); throw error } }
  async function changeCustomerStatus(customer: Customer, status: 'active' | 'paused') { try { if (authStatus === 'demo') { setState(current => ({ ...current, customers: current.customers.map(item => item.id === customer.id ? { ...item, status } : item) })); setToast(status === 'paused' ? '客户已停用' : '客户已启用'); return } await api.updateCustomerStatus(customer.id, status); await loadCollection('customers', pages.customers.page); setToast(status === 'paused' ? '客户已停用，现有会话已撤销' : '客户已启用') } catch (error) { setToast(error instanceof Error ? error.message : '客户状态更新失败'); throw error } }
  async function deleteCustomer(customer: Customer) { try { if (authStatus === 'demo') { if ((customer.domainCount ?? 0) || (customer.orderCount ?? 0)) throw new Error('客户已有业务数据，请停用而不是删除'); setState(current => ({ ...current, customers: current.customers.filter(item => item.id !== customer.id) })); setToast('客户已删除'); return } await api.deleteCustomer(customer.id); await loadCollection('customers', pages.customers.page); setToast('客户已删除') } catch (error) { setToast(error instanceof Error ? error.message : '客户删除失败'); throw error } }
  async function refreshDomainAssets() { const criteria = domainCriteria.current; const [nextState, nextAccounts, options, domains] = await Promise.all([api.getBootstrap(), api.listAliyunAccounts(), api.adminOrderOptions(), api.adminDomains(criteria.page, criteria.query, criteria.status)]); domainCriteria.current.page = domains.page; setState(current => ({ ...nextState, customers: current.customers, orders: current.orders, domains: domains.items })); setPages(current => ({ ...current, domains })); setAccounts(nextAccounts); setOrderOptions(options) }
  async function loadCollection(kind: 'customers' | 'domains' | 'orders', targetPage: number, query = '', status = 'all'): Promise<boolean> { if (kind === 'orders') orderCriteria.current = { query, status }; if (kind === 'domains') domainCriteria.current = { page: targetPage, query, status }; const requestId = ++collectionRequests.current[kind]; try { const result = kind === 'customers' ? await api.adminCustomers(targetPage, query) : kind === 'domains' ? await api.adminDomains(targetPage, query, status) : await api.adminOrders(targetPage, query, status); if (requestId !== collectionRequests.current[kind]) return true; if (kind === 'domains') domainCriteria.current.page = result.page; setState(current => ({ ...current, [kind]: result.items })); setPages(current => ({ ...current, [kind]: { page: result.page, totalPages: result.totalPages, total: result.total } })); return true } catch (error) { if (requestId === collectionRequests.current[kind]) setToast(error instanceof Error ? error.message : '列表加载失败'); return requestId !== collectionRequests.current[kind] } }
  async function openDns(domainId: string) { setSelectedDomainId(domainId); setPage('dns'); if (authStatus === 'authenticated') await loadDns(domainId) }
  async function reconcileDnsOperation(id: string) { if (authStatus !== 'authenticated') return; try { await api.reconcileDnsOperation(id); const criteria = dnsOperationCriteria.current; await loadDnsOperations(criteria.page, criteria.query, criteria.status); setToast('DNS 对账检查已完成') } catch (error) { setToast(error instanceof Error ? error.message : 'DNS 对账失败'); throw error } }
  async function accountMutation<Result>(mutation: () => Promise<Result>, success: string) { if (authStatus !== 'authenticated') throw new Error('当前无法连接域名账号服务，请完成安装后重试'); const outcome = await mutateThenRefresh(mutation, refreshDomainAssets); setToast(outcome.refreshError ? `操作成功但列表刷新失败：${outcome.refreshError.message}` : success); return outcome.result }
  async function saveAccount(account: AliyunAccount | null, draft: AccountDraft) { try { await accountMutation(async () => { if (!account) return api.createAliyunAccount(draft); if (draft.name !== account.name) await api.updateAliyunAccount(account.id, { name: draft.name }); if (draft.accessKeyId || draft.accessKeySecret) await api.updateAliyunAccount(account.id, { accessKeyId: draft.accessKeyId, accessKeySecret: draft.accessKeySecret }); return account }, account ? '阿里云账号已更新' : '阿里云账号已添加') } catch (error) { setToast(error instanceof Error ? error.message : '账号保存失败'); throw error } }
  async function testAccount(account: AliyunAccount) { try { await accountMutation(() => api.testAliyunAccount(account.id), `${account.name} 连接正常`) } catch (error) { setToast(error instanceof Error ? error.message : '连接测试失败'); throw error } }
  async function setAccountStatus(account: AliyunAccount, status: 'connected' | 'disabled') { try { await accountMutation(() => api.setAliyunAccountStatus(account.id, status), status === 'disabled' ? '账号已停用' : '账号已启用') } catch (error) { setToast(error instanceof Error ? error.message : '账号状态更新失败'); throw error } }
  async function deleteAccount(account: AliyunAccount) { try { await accountMutation(() => api.deleteAliyunAccount(account.id), '账号已删除') } catch (error) { setToast(error instanceof Error ? error.message : '账号删除失败'); throw error } }
  async function syncAccount(account: AliyunAccount) { try { await accountMutation(() => api.syncAliyunAccount(account.id), `${account.name} 已同步`) } catch (error) { setToast(error instanceof Error ? error.message : '同步失败'); throw error } }
  async function loadZones(account: AliyunAccount): Promise<AliyunZoneChoice[]> { return api.listAliyunZones(account.id) }
  async function importDomains(account: AliyunAccount, remoteIds: string[]): Promise<ImportDomainsResult> { try { if (authStatus !== 'authenticated') throw new Error('当前无法连接域名导入服务，请完成安装后重试'); const outcome = await mutateThenRefresh(() => api.importAliyunDomains(account.id, remoteIds), refreshDomainAssets); setToast(outcome.refreshError ? `操作成功但列表刷新失败：${outcome.refreshError.message}` : `已导入 ${outcome.result.imported.length} 个，重连 ${outcome.result.reconnected.length} 个，恢复 ${outcome.result.restored.length} 个域名`); return outcome.result } catch (error) { setToast(error instanceof Error ? error.message : '域名导入失败'); throw error } }
  async function removeDomain(domain: DomainAsset, dnsAction: DomainRemovalDnsAction) { try { const success = dnsAction === 'delete' ? `${domain.name} 的线上解析已删除并移出域名池` : `${domain.name} 已移出，线上解析已保留`; if (authStatus === 'demo') { setState(current => removeDomainFromState(current, domain.id)); setToast(success); return } let queued = false; const outcome = await mutateThenRefresh(async () => { const result = await api.removeDomainAsset(domain.id, dnsAction); queued = result.queued; if (!queued) setState(current => removeDomainFromState(current, domain.id)) }, refreshDomainAssets); if (queued) setToast(outcome.refreshError ? '远端删除已进入后台重试队列，域名列表刷新失败' : '远端删除已进入后台重试队列，完成后会自动移出域名池'); else setToast(outcome.refreshError ? `${success}，但列表刷新失败，请重新进入域名资产` : success) } catch (error) { setToast(error instanceof Error ? error.message : '域名移除失败'); throw error } }
  async function login(email: string, password: string) { setLoginError(''); try { await api.login(email, password); const session = await api.getSession(); const role = session.user.role ?? 'super_admin'; const [nextState, nextAccounts, customers, domains, orders, options] = await Promise.all([api.getBootstrap(), api.listAliyunAccounts(), api.adminCustomers(), api.adminDomains(), api.adminOrders(), ['super_admin', 'finance'].includes(role) ? api.adminOrderOptions() : Promise.resolve({ customers: [], domains: [] })]); setAdminRole(role); setState({ ...nextState, customers: customers.items, domains: domains.items, orders: orders.items }); setPages({ customers, domains, orders }); setOrderOptions(options); setAccounts(nextAccounts); setAuthStatus('authenticated') } catch (error) { setLoginError(error instanceof Error ? error.message : '登录失败，请重试') } }
  async function setupAdmin(setupToken: string, email: string, password: string) { await api.setupAdmin(setupToken, email, password); setLoginError(''); setAuthStatus('unauthenticated') }
  async function installDatabase(input: DatabaseSetupInput) {
    await api.installDatabase(input)
    for (let attempt = 0; attempt < 120; attempt += 1) {
      await new Promise(resolve => window.setTimeout(resolve, 750))
      try {
        const installation = await api.installationStatus()
        if (installation.required) continue
        const setup = await api.setupStatus()
        setAuthStatus(setup.required ? 'setup' : 'unauthenticated')
        return
      } catch { /* The installer briefly closes while the full service starts. */ }
    }
    throw new Error('配置已保存，但服务初始化超时，请刷新页面后重试')
  }
  async function logout() { try { await api.logout() } finally { setAuthStatus('unauthenticated'); setState(createDemoState()); setPage('dashboard') } }
  async function grantAction(id: string, action: 'approve' | 'reject' | 'suspend' | 'resume' | 'revoke') { try { if (authStatus !== 'authenticated') throw new Error('当前无法连接授权审批服务，请完成安装后重试'); await api.updateRootGrant(id, action); const nextState = await api.getBootstrap(); await loadGrants(grantPage.page); mergeSnapshot(nextState); setToast('授权状态已更新') } catch (error) { setToast(error instanceof Error ? error.message : '授权操作失败') } }
  if (authStatus === 'checking') return <LoginScreen checking onLogin={login} />
  if (authStatus === 'database-setup') return <DatabaseSetupScreen onInstall={installDatabase} />
  if (authStatus === 'setup') return <AdminSetupScreen onSetup={setupAdmin} />
  if (authStatus === 'unauthenticated') return <LoginScreen error={loginError} onLogin={login} />
  const connected = authStatus === 'authenticated'
  const capabilities = adminCapabilities(adminRole)
  function renderPage() {
    switch (page) {
      case 'dashboard': return <AdminDashboard state={state} onNavigate={setPage} />
      case 'domains': return <AdminDomains state={state} accounts={accounts} editable={capabilities.manageDomains} pagination={pages.domains} onPageChange={connected ? (next, query, status) => loadCollection('domains', next, query, status) : undefined} onSearch={connected ? (query, status) => loadCollection('domains', 1, query, status) : undefined} onSaveAccount={saveAccount} onTestAccount={testAccount} onSetAccountStatus={setAccountStatus} onDeleteAccount={deleteAccount} onSyncAccount={syncAccount} onLoadZones={loadZones} onImportDomains={importDomains} onRemoveDomain={removeDomain} onOpenDns={openDns} />
      case 'orders': return <AdminOrders state={{ ...state, customers: orderOptions.customers, domains: orderOptions.domains }} editable={capabilities.manageOrders} pagination={pages.orders} onPageChange={connected ? (next, query, status) => loadCollection('orders', next, query, status) : undefined} onSearch={connected ? (query, status) => loadCollection('orders', 1, query, status) : undefined} onSearchOptions={connected && capabilities.manageOrders ? api.adminOrderOptions : undefined} onConfirm={confirmOrder} onCancel={cancelOrder} onCreate={createAdminOrder} onLoadDetail={connected ? api.adminOrderDetail : undefined} onRevealProof={connected && capabilities.viewPaymentSensitive ? async id => (await api.revealPaymentProof(id)).proof : undefined} />
      case 'customers': return <AdminCustomers state={state} pagination={pages.customers} onPageChange={connected ? (next, query) => loadCollection('customers', next, query) : undefined} onSearch={connected ? query => loadCollection('customers', 1, query) : undefined} onStatusChange={capabilities.manageCustomers ? changeCustomerStatus : undefined} onDelete={capabilities.manageCustomers ? deleteCustomer : undefined} onReveal={connected && capabilities.viewCustomerSensitive ? api.revealCustomer : undefined} />
      case 'dns': return <AdminDns state={state} initialDomainId={selectedDomainId} pagination={dnsPage} onLoad={connected ? loadDns : undefined} onSave={capabilities.manageDns ? (record: DnsRecord) => dispatch({ type: 'save-record', record }, '解析记录已保存') : undefined} onDelete={capabilities.manageDns ? id => dispatch({ type: 'delete-record', recordId: id }, '解析记录已删除') : undefined} onLoadDifferences={connected ? api.dnsDifferences : undefined} onResolveDifference={connected && capabilities.manageDns ? api.resolveDnsDifference : undefined} />
      case 'dns-operations': return <AdminDnsOperations operations={dnsOperations} pagination={dnsOperationPage} enabled={connected} canReconcile={capabilities.manageDns} onSearch={(query, status) => loadDnsOperations(1, query, status)} onPageChange={loadDnsOperations} onReconcile={reconcileDnsOperation} />
      case 'audit-logs': return <AdminAuditLogs logs={auditLogs} pagination={auditPage} actorType={auditActorType} onSearch={(query, actorType) => loadAuditLogs(1, query, actorType)} onPageChange={loadAuditLogs} />
      case 'operations': return <AdminOperations snapshot={operations} onRefresh={async () => setOperations(await api.operations())} onRun={async name => setOperations(await api.runOperation(name))} onSaveAlerts={async input => setOperations(await api.updateOperationsAlerts(input))} onTestAlert={api.testOperationsAlert} />
      case 'grants': return <AdminGrants grants={grants} editable={capabilities.manageGrants} pagination={grantPage} onPageChange={connected ? loadGrants : undefined} onSearch={connected ? query => loadGrants(1, query) : undefined} onAction={grantAction} />
      case 'plans': return <AdminPlans state={state} onSave={savePlan} onCreate={createPlan} onDelete={deletePlan} />
      case 'site-settings': return <AdminSiteSettings onSave={saveSiteSettings} />
      default: return <AdminNotificationSettings enabled={connected} onPasswordChanged={() => { setAuthStatus('unauthenticated'); setLoginError('密码已修改，请使用新密码重新登录') }} />
    }
  }
  const content = renderPage()
  const actions = page === 'dashboard' && authStatus === 'demo'
    ? <Button variant="ghost" icon={<RotateCcw size={15} />} onClick={() => dispatch({ type: 'reset', state: createDemoState() }, '演示数据已恢复')}>恢复演示数据</Button>
    : authStatus === 'authenticated' ? <Button icon={<Store size={15} />} onClick={() => window.location.assign('/portal.html')}>客户门户</Button> : undefined
  const visibleItems = items.filter(item => adminPageVisible(adminRole, item.id))
  const roleLabel: Record<AdminRole, string> = { super_admin: '超级管理员', finance: '财务管理员', support: '客服管理员', dns_operator: 'DNS 运维', readonly: '只读管理员' }
  return <><AppShell kind="admin" items={visibleItems} activePage={page} onPageChange={setPage} title={meta[page].title} subtitle={meta[page].subtitle} actions={actions} mobileOpen={mobileOpen} onMobileOpenChange={setMobileOpen} onLogout={authStatus === 'authenticated' ? logout : undefined} identity={{ name: '平台管理员', detail: roleLabel[adminRole], avatar: '管' }}>{content}</AppShell>{toast && <Toast message={toast} onClose={() => setToast('')} />}</>
}
