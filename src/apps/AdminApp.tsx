import { useEffect, useState } from 'react'
import { CircleDollarSign, CloudCog, ContactRound, KeyRound, LayoutDashboard, ReceiptText, RotateCcw, ServerCog } from 'lucide-react'
import { api, ApiError } from '../api/client'
import { AppShell, type NavItem } from '../components/AppShell'
import { LoginScreen } from '../components/LoginScreen'
import { Button, Toast } from '../components/Ui'
import { createDemoState } from '../data/seed'
import type { DnsRecord, Order, PlatformState, PlanKind, RootGrant } from '../domain/types'
import { AdminCustomers } from '../pages/admin/AdminCustomers'
import { AdminDashboard } from '../pages/admin/AdminDashboard'
import { AdminDns } from '../pages/admin/AdminDns'
import { AdminDomains } from '../pages/admin/AdminDomains'
import { AdminGrants } from '../pages/admin/AdminGrants'
import { AdminOrders } from '../pages/admin/AdminOrders'
import { AdminPlans } from '../pages/admin/AdminPlans'
import { syncAliyunDomains } from '../services/aliyun'
import { loadState, reduceState, saveState } from '../state/store'

const items: NavItem[] = [
  { id: 'dashboard', label: '经营总览', icon: <LayoutDashboard size={17} /> }, { id: 'domains', label: '域名资产', icon: <CloudCog size={17} /> },
  { id: 'orders', label: '订单管理', icon: <ReceiptText size={17} /> }, { id: 'customers', label: '客户管理', icon: <ContactRound size={17} /> },
  { id: 'dns', label: 'DNS 解析', icon: <ServerCog size={17} /> }, { id: 'grants', label: '主域名授权', icon: <KeyRound size={17} /> },
  { id: 'plans', label: '套餐计费', icon: <CircleDollarSign size={17} /> },
]
const meta: Record<string, { title: string; subtitle: string }> = {
  dashboard: { title: '经营总览', subtitle: '聚焦待办、收入与解析服务运行状态。' }, domains: { title: '域名资产', subtitle: '同步统一阿里云账号中的云解析 DNS 域名池。' },
  orders: { title: '订单管理', subtitle: '处理客户订单、在线支付状态与线下收款确认。' }, customers: { title: '客户管理', subtitle: '查看客户资料、服务与交易关系。' },
  dns: { title: 'DNS 解析', subtitle: '维护主域名记录并追踪同步来源。' }, grants: { title: '主域名授权', subtitle: '审批客户申请，并维护主域名独占授权状态。' },
  plans: { title: '套餐计费', subtitle: '管理月付、年付默认价格与记录额度。' },
}

export function AdminApp({ initialState }: { initialState?: PlatformState }) {
  const [state, setState] = useState(() => initialState ?? loadState())
  const [authStatus, setAuthStatus] = useState<'checking' | 'offline' | 'unauthenticated' | 'authenticated'>(initialState ? 'offline' : 'checking')
  const [loginError, setLoginError] = useState(''); const [page, setPage] = useState('dashboard'); const [selectedDomainId, setSelectedDomainId] = useState<string>()
  const [syncing, setSyncing] = useState(false); const [toast, setToast] = useState(''); const [mobileOpen, setMobileOpen] = useState(false); const [grants, setGrants] = useState<RootGrant[]>([])
  useEffect(() => { if (initialState) return; let active = true; api.getSession().then(() => api.getBootstrap()).then(remote => { if (active) { setState(remote); setAuthStatus('authenticated') } }).catch(error => { if (active) setAuthStatus(error instanceof ApiError && error.status === 401 ? 'unauthenticated' : 'offline') }); return () => { active = false } }, [initialState])
  useEffect(() => { if (!initialState && authStatus === 'offline') saveState(state) }, [state, initialState, authStatus])
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(''), 3200); return () => window.clearTimeout(timer) }, [toast])
  useEffect(() => { if (authStatus === 'authenticated' && page === 'grants') api.getRootGrants().then(setGrants).catch(error => setToast(error instanceof Error ? error.message : '授权列表加载失败')) }, [authStatus, page])
  async function dispatch(action: Parameters<typeof reduceState>[1], message?: string) { if (authStatus !== 'authenticated') { setState(current => reduceState(current, action)); if (message) setToast(message); return } try { let next = state; if (action.type === 'create-order') next = await api.createOrder(action.order); else if (action.type === 'confirm-payment') next = await api.confirmPayment(action.orderId); else if (action.type === 'save-record') next = await api.saveRecord(action.record); else if (action.type === 'delete-record') { const record = state.records.find(item => item.id === action.recordId); next = record ? await api.deleteRecord(record.domainId, record.id) : state } else if (action.type === 'update-plan') next = await api.updatePlan(action.plan, action.monthlyPrice, action.yearlyPrice); setState(next); if (message) setToast(message) } catch (error) { setToast(error instanceof Error ? error.message : '操作失败，请重试') } }
  async function sync() { setSyncing(true); try { if (authStatus === 'authenticated') setState(await api.syncDomains()); else await dispatch({ type: 'sync-domains', domains: await syncAliyunDomains() }); setToast('阿里云域名池同步完成') } catch (error) { setToast(error instanceof Error ? error.message : '同步失败，请重试') } finally { setSyncing(false) } }
  async function addManualDomains(domains: string[]) { try { if (authStatus === 'authenticated') setState(await api.addManualDomains(domains)); else await dispatch({ type: 'sync-domains', domains: domains.map(name => ({ remoteId: `manual:${name}`, name })) }); setToast(`已添加 ${domains.length} 个域名`) } catch (error) { setToast(error instanceof Error ? error.message : '添加域名失败') } }
  async function login(email: string, password: string) { setLoginError(''); try { await api.login(email, password); setState(await api.getBootstrap()); setAuthStatus('authenticated') } catch (error) { setLoginError(error instanceof Error ? error.message : '登录失败，请重试') } }
  async function logout() { try { await api.logout() } finally { setAuthStatus('unauthenticated'); setState(createDemoState()); setPage('dashboard') } }
  async function grantAction(id: string, action: 'approve' | 'reject' | 'suspend' | 'revoke') { try { await api.updateRootGrant(id, action); const [nextGrants, nextState] = await Promise.all([api.getRootGrants(), api.getBootstrap()]); setGrants(nextGrants); setState(nextState); setToast('授权状态已更新') } catch (error) { setToast(error instanceof Error ? error.message : '授权操作失败') } }
  if (authStatus === 'checking') return <LoginScreen checking onLogin={login} />
  if (authStatus === 'unauthenticated') return <LoginScreen error={loginError} onLogin={login} />
  const content = page === 'dashboard' ? <AdminDashboard state={state} onNavigate={setPage} /> : page === 'domains' ? <AdminDomains state={state} syncing={syncing} onSync={sync} onAddManual={addManualDomains} onOpenDns={id => { setSelectedDomainId(id); setPage('dns') }} /> : page === 'orders' ? <AdminOrders state={state} onConfirm={id => dispatch({ type: 'confirm-payment', orderId: id }, '收款已确认，解析服务已生效')} onCreate={(order: Order) => dispatch({ type: 'create-order', order }, '代客订单已创建')} /> : page === 'customers' ? <AdminCustomers state={state} /> : page === 'dns' ? <AdminDns state={state} initialDomainId={selectedDomainId} onSave={(record: DnsRecord) => dispatch({ type: 'save-record', record }, '解析记录已保存')} onDelete={id => dispatch({ type: 'delete-record', recordId: id }, '解析记录已删除')} /> : page === 'grants' ? <AdminGrants grants={grants} onAction={grantAction} /> : <AdminPlans state={state} onSave={(plan: PlanKind, monthlyPrice, yearlyPrice) => dispatch({ type: 'update-plan', plan, monthlyPrice, yearlyPrice }, '套餐价格已更新')} />
  const actions = page === 'dashboard' && authStatus === 'offline' ? <Button variant="ghost" icon={<RotateCcw size={15} />} onClick={() => dispatch({ type: 'reset', state: createDemoState() }, '演示数据已恢复')}>恢复演示数据</Button> : undefined
  return <><AppShell kind="admin" items={items} activePage={page} onPageChange={setPage} title={meta[page].title} subtitle={meta[page].subtitle} actions={actions} mobileOpen={mobileOpen} onMobileOpenChange={setMobileOpen} onLogout={authStatus === 'authenticated' ? logout : undefined} identity={{ name: '平台管理员', detail: '单管理员模式', avatar: '管' }}>{content}</AppShell>{toast && <Toast message={toast} onClose={() => setToast('')} />}</>
}
