import { Banknote, CirclePlus, Filter, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { BillingCycle, DomainAsset, Order, PlanKind, PlatformState } from '../../domain/types'
import { serviceNameFor } from '../../domain/rules'
import { Badge, Button, Field, Modal } from '../../components/Ui'

export function saleableDomains(domains: DomainAsset[]) {
  return domains.filter(domain => domain.status === 'available' && domain.sourceProvider === 'aliyun' && domain.sourceStatus === 'connected')
}

export function selectedSaleableDomainId(domains: DomainAsset[], currentId: string) {
  const available = saleableDomains(domains)
  return available.some(domain => domain.id === currentId) ? currentId : available[0]?.id ?? ''
}

export function AdminOrders({ state, onConfirm, onCreate }: { state: PlatformState; onConfirm: (orderId: string) => void; onCreate: (order: Order) => void }) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [confirming, setConfirming] = useState<Order | null>(null)
  const [creating, setCreating] = useState(false)
  const [customerId, setCustomerId] = useState(state.customers[0]?.id ?? '')
  const availableDomains = saleableDomains(state.domains)
  const [domainId, setDomainId] = useState(availableDomains[0]?.id ?? '')
  const selectedDomainId = selectedSaleableDomainId(state.domains, domainId)
  const [plan, setPlan] = useState<PlanKind>('root')
  const [cycle, setCycle] = useState<BillingCycle>('yearly')
  const [prefix, setPrefix] = useState('')
  const defaultPrice = state.plans.find(item => item.id === plan)?.[cycle === 'monthly' ? 'monthlyPrice' : 'yearlyPrice'] ?? 0
  const [customPrice, setCustomPrice] = useState('')
  const customer = (id: string) => state.customers.find(item => item.id === id)
  const domain = (id: string) => state.domains.find(item => item.id === id)
  const rows = useMemo(() => state.orders.filter(order => {
    const searchText = `${order.number}${customer(order.customerId)?.company}${domain(order.domainId)?.name}`.toLowerCase()
    return (filter === 'all' || order.status === filter) && searchText.includes(query.toLowerCase())
  }), [state.orders, state.customers, state.domains, query, filter])

  function createOrder() {
    if (!customerId || !selectedDomainId || (plan === 'subdomain' && !/^[a-z0-9-]{2,30}$/i.test(prefix.trim()))) return
    const timestamp = Date.now()
    onCreate({ id: `ord-${timestamp}`, number: `DNS${String(timestamp).slice(-11)}`, customerId, domainId: selectedDomainId, serviceName: serviceNameFor(plan, prefix, domain(selectedDomainId)?.name ?? ''), plan, cycle, amount: Number(customPrice) || defaultPrice, source: 'admin', status: 'pending', createdAt: new Date().toLocaleString('zh-CN', { hour12: false }).replaceAll('/', '-') })
    setCreating(false)
    setCustomPrice('')
    setPrefix('')
  }

  return <>
    <section className="panel table-panel">
      <div className="table-toolbar"><div className="search-box"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索订单号、客户或域名" aria-label="搜索订单" /></div><div className="toolbar-actions"><div className="select-wrap"><Filter size={15} /><select value={filter} onChange={event => setFilter(event.target.value)} aria-label="按状态筛选"><option value="all">全部状态</option><option value="pending">待付款</option><option value="review">待确认</option><option value="active">已生效</option></select></div><Button variant="primary" icon={<CirclePlus size={16} />} onClick={() => setCreating(true)}>代客下单</Button></div></div>
      <div className="table-scroll"><table><thead><tr><th>订单</th><th>客户 / 域名</th><th>套餐</th><th>来源</th><th>金额</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead><tbody>{rows.map(order => <tr key={order.id}><td data-label="订单"><strong className="order-number">{order.number}</strong></td><td data-label="客户 / 域名"><div className="stacked-cell"><strong>{customer(order.customerId)?.company}</strong><span>{domain(order.domainId)?.name}</span></div></td><td data-label="套餐"><div className="stacked-cell"><strong>{order.plan === 'root' ? '主域名解析' : '二级域名解析'}</strong><span>{order.cycle === 'yearly' ? '年付' : '月付'}</span></div></td><td data-label="来源"><Badge value={order.source} /></td><td data-label="金额"><strong className="money">¥{order.amount}</strong></td><td data-label="状态"><Badge value={order.status} /></td><td data-label="创建时间">{order.createdAt}</td><td data-label="操作">{order.status === 'review' ? <Button variant="primary" onClick={() => setConfirming(order)}>确认收款</Button> : <Button variant="ghost">查看</Button>}</td></tr>)}</tbody></table></div>
    </section>

    {confirming && <Modal title="确认线下收款" description="确认后将立即激活解析服务，操作会写入动态记录。" onClose={() => setConfirming(null)} footer={<><Button onClick={() => setConfirming(null)}>暂不处理</Button><Button variant="primary" icon={<Banknote size={16} />} onClick={() => { onConfirm(confirming.id); setConfirming(null) }}>确认已收 ¥{confirming.amount}</Button></>}><div className="confirm-summary"><div><span>订单</span><strong>{confirming.number}</strong></div><div><span>客户</span><strong>{customer(confirming.customerId)?.company}</strong></div><div><span>域名</span><strong>{domain(confirming.domainId)?.name}</strong></div><div><span>付款凭证</span><strong>{confirming.paymentProof}</strong></div></div></Modal>}

    {creating && <Modal title="后台代客下单" description="创建后订单进入待付款状态，确认收款后服务才会生效。" onClose={() => setCreating(false)} footer={<><Button onClick={() => setCreating(false)}>取消</Button><Button variant="primary" onClick={createOrder}>创建订单</Button></>}>
      <div className="form-grid"><Field label="客户"><select value={customerId} onChange={event => setCustomerId(event.target.value)}>{state.customers.filter(item => item.status === 'active').map(item => <option key={item.id} value={item.id}>{item.company} · {item.name}</option>)}</select></Field><Field label="可售域名"><select value={selectedDomainId} onChange={event => setDomainId(event.target.value)}>{availableDomains.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><Field label="套餐"><select value={plan} onChange={event => setPlan(event.target.value as PlanKind)}><option value="subdomain">二级域名解析</option><option value="root">主域名解析</option></select></Field><Field label="订阅周期"><select value={cycle} onChange={event => setCycle(event.target.value as BillingCycle)}><option value="monthly">按月</option><option value="yearly">按年</option></select></Field>{plan === 'subdomain' && <Field label="二级域名前缀" hint={`最终地址：${serviceNameFor(plan, prefix || 'yourname', domain(selectedDomainId)?.name ?? '')}`}><input value={prefix} onChange={event => setPrefix(event.target.value.replace(/[^a-z0-9-]/gi, ''))} placeholder="例如 docs" /></Field>}<Field label="成交价" hint={`留空使用默认价 ¥${defaultPrice}`}><input type="number" min="0" value={customPrice} onChange={event => setCustomPrice(event.target.value)} placeholder={String(defaultPrice)} /></Field></div>
    </Modal>}
  </>
}
