import { Check, CircleCheck, Globe2, Server, ShieldCheck, Sparkles } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { BillingCycle, Order, PlatformState } from '../../domain/types'
import { serviceNameFor } from '../../domain/rules'
import { Button, Field, Modal } from '../../components/Ui'

export function Marketplace({ state, customerId, onCreate }: { state: PlatformState; customerId: string; onCreate: (order: Order) => void }) {
  const [cycle, setCycle] = useState<BillingCycle>('yearly')
  const [selectedPlan, setSelectedPlan] = useState<string | null>(null)
  const [domainId, setDomainId] = useState(state.domains.find(item => item.status === 'available')?.id ?? '')
  const [prefix, setPrefix] = useState('')
  const available = useMemo(() => state.domains.filter(item => item.status === 'available'), [state.domains])
  const domain = state.domains.find(item => item.id === domainId)
  const plan = state.plans.find(item => item.id === selectedPlan)
  const price = plan ? (cycle === 'monthly' ? plan.monthlyPrice : plan.yearlyPrice) : 0
  const serviceName = plan ? serviceNameFor(plan.kind, prefix.trim() || 'yourname', domain?.name ?? '') : ''

  function checkout() {
    if (!plan || !domainId || (plan.kind === 'subdomain' && !/^[a-z0-9-]{2,30}$/i.test(prefix.trim()))) return
    const timestamp = Date.now()
    onCreate({ id: `ord-${timestamp}`, number: `DNS${String(timestamp).slice(-11)}`, customerId, domainId, serviceName, plan: plan.kind, cycle, amount: price, source: 'customer', status: 'pending', createdAt: new Date().toLocaleString('zh-CN', { hour12: false }) })
    setSelectedPlan(null)
    setPrefix('')
  }

  return <>
    <section className="market-intro"><div><span className="market-intro__icon"><Sparkles size={20} /></span><div><h2>选择适合的解析服务</h2><p>所有域名由平台统一接入阿里云云解析，付款确认后即可管理记录。</p></div></div><div className="cycle-switch"><button onClick={() => setCycle('monthly')} className={cycle === 'monthly' ? 'is-active' : ''}>按月</button><button onClick={() => setCycle('yearly')} className={cycle === 'yearly' ? 'is-active' : ''}>按年 <span>省 2 个月</span></button></div></section>
    <div className="market-plans">
      {state.plans.filter(item => item.status === 'active').map((item, index) => <article key={item.id} className={`market-plan ${item.kind === 'root' ? 'market-plan--featured' : ''}`}>
        <div className="market-plan__top"><span className="market-plan__icon">{item.kind === 'root' ? <Globe2 size={22} /> : <Server size={22} />}</span>{item.kind === 'root' && <span className="recommended">企业常用</span>}</div>
        <h3>{item.name}</h3><p>{item.description}</p>
        <div className="market-plan__price"><strong>¥{cycle === 'monthly' ? item.monthlyPrice : item.yearlyPrice}</strong><span>/{cycle === 'monthly' ? '月' : '年'}</span></div>
        <ul><li><Check size={15} />支持 7 种常用 DNS 记录</li><li><Check size={15} />{item.recordLimit === null ? '解析记录数量不限' : `最多 ${item.recordLimit} 条解析记录`}</li><li><Check size={15} />阿里云云解析实时托管</li>{index === 1 && <li><Check size={15} />完整创建和管理子域名</li>}</ul>
        <Button variant={item.kind === 'root' ? 'primary' : 'secondary'} onClick={() => setSelectedPlan(item.id)}>选择此套餐</Button>
      </article>)}
      <aside className="market-assurance"><ShieldCheck size={24} /><div><h3>解析服务保障</h3><p>平台不会因订单逾期自动删除线上记录。任何危险变更都需要明确确认。</p></div><span><CircleCheck size={15} />统一阿里云账号托管</span><span><CircleCheck size={15} />记录变更可追踪</span><span><CircleCheck size={15} />线下付款人工确认</span></aside>
    </div>
    {selectedPlan && plan && <Modal title={`购买${plan.name}`} description="订单创建后请在线下完成付款并提交转账凭证。" onClose={() => setSelectedPlan(null)} footer={<><Button onClick={() => setSelectedPlan(null)}>取消</Button><Button variant="primary" onClick={checkout}>创建 ¥{price} 订单</Button></>}>
      <div className="checkout-summary"><div><span>套餐</span><strong>{plan.name}</strong></div><div><span>周期</span><strong>{cycle === 'monthly' ? '按月订阅' : '按年订阅'}</strong></div><div><span>记录额度</span><strong>{plan.recordLimit === null ? '不限' : `${plan.recordLimit} 条`}</strong></div><div><span>订单金额</span><strong className="money">¥{price}</strong></div></div>
      <div className="form-grid form-grid--checkout"><Field label={plan.kind === 'root' ? '选择主域名' : '选择平台域名'}><select value={domainId} onChange={event => setDomainId(event.target.value)}>{available.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>{plan.kind === 'subdomain' && <Field label="自定义二级域名前缀" hint={`最终地址：${serviceName}`}><input value={prefix} onChange={event => setPrefix(event.target.value.replace(/[^a-z0-9-]/gi, ''))} placeholder="例如 docs" /></Field>}</div>
    </Modal>}
  </>
}
