import { AlertCircle, ArrowUpRight, Banknote, CalendarClock, CheckCircle2, Cloud, RefreshCw, Users } from 'lucide-react'
import type { PlatformState } from '../../domain/types'
import { Badge, Button } from '../../components/Ui'

export function AdminDashboard({ state, onNavigate }: { state: PlatformState; onNavigate: (page: string) => void }) {
  const reviewOrders = state.orders.filter(order => order.status === 'review')
  const activeSubscriptions = state.subscriptions.filter(item => item.status === 'active').length
  const expiring = state.subscriptions.filter(item => item.status === 'expiring' || item.status === 'expired').length
  const income = state.orders.filter(item => item.status === 'active').reduce((sum, item) => sum + item.amount, 0)
  const customer = (id: string) => state.customers.find(item => item.id === id)

  return <div className="dashboard-layout">
    <section className="metric-strip" aria-label="经营指标">
      <div><span className="metric-icon metric-icon--amber"><Banknote size={18} /></span><p>待确认收款</p><strong>{reviewOrders.length}<small>笔</small></strong><button onClick={() => onNavigate('orders')}>立即处理 <ArrowUpRight size={14} /></button></div>
      <div><span className="metric-icon"><Cloud size={18} /></span><p>活跃解析服务</p><strong>{activeSubscriptions}<small>个</small></strong><span className="metric-note">覆盖 {state.domains.filter(item => item.status === 'assigned').length} 个域名</span></div>
      <div><span className="metric-icon metric-icon--amber"><CalendarClock size={18} /></span><p>到期提醒</p><strong>{expiring}<small>项</small></strong><span className="metric-note">未来 30 天需要跟进</span></div>
      <div><span className="metric-icon"><Users size={18} /></span><p>累计确认收入</p><strong>¥{income}</strong><span className="metric-note">演示订单口径</span></div>
    </section>

    <div className="dashboard-grid">
      <section className="panel task-panel">
        <header className="panel__header"><div><h2>现在需要处理</h2><p>按业务风险与时间排序</p></div><span className="count-badge">{reviewOrders.length + expiring + 1}</span></header>
        <div className="task-list">
          {reviewOrders.map(order => <button className="task-row" key={order.id} onClick={() => onNavigate('orders')}>
            <span className="task-row__icon task-row__icon--payment"><Banknote size={17} /></span>
            <span className="task-row__body"><strong>确认线下收款</strong><span>{customer(order.customerId)?.company} · {state.domains.find(item => item.id === order.domainId)?.name}</span></span>
            <span className="task-row__meta"><strong>¥{order.amount}</strong><Badge value="review" /></span>
          </button>)}
          {expiring > 0 && <button className="task-row" onClick={() => onNavigate('orders')}><span className="task-row__icon task-row__icon--warning"><CalendarClock size={17} /></span><span className="task-row__body"><strong>处理到期订阅</strong><span>有 {expiring} 项服务需要确认续费状态</span></span><span className="task-row__meta"><Badge value="expiring" /></span></button>}
          <button className="task-row" onClick={() => onNavigate('domains')}><span className="task-row__icon"><RefreshCw size={17} /></span><span className="task-row__body"><strong>检查域名同步异常</strong><span>cloudnote.cn 上次同步未完成</span></span><span className="task-row__meta"><Badge value="error" /></span></button>
        </div>
        <footer className="panel__footer"><Button variant="ghost" onClick={() => onNavigate('orders')}>查看全部订单 <ArrowUpRight size={15} /></Button></footer>
      </section>

      <section className="panel activity-panel">
        <header className="panel__header"><div><h2>近期动态</h2><p>客户与管理员的关键操作</p></div></header>
        <div className="activity-list">{state.activities.slice(0, 6).map(item => <div className="activity-row" key={item.id}><span className={`activity-dot activity-dot--${item.type}`}>{item.type === 'sync' ? <RefreshCw size={13} /> : item.type === 'payment' ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}</span><div><strong>{item.title}</strong><span>{item.detail}</span></div><time>{item.createdAt}</time></div>)}</div>
      </section>
    </div>

    <section className="sync-band"><div className="sync-band__identity"><span><Cloud size={22} /></span><div><strong>阿里云云解析</strong><p>统一账号域名池 · 上次同步 {state.lastSyncAt}</p></div></div><div className="sync-band__stats"><span><strong>{state.domains.length}</strong>域名总数</span><span><strong>{state.domains.filter(item => item.status === 'available').length}</strong>可分配</span><span><strong>{state.domains.reduce((sum, item) => sum + item.recordCount, 0)}</strong>解析记录</span></div><Button onClick={() => onNavigate('domains')}>管理域名池</Button></section>
  </div>
}

