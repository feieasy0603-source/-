import { Banknote, CirclePlus, Filter, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { AdminOrderInput, BillingCycle, Customer, DomainAsset, Order, OrderDetail, PlatformState } from '../../domain/types'
import { Badge, Button, EmptyState, Field, Modal, Pagination, ResultCount } from '../../components/Ui'

export function saleableDomains(domains: DomainAsset[], plan: 'root' | 'subdomain' = 'subdomain') {
  return domains.filter(domain => (domain.status === 'available' || (plan === 'subdomain' && domain.status === 'assigned')) && domain.sourceProvider === 'aliyun' && domain.sourceStatus === 'connected')
}

export function selectedSaleableDomainId(domains: DomainAsset[], currentId: string, plan: 'root' | 'subdomain' = 'subdomain') {
  const available = saleableDomains(domains, plan)
  return available.some(domain => domain.id === currentId) ? currentId : available[0]?.id ?? ''
}

export function matchingOrders(state: Pick<PlatformState, 'orders' | 'customers' | 'domains'>, query: string, filter: string) {
  const normalizedQuery = query.toLowerCase()
  return state.orders.filter(order => {
    const customer = state.customers.find(item => item.id === order.customerId)
    const domain = state.domains.find(item => item.id === order.domainId)
    const searchText = `${order.number}${customer?.company ?? order.customerCompany ?? ''}${domain?.name ?? order.domainName ?? ''}${order.serviceName}`.toLowerCase()
    return (filter === 'all' || order.status === filter) && searchText.includes(normalizedQuery)
  })
}

type OrderOptions = { customers: Customer[]; domains: DomainAsset[] }

export function AdminOrderModal({ state, onClose, onCreate, onSearchOptions }: { state: PlatformState; onClose: () => void; onCreate: (input: AdminOrderInput) => Promise<void>; onSearchOptions?: (query: string, kind: 'customers' | 'domains') => Promise<OrderOptions> }) {
  const [customerOptions, setCustomerOptions] = useState(state.customers.filter(item => item.status === 'active'))
  const [domainOptions, setDomainOptions] = useState(() => saleableDomains(state.domains))
  const [customerQuery, setCustomerQuery] = useState('')
  const [domainQuery, setDomainQuery] = useState('')
  const [customerId, setCustomerId] = useState(state.customers[0]?.id ?? '')
  const [domainId, setDomainId] = useState(domainOptions[0]?.id ?? '')
  const activePlans = state.plans.filter(item => item.status === 'active')
  const [planId, setPlanId] = useState(activePlans.find(item => item.kind === 'root')?.id ?? activePlans[0]?.id ?? '')
  const selectedPlan = activePlans.find(item => item.id === planId) ?? activePlans[0]
  const plan = selectedPlan?.kind ?? 'subdomain'
  const eligibleDomainOptions = saleableDomains(domainOptions, plan)
  const selectedDomainId = selectedSaleableDomainId(eligibleDomainOptions, domainId, plan)
  const [cycle, setCycle] = useState<BillingCycle>('yearly')
  const [prefix, setPrefix] = useState('')
  const [customPrice, setCustomPrice] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const defaultPrice = selectedPlan?.[cycle === 'monthly' ? 'monthlyPrice' : 'yearlyPrice'] ?? 0
  const selectedDomain = eligibleDomainOptions.find(domain => domain.id === selectedDomainId)
  useEffect(() => { if (!onSearchOptions) return; let active = true; const timer = window.setTimeout(() => { onSearchOptions(customerQuery, 'customers').then(result => { if (!active) return; setError(''); setCustomerOptions(result.customers); setCustomerId(current => result.customers.some(item => item.id === current) ? current : result.customers[0]?.id ?? '') }).catch(() => { if (active) setError('客户选项加载失败') }) }, 250); return () => { active = false; window.clearTimeout(timer) } }, [customerQuery, onSearchOptions])
  useEffect(() => { if (!onSearchOptions) return; let active = true; const timer = window.setTimeout(() => { onSearchOptions(domainQuery, 'domains').then(result => { if (!active) return; setError(''); const available = saleableDomains(result.domains); setDomainOptions(available); setDomainId(current => selectedSaleableDomainId(available, current)) }).catch(() => { if (active) setError('域名选项加载失败') }) }, 250); return () => { active = false; window.clearTimeout(timer) } }, [domainQuery, onSearchOptions])

  async function createOrder() {
    const normalizedPrefix = prefix.trim()
    const amount = customPrice.trim() === '' ? undefined : Number(customPrice)
    if (!customerId || !selectedDomainId || !selectedPlan || (plan === 'subdomain' && !/^[a-z0-9-]{2,30}$/i.test(normalizedPrefix)) || (amount !== undefined && (!Number.isFinite(amount) || amount < 0))) {
      setError('请完整填写订单信息')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await onCreate({ customerId, domainId: selectedDomainId, plan, planId: selectedPlan?.id, cycle, ...(plan === 'subdomain' ? { prefix: normalizedPrefix } : {}), ...(amount === undefined ? {} : { amount }) })
      onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '订单创建失败')
    } finally {
      setSubmitting(false)
    }
  }

  const close = () => { if (!submitting) onClose() }
  return <Modal title="后台代客下单" description="创建后订单进入待确认状态，确认收款后服务才会生效。" onClose={close} closeDisabled={submitting} footer={<><Button disabled={submitting} onClick={close}>取消</Button><Button variant="primary" loading={submitting} onClick={createOrder}>创建订单</Button></>}>
    <div className="form-grid"><Field label="客户"><div className="option-search"><input value={customerQuery} onChange={event => setCustomerQuery(event.target.value)} placeholder="搜索公司、姓名、邮箱或手机" /><select value={customerId} onChange={event => setCustomerId(event.target.value)}>{customerOptions.map(item => <option key={item.id} value={item.id}>{item.company} · {item.name}</option>)}</select></div></Field><Field label="可售域名"><div className="option-search"><input value={domainQuery} onChange={event => setDomainQuery(event.target.value)} placeholder="搜索域名" /><select value={selectedDomainId} onChange={event => setDomainId(event.target.value)}>{eligibleDomainOptions.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div></Field><Field label="套餐"><select value={selectedPlan?.id ?? ''} onChange={event => setPlanId(event.target.value)}>{activePlans.map(item => <option key={item.id} value={item.id}>{item.name} · {item.kind === 'root' ? '整域' : '二级域名'}</option>)}</select></Field><Field label="订阅周期"><select value={cycle} onChange={event => setCycle(event.target.value as BillingCycle)}><option value="monthly">按月</option><option value="yearly">按年</option></select></Field>{plan === 'subdomain' && <Field label="二级域名前缀" hint={selectedDomain ? `${prefix || 'yourname'}.${selectedDomain.name}` : undefined}><input value={prefix} onChange={event => setPrefix(event.target.value.replace(/[^a-z0-9-]/gi, ''))} placeholder="例如 docs" /></Field>}<Field label="成交价" hint={`留空使用套餐价 ¥${defaultPrice}`}><input type="number" min="0" value={customPrice} onChange={event => setCustomPrice(event.target.value)} placeholder={String(defaultPrice)} /></Field></div>{error && <div className="inline-error" role="alert">{error}</div>}
  </Modal>
}

export function AdminOrders({ state, editable = true, onConfirm, onCancel, onCreate, onLoadDetail, onRevealProof, pagination, onPageChange, onSearch, onSearchOptions }: { state: PlatformState; editable?: boolean; onConfirm: (orderId: string) => Promise<void>; onCancel: (orderId: string) => Promise<void>; onCreate: (input: AdminOrderInput) => Promise<void>; onLoadDetail?: (orderId: string) => Promise<OrderDetail>; onRevealProof?: (orderId: string) => Promise<string | null>; pagination?: { page: number; totalPages: number; total: number }; onPageChange?: (page: number, query: string, status: string) => void; onSearch?: (query: string, status: string) => void; onSearchOptions?: (query: string, kind: 'customers' | 'domains') => Promise<OrderOptions> }) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [confirming, setConfirming] = useState<Order | null>(null)
  const [cancelling, setCancelling] = useState<Order | null>(null)
  const [creating, setCreating] = useState(false)
  const [detail, setDetail] = useState<OrderDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState('')
  const [revealedProof, setRevealedProof] = useState<string | null | undefined>(undefined)
  const [busyAction, setBusyAction] = useState<'confirm' | 'cancel' | null>(null)
  const [actionError, setActionError] = useState('')
  const customer = (id: string) => state.customers.find(item => item.id === id)
  const domain = (id: string) => state.domains.find(item => item.id === id)
  const rows = useMemo(() => matchingOrders(state, query, filter), [state, query, filter])
  useEffect(() => { if (!onSearch) return; const timer = window.setTimeout(() => onSearch(query, filter), 300); return () => window.clearTimeout(timer) }, [query, filter])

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
  async function openDetail(order: Order) { if (!onLoadDetail) return; setDetailLoading(order.id); setActionError(''); try { setDetail(await onLoadDetail(order.id)); setRevealedProof(undefined) } catch (caught) { setActionError(caught instanceof Error ? caught.message : '订单详情加载失败') } finally { setDetailLoading('') } }
  return <>
    <section className="panel table-panel">
      <div className="table-toolbar"><div className="table-toolbar__primary"><div className="search-box"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索订单号、客户或域名" aria-label="搜索订单" /></div><ResultCount total={pagination?.total ?? rows.length} /></div><div className="toolbar-actions"><div className="select-wrap"><Filter size={15} /><select value={filter} onChange={event => setFilter(event.target.value)} aria-label="按状态筛选"><option value="all">全部状态</option><option value="pending">待付款</option><option value="review">待确认</option><option value="active">已生效</option></select></div>{editable && <Button variant="primary" icon={<CirclePlus size={16} />} disabled={Boolean(busyAction)} onClick={() => setCreating(true)}>代客下单</Button>}</div></div>
      {rows.length ? <div className="table-scroll"><table><thead><tr><th>订单</th><th>客户 / 域名</th><th>套餐</th><th>来源</th><th>金额</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead><tbody>{rows.map(order => <tr key={order.id}><td data-label="订单"><strong className="order-number">{order.number}</strong></td><td data-label="客户 / 域名"><div className="stacked-cell"><strong>{customer(order.customerId)?.company ?? order.customerCompany}</strong><span>{domain(order.domainId)?.name ?? order.domainName}</span></div></td><td data-label="套餐"><div className="stacked-cell"><strong>{order.planName ?? (order.plan === 'root' ? '主域名解析' : '二级域名解析')}</strong><span>{order.cycle === 'yearly' ? '年付' : '月付'}</span></div></td><td data-label="来源"><Badge value={order.source} /></td><td data-label="金额"><strong className="money">¥{order.amount}</strong></td><td data-label="状态"><div className="stacked-cell"><Badge value={order.status} />{order.paymentTransactionStatus === 'manual_review' && <Badge value="manual_review" />}</div></td><td data-label="创建时间">{order.createdAt}</td><td data-label="操作"><div className="row-actions"><Button variant="ghost" loading={detailLoading === order.id} onClick={() => void openDetail(order)}>查看详情</Button>{editable && order.status === 'review' && <Button variant="primary" disabled={Boolean(busyAction)} onClick={() => { setConfirming(order); setActionError('') }}>{order.paymentTransactionStatus === 'manual_review' ? '确认补开' : '确认收款'}</Button>}{editable && order.paymentTransactionStatus !== 'manual_review' && ['pending', 'review'].includes(order.status) && <Button variant="ghost" disabled={Boolean(busyAction)} onClick={() => { setCancelling(order); setActionError('') }}>取消订单</Button>}</div></td></tr>)}</tbody></table></div> : <EmptyState title="没有匹配的订单" description={query || filter !== 'all' ? '当前搜索和状态筛选下没有订单，请调整条件。' : '订单创建后会显示在这里。'} />}{pagination && onPageChange && <Pagination {...pagination} onPageChange={next => onPageChange(next, query, filter)} />}
    </section>

    {confirming && <Modal title={confirming.paymentTransactionStatus === 'manual_review' ? '复核支付宝异常支付' : '确认线下收款'} description={confirming.paymentTransactionStatus === 'manual_review' ? '确认账单金额和资源归属后补开服务；资源已被占用时系统仍会拒绝。' : '确认后将立即激活解析服务，操作会写入动态记录。'} onClose={closeConfirmation} closeDisabled={busyAction === 'confirm'} footer={<><Button disabled={Boolean(busyAction)} onClick={closeConfirmation}>暂不处理</Button><Button variant="primary" loading={busyAction === 'confirm'} icon={<Banknote size={16} />} onClick={() => runAction('confirm', confirming, onConfirm, () => setConfirming(null))}>{confirming.paymentTransactionStatus === 'manual_review' ? '确认补开服务' : `确认已收 ¥${confirming.amount}`}</Button></>}><div className="confirm-summary"><div><span>订单</span><strong>{confirming.number}</strong></div><div><span>客户</span><strong>{customer(confirming.customerId)?.company ?? confirming.customerCompany}</strong></div><div><span>域名</span><strong>{domain(confirming.domainId)?.name ?? confirming.domainName}</strong></div><div><span>付款凭证</span><strong>{confirming.paymentTransactionStatus === 'manual_review' ? '支付宝已收款，等待人工复核' : confirming.paymentProof}</strong></div></div>{actionError && <div className="inline-error" role="alert">{actionError}</div>}</Modal>}
    {cancelling && <Modal title="取消订单" description="仅未付款订单可以取消，已锁定的解析资源会随订单释放。" onClose={closeCancellation} closeDisabled={busyAction === 'cancel'} footer={<><Button disabled={Boolean(busyAction)} onClick={closeCancellation}>保留订单</Button><Button variant="danger" loading={busyAction === 'cancel'} onClick={() => runAction('cancel', cancelling, onCancel, () => setCancelling(null))}>确认取消</Button></>}><div className="confirm-summary"><div><span>订单</span><strong>{cancelling.number}</strong></div><div><span>解析服务</span><strong>{cancelling.serviceName}</strong></div><div><span>金额</span><strong>¥{cancelling.amount}</strong></div></div>{actionError && <div className="inline-error" role="alert">{actionError}</div>}</Modal>}
    {creating && <AdminOrderModal state={state} onClose={() => setCreating(false)} onCreate={onCreate} onSearchOptions={onSearchOptions} />}
    {detail && <Modal size="large" title={`订单 ${detail.order.number}`} description="订单、支付、退款及人工处理记录" onClose={() => setDetail(null)} footer={<Button onClick={() => setDetail(null)}>关闭</Button>}><div className="confirm-summary"><div><span>客户</span><strong>{detail.order.customerCompany} · {detail.order.customerName}</strong></div><div><span>联系方式</span><strong>{detail.order.email} · {detail.order.phone}</strong></div><div><span>解析服务</span><strong>{detail.order.serviceName}</strong></div><div><span>金额 / 状态</span><strong>¥{detail.order.amount} · {detail.order.paymentStatus}</strong></div><div><span>付款凭证</span><strong>{revealedProof === undefined ? detail.order.paymentProof ?? '未提交' : revealedProof ?? '无'}</strong>{onRevealProof && detail.order.paymentProof && revealedProof === undefined && <Button variant="ghost" onClick={async () => { if (!window.confirm('查看付款凭证原文会记录审计日志，确认继续？')) return; setRevealedProof(await onRevealProof(detail.order.id)) }}>确认并查看原文</Button>}</div></div><h3>支付流水</h3>{detail.transactions.length ? <div className="table-scroll"><table><thead><tr><th>渠道</th><th>交易号</th><th>状态</th><th>金额</th><th>实付时间</th></tr></thead><tbody>{detail.transactions.map(item => <tr key={item.id}><td data-label="渠道">{item.provider}</td><td data-label="交易号">{item.providerTradeNo}</td><td data-label="状态"><Badge value={item.status} /></td><td data-label="金额">¥{item.amount}{item.refundedAmount ? `（已退 ¥${item.refundedAmount}）` : ''}</td><td data-label="实付时间">{item.paidAt ?? '-'}</td></tr>)}</tbody></table></div> : <p>暂无支付流水</p>}<h3>退款记录</h3>{detail.refunds.length ? <div className="table-scroll"><table><thead><tr><th>退款请求号</th><th>支付宝交易号</th><th>金额</th><th>状态</th><th>通知时间</th></tr></thead><tbody>{detail.refunds.map(item => <tr key={item.id}><td data-label="退款请求号">{item.requestNumber}</td><td data-label="支付宝交易号">{item.tradeNumber}</td><td data-label="金额">{item.amount === null ? '-' : `¥${item.amount}`}</td><td data-label="状态">{item.status}</td><td data-label="通知时间">{item.receivedAt}</td></tr>)}</tbody></table></div> : <p>暂无退款记录</p>}<h3>完整支付事件</h3><div className="stacked-cell payment-event-list">{detail.events.map(item => <span key={item.id}>{item.createdAt} · {item.eventType} · {item.status}{item.requestId ? ` · ${item.requestId}` : ''}</span>)}{detail.events.length === 0 && <span>暂无支付事件</span>}</div></Modal>}
  </>
}
