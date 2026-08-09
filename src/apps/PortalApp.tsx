import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CalendarClock, CheckCircle2, CirclePlus, CreditCard, FileUp, Globe2, KeyRound, LayoutDashboard, ReceiptText, Server, ServerCog, ShieldCheck, Trash2, WalletCards } from 'lucide-react'
import { api, ApiError } from '../api/client'
import { AppShell, type NavItem } from '../components/AppShell'
import { PortalAuthScreen } from '../components/PortalAuthScreen'
import { Badge, Button, EmptyState, Field, Modal, Pagination, Toast, Toggle } from '../components/Ui'
import type { BillingCycle, DnsRecordInput, DnsRecordType, PageResult, PaymentCapabilities, Plan, PortalDnsResource, PortalDomain, PortalNamespace, PortalOrder, PortalRecord, RootGrant } from '../domain/types'

export type { PortalDomain }
export interface PortalInitialData { domains: PortalDomain[]; orders: PortalOrder[]; namespaces: PortalNamespace[]; grants: RootGrant[]; plans: Plan[]; capabilities: PaymentCapabilities }
const empty: PortalInitialData = { domains: [], orders: [], namespaces: [], grants: [], plans: [], capabilities: { paymentMethods: ['offline'] } }
type PortalPageMeta = Pick<PageResult<unknown>, 'page' | 'total' | 'totalPages'>
const emptyPage: PortalPageMeta = { page: 1, total: 0, totalPages: 1 }
export function upsertPortalRecord(records: PortalRecord[], record: PortalRecord): PortalRecord[] { return [record, ...records.filter(item => item.id !== record.id)] }
export function removePortalRecord(records: PortalRecord[], recordId: string): PortalRecord[] { return records.filter(item => item.id !== recordId) }
export function portalRegistrationLabel(status: PortalDomain['registrationStatus']): string { return status === 'filed' ? '已备案' : status === 'unfiled' ? '未备案' : '待核验' }
export function portalAuthInitialMode(search = typeof window === 'undefined' ? '' : window.location.search): 'login' | 'register' { return new URLSearchParams(search).get('mode') === 'register' ? 'register' : 'login' }
const items: NavItem[] = [
  { id: 'overview', label: '服务概览', icon: <LayoutDashboard size={17} /> }, { id: 'market', label: '套餐中心', icon: <Globe2 size={17} /> }, { id: 'dns', label: '我的解析', icon: <Server size={17} /> },
  { id: 'orders', label: '订单中心', icon: <WalletCards size={17} /> }, { id: 'grants', label: '主域名授权', icon: <KeyRound size={17} /> },
]
const meta: Record<string, { title: string; subtitle: string }> = {
  overview: { title: '服务概览', subtitle: '查看已生效解析服务、续费状态和待处理订单。' }, market: { title: '套餐中心', subtitle: '比较套餐额度，选择域名并完成购买。' }, dns: { title: '我的解析', subtitle: '管理已生效命名空间及其全部下级记录。' },
  orders: { title: '订单中心', subtitle: '查看在线支付状态或提交线下付款凭证。' }, grants: { title: '主域名授权', subtitle: '申请主域名独占管理权限，批准并付款后按套餐周期生效。' },
}

export function PortalApp({ initialData }: { initialData?: PortalInitialData }) {
  const [data, setData] = useState(initialData ?? empty); const [status, setStatus] = useState<'checking' | 'unauthenticated' | 'authenticated'>(initialData ? 'authenticated' : 'checking'); const [page, setPage] = useState(initialData ? 'overview' : 'market'); const [mobileOpen, setMobileOpen] = useState(false); const [toast, setToast] = useState('')
  const [identity, setIdentity] = useState<{ email: string; canAccessAdmin: boolean } | null>(null)
  const initialResources: PortalDnsResource[] = initialData ? [...initialData.namespaces.map(item => ({ key: `namespace:${item.id}`, sourceId: item.id, kind: 'namespace' as const, fqdn: item.fqdn, status: item.status, expiresAt: item.expiresAt, autoRenew: item.autoRenew })), ...initialData.grants.filter(item => item.status === 'active').map(item => ({ key: `grant:${item.id}`, sourceId: item.id, kind: 'grant' as const, fqdn: item.domainName, status: item.status, autoRenew: false }))] : []
  const [dnsResources, setDnsResources] = useState<PortalDnsResource[]>(initialResources)
  const [listPages, setListPages] = useState(() => ({ domains: initialData ? { page: 1, total: initialData.domains.length, totalPages: 1 } : emptyPage, resources: initialData ? { page: 1, total: initialResources.length, totalPages: 1 } : emptyPage, orders: initialData ? { page: 1, total: initialData.orders.length, totalPages: 1 } : emptyPage, grants: initialData ? { page: 1, total: initialData.grants.length, totalPages: 1 } : emptyPage }))
  const portalRequests = useRef({ epoch: 0, common: 0, domains: 0, resources: 0, orders: 0, grants: 0 })
  async function refresh(orderPage = listPages.orders.page, grantPage = listPages.grants.page, domainPage = listPages.domains.page, resourcePage = listPages.resources.page) {
    const epoch = portalRequests.current.epoch; const commonRequest = ++portalRequests.current.common; const domainRequest = ++portalRequests.current.domains; const resourceRequest = ++portalRequests.current.resources; const orderRequest = ++portalRequests.current.orders; const grantRequest = ++portalRequests.current.grants
    const [domains, orders, resources, grants, plans, capabilities] = await Promise.all([api.portalDomains(domainPage), api.portalOrders(orderPage), api.portalDnsResources(resourcePage), api.portalGrants(grantPage), api.portalPlans(), api.portalCapabilities()])
    if (epoch !== portalRequests.current.epoch) return
    const commonCurrent = commonRequest === portalRequests.current.common; const domainsCurrent = domainRequest === portalRequests.current.domains; const resourcesCurrent = resourceRequest === portalRequests.current.resources; const ordersCurrent = orderRequest === portalRequests.current.orders; const grantsCurrent = grantRequest === portalRequests.current.grants
    setData(current => ({ ...current, ...(commonCurrent ? { plans, capabilities } : {}), ...(domainsCurrent ? { domains: domains.items } : {}), ...(ordersCurrent ? { orders: orders.items } : {}), ...(grantsCurrent ? { grants: grants.items } : {}) }))
    if (resourcesCurrent) setDnsResources(resources.items)
    if (commonCurrent) setStatus('authenticated')
    setListPages(current => ({ ...current, ...(domainsCurrent ? { domains } : {}), ...(resourcesCurrent ? { resources } : {}), ...(ordersCurrent ? { orders } : {}), ...(grantsCurrent ? { grants } : {}) }))
  }
  async function loadDomains(targetPage: number) { const epoch = portalRequests.current.epoch; const requestId = ++portalRequests.current.domains; try { const result = await api.portalDomains(targetPage); if (epoch !== portalRequests.current.epoch || requestId !== portalRequests.current.domains) return; setData(current => ({ ...current, domains: result.items })); setListPages(current => ({ ...current, domains: result })) } catch (error) { if (epoch === portalRequests.current.epoch && requestId === portalRequests.current.domains) setToast(error instanceof Error ? error.message : '可售域名加载失败') } }
  async function loadResources(targetPage: number) { const epoch = portalRequests.current.epoch; const requestId = ++portalRequests.current.resources; try { const result = await api.portalDnsResources(targetPage); if (epoch !== portalRequests.current.epoch || requestId !== portalRequests.current.resources) return; setDnsResources(result.items); setListPages(current => ({ ...current, resources: result })) } catch (error) { if (epoch === portalRequests.current.epoch && requestId === portalRequests.current.resources) setToast(error instanceof Error ? error.message : '解析资源加载失败') } }
  async function loadOrders(targetPage: number) { const epoch = portalRequests.current.epoch; const requestId = ++portalRequests.current.orders; try { const result = await api.portalOrders(targetPage); if (epoch !== portalRequests.current.epoch || requestId !== portalRequests.current.orders) return; setData(current => ({ ...current, orders: result.items })); setListPages(current => ({ ...current, orders: result })) } catch (error) { if (epoch === portalRequests.current.epoch && requestId === portalRequests.current.orders) setToast(error instanceof Error ? error.message : '订单列表加载失败') } }
  async function loadGrants(targetPage: number) { const epoch = portalRequests.current.epoch; const requestId = ++portalRequests.current.grants; try { const result = await api.portalGrants(targetPage); if (epoch !== portalRequests.current.epoch || requestId !== portalRequests.current.grants) return; setData(current => ({ ...current, grants: result.items })); setListPages(current => ({ ...current, grants: result })) } catch (error) { if (epoch === portalRequests.current.epoch && requestId === portalRequests.current.grants) setToast(error instanceof Error ? error.message : '授权列表加载失败') } }
  async function loadCatalog(silent = false) { const epoch = portalRequests.current.epoch; const requestId = ++portalRequests.current.common; try { const plans = await api.portalPlans(); if (epoch !== portalRequests.current.epoch || requestId !== portalRequests.current.common) return; setData(current => ({ ...current, plans })) } catch (error) { if (!silent && epoch === portalRequests.current.epoch && requestId === portalRequests.current.common) setToast(error instanceof Error ? error.message : '套餐列表加载失败') } }
  async function refreshAfterMutation(orderPage = listPages.orders.page, grantPage = listPages.grants.page): Promise<boolean> { try { await refresh(orderPage, grantPage); return true } catch { setToast('操作已成功，但列表刷新失败，请稍后重新进入页面'); return false } }
  async function restoreSession() { const session = await api.portalSession(); setIdentity(session.user); await refresh() }
  useEffect(() => { if (initialData) return; restoreSession().catch(error => setStatus(error instanceof ApiError && error.status === 401 ? 'unauthenticated' : 'unauthenticated')) }, [initialData])
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(''), 3200); return () => window.clearTimeout(timer) }, [toast])
  useEffect(() => { if (initialData || status !== 'authenticated') return; const refreshCatalog = () => { if (document.visibilityState === 'visible') void loadCatalog(true) }; window.addEventListener('focus', refreshCatalog); document.addEventListener('visibilitychange', refreshCatalog); return () => { window.removeEventListener('focus', refreshCatalog); document.removeEventListener('visibilitychange', refreshCatalog) } }, [initialData, status])
  async function logout() { portalRequests.current.epoch += 1; portalRequests.current.common += 1; portalRequests.current.domains += 1; portalRequests.current.resources += 1; portalRequests.current.orders += 1; portalRequests.current.grants += 1; try { await api.portalLogout() } finally { setStatus('unauthenticated'); setIdentity(null); setData(empty); setDnsResources([]); setListPages({ domains: emptyPage, resources: emptyPage, orders: emptyPage, grants: emptyPage }) } }
  if (status !== 'authenticated') return <PortalAuthScreen checking={status === 'checking'} initialMode={portalAuthInitialMode()} onAuthenticated={restoreSession} />
  const activePlans = data.plans.filter(item => item.status === 'active')
  const navigate = (target: string) => { setPage(target); if (['overview', 'market', 'grants'].includes(target)) void loadCatalog() }
  const content = page === 'overview' ? <PortalOverview resources={dnsResources} orders={data.orders} onNavigate={navigate} /> : page === 'market' ? <PortalMarket domains={data.domains} plans={activePlans} grants={data.grants} pagination={listPages.domains} onPageChange={loadDomains} capabilities={data.capabilities} onRootRequested={async () => { if (await refreshAfterMutation(listPages.orders.page, 1)) setToast('整域套餐申请已提交，等待管理员审核') }} onCreated={async () => { const refreshed = await refreshAfterMutation(1); setPage('orders'); if (refreshed) setToast('订单已创建，命名空间已锁定 30 分钟') }} /> : page === 'orders' ? <PortalOrders orders={data.orders} pagination={listPages.orders} onPageChange={loadOrders} onChanged={refreshAfterMutation} notify={setToast} /> : page === 'dns' ? <PortalDns resources={dnsResources} pagination={listPages.resources} onPageChange={loadResources} onChanged={refreshAfterMutation} notify={setToast} /> : <PortalGrants domains={data.domains} plans={activePlans.filter(item => item.kind === 'root')} domainPagination={listPages.domains} onDomainPageChange={loadDomains} grants={data.grants} pagination={listPages.grants} onPageChange={loadGrants} capabilities={data.capabilities} onChanged={refreshAfterMutation} notify={setToast} />
  const managementAction = identity?.canAccessAdmin ? <Button icon={<ServerCog size={15} />} onClick={() => window.location.assign('/admin.html')}>后台管理</Button> : undefined
  return <><AppShell kind="portal" items={items} activePage={page} onPageChange={navigate} title={meta[page].title} subtitle={meta[page].subtitle} actions={managementAction} mobileOpen={mobileOpen} onMobileOpenChange={setMobileOpen} onLogout={initialData ? undefined : logout} identity={{ name: identity?.canAccessAdmin ? '管理员账户' : '客户账户', detail: identity?.email ?? '邮箱已验证', avatar: identity?.canAccessAdmin ? '管' : '客' }}>{content}</AppShell>{toast && <Toast message={toast} onClose={() => setToast('')} />}</>
}

function planQuota(plan: Plan): string { return plan.recordLimit === null ? '无限解析记录' : `${plan.recordLimit} 条解析记录` }
function planDepth(plan: Plan): string { return plan.maxHostDepth === null ? '不限下级层级' : `支持 ${plan.maxHostDepth} 级下级主机` }

function PortalOverview({ resources, orders, onNavigate }: { resources: PortalDnsResource[]; orders: PortalOrder[]; onNavigate: (page: string) => void }) {
  const activeServices = resources.filter(item => item.status === 'active').length
  const pendingOrders = orders.filter(item => ['pending', 'review'].includes(item.status))
  const autoRenewServices = resources.filter(item => item.autoRenew).length
  return <div className="portal-overview">
    <section className="panel portal-service-metrics" aria-label="服务统计">
      <OverviewMetric icon={<Server size={18} />} label="已生效服务" value={activeServices} detail="可进入解析控制台管理" />
      <OverviewMetric icon={<WalletCards size={18} />} label="待处理订单" value={pendingOrders.length} detail="待付款或等待确认" tone="warning" />
      <OverviewMetric icon={<CalendarClock size={18} />} label="自动续费" value={autoRenewServices} detail="已开启自动续费的服务" tone="accent" />
    </section>

    <div className="portal-overview-grid">
      <section className="panel overview-panel"><header className="overview-panel__header"><div><h2>我的解析服务</h2><p>当前账户可以管理的二级域名和整域授权。</p></div><Button variant="ghost" icon={<Server size={15} />} onClick={() => onNavigate('dns')}>全部服务</Button></header>{resources.length ? <div className="overview-service-list">{resources.slice(0, 4).map(resource => <div className="overview-service-row" key={resource.key}><span className={`overview-row-icon overview-row-icon--${resource.kind}`}>{resource.kind === 'grant' ? <Globe2 size={17} /> : <Server size={17} />}</span><div className="overview-row-identity"><strong>{resource.fqdn}</strong><span>{resource.kind === 'grant' ? '整域管理' : '二级域名解析'}</span></div><div className="overview-row-state"><Badge value={resource.status} /><span>{portalExpiryText(resource.expiresAt)}</span></div></div>)}</div> : <EmptyState title="暂无解析服务" description="选购套餐并完成付款后，解析服务会显示在这里。" action={<Button variant="primary" onClick={() => onNavigate('market')}>选购套餐</Button>} />}</section>

      <section className="panel overview-panel"><header className="overview-panel__header"><div><h2>待处理事项</h2><p>付款、审核以及需要继续完成的订单。</p></div><Button variant="ghost" icon={<WalletCards size={15} />} onClick={() => onNavigate('orders')}>订单中心</Button></header>{pendingOrders.length ? <div className="overview-order-list">{pendingOrders.slice(0, 4).map(order => <div className="overview-order-row" key={order.id}><div><strong>{order.serviceName}</strong><span>{order.number} · {order.cycle === 'yearly' ? '按年' : '按月'}</span></div><div><strong>¥{order.amount}</strong><Badge value={order.status} /></div></div>)}</div> : <div className="overview-clear-state"><ShieldCheck size={22} /><strong>当前没有待处理事项</strong><span>订单和服务状态均正常。</span></div>}</section>
    </div>

    <section className="panel overview-market-entry"><span><CirclePlus size={20} /></span><div><h2>需要新的解析服务？</h2><p>套餐价格、解析额度和整域管理选项统一在套餐中心比较。</p></div><Button variant="primary" icon={<WalletCards size={16} />} onClick={() => onNavigate('market')}>进入套餐中心</Button></section>
  </div>
}

function OverviewMetric({ icon, label, value, detail, tone = 'brand' }: { icon: ReactNode; label: string; value: number; detail: string; tone?: 'brand' | 'warning' | 'accent' }) {
  return <div><span className={`portal-service-metrics__icon portal-service-metrics__icon--${tone}`}>{icon}</span><div><span>{label}</span><strong>{value}</strong><small>{detail}</small></div></div>
}

function formatPortalDate(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(date)
}

export function portalExpiryText(value?: string, now = new Date()): string {
  if (!value) return '到期时间待同步'
  const expiresAt = new Date(value)
  if (Number.isNaN(expiresAt.getTime())) return '到期时间待同步'
  const expiryDay = Date.UTC(expiresAt.getUTCFullYear(), expiresAt.getUTCMonth(), expiresAt.getUTCDate())
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const days = Math.round((expiryDay - today) / 86_400_000)
  const date = formatPortalDate(value)
  if (days > 0) return `到期 ${date} · 剩余 ${days} 天`
  if (days === 0) return `到期 ${date} · 今天到期`
  return `已于 ${date} 到期 · 已过期 ${Math.abs(days)} 天`
}

export function isPortalResourceManageable(resource?: PortalDnsResource): boolean { return resource?.status === 'active' }

export function PortalMarket({ domains, plans, grants, pagination, onPageChange, capabilities, onRootRequested, onCreated }: { domains: PortalDomain[]; plans: Plan[]; grants: RootGrant[]; pagination: PortalPageMeta; onPageChange: (page: number) => Promise<void>; capabilities: PaymentCapabilities; onRootRequested: () => Promise<void>; onCreated: () => Promise<void> }) {
  const subdomainPlans = plans.filter(item => item.kind === 'subdomain')
  const rootPlans = plans.filter(item => item.kind === 'root')
  const [kind, setKind] = useState<'subdomain' | 'root'>(subdomainPlans.length ? 'subdomain' : 'root')
  const [domainId, setDomainId] = useState(domains[0]?.id ?? '')
  const [planId, setPlanId] = useState(subdomainPlans[0]?.id ?? '')
  const [prefix, setPrefix] = useState('')
  const [cycle, setCycle] = useState<BillingCycle>('monthly')
  const [paymentMethod, setPaymentMethod] = useState<'alipay' | 'offline'>('offline')
  const [availability, setAvailability] = useState<{ available: boolean; fqdn: string } | null>(null)
  const [checking, setChecking] = useState(false)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const [rootCheckout, setRootCheckout] = useState<Plan | null>(null)
  const occupiedRootDomains = useMemo(() => new Set(grants.filter(item => ['requested', 'approved', 'active', 'suspended'].includes(item.status)).map(item => item.domainId)), [grants])
  const availableRootDomains = domains.filter(item => item.status === 'available' && !occupiedRootDomains.has(item.id))
  const domain = domains.find(item => item.id === domainId) ?? domains[0]
  const plan = subdomainPlans.find(item => item.id === planId) ?? subdomainPlans[0]
  const amount = plan?.[cycle === 'monthly' ? 'monthlyPrice' : 'yearlyPrice']
  const recommendedId = subdomainPlans.find(item => item.recordLimit === null)?.id ?? subdomainPlans[Math.min(1, subdomainPlans.length - 1)]?.id
  const alipayAvailable = capabilities.paymentMethods.includes('alipay')

  useEffect(() => { setDomainId(current => domains.some(item => item.id === current) ? current : domains[0]?.id ?? ''); setAvailability(null) }, [domains])
  useEffect(() => { setPlanId(current => subdomainPlans.some(item => item.id === current) ? current : subdomainPlans[0]?.id ?? '') }, [plans])
  useEffect(() => { if (!subdomainPlans.length && rootPlans.length) setKind('root'); if (!rootPlans.length && subdomainPlans.length) setKind('subdomain') }, [subdomainPlans.length, rootPlans.length])
  useEffect(() => { if (!alipayAvailable) setPaymentMethod('offline') }, [alipayAvailable])

  async function check() { if (!domainId || !prefix.trim()) return; setChecking(true); setError(''); try { setAvailability(await api.portalAvailability(domainId, prefix)) } catch (caught) { setAvailability(null); setError(caught instanceof Error ? caught.message : '查询失败') } finally { setChecking(false) } }
  async function create() { if (!availability?.available || !plan) return; setCreating(true); setError(''); try { await api.portalCreateOrder(domainId, prefix, plan.id, cycle, paymentMethod); await onCreated() } catch (caught) { setError(caught instanceof Error ? caught.message : '订单创建失败') } finally { setCreating(false) } }

  if (!domains.length) return <EmptyState title="暂无可售主域名" description="域名池同步后即可查询和购买二级域名。" />
  if (!plans.length) return <EmptyState title="暂无可售套餐" description="请联系管理员启用至少一个套餐。" />

  return <div className="portal-market">
    <section className="panel portal-domain-catalog"><header className="panel__header"><div><span className="step-label">当前域名资源</span><h2>选择适合业务的主域名</h2><p>备案信息由平台管理员维护；最终接入要求以实际业务和监管规则为准。</p></div><span className="catalog-count">{pagination.total} 个域名开放接入</span></header><div className="portal-domain-grid">{domains.map(item => <button type="button" key={item.id} className={item.id === domain?.id ? 'is-selected' : ''} onClick={() => { setDomainId(item.id); setAvailability(null) }}><span className="portal-domain-grid__icon"><Globe2 size={18} /></span><div><strong>{item.name}</strong><small>{item.status === 'available' ? '可申请整域或二级域名' : '开放二级域名接入'}</small>{item.registrationNote && <em>{item.registrationNote}</em>}</div><span className={`filing-state filing-state--${item.registrationStatus}`}>{portalRegistrationLabel(item.registrationStatus)}{item.icpNumber && <small>{item.icpNumber}</small>}</span></button>)}</div><Pagination {...pagination} onPageChange={onPageChange} /></section>
    <section className="panel plan-center-controls">
      <div className="plan-center-controls__intro"><span><WalletCards size={20} /></span><div><h2>选择解析服务</h2><p>先选择服务范围，再按同一计费周期比较价格和额度。</p></div></div>
      <div className="plan-center-tabs" role="tablist" aria-label="套餐类型">
        {subdomainPlans.length > 0 && <button role="tab" aria-selected={kind === 'subdomain'} className={kind === 'subdomain' ? 'is-active' : ''} onClick={() => setKind('subdomain')}><Server size={16} /><span>二级域名</span><small>{subdomainPlans.length}</small></button>}
        {rootPlans.length > 0 && <button role="tab" aria-selected={kind === 'root'} className={kind === 'root' ? 'is-active' : ''} onClick={() => setKind('root')}><Globe2 size={16} /><span>整域管理</span><small>{rootPlans.length}</small></button>}
      </div>
      <div className="cycle-switch" aria-label="计费周期"><button className={cycle === 'monthly' ? 'is-active' : ''} aria-pressed={cycle === 'monthly'} onClick={() => setCycle('monthly')}>按月</button><button className={cycle === 'yearly' ? 'is-active' : ''} aria-pressed={cycle === 'yearly'} onClick={() => setCycle('yearly')}>按年</button></div>
    </section>

    {kind === 'subdomain' && subdomainPlans.length > 0 && <div className="portal-commerce">
      <section className="panel plan-catalog"><header className="panel__header"><div><span className="step-label">01 · 选择套餐</span><h2>二级域名解析套餐</h2><p>比较解析条数和下级主机层级，选择适合当前业务的额度。</p></div><span className="catalog-count">{subdomainPlans.length} 个可售套餐</span></header><div className="plan-choice-grid">{subdomainPlans.map(item => <button type="button" key={item.id} className={`plan-choice ${item.id === plan?.id ? 'is-selected' : ''}`} aria-pressed={item.id === plan?.id} onClick={() => { setPlanId(item.id); setAvailability(null) }}><span className="plan-choice__top"><span className="plan-choice__icon"><Server size={17} /></span><span className="plan-choice__kind">二级域名</span></span>{item.id === recommendedId && <span className="plan-choice__tag">推荐</span>}<span className="plan-choice__check"><CheckCircle2 size={17} /></span><strong>{item.name}</strong><small>{item.description || '适合独立业务入口和站点解析。'}</small><span className="plan-choice__price"><b>¥{item[cycle === 'monthly' ? 'monthlyPrice' : 'yearlyPrice']}</b>/{cycle === 'monthly' ? '月' : '年'}</span>{cycle === 'yearly' && planSaving(item) > 0 && <span className="plan-choice__saving">相比月付立省 ¥{planSaving(item)}</span>}<span className="plan-choice__features"><span className="plan-choice__feature">{planQuota(item)}</span><span className="plan-choice__feature">{planDepth(item)}</span></span></button>)}</div></section>
      <section className="panel purchase-checkout"><header className="panel__header"><div><span className="step-label">02 · 配置服务</span><h2>检查并锁定二级域名</h2><p>可用前缀将在订单创建后保留 30 分钟。</p></div></header><div className="purchase-checkout__body"><div className="selected-plan-summary"><div><span>已选套餐</span><strong>{plan?.name}</strong><small>{plan ? `${planQuota(plan)} · ${planDepth(plan)}` : ''}</small></div><div className="selected-plan-summary__price"><strong>¥{amount ?? 0}</strong><span>/{cycle === 'monthly' ? '月' : '年'}</span></div></div><Field label="主域名"><select value={domainId} onChange={event => { setDomainId(event.target.value); setAvailability(null) }}>{domains.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><Pagination {...pagination} onPageChange={onPageChange} /><div className="prefix-check"><Field label="二级域名前缀" hint={domain ? `完整域名：${prefix || 'yourname'}.${domain.name}` : undefined}><input value={prefix} onChange={event => { setPrefix(event.target.value); setAvailability(null) }} placeholder="例如 shop" /></Field><Button onClick={check} loading={checking} disabled={!prefix.trim()} icon={<ShieldCheck size={16} />}>检查</Button></div>{availability && <div className={`availability-result ${availability.available ? 'is-available' : 'is-occupied'}`}><CheckCircle2 size={18} /><div><strong>{availability.fqdn}</strong><span>{availability.available ? '域名可用，可以创建订单' : '该前缀已被占用，请更换后重试'}</span></div></div>}{error && <div className="inline-error" role="alert">{error}</div>}<div className="checkout-payment"><span className="option-label">付款方式</span><div className="payment-options">{alipayAvailable && <button className={paymentMethod === 'alipay' ? 'is-active' : ''} aria-pressed={paymentMethod === 'alipay'} onClick={() => setPaymentMethod('alipay')}><CreditCard size={16} />支付宝</button>}<button className={paymentMethod === 'offline' ? 'is-active' : ''} aria-pressed={paymentMethod === 'offline'} onClick={() => setPaymentMethod('offline')}><ReceiptText size={16} />线下付款</button></div></div><Button variant="primary" loading={creating} disabled={!availability?.available || !plan} onClick={create}>创建订单 · ¥{amount ?? 0}</Button><p className="checkout-note"><ShieldCheck size={13} />套餐额度和前缀归属均由服务端校验</p></div></section>
    </div>}

    {kind === 'root' && rootPlans.length > 0 && <section className="panel root-plan-catalog"><header className="panel__header"><div><span className="step-label">整域管理套餐</span><h2>独占管理整个主域名</h2><p>适合企业官网、API 服务和需要完整解析权限的业务。</p></div><span className="catalog-count">{rootPlans.length} 个可售套餐</span></header><div className="root-plan-grid">{rootPlans.map(item => <article key={item.id}><div className="root-plan-card__top"><span className="root-plan-card__icon"><Globe2 size={18} /></span><span className="root-plan-card__kind">整域管理</span></div><h3>{item.name}</h3><p>{item.description || '适合需要独占主域名解析权限的业务。'}</p><div className="root-plan-card__price"><strong>¥{item[cycle === 'monthly' ? 'monthlyPrice' : 'yearlyPrice']}</strong><span>/{cycle === 'monthly' ? '月' : '年'}</span></div>{cycle === 'yearly' && planSaving(item) > 0 && <span className="root-plan-card__saving">相比月付立省 ¥{planSaving(item)}</span>}<ul><li><CheckCircle2 size={14} />{planQuota(item)}</li><li><CheckCircle2 size={14} />{planDepth(item)}</li></ul><Button variant="secondary" onClick={() => setRootCheckout(item)}>选购此套餐</Button></article>)}</div></section>}

    <section className="portal-assurance"><div><ShieldCheck size={20} /><strong>套餐额度实时校验</strong><span>订单绑定所选套餐，条数和层级均由服务端强制执行。</span></div><div><CalendarClock size={20} /><strong>30 分钟锁定</strong><span>超时未付款会自动释放，不影响已生效记录。</span></div><div><Server size={20} /><strong>7 种记录类型</strong><span>A、AAAA、CNAME、MX、TXT、NS 与 CAA。</span></div></section>
    {rootCheckout && <RootPlanCheckoutModal plan={rootCheckout} initialCycle={cycle} domains={availableRootDomains} pagination={pagination} onPageChange={onPageChange} capabilities={capabilities} onClose={() => setRootCheckout(null)} onRequested={async () => { setRootCheckout(null); await onRootRequested() }} />}
  </div>
}

function planSaving(plan: Plan) { return plan.monthlyPrice > 0 && plan.yearlyPrice > 0 ? Math.max(0, Number((plan.monthlyPrice * 12 - plan.yearlyPrice).toFixed(2))) : 0 }

export function RootPlanCheckoutModal({ plan, initialCycle = 'monthly', domains, pagination, onPageChange, capabilities, onClose, onRequested }: { plan: Plan; initialCycle?: BillingCycle; domains: PortalDomain[]; pagination: PortalPageMeta; onPageChange: (page: number) => Promise<void>; capabilities: PaymentCapabilities; onClose: () => void; onRequested: () => Promise<void> }) {
  const [domainId, setDomainId] = useState(domains[0]?.id ?? '')
  const [cycle, setCycle] = useState<BillingCycle>(initialCycle)
  const [paymentMethod, setPaymentMethod] = useState<'alipay' | 'offline'>('offline')
  const [useCase, setUseCase] = useState('')
  const [contact, setContact] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const alipayAvailable = capabilities.paymentMethods.includes('alipay')
  const price = plan[cycle === 'monthly' ? 'monthlyPrice' : 'yearlyPrice']
  useEffect(() => { setDomainId(current => domains.some(item => item.id === current) ? current : domains[0]?.id ?? '') }, [domains])
  useEffect(() => { if (!alipayAvailable) setPaymentMethod('offline') }, [alipayAvailable])
  async function submit() { if (!domainId || !useCase.trim() || !contact.trim()) return; setLoading(true); setError(''); try { await api.portalRequestGrant(domainId, plan.id, useCase.trim(), contact.trim(), cycle, paymentMethod); await onRequested() } catch (caught) { setError(caught instanceof Error ? caught.message : '整域套餐申请失败') } finally { setLoading(false) } }
  return <Modal title={`选购 ${plan.name}`} description="直接提交整域管理套餐申请，审核通过后会生成付款订单。" onClose={onClose} closeDisabled={loading} footer={<><Button disabled={loading} onClick={onClose}>取消</Button><Button variant="primary" loading={loading} disabled={!domainId || !useCase.trim() || !contact.trim()} onClick={submit}>提交申请 · ¥{price}</Button></>}><div className="root-checkout"><div className="selected-plan-summary"><div><span>整域管理套餐</span><strong>{plan.name}</strong></div><div className="selected-plan-summary__price"><strong>¥{price}</strong><span>/{cycle === 'monthly' ? '月' : '年'}</span></div></div><div className="form-grid"><Field label="主域名"><select value={domainId} onChange={event => setDomainId(event.target.value)}>{domains.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><Field label="订阅周期"><select value={cycle} onChange={event => setCycle(event.target.value as BillingCycle)}><option value="monthly">按月 · ¥{plan.monthlyPrice}</option><option value="yearly">按年 · ¥{plan.yearlyPrice}</option></select></Field></div><Pagination {...pagination} onPageChange={onPageChange} /><div><span className="option-label">付款方式</span><div className="payment-options">{alipayAvailable && <button className={paymentMethod === 'alipay' ? 'is-active' : ''} aria-pressed={paymentMethod === 'alipay'} onClick={() => setPaymentMethod('alipay')}><CreditCard size={16} />支付宝</button>}<button className={paymentMethod === 'offline' ? 'is-active' : ''} aria-pressed={paymentMethod === 'offline'} onClick={() => setPaymentMethod('offline')}><ReceiptText size={16} />线下付款</button></div></div><Field label="业务用途"><textarea rows={3} value={useCase} onChange={event => setUseCase(event.target.value)} placeholder="例如：企业官网、API 服务或品牌业务" /></Field><Field label="联系人"><input value={contact} onChange={event => setContact(event.target.value)} placeholder="姓名、邮箱或手机号" /></Field><div className="root-checkout__quota"><span>{plan.description || '整域管理服务'}</span><strong>{planQuota(plan)} · {planDepth(plan)}</strong></div>{!domains.length && <div className="inline-error" role="alert">当前没有可申请的主域名</div>}{error && <div className="inline-error" role="alert">{error}</div>}</div></Modal>
}

function remaining(value?: string) { if (!value) return ''; const seconds = Math.max(0, Math.floor((new Date(value).getTime() - Date.now()) / 1000)); return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}` }
export function hasPendingCountdown(orders: PortalOrder[]): boolean { return orders.some(order => ['pending', 'review'].includes(order.status) && Boolean(order.reservationExpiresAt)) }
function PortalOrders({ orders, pagination, onPageChange, onChanged, notify }: { orders: PortalOrder[]; pagination: PortalPageMeta; onPageChange: (page: number) => Promise<void>; onChanged: () => Promise<boolean>; notify: (value: string) => void }) {
  const [, tick] = useState(0); const [paying, setPaying] = useState<PortalOrder | null>(null); const [proof, setProof] = useState(''); const [loading, setLoading] = useState(false)
  const needsCountdown = hasPendingCountdown(orders)
  useEffect(() => { if (!needsCountdown) return; const timer = window.setInterval(() => tick(value => value + 1), 1000); return () => window.clearInterval(timer) }, [needsCountdown])
  async function submit() { if (!paying || !proof.trim()) return; setLoading(true); try { await api.portalSubmitOfflineProof(paying.id, proof.trim()); const refreshed = await onChanged(); setPaying(null); setProof(''); if (refreshed) notify('付款凭证已提交，等待管理员确认') } catch (error) { notify(error instanceof Error ? error.message : '提交失败') } finally { setLoading(false) } }
  function openAlipay() { if (!paying) return; setLoading(true); window.location.assign(`/api/portal/payments/alipay/${encodeURIComponent(paying.id)}`) }
  if (!orders.length) return <EmptyState title="还没有订单" description="可用前缀锁定后，订单会显示在这里。" />
  return <><section className="panel table-panel">{orders.length ? <div className="table-scroll"><table><thead><tr><th>订单</th><th>解析服务</th><th>周期</th><th>金额</th><th>付款</th><th>状态</th><th>剩余时间</th><th>操作</th></tr></thead><tbody>{orders.map(order => <tr key={order.id}><td data-label="订单"><strong className="order-number">{order.number}</strong></td><td data-label="解析服务"><strong>{order.serviceName}</strong></td><td data-label="周期">{order.cycle === 'yearly' ? '按年' : '按月'}</td><td data-label="金额"><strong className="money">¥{order.amount}</strong></td><td data-label="付款">{order.paymentMethod === 'alipay' ? '支付宝' : order.paymentMethod === 'offline' ? '线下付款' : '-'}</td><td data-label="状态"><Badge value={order.status} /></td><td data-label="剩余时间"><span className="countdown">{['pending', 'review'].includes(order.status) && order.reservationExpiresAt ? remaining(order.reservationExpiresAt) : '-'}</span></td><td data-label="操作">{order.status === 'pending' && <Button variant="primary" icon={<FileUp size={15} />} onClick={() => { setPaying(order); setProof('') }}>{order.paymentMethod === 'alipay' ? '继续付款' : '提交凭证'}</Button>}{order.status === 'review' && <span className="review-copy">等待管理员确认</span>}</td></tr>)}</tbody></table></div> : <EmptyState title="还没有订单" description="选择套餐并创建订单后，付款状态会显示在这里。" />}<Pagination {...pagination} onPageChange={onPageChange} /></section>{paying && <Modal title={paying.paymentMethod === 'alipay' ? '支付宝付款' : '提交线下付款凭证'} description={`订单 ${paying.number} · ¥${paying.amount}`} onClose={() => setPaying(null)} footer={paying.paymentMethod === 'offline' ? <><Button onClick={() => setPaying(null)}>取消</Button><Button variant="primary" loading={loading} disabled={!proof.trim()} onClick={submit}>提交管理员确认</Button></> : <Button onClick={() => setPaying(null)}>关闭</Button>}>{paying.paymentMethod === 'alipay' ? <div className="payment-pending"><CreditCard size={22} /><strong>前往支付宝收银台</strong><p>付款结果由支付宝异步通知确认，请勿重复创建订单。</p><Button variant="primary" loading={loading} onClick={openAlipay}>前往支付宝</Button><Button onClick={() => setPaying(current => current ? { ...current, paymentMethod: 'offline' } : current)}>改为线下付款</Button></div> : <Field label="付款信息" hint="填写支付渠道、时间和交易尾号，不要提交完整账户信息。"><textarea rows={4} value={proof} onChange={event => setProof(event.target.value)} placeholder="例如：银行转账，7 月 21 日 15:30，交易尾号 8206" /></Field>}</Modal>}</>
}

type PortalResource = PortalDnsResource
const emptyRecordsPage: PageResult<PortalRecord> = { items: [], page: 1, pageSize: 25, total: 0, totalPages: 1 }

function PortalDns({ resources, pagination, onPageChange, onChanged, notify }: { resources: PortalResource[]; pagination: PortalPageMeta; onPageChange: (page: number) => Promise<void>; onChanged: () => Promise<boolean>; notify: (value: string) => void }) {
  const [selectedId, setSelectedId] = useState(resources[0]?.key ?? '')
  const [recordsByResource, setRecordsByResource] = useState<Record<string, PageResult<PortalRecord>>>({})
  const [loadingByResource, setLoadingByResource] = useState<Record<string, boolean>>({})
  const [editing, setEditing] = useState<{ resource: PortalResource; record: PortalRecord | null } | undefined>()
  const requestIds = useRef<Record<string, number>>({})
  const selected = resources.find(item => item.key === selectedId) ?? resources[0]
  const recordPage = selected ? recordsByResource[selected.key] ?? emptyRecordsPage : emptyRecordsPage
  const records = recordPage.items
  const loading = selected ? Boolean(loadingByResource[selected.key]) : false
  useEffect(() => { setSelectedId(current => resources.some(item => item.key === current) ? current : resources[0]?.key ?? '') }, [resources])

  async function load(resource: PortalResource, page = 1) {
    const requestId = (requestIds.current[resource.key] ?? 0) + 1
    requestIds.current[resource.key] = requestId
    setLoadingByResource(current => ({ ...current, [resource.key]: true }))
    try {
      const result = resource.kind === 'namespace' ? await api.portalNamespaceRecords(resource.sourceId, page) : await api.portalGrantRecords(resource.sourceId, page)
      if (requestIds.current[resource.key] === requestId) setRecordsByResource(current => ({ ...current, [resource.key]: result.records }))
    } catch (error) {
      if (requestIds.current[resource.key] === requestId) notify(error instanceof Error ? error.message : '解析记录加载失败')
    } finally {
      if (requestIds.current[resource.key] === requestId) setLoadingByResource(current => ({ ...current, [resource.key]: false }))
    }
  }

  useEffect(() => {
    if (!selected) return
    if (isPortalResourceManageable(selected)) void load(selected)
    else {
      requestIds.current[selected.key] = (requestIds.current[selected.key] ?? 0) + 1
      setLoadingByResource(current => ({ ...current, [selected.key]: false }))
      setEditing(undefined)
    }
  }, [selected?.key, selected?.status])
  async function save(input: DnsRecordInput) {
    if (!editing) return
    const { resource, record } = editing
    requestIds.current[resource.key] = (requestIds.current[resource.key] ?? 0) + 1
    setLoadingByResource(current => ({ ...current, [resource.key]: false }))
    try {
      const result = resource.kind === 'namespace' ? record ? await api.portalUpdateRecord(resource.sourceId, record.id, input) : await api.portalCreateRecord(resource.sourceId, input) : record ? await api.portalUpdateGrantRecord(resource.sourceId, record.id, input) : await api.portalCreateGrantRecord(resource.sourceId, input)
      if (record) setRecordsByResource(current => { const page = current[resource.key] ?? emptyRecordsPage; return { ...current, [resource.key]: { ...page, items: upsertPortalRecord(page.items, result.record) } } })
      setEditing(undefined)
      if (!record) await load(resource, 1)
      notify('解析记录已保存')
    } catch (error) { notify(error instanceof Error ? error.message : '保存失败') }
  }
  async function remove(resource: PortalResource, record: PortalRecord) {
    if (!window.confirm(`确认删除 ${record.host} ${record.type} 记录？`)) return
    const currentPage = recordsByResource[resource.key]?.page ?? 1
    requestIds.current[resource.key] = (requestIds.current[resource.key] ?? 0) + 1
    setLoadingByResource(current => ({ ...current, [resource.key]: false }))
    try {
      if (resource.kind === 'namespace') await api.portalDeleteRecord(resource.sourceId, record.id); else await api.portalDeleteGrantRecord(resource.sourceId, record.id)
      await load(resource, currentPage)
      notify('解析记录已删除')
    } catch (error) { notify(error instanceof Error ? error.message : '删除失败') }
  }
  async function toggleRenewal() { if (!selected) return; try { await api.portalSetRenewal(selected.kind, selected.sourceId, !selected.autoRenew); if (await onChanged()) notify('自动续费设置已更新') } catch (error) { notify(error instanceof Error ? error.message : '设置更新失败') } }
  if (!resources.length) return <EmptyState title="还没有已生效的解析服务" description="付款确认或主域名授权批准后，解析资源会显示在这里。" />
  const manageable = isPortalResourceManageable(selected)
  return <><section className="panel dns-workspace"><div className="dns-toolbar"><div className="domain-selector"><span>{selected?.kind === 'grant' ? <Globe2 size={17} /> : <Server size={17} />}</span><select value={selected?.key} onChange={event => setSelectedId(event.target.value)}>{resources.map(item => <option key={item.key} value={item.key}>{item.fqdn}{item.kind === 'grant' ? ' · 主域名授权' : ''}</option>)}</select><Badge value={selected?.status ?? 'active'} /></div><Button variant="primary" icon={<CirclePlus size={16} />} disabled={!manageable} onClick={() => selected && setEditing({ resource: selected, record: null })}>添加记录</Button></div><Pagination {...pagination} onPageChange={onPageChange} /><div className="dns-summary"><div><span>{selected?.kind === 'grant' ? '主域名' : '命名空间'}</span><strong>{selected?.fqdn}</strong></div><div><span>记录数量</span><strong>{manageable ? `${recordPage.total} 条` : '-'}</strong></div><div><span>到期时间</span><strong>{portalExpiryText(selected?.expiresAt)}</strong></div><div><span>自动续费</span>{selected && <Toggle checked={selected.autoRenew} onChange={toggleRenewal} label={selected.autoRenew ? '已开启' : '已关闭'} />}</div></div>{!manageable ? <EmptyState title="解析管理已暂停" description="订阅到期后已锁定变更。开启自动续费并完成续费订单后会自动恢复。" /> : loading ? <div className="skeleton-list"><i /><i /><i /></div> : records.length ? <div className="table-scroll"><table><thead><tr><th>类型</th><th>主机记录</th><th>记录值</th><th>TTL</th><th>优先级</th><th>操作</th></tr></thead><tbody>{records.map(record => <tr key={record.id}><td data-label="类型"><span className="record-type">{record.type}</span></td><td data-label="主机记录"><code>{record.host}</code></td><td data-label="记录值"><span className="record-value">{record.value}</span></td><td data-label="TTL">{record.ttl}</td><td data-label="优先级">{record.priority ?? '-'}</td><td data-label="操作"><div className="row-actions"><Button variant="ghost" onClick={() => selected && setEditing({ resource: selected, record })}>编辑</Button><button className="icon-button icon-button--danger" aria-label={`删除 ${record.host}`} title="删除记录" onClick={() => selected && remove(selected, record)}><Trash2 size={16} /></button></div></td></tr>)}</tbody></table></div> : <EmptyState title="还没有解析记录" description="添加第一条记录后会同步到平台托管的阿里云 Zone。" />}{manageable && <Pagination page={recordPage.page} totalPages={recordPage.totalPages} total={recordPage.total} onPageChange={page => selected && load(selected, page)} />}</section>{editing && <RecordModal record={editing.record} namespace={editing.resource.fqdn} onClose={() => setEditing(undefined)} onSave={save} />}</>
}

function RecordModal({ record, namespace, onClose, onSave }: { record: PortalRecord | null; namespace: string; onClose: () => void; onSave: (input: DnsRecordInput) => Promise<void> }) {
  const [type, setType] = useState<DnsRecordType>(record?.type ?? 'A'); const [host, setHost] = useState(record?.host ?? '@'); const [value, setValue] = useState(record?.value ?? ''); const [ttl, setTtl] = useState(record?.ttl ?? 600); const [priority, setPriority] = useState(record?.priority ?? 10); const [loading, setLoading] = useState(false)
  return <Modal title={record ? '编辑解析记录' : '添加解析记录'} description={`命名空间 ${namespace}`} onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" loading={loading} disabled={!host.trim() || !value.trim()} onClick={async () => { setLoading(true); try { await onSave({ type, host: host.trim(), value: value.trim(), ttl, ...(['MX'].includes(type) ? { priority } : {}) }) } finally { setLoading(false) } }}>保存记录</Button></>}><div className="form-grid"><Field label="记录类型"><select value={type} onChange={event => setType(event.target.value as DnsRecordType)}>{['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'CAA'].map(item => <option key={item}>{item}</option>)}</select></Field><Field label="主机记录" hint={`@ 表示 ${namespace}，www 表示 www.${namespace}`}><input value={host} onChange={event => setHost(event.target.value)} placeholder="@ 或 www" /></Field><Field label="记录值"><input value={value} onChange={event => setValue(event.target.value)} placeholder="请输入记录值" /></Field><Field label="TTL"><select value={ttl} onChange={event => setTtl(Number(event.target.value))}>{[60, 600, 1800, 3600, 43200, 86400].map(item => <option key={item} value={item}>{item} 秒</option>)}</select></Field>{type === 'MX' && <Field label="优先级"><input type="number" min="0" max="65535" value={priority} onChange={event => setPriority(Number(event.target.value))} /></Field>}</div></Modal>
}

function PortalGrants({ domains, plans, domainPagination, onDomainPageChange, grants, pagination, onPageChange, capabilities, onChanged, notify }: { domains: PortalDomain[]; plans: Plan[]; domainPagination: PortalPageMeta; onDomainPageChange: (page: number) => Promise<void>; grants: RootGrant[]; pagination: PortalPageMeta; onPageChange: (page: number) => void; capabilities: PaymentCapabilities; onChanged: () => Promise<boolean>; notify: (value: string) => void }) {
  const occupied = useMemo(() => new Set(grants.filter(item => ['requested', 'approved', 'active', 'suspended'].includes(item.status)).map(item => item.domainId)), [grants]); const choices = useMemo(() => domains.filter(item => !occupied.has(item.id)), [domains, occupied])
  const [domainId, setDomainId] = useState(choices[0]?.id ?? ''); const [planId, setPlanId] = useState(plans[0]?.id ?? ''); const [useCase, setUseCase] = useState(''); const [contact, setContact] = useState(''); const [cycle, setCycle] = useState<BillingCycle>('yearly'); const [paymentMethod, setPaymentMethod] = useState<'alipay' | 'offline'>('offline'); const [loading, setLoading] = useState(false)
  const alipayAvailable = capabilities.paymentMethods.includes('alipay')
  useEffect(() => { if (!choices.some(item => item.id === domainId)) setDomainId(choices[0]?.id ?? '') }, [choices, domainId])
  useEffect(() => { if (!plans.some(item => item.id === planId)) setPlanId(plans[0]?.id ?? '') }, [plans, planId])
  useEffect(() => { if (!alipayAvailable) setPaymentMethod('offline') }, [alipayAvailable])
  const plan = plans.find(item => item.id === planId) ?? plans[0]; const price = plan?.[cycle === 'monthly' ? 'monthlyPrice' : 'yearlyPrice'] ?? 0
  async function submit(event: React.FormEvent) { event.preventDefault(); if (!domainId || !plan || !useCase.trim() || !contact.trim()) return; setLoading(true); try { await api.portalRequestGrant(domainId, plan.id, useCase.trim(), contact.trim(), cycle, paymentMethod); const refreshed = await onChanged(); setUseCase(''); setContact(''); if (refreshed) notify('主域名授权申请已提交') } catch (error) { notify(error instanceof Error ? error.message : '申请提交失败') } finally { setLoading(false) } }
  return <div className="grant-layout"><section className="panel grant-form-panel"><header className="panel__header"><div><h2>申请主域名授权</h2><p>批准后生成主域名月付或年付订单，付款确认后生效。</p></div><span className="price-chip">¥{price}/{cycle === 'monthly' ? '月' : '年'}</span></header><form className="grant-form" onSubmit={submit}><Field label="主域名"><select value={domainId} onChange={event => setDomainId(event.target.value)}>{choices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><Pagination {...domainPagination} onPageChange={onDomainPageChange} /><div className="form-grid"><Field label="解析套餐"><select value={plan?.id ?? ''} onChange={event => setPlanId(event.target.value)}>{plans.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><Field label="订阅周期"><select value={cycle} onChange={event => setCycle(event.target.value as BillingCycle)}><option value="monthly">按月</option><option value="yearly">按年</option></select></Field><Field label="付款方式"><select value={paymentMethod} onChange={event => setPaymentMethod(event.target.value as 'alipay' | 'offline')}><option value="offline">线下付款</option>{alipayAvailable && <option value="alipay">支付宝</option>}</select></Field></div>{plan && <div className="plan-editor__limit"><span>{plan.description}</span><strong>{plan.recordLimit === null ? '无限解析' : `${plan.recordLimit} 条解析`} · {plan.maxHostDepth === null ? '无限层级' : `${plan.maxHostDepth} 级下级主机`}</strong></div>}<Field label="用途"><textarea rows={4} value={useCase} onChange={event => setUseCase(event.target.value)} placeholder="填写业务用途" /></Field><Field label="联系人"><input value={contact} onChange={event => setContact(event.target.value)} placeholder="姓名、邮箱或手机号" /></Field><Button variant="primary" loading={loading} disabled={!choices.length || !plan || !useCase.trim() || !contact.trim()} type="submit">提交申请</Button></form></section><section className="panel table-panel grant-history"><div className="panel__header"><div><h2>申请记录</h2><p>有效授权对同一主域名保持独占。</p></div></div>{grants.length ? <div className="table-scroll"><table><thead><tr><th>主域名</th><th>用途</th><th>订阅</th><th>状态</th><th>提交时间</th></tr></thead><tbody>{grants.map(grant => <tr key={grant.id}><td data-label="主域名"><strong>{grant.domainName}</strong></td><td data-label="用途">{grant.useCase}</td><td data-label="订阅">{grant.cycle === 'monthly' ? '月付' : '年付'} · {grant.paymentMethod === 'alipay' ? '支付宝' : '线下'}</td><td data-label="状态"><Badge value={grant.status} /></td><td data-label="提交时间">{String(grant.createdAt ?? '-')}</td></tr>)}</tbody></table></div> : <EmptyState title="还没有申请记录" description="提交用途与联系人后，管理员会在后台审批。" />}<Pagination {...pagination} onPageChange={onPageChange} /></section></div>
}
