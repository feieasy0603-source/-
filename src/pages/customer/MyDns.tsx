import { CalendarDays, ChevronRight, Globe2, Power, Server } from 'lucide-react'
import type { PlatformState } from '../../domain/types'
import { Badge, Button, EmptyState, Toggle } from '../../components/Ui'

export function MyDns({ state, customerId, onToggleRenewal, onManage }: { state: PlatformState; customerId: string; onToggleRenewal: (id: string) => void; onManage: (domainId: string) => void }) {
  const items = state.subscriptions.filter(item => item.customerId === customerId)
  if (!items.length) return <EmptyState title="还没有解析服务" description="在服务市场选择主域名或二级域名套餐后，即可在这里管理。" />
  return <div className="subscription-list">{items.map(subscription => {
    const domain = state.domains.find(item => item.id === subscription.domainId)
    const count = state.records.filter(item => item.domainId === subscription.domainId).length
    return <article className="subscription-row" key={subscription.id}><div className="subscription-row__identity"><span>{subscription.plan === 'root' ? <Globe2 size={20} /> : <Server size={20} />}</span><div><div><strong>{subscription.serviceName}</strong><Badge value={subscription.status} /></div><p>{subscription.plan === 'root' ? '主域名解析' : `二级域名解析 · 父域 ${domain?.name}`}</p></div></div><div className="subscription-row__facts"><span><small>解析记录</small><strong>{count} 条</strong></span><span><small>订阅周期</small><strong>{subscription.cycle === 'yearly' ? '年付' : '月付'}</strong></span><span><small>到期时间</small><strong><CalendarDays size={14} />{subscription.expiresAt}</strong></span></div><div className="subscription-row__actions"><Toggle checked={subscription.autoRenew} onChange={() => onToggleRenewal(subscription.id)} label="自动续费" /><Button variant="primary" onClick={() => onManage(subscription.domainId)}>管理解析 <ChevronRight size={15} /></Button></div>{subscription.status === 'expiring' && <div className="subscription-row__warning"><Power size={15} /><span>服务已到期，现有解析记录保持不变。确认续费后将恢复正常状态。</span></div>}</article>
  })}</div>
}

