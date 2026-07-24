import { useEffect, useState } from 'react'
import { CircleDollarSign, CloudCog, ContactRound, KeyRound, LayoutDashboard, ReceiptText, RotateCcw, ServerCog } from 'lucide-react'
import { api, ApiError } from '../api/client'
import { AppShell, type NavItem } from '../components/AppShell'
import { LoginScreen } from '../components/LoginScreen'
import { Button, Toast } from '../components/Ui'
import { createDemoState } from '../data/seed'
import type { AdminOrderInput, AliyunAccount, AliyunZoneChoice, DnsRecord, DomainAsset, DomainRemovalDnsAction, ImportDomainsResult, PlatformState, PlanKind, RootGrant } from '../domain/types'
import { AdminCustomers } from '../pages/admin/AdminCustomers'
import { AdminDashboard } from '../pages/admin/AdminDashboard'
import { AdminDns } from '../pages/admin/AdminDns'
import { AdminDomains, type AccountDraft } from '../pages/admin/AdminDomains'
import { AdminGrants } from '../pages/admin/AdminGrants'
import { AdminOrders } from '../pages/admin/AdminOrders'
import { AdminPlans } from '../pages/admin/AdminPlans'
import { mutateThenRefresh } from '../pages/admin/accountSelection'
import { loadState, reduceState, saveState } from '../state/store'

const items: NavItem[] = [
  { id: 'dashboard', label: '经营总览', icon: <LayoutDashboard size={17} /> }, { id: 'domains', label: '域名资产', icon: <CloudCog size={17} /> },
  { id: 'orders', label: '订单管理', icon: <ReceiptText size={17} /> }, { id: 'customers', label: '客户管理', icon: <ContactRound size={17} /> },
  { id: 'dns', label: 'DNS 解析', icon: <ServerCog size={17} /> }, { id: 'grants', label: '主域名授权', icon: <KeyRound size={17} /> },
  { id: 'plans', label: '套餐计费', icon: <CircleDollarSign size={17} /> },
]
const meta: Record<string, { title: string; subtitle: string }> = {
  dashboard: { title: '经营总览', subtitle: '聚焦待办、收入与解析服务运行状态。' }, domains: { title: '域名资产', subtitle: '管理多账号域名来源与已选入池的云解析 DNS 域名。' },
  orders: { title: '订单管理', subtitle: '处理客户订单、在线支付状态与线下收款确认。' }, customers: { title: '客户管理', subtitle: '查看客户资料、服务与交易关系。' },
  dns: { title: 'DNS 解析', subtitle: '维护主域名记录并追踪同步来源。' }, grants: { title: '主域名授权', subtitle: '审批客户申请，并维护主域名独占授权状态。' },
  plans: { title: '套餐计费', subtitle: '管理月付、年付默认价格与记录额度。' },
}

export function removeDomainFromState(state: PlatformState, domainId: string): PlatformState {
  return { ...state, domains: state.domains.filter(domain => domain.id !== domainId) }
}

export function AdminApp({ initialState }: { initialState?: PlatformState }) {
  const [state, setState] = useState(() => initialState ?? loadState())
  const [authStatus, setAuthStatus] = useState<'checking' | 'offline' | 'unauthenticated' | 'authenticated'>(initialState ? 'offline' : 'checking')
  const [loginError, setLoginError] = useState(''); const [page, setPage] = useState('dashboard'); const [selectedDomainId, setSelectedDomainId] = useState<string>()
  const [toast, setToast] = useState(''); const [mobileOpen, setMobileOpen] = useState(false); const [grants, setGrants] = useState<RootGrant[]>([]); const [accounts, setAccounts] = useState<AliyunAccount[]>([])
  useEffect(() => { if (initialState) return; let active = true; api.getSession().then(() => Promise.all([api.getBootstrap(), api.listAliyunAccounts()])).then(([remote, sources]) => { if (active) { setState(remote); setAccounts(sources); setAuthStatus('authenticated') } }).catch(error => { if (active) setAuthStatus(error instanceof ApiError && error.status === 401 ? 'unauthenticated' : 'offline') }); return () => { active = false } }, [initialState])
  useEffect(() => { if (!initialState && authStatus === 'offline') saveState(state) }, [state, initialState, authStatus])
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(''), 3200); return () => window.clearTimeout(timer) }, [toast])
  useEffect(() => { if (authStatus === 'authenticated' && page === 'grants') api.getRootGrants().then(setGrants).catch(error => setToast(error instanceof Error ? error.message : '授权列表加载失败')) }, [authStatus, page])
  useEffect(() => { if (authStatus === 'authenticated' && page === 'domains') api.listAliyunAccounts().then(setAccounts).catch(error => setToast(error instanceof Error ? error.message : '账号列表加载失败')) }, [authStatus, page])
  async function dispatch(action: Parameters<typeof reduceState>[1], message?: string) { if (authStatus !== 'authenticated') { setState(current => reduceState(current, action)); if (message) setToast(message); return } try { let next = state; if (action.type === 'save-record') next = await api.saveRecord(action.record); else if (action.type === 'delete-record') { const record = state.records.find(item => item.id === action.recordId); next = record ? await api.deleteRecord(record.domainId, record.id) : state } else if (action.type === 'update-plan') next = await api.updatePlan(action.plan, action.monthlyPrice, action.yearlyPrice); setState(next); if (message) setToast(message) } catch (error) { setToast(error instanceof Error ? error.message : '操作失败，请重试') } }
  async function createAdminOrder(input: AdminOrderInput) { if (authStatus !== 'authenticated') { const error = new Error('当前未连接管理服务，无法创建订单'); setToast(error.message); throw error } try { const next = await api.createAdminOrder(input); setState(next); setToast('代客订单已创建，等待确认收款') } catch (error) { setToast(error instanceof Error ? error.message : '订单创建失败'); throw error } }
  async function confirmOrder(orderId: string) { if (authStatus !== 'authenticated') { const error = new Error('当前未连接管理服务，无法确认收款'); setToast(error.message); throw error } try { const next = await api.confirmPayment(orderId); setState(next); setToast('收款已确认，解析服务已生效') } catch (error) { setToast(error instanceof Error ? error.message : '确认收款失败'); throw error } }
  async function cancelOrder(orderId: string) { if (authStatus !== 'authenticated') { const error = new Error('当前未连接管理服务，无法取消订单'); setToast(error.message); throw error } try { const next = await api.cancelOrder(orderId); setState(next); setToast('订单已取消，已释放未付款资源') } catch (error) { setToast(error instanceof Error ? error.message : '取消订单失败'); throw error } }
  async function refreshDomainAssets() { const [nextState, nextAccounts] = await Promise.all([api.getBootstrap(), api.listAliyunAccounts()]); setState(nextState); setAccounts(nextAccounts) }
  async function accountMutation<Result>(mutation: () => Promise<Result>, success: string) { const outcome = await mutateThenRefresh(mutation, refreshDomainAssets); setToast(outcome.refreshError ? `操作成功但列表刷新失败：${outcome.refreshError.message}` : success); return outcome.result }
  async function saveAccount(account: AliyunAccount | null, draft: AccountDraft) { try { await accountMutation(async () => { if (!account) return api.createAliyunAccount(draft); if (draft.name !== account.name) await api.updateAliyunAccount(account.id, { name: draft.name }); if (draft.accessKeyId || draft.accessKeySecret) await api.updateAliyunAccount(account.id, { accessKeyId: draft.accessKeyId, accessKeySecret: draft.accessKeySecret }); return account }, account ? '阿里云账号已更新' : '阿里云账号已添加') } catch (error) { setToast(error instanceof Error ? error.message : '账号保存失败'); throw error } }
  async function testAccount(account: AliyunAccount) { try { await accountMutation(() => api.testAliyunAccount(account.id), `${account.name} 连接正常`) } catch (error) { setToast(error instanceof Error ? error.message : '连接测试失败'); throw error } }
  async function setAccountStatus(account: AliyunAccount, status: 'connected' | 'disabled') { try { await accountMutation(() => api.setAliyunAccountStatus(account.id, status), status === 'disabled' ? '账号已停用' : '账号已启用') } catch (error) { setToast(error instanceof Error ? error.message : '账号状态更新失败'); throw error } }
  async function deleteAccount(account: AliyunAccount) { try { await accountMutation(() => api.deleteAliyunAccount(account.id), '账号已删除') } catch (error) { setToast(error instanceof Error ? error.message : '账号删除失败'); throw error } }
  async function syncAccount(account: AliyunAccount) { try { await accountMutation(() => api.syncAliyunAccount(account.id), `${account.name} 已同步`) } catch (error) { setToast(error instanceof Error ? error.message : '同步失败'); throw error } }
  async function loadZones(account: AliyunAccount): Promise<AliyunZoneChoice[]> { return api.listAliyunZones(account.id) }
  async function importDomains(account: AliyunAccount, remoteIds: string[]): Promise<ImportDomainsResult> { try { const outcome = await mutateThenRefresh(() => api.importAliyunDomains(account.id, remoteIds), refreshDomainAssets); setToast(outcome.refreshError ? `操作成功但列表刷新失败：${outcome.refreshError.message}` : `已导入 ${outcome.result.imported.length} 个，重连 ${outcome.result.reconnected.length} 个，恢复 ${outcome.result.restored.length} 个域名`); return outcome.result } catch (error) { setToast(error instanceof Error ? error.message : '域名导入失败'); throw error } }
  async function removeDomain(domain: DomainAsset, dnsAction: DomainRemovalDnsAction) { try { const success = dnsAction === 'delete' ? `${domain.name} 的线上解析已删除并移出域名池` : `${domain.name} 已移出，线上解析已保留`; const outcome = await mutateThenRefresh(async () => { await api.removeDomainAsset(domain.id, dnsAction); setState(current => removeDomainFromState(current, domain.id)) }, refreshDomainAssets); setToast(outcome.refreshError ? `${success}，但列表刷新失败，请重新进入域名资产` : success) } catch (error) { setToast(error instanceof Error ? error.message : '域名移除失败'); throw error } }
  async function login(email: string, password: string) { setLoginError(''); try { await api.login(email, password); const [nextState, nextAccounts] = await Promise.all([api.getBootstrap(), api.listAliyunAccounts()]); setState(nextState); setAccounts(nextAccounts); setAuthStatus('authenticated') } catch (error) { setLoginError(error instanceof Error ? error.message : '登录失败，请重试') } }
  async function logout() { try { await api.logout() } finally { setAuthStatus('unauthenticated'); setState(createDemoState()); setPage('dashboard') } }
  async function grantAction(id: string, action: 'approve' | 'reject' | 'suspend' | 'revoke') { try { await api.updateRootGrant(id, action); const [nextGrants, nextState] = await Promise.all([api.getRootGrants(), api.getBootstrap()]); setGrants(nextGrants); setState(nextState); setToast('授权状态已更新') } catch (error) { setToast(error instanceof Error ? error.message : '授权操作失败') } }
  if (authStatus === 'checking') return <LoginScreen checking onLogin={login} />
  if (authStatus === 'unauthenticated') return <LoginScreen error={loginError} onLogin={login} />
  const content = page === 'dashboard' ? <AdminDashboard state={state} onNavigate={setPage} /> : page === 'domains' ? <AdminDomains state={state} accounts={accounts} onSaveAccount={saveAccount} onTestAccount={testAccount} onSetAccountStatus={setAccountStatus} onDeleteAccount={deleteAccount} onSyncAccount={syncAccount} onLoadZones={loadZones} onImportDomains={importDomains} onRemoveDomain={removeDomain} onOpenDns={id => { setSelectedDomainId(id); setPage('dns') }} /> : page === 'orders' ? <AdminOrders state={state} onConfirm={confirmOrder} onCancel={cancelOrder} onCreate={createAdminOrder} /> : page === 'customers' ? <AdminCustomers state={state} /> : page === 'dns' ? <AdminDns state={state} initialDomainId={selectedDomainId} onSave={(record: DnsRecord) => dispatch({ type: 'save-record', record }, '解析记录已保存')} onDelete={id => dispatch({ type: 'delete-record', recordId: id }, '解析记录已删除')} /> : page === 'grants' ? <AdminGrants grants={grants} onAction={grantAction} /> : <AdminPlans state={state} onSave={(plan: PlanKind, monthlyPrice, yearlyPrice) => dispatch({ type: 'update-plan', plan, monthlyPrice, yearlyPrice }, '套餐价格已更新')} />
  const actions = page === 'dashboard' && authStatus === 'offline' ? <Button variant="ghost" icon={<RotateCcw size={15} />} onClick={() => dispatch({ type: 'reset', state: createDemoState() }, '演示数据已恢复')}>恢复演示数据</Button> : undefined
  return <><AppShell kind="admin" items={items} activePage={page} onPageChange={setPage} title={meta[page].title} subtitle={meta[page].subtitle} actions={actions} mobileOpen={mobileOpen} onMobileOpenChange={setMobileOpen} onLogout={authStatus === 'authenticated' ? logout : undefined} identity={{ name: '平台管理员', detail: '单管理员模式', avatar: '管' }}>{content}</AppShell>{toast && <Toast message={toast} onClose={() => setToast('')} />}</>
}
