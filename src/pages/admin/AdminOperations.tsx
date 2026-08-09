import { AlertTriangle, RefreshCw, Send, Webhook } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { OperationsSnapshot } from '../../domain/types'
import { Badge, Button, EmptyState, Field } from '../../components/Ui'

const labels: Record<string, string> = { maintenance: '订单与订阅维护', notifications: '邮件通知发送', dns_reconciliation: 'DNS 自动对账', domain_removal: '域名移除队列' }
type AlertInput = { enabled: boolean; failureThreshold: number; backlogThreshold: number; cooldownMinutes: number; webhookUrl?: string; clearWebhook?: boolean }

export function AdminOperations({ snapshot, onRefresh, onRun, onSaveAlerts, onTestAlert }: { snapshot: OperationsSnapshot | null; onRefresh: () => Promise<void>; onRun: (name: string) => Promise<void>; onSaveAlerts: (input: AlertInput) => Promise<void>; onTestAlert: () => Promise<void> }) {
  const [running, setRunning] = useState('')
  const [webhookUrl, setWebhookUrl] = useState('')
  const [enabled, setEnabled] = useState(false)
  const [failureThreshold, setFailureThreshold] = useState(3)
  const [backlogThreshold, setBacklogThreshold] = useState(100)
  const [cooldownMinutes, setCooldownMinutes] = useState(30)
  const [alertBusy, setAlertBusy] = useState('')
  const [alertError, setAlertError] = useState('')
  useEffect(() => {
    if (!snapshot) return
    setEnabled(snapshot.alertSettings.enabled)
    setFailureThreshold(snapshot.alertSettings.failureThreshold)
    setBacklogThreshold(snapshot.alertSettings.backlogThreshold)
    setCooldownMinutes(snapshot.alertSettings.cooldownMinutes)
  }, [snapshot])
  if (!snapshot) return <section className="panel"><EmptyState title="正在读取后台任务" description="任务状态和积压指标加载后会显示在这里。" action={<Button onClick={() => void onRefresh()}>重新加载</Button>} /></section>
  const backlog = snapshot.backlog
  const alerts = snapshot.alertSettings
  async function saveAlerts(clearWebhook = false) {
    setAlertBusy('save'); setAlertError('')
    try { await onSaveAlerts({ enabled, failureThreshold, backlogThreshold, cooldownMinutes, ...(webhookUrl.trim() ? { webhookUrl: webhookUrl.trim() } : {}), ...(clearWebhook ? { clearWebhook: true } : {}) }); setWebhookUrl('') }
    catch (error) { setAlertError(error instanceof Error ? error.message : '告警配置保存失败') }
    finally { setAlertBusy('') }
  }
  async function testAlert() { setAlertBusy('test'); setAlertError(''); try { await onTestAlert() } catch (error) { setAlertError(error instanceof Error ? error.message : '测试告警发送失败') } finally { setAlertBusy('') } }
  return <div className="operations-page">
    <section className="panel operations-backlog" aria-label="后台积压指标">
      <div><span>待发送通知</span><strong>{backlog.pendingNotifications}</strong></div>
      <div><span>DNS 对账积压</span><strong>{backlog.dnsReconciliationBacklog}</strong></div>
      <div><span>域名移除积压</span><strong>{backlog.domainRemovalBacklog}</strong></div>
      <div><span>待处理续费</span><strong>{backlog.unpaidRenewals}</strong></div>
      <div><span>即将到期订阅</span><strong>{backlog.expiringSubscriptions}</strong></div>
      <div><span>已到期订阅</span><strong>{backlog.expiredSubscriptions}</strong></div>
    </section>
    <section className="panel table-panel">
      <div className="table-toolbar"><div className="account-heading"><strong>任务运行状态</strong><span>查看最近运行结果，也可按需手动触发。</span></div><Button icon={<RefreshCw size={15} />} onClick={() => void onRefresh()}>刷新</Button></div>
      {snapshot.jobs.length ? <div className="table-scroll"><table><thead><tr><th>任务</th><th>状态</th><th>最近成功</th><th>耗时 / 处理量</th><th>连续失败</th><th>最后错误</th><th>操作</th></tr></thead><tbody>{snapshot.jobs.map(job => <tr key={job.jobName}><td data-label="任务"><strong>{labels[job.jobName] ?? job.jobName}</strong></td><td data-label="状态"><Badge value={job.running ? 'syncing' : job.stale ? 'expired' : job.lastError ? 'error' : 'active'}>{job.running ? '运行中' : job.stale ? '状态过期' : job.lastError ? '执行失败' : '空闲'}</Badge></td><td data-label="最近成功">{job.lastSucceededAt ?? '-'}</td><td data-label="耗时 / 处理量">{job.lastDurationMs}ms · {job.lastProcessedCount} 条</td><td data-label="连续失败">{job.consecutiveFailures}</td><td data-label="最后错误"><span className="operation-error" title={job.lastError}>{job.lastError ?? '-'}</span></td><td data-label="操作"><Button variant="ghost" loading={running === job.jobName} disabled={job.running} onClick={async () => { setRunning(job.jobName); try { await onRun(job.jobName) } finally { setRunning('') } }}>立即运行</Button></td></tr>)}</tbody></table></div> : <EmptyState title="还没有任务状态" description="后台任务首次运行后会显示状态、处理量与耗时。" />}
      {snapshot.jobs.some(job => job.consecutiveFailures > 0 || job.stale) && <div className="dns-reconciliation-note"><AlertTriangle size={16} /><span>存在连续失败或进程中断遗留状态，请查看最后错误并结合服务日志处理。</span></div>}
    </section>
    <section className="panel operations-alerts"><header className="panel__header"><div><h2>外部告警</h2><p>配置保存在数据库中，Webhook 加密保存且不会回显；多实例共享冷却状态。</p></div><Webhook size={20} /></header><div className="form-grid operations-alerts__form"><Field label="启用告警"><label className="plan-limit-toggle"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />连续失败、积压或任务状态过期时发送</label></Field><Field label="连续失败阈值"><input type="number" min="1" max="100" value={failureThreshold} onChange={event => setFailureThreshold(Number(event.target.value))} /></Field><Field label="积压阈值"><input type="number" min="1" max="1000000" value={backlogThreshold} onChange={event => setBacklogThreshold(Number(event.target.value))} /></Field><Field label="冷却时间（分钟）"><input type="number" min="1" max="1440" value={cooldownMinutes} onChange={event => setCooldownMinutes(Number(event.target.value))} /></Field><Field label="HTTPS Webhook" hint={alerts.webhookConfigured ? '已配置；留空表示保留现有地址' : '只接受 HTTPS 地址'}><input type="password" value={webhookUrl} onChange={event => setWebhookUrl(event.target.value)} placeholder={alerts.webhookConfigured ? '已加密保存' : 'https://...'} autoComplete="new-password" /></Field></div>{alerts.lastAlertAt && <p className="operations-alerts__note">最近告警：{alerts.lastAlertAt} · {alerts.lastAlertKey}</p>}{alerts.lastDeliveryError && <div className="inline-error" role="alert">最近投递失败：{alerts.lastDeliveryError}</div>}{alertError && <div className="inline-error" role="alert">{alertError}</div>}<div className="row-actions site-settings-actions">{alerts.webhookConfigured && <Button variant="danger" disabled={Boolean(alertBusy)} onClick={() => void saveAlerts(true)}>清除 Webhook</Button>}<Button icon={<Send size={15} />} loading={alertBusy === 'test'} disabled={!alerts.webhookConfigured || Boolean(alertBusy && alertBusy !== 'test')} onClick={() => void testAlert()}>发送测试</Button><Button variant="primary" loading={alertBusy === 'save'} disabled={Boolean(alertBusy && alertBusy !== 'save')} onClick={() => void saveAlerts()}>保存告警配置</Button></div></section>
  </div>
}
