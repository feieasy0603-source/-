import { Banknote, CirclePlus, Filter, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { AdminOrderInput, BillingCycle, DomainAsset, Order, PlanKind, PlatformState } from '../../domain/types'
import { Badge, Button, Field, Modal } from '../../components/Ui'

export function saleableDomains(domains: DomainAsset[]) {
  return domains.filter(domain => domain.status === 'available' && domain.sourceProvider === 'aliyun' && domain.sourceStatus === 'connected')
}

export function selectedSaleableDomainId(domains: DomainAsset[], currentId: string) {
  const available = saleableDomains(domains)
  return available.some(domain => domain.id === currentId) ? currentId : available[0]?.id ?? ''
}

export function matchingOrders(state: Pick<PlatformState, 'orders' | 'customers' | 'domains'>, query: string, filter: string) {
  const normalizedQuery = query.toLowerCase()
  return state.orders.filter(order => {
    const customer = state.customers.find(item => item.id === order.customerId)
    const domain = state.domains.find(item => item.id === order.domainId)
    const searchText = `${order.number}${customer?.company ?? ''}${domain?.name ?? ''}${order.serviceName}`.toLowerCase()
    return (filter === 'all' || order.status === filter) && searchText.includes(normalizedQuery)
  })
}

export function AdminOrderModal({ state, onClose, onCreate }: { state: PlatformState; onClose: () => void; onCreate: (input: AdminOrderInput) => Promise<void> }) {
  const [customerId, setCustomerId] = useState(state.customers[0]?.id ?? '')
  const availableDomains = saleableDomains(state.domains)
  const [domainId, setDomainId] = useState(availableDomains[0]?.id ?? '')
  const selectedDomainId = selectedSaleableDomainId(state.domains, domainId)
  const [plan, setPlan] = useState<PlanKind>('root')
  const [cycle, setCycle] = useState<BillingCycle>('yearly')
  const [prefix, setPrefix] = useState('')
  const [customPrice, setCustomPrice] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const defaultPrice = state.plans.find(item => item.id === plan)?.[cycle === 'monthly' ? 'monthlyPrice' : 'yearlyPrice'] ?? 0
  const selectedDomain = state.domains.find(domain => domain.id === selectedDomainId)

  async function createOrder() {
    const normalizedPrefix = prefix.trim()
    const amount = customPrice.trim() === '' ? undefined : Number(customPrice)
    if (!customerId || !selectedDomainId || (plan === 'subdomain' && !/^[a-z0-9-]{2,30}$/i.test(normalizedPrefix)) || (amount !== undefined && (!Number.isFinite(amount) || amount < 0))) {
      setError('请完整填写订单信息')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await onCreate({ customerId, domainId: selectedDomainId, plan, cycle, ...(plan === 'subdomain' ? { prefix: normalizedPrefix } : {}), ...(amount === undefined ? {} : { amount }) })
      onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '订单创建失败')
    } finally {
      setSubmitting(false)
    }
  }

  const close = () => { if (!submitting) onClose() }
  return <Modal title="后台代客下单" description="创建后订单进入待确认状态，确认收款后服务才会生效。" onClose={close} closeDisabled={submitting} footer={<><Button disabled={submitting} onClick={close}>取消</Button><Button variant="primary" loading={submitting} onClick={createOrder}>创建订单</Button></>}>
    <div className="form-grid"><Field label="客户"><select value={customerId} onChange={event => setCustomerId(event.target.value)}>{state.customers.filter(item => item.status === 'active').map(item => <option key={item.id} value={item.id}>{item.company} · {item.name}</option>)}</select></Field><Field label="可售域名"><select value={selectedDomainId} onChange={event => setDomainId(event.target.value)}>{availableDomains.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><Field label="套餐"><select value={plan} onChange={event => setPlan(event.target.value as PlanKind)}><option value="subdomain">二级域名解析</option><option value="root">主域名解析</option></select></Field><Field label="订阅周期"><select value={cycle} onChange={event => setCycle(event.target.value as BillingCycle)}><option value="monthly">按月</option><option value="yearly">按年</option></select></Field>{plan === 'subdomain' && <Field label="二级域名前缀" hint={selectedDomain ? `${prefix || 'yourname'}.${selectedDomain.name}` : undefined}><input value={prefix} onChange={event => setPrefix(event.target.value.replace(/[^a-z0-9-]/gi, ''))} placeholder="例如 docs" /></Field>}<Field label="成交价" hint={`留空使用默认价 ¥${defaultPrice}`}><input type="number" min="0" value={customPrice} onChange={event => setCustomPrice(event.target.value)} placeholder={String(defaultPrice)} /></Field></div>{error && <div className="inline-error" role="alert">{error}</div>}
  </Modal>
}

export function AdminOrders({ state, onConfirm, onCancel, onCreate }: { state: PlatformState; onConfirm: (orderId: string) => Promise<void>; onCancel: (orderId: string) => Promise<void>; onCreate: (input: AdminOrderInput) => Promise<void> }) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [confirming, setConfirming] = useState<Order | null>(null)
  const [cancelling, setCancelling] = useState<Order | null>(null)
  const [creating, setCreating] = useState(false)
  const [busyAction, setBusyAction] = useState<'confirm' | 'cancel' | null>(null)
  const [actionError, setActionError] = useState('')
  const customer = (id: string) => state.customers.find(item => item.id === id)
  const domain = (id: string) => state.domains.find(item => item.id === id)
  const rows = useMemo(() => matchingOrders(state, query, filter), [state, query, filter])

  async function runAction(action: 'confirm' | 'cancel', order: Order, work: (orderId: string) => Promise<void>, close: () => void) {
    setBusyAction(action)
    setActionError('')
    try {
      await work(order.id)
      close()
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : '订单操作失败')
    } finally {
      setBusyAction(null)
    }
  }

  const closeConfirmation = () => { if (!busyAction) setConfirming(null) }
  const closeCancellation = () => { if (!busyAction) setCancelling(null) }
  return <>
    <section className="panel table-panel">
      <div className="table-toolbar"><div className="search-box"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索订单号、客户或域名" aria-label="搜索订单" /></div><div className="toolbar-actions"><div className="select-wrap"><Filter size={15} /><select value={filter} onChange={event => setFilter(event.target.value)} aria-label="按状态筛选"><option value="all">全部状态</option><option value="pending">待付款</option><option value="review">待确认</option><option value="active">已生效</option></select></div><Button variant="primary" icon={<CirclePlus size={16} />} disabled={Boolean(busyAction)} onClick={() => setCreating(true)}>代客下单</Button></div></div>
      <div className="table-scroll"><table><thead><tr><th>订单</th><th>客户 / 域名</th><th>套餐</th><th>来源</th><th>金额</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead><tbody>{rows.map(order => <tr key={order.id}><td data-label="订单"><strong className="order-number">{order.number}</strong></td><td data-label="客户 / 域名"><div className="stacked-cell"><strong>{customer(order.customerId)?.company}</strong><span>{domain(order.domainId)?.name}</span></div></td><td data-label="套餐"><div className="stacked-cell"><strong>{order.plan === 'root' ? '主域名解析' : '二级域名解析'}</strong><span>{order.cycle === 'yearly' ? '年付' : '月付'}</span></div></td><td data-label="来源"><Badge value={order.source} /></td><td data-label="金额"><strong className="money">¥{order.amount}</strong></td><td data-label="状态"><Badge value={order.status} /></td><td data-label="创建时间">{order.createdAt}</td><td data-label="操作"><div className="row-actions">{order.status === 'review' && <Button variant="primary" disabled={Boolean(busyAction)} onClick={() => { setConfirming(order); setActionError('') }}>确认收款</Button>}{['pending', 'review'].includes(order.status) ? <Button variant="ghost" disabled={Boolean(busyAction)} onClick={() => { setCancelling(order); setActionError('') }}>取消订单</Button> : <Button variant="ghost">查看</Button>}</div></td></tr>)}</tbody></table></div>
    </section>

    {confirming && <Modal title="确认线下收款" description="确认后将立即激活解析服务，操作会写入动态记录。" onClose={closeConfirmation} closeDisabled={busyAction === 'confirm'} footer={<><Button disabled={Boolean(busyAction)} onClick={closeConfirmation}>暂不处理</Button><Button variant="primary" loading={busyAction === 'confirm'} icon={<Banknote size={16} />} onClick={() => runAction('confirm', confirming, onConfirm, () => setConfirming(null))}>确认已收 ¥{confirming.amount}</Button></>}><div className="confirm-summary"><div><span>订单</span><strong>{confirming.number}</strong></div><div><span>客户</span><strong>{customer(confirming.customerId)?.company}</strong></div><div><span>域名</span><strong>{domain(confirming.domainId)?.name}</strong></div><div><span>付款凭证</span><strong>{confirming.paymentProof}</strong></div></div>{actionError && <div className="inline-error" role="alert">{actionError}</div>}</Modal>}
    {cancelling && <Modal title="取消订单" description="仅未付款订单可以取消，已锁定的解析资源会随订单释放。" onClose={closeCancellation} closeDisabled={busyAction === 'cancel'} footer={<><Button disabled={Boolean(busyAction)} onClick={closeCancellation}>保留订单</Button><Button variant="danger" loading={busyAction === 'cancel'} onClick={() => runAction('cancel', cancelling, onCancel, () => setCancelling(null))}>确认取消</Button></>}><div className="confirm-summary"><div><span>订单</span><strong>{cancelling.number}</strong></div><div><span>解析服务</span><strong>{cancelling.serviceName}</strong></div><div><span>金额</span><strong>¥{cancelling.amount}</strong></div></div>{actionError && <div className="inline-error" role="alert">{actionError}</div>}</Modal>}
    {creating && <AdminOrderModal state={state} onClose={() => setCreating(false)} onCreate={onCreate} />}
  </>
}
