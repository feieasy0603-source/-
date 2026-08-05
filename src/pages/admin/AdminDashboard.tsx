import { AlertCircle, ArrowUpRight, Banknote, CalendarClock, CheckCircle2, Cloud, RefreshCw, Users } from 'lucide-react'
import type { DashboardSummary, PlatformState } from '../../domain/types'
import { Badge, Button } from '../../components/Ui'

export function dashboardTaskCount(metrics: Pick<DashboardSummary, 'reviewOrderCount' | 'expiringSubscriptionCount' | 'expiredSubscriptionCount' | 'errorDomainCount'>) {
  return metrics.reviewOrderCount + metrics.expiringSubscriptionCount + metrics.expiredSubscriptionCount + metrics.errorDomainCount
}

export function AdminDashboard({ state, onNavigate }: { state: PlatformState; onNavigate: (page: string) => void }) {
  const metrics = state.dashboard
  const errorCount = metrics.errorDomainCount
  const errorDomainLabel = metrics.errorDomains.length
    ? `${metrics.errorDomains.join('、')}${errorCount > metrics.errorDomains.length ? ` 等 ${errorCount} 个域名` : ''}`
    : `${errorCount} 个域名`
  const taskCount = dashboardTaskCount(metrics)

  return <div className="dashboard-layout">
    <section className="metric-strip" aria-label="经营指标">
      <div><span className="metric-icon metric-icon--amber"><Banknote size={18} /></span><p>待确认收款</p><strong>{metrics.reviewOrderCount}<small>笔</small></strong><button onClick={() => onNavigate('orders')}>立即处理 <ArrowUpRight size={14} /></button></div>
      <div><span className="metric-icon"><Cloud size={18} /></span><p>活跃解析服务</p><strong>{metrics.activeSubscriptionCount}<small>个</small></strong><span className="metric-note">覆盖 {metrics.activeDomainCount} 个域名</span></div>
      <div><span className="metric-icon metric-icon--amber"><CalendarClock size={18} /></span><p>到期提醒</p><strong>{metrics.expiringSubscriptionCount}<small>项</small></strong><span className="metric-note">未来 30 天 · 已过期 {metrics.expiredSubscriptionCount} 项</span></div>
      <div><span className="metric-icon"><Users size={18} /></span><p>累计确认收入</p><strong>¥{metrics.confirmedRevenue}</strong><span className="metric-note">已确认收款</span></div>
    </section>

    <div className="dashboard-grid">
      <section className="panel task-panel">
        <header className="panel__header"><div><h2>现在需要处理</h2><p>按业务风险与时间排序</p></div><span className="count-badge">{taskCount}</span></header>
        <div className="task-list">
          {metrics.reviewOrderCount > 0 && <button className="task-row" onClick={() => onNavigate('orders')}><span className="task-row__icon task-row__icon--payment"><Banknote size={17} /></span><span className="task-row__body"><strong>确认线下收款</strong><span>有 {metrics.reviewOrderCount} 笔订单等待确认</span></span><span className="task-row__meta"><Badge value="review" /></span></button>}
          {metrics.expiringSubscriptionCount > 0 && <button className="task-row" onClick={() => onNavigate('orders')}><span className="task-row__icon task-row__icon--warning"><CalendarClock size={17} /></span><span className="task-row__body"><strong>处理即将到期订阅</strong><span>未来 30 天有 {metrics.expiringSubscriptionCount} 项服务需要跟进</span></span><span className="task-row__meta"><Badge value="expiring" /></span></button>}
          {metrics.expiredSubscriptionCount > 0 && <button className="task-row" onClick={() => onNavigate('orders')}><span className="task-row__icon task-row__icon--warning"><CalendarClock size={17} /></span><span className="task-row__body"><strong>处理已过期订阅</strong><span>有 {metrics.expiredSubscriptionCount} 项服务已过期</span></span><span className="task-row__meta"><Badge value="expired" /></span></button>}
          {errorCount > 0 && <button className="task-row" onClick={() => onNavigate('domains')}><span className="task-row__icon"><RefreshCw size={17} /></span><span className="task-row__body"><strong>检查域名同步异常</strong><span>{errorDomainLabel} 需要检查同步状态</span></span><span className="task-row__meta"><Badge value="error" /></span></button>}
          {!taskCount && <div className="task-row"><span className="task-row__icon"><CheckCircle2 size={17} /></span><span className="task-row__body"><strong>当前没有待办</strong><span>服务运行正常</span></span></div>}
        </div>
        <footer className="panel__footer"><Button variant="ghost" onClick={() => onNavigate('orders')}>查看全部订单 <ArrowUpRight size={15} /></Button></footer>
      </section>

      <section className="panel activity-panel">
        <header className="panel__header"><div><h2>近期动态</h2><p>客户与管理员的关键操作</p></div></header>
        <div className="activity-list">{state.activities.slice(0, 6).map(item => <div className="activity-row" key={item.id}><span className={`activity-dot activity-dot--${item.type}`}>{item.type === 'sync' ? <RefreshCw size={13} /> : item.type === 'payment' ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}</span><div><strong>{item.title}</strong><span>{item.detail}</span></div><time>{item.createdAt}</time></div>)}</div>
      </section>
    </div>

    <section className="sync-band"><div className="sync-band__identity"><span><Cloud size={22} /></span><div><strong>阿里云云解析</strong><p>多账号域名来源 · 上次同步 {state.lastSyncAt}</p></div></div><div className="sync-band__stats"><span><strong>{metrics.activeDomainCount}</strong>活跃域名</span><span><strong>{metrics.activeSubscriptionCount}</strong>活跃服务</span><span><strong>{errorCount}</strong>同步异常</span></div><Button onClick={() => onNavigate('domains')}>管理域名池</Button></section>
  </div>
}
