import { useEffect, useMemo, useState } from 'react'
import { BarChart3, CircleDollarSign, CloudCog, ContactRound, Globe2, LayoutDashboard, ReceiptText, RotateCcw, ServerCog, ShoppingBag, WalletCards } from 'lucide-react'
import { AppShell, type NavItem } from './components/AppShell'
import { LoginScreen } from './components/LoginScreen'
import { Button, Toast } from './components/Ui'
import { createDemoState } from './data/seed'
import type { DnsRecord, Order, PlatformState, PlanKind, ViewMode } from './domain/types'
import { AdminCustomers } from './pages/admin/AdminCustomers'
import { AdminDashboard } from './pages/admin/AdminDashboard'
import { AdminDns } from './pages/admin/AdminDns'
import { AdminDomains } from './pages/admin/AdminDomains'
import { AdminOrders } from './pages/admin/AdminOrders'
import { AdminPlans } from './pages/admin/AdminPlans'
import { Marketplace } from './pages/customer/Marketplace'
import { MyDns } from './pages/customer/MyDns'
import { MyOrders } from './pages/customer/MyOrders'
import { syncAliyunDomains } from './services/aliyun'
import { loadState, reduceState, saveState } from './state/store'
import { api, ApiError } from './api/client'

const customerId = 'customer-1'

const adminItems: NavItem[] = [
  { id: 'dashboard', label: '经营总览', icon: <LayoutDashboard size={17} /> },
  { id: 'domains', label: '域名资产', icon: <CloudCog size={17} /> },
  { id: 'orders', label: '订单管理', icon: <ReceiptText size={17} /> },
  { id: 'customers', label: '客户管理', icon: <ContactRound size={17} /> },
  { id: 'dns', label: 'DNS 解析', icon: <ServerCog size={17} /> },
  { id: 'plans', label: '套餐计费', icon: <CircleDollarSign size={17} /> },
]

const customerItems: NavItem[] = [
  { id: 'marketplace', label: '服务市场', icon: <ShoppingBag size={17} /> },
  { id: 'my-dns', label: '我的解析', icon: <Globe2 size={17} /> },
  { id: 'my-orders', label: '订单中心', icon: <WalletCards size={17} /> },
]

const pageMeta: Record<string, { title: string; subtitle: string }> = {
  dashboard: { title: '经营总览', subtitle: '聚焦待办、收入与解析服务运行状态。' },
  domains: { title: '域名资产', subtitle: '同步统一阿里云账号中的云解析 DNS 域名池。' },
  orders: { title: '订单管理', subtitle: '处理客户自助、后台代客与自动续费订单。' },
  customers: { title: '客户管理', subtitle: '查看客户资料、服务与交易关系。' },
  dns: { title: 'DNS 解析', subtitle: '维护已生效服务的解析记录并追踪同步来源。' },
  plans: { title: '套餐计费', subtitle: '管理月付、年付默认价格与线下收款规则。' },
  marketplace: { title: '解析服务市场', subtitle: '选择套餐和域名，创建线下付款订单。' },
  'my-dns': { title: '我的解析', subtitle: '查看订阅状态、到期时间和自动续费设置。' },
  'my-orders': { title: '订单中心', subtitle: '提交付款凭证并跟踪管理员确认进度。' },
  'customer-dns': { title: '管理解析记录', subtitle: '修改将由平台统一同步至阿里云云解析。' },
}

export function App({ initialState, initialView = 'admin' }: { initialState?: PlatformState; initialView?: ViewMode }) {
  const [state, setState] = useState<PlatformState>(() => initialState ?? loadState())
  const [authStatus, setAuthStatus] = useState<'checking' | 'offline' | 'unauthenticated' | 'authenticated'>(initialState ? 'offline' : 'checking')
  const [loginError, setLoginError] = useState('')
  const [view, setView] = useState<ViewMode>(initialView)
  const [adminPage, setAdminPage] = useState('dashboard')
  const [customerPage, setCustomerPage] = useState('marketplace')
  const [selectedDomainId, setSelectedDomainId] = useState<string>()
  const [syncing, setSyncing] = useState(false)
  const [toast, setToast] = useState('')
  const [mobileOpen, setMobileOpen] = useState(false)
  const activePage = view === 'admin' ? adminPage : customerPage
  const meta = pageMeta[activePage]

  useEffect(() => {
    if (initialState) return
    let active = true
    api.getSession().then(() => api.getBootstrap()).then(remoteState => { if (active) { setState(remoteState); setAuthStatus('authenticated') } }).catch(error => {
      if (!active) return
      if (error instanceof ApiError && error.status === 401) setAuthStatus('unauthenticated')
      else setAuthStatus('offline')
    })
    return () => { active = false }
  }, [initialState])
  useEffect(() => { if (!initialState && authStatus === 'offline') saveState(state) }, [state, initialState, authStatus])
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(''), 3200); return () => window.clearTimeout(timer) }, [toast])

  async function dispatch(action: Parameters<typeof reduceState>[1], message?: string) {
    if (authStatus !== 'authenticated') {
      setState(current => reduceState(current, action))
      if (message) setToast(message)
      return
    }
    try {
      let next: PlatformState
      if (action.type === 'create-order') next = await api.createOrder(action.order)
      else if (action.type === 'submit-proof') next = await api.submitProof(action.orderId, action.proof)
      else if (action.type === 'confirm-payment') next = await api.confirmPayment(action.orderId)
      else if (action.type === 'toggle-renewal') next = await api.toggleRenewal(action.subscriptionId)
      else if (action.type === 'save-record') next = await api.saveRecord(action.record)
      else if (action.type === 'delete-record') { const record = state.records.find(item => item.id === action.recordId); next = record ? await api.deleteRecord(record.domainId, record.id) : state }
      else if (action.type === 'update-plan') next = await api.updatePlan(action.plan, action.monthlyPrice, action.yearlyPrice)
      else next = state
      setState(next)
      if (message) setToast(message)
    } catch (error) { setToast(error instanceof Error ? error.message : '操作失败，请重试') }
  }

  function switchView(next: ViewMode) {
    setView(next)
    setMobileOpen(false)
    if (next === 'admin') setAdminPage('dashboard')
    else setCustomerPage('marketplace')
  }

  async function sync() {
    setSyncing(true)
    try {
      if (authStatus === 'authenticated') setState(await api.syncDomains())
      else { const domains = await syncAliyunDomains(); await dispatch({ type: 'sync-domains', domains }) }
      setToast('阿里云域名池同步完成')
    } catch (error) { setToast(error instanceof Error ? error.message : '同步失败，请重试') } finally { setSyncing(false) }
  }

  async function addManualDomains(domains: string[]) {
    try {
      if (authStatus === 'authenticated') setState(await api.addManualDomains(domains))
      else await dispatch({ type: 'sync-domains', domains: domains.map(name => ({ remoteId: `manual:${name}`, name })) })
      setToast(`已添加 ${domains.length} 个域名`)
    } catch (error) { setToast(error instanceof Error ? error.message : '添加域名失败') }
  }

  async function login(email: string, password: string) {
    setLoginError('')
    try { await api.login(email, password); setState(await api.getBootstrap()); setAuthStatus('authenticated') }
    catch (error) { setLoginError(error instanceof Error ? error.message : '登录失败，请重试') }
  }

  async function logout() {
    try { await api.logout() } finally { setAuthStatus('unauthenticated'); setState(createDemoState()); setView('admin'); setAdminPage('dashboard') }
  }

  function openAdminDns(domainId: string) { setSelectedDomainId(domainId); setAdminPage('dns') }
  function openCustomerDns(domainId: string) { setSelectedDomainId(domainId); setCustomerPage('customer-dns') }
  const customerDomainIds = useMemo(() => state.subscriptions.filter(item => item.customerId === customerId).map(item => item.domainId), [state.subscriptions])

  const adminContent = adminPage === 'dashboard' ? <AdminDashboard state={state} onNavigate={setAdminPage} />
    : adminPage === 'domains' ? <AdminDomains state={state} syncing={syncing} onSync={sync} onAddManual={addManualDomains} onOpenDns={openAdminDns} />
      : adminPage === 'orders' ? <AdminOrders state={state} onConfirm={id => dispatch({ type: 'confirm-payment', orderId: id }, '收款已确认，解析服务已生效')} onCreate={(order: Order) => dispatch({ type: 'create-order', order }, '代客订单已创建')} />
        : adminPage === 'customers' ? <AdminCustomers state={state} />
          : adminPage === 'dns' ? <AdminDns state={state} initialDomainId={selectedDomainId} onSave={(record: DnsRecord) => dispatch({ type: 'save-record', record }, '解析记录已保存')} onDelete={id => dispatch({ type: 'delete-record', recordId: id }, '解析记录已删除')} />
            : <AdminPlans state={state} onSave={(plan: PlanKind, monthlyPrice, yearlyPrice) => dispatch({ type: 'update-plan', plan, monthlyPrice, yearlyPrice }, '套餐价格已更新')} />

  const customerContent = customerPage === 'marketplace' ? <Marketplace state={state} customerId={customerId} onCreate={order => { dispatch({ type: 'create-order', order }, '订单已创建，请提交线下付款信息'); setCustomerPage('my-orders') }} />
    : customerPage === 'my-dns' ? <MyDns state={state} customerId={customerId} onToggleRenewal={id => dispatch({ type: 'toggle-renewal', subscriptionId: id }, '自动续费设置已更新')} onManage={openCustomerDns} />
      : customerPage === 'customer-dns' ? <AdminDns state={state} initialDomainId={selectedDomainId} allowedDomainIds={customerDomainIds} onSave={record => dispatch({ type: 'save-record', record }, '解析记录已保存')} onDelete={id => dispatch({ type: 'delete-record', recordId: id }, '解析记录已删除')} />
        : <MyOrders state={state} customerId={customerId} onSubmitProof={(orderId, proof) => dispatch({ type: 'submit-proof', orderId, proof }, '付款信息已提交，等待管理员确认')} />

  const actions = view === 'admin' && adminPage === 'dashboard' && authStatus === 'offline' ? <Button variant="ghost" icon={<RotateCcw size={15} />} onClick={() => dispatch({ type: 'reset', state: createDemoState() }, '演示数据已恢复')}>恢复演示数据</Button>
    : view === 'customer' && customerPage === 'customer-dns' ? <Button onClick={() => setCustomerPage('my-dns')}>返回我的解析</Button> : undefined

  if (authStatus === 'checking') return <LoginScreen checking onLogin={login} />
  if (authStatus === 'unauthenticated') return <LoginScreen error={loginError} onLogin={login} />

  return <>
    <AppShell view={view} onViewChange={switchView} items={view === 'admin' ? adminItems : customerItems} activePage={activePage} onPageChange={view === 'admin' ? setAdminPage : setCustomerPage} title={meta.title} subtitle={meta.subtitle} actions={actions} mobileOpen={mobileOpen} onMobileOpenChange={setMobileOpen} onLogout={authStatus === 'authenticated' ? logout : undefined}>
      {view === 'admin' ? adminContent : customerContent}
    </AppShell>
    {toast && <Toast message={toast} onClose={() => setToast('')} />}
  </>
}
