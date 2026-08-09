import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { ApiError } from './errors.js'
import { CredentialVault, type CredentialEnvelope } from './credential-vault.js'

interface AlertSettingsRow extends RowDataPacket {
  enabled: number
  failure_threshold: number
  backlog_threshold: number
  cooldown_minutes: number
  webhook_key_id: string | null
  webhook_ciphertext: string | null
  webhook_iv: string | null
  webhook_auth_tag: string | null
  last_alert_at: string | null
  last_alert_key: string | null
  last_delivery_error: string | null
  updated_at: string
}

export interface OperationsAlertSettings {
  enabled: boolean
  failureThreshold: number
  backlogThreshold: number
  cooldownMinutes: number
  webhookConfigured: boolean
  lastAlertAt?: string
  lastAlertKey?: string
  lastDeliveryError?: string
  updatedAt?: string
}

export interface JobAlertReporter {
  reportJobFailure(jobName: string, error: unknown): Promise<void>
  evaluateOperationalHealth(): Promise<void>
}

function envelope(row: AlertSettingsRow): CredentialEnvelope | null {
  return row.webhook_key_id && row.webhook_ciphertext && row.webhook_iv && row.webhook_auth_tag ? { keyId: row.webhook_key_id, ciphertext: row.webhook_ciphertext, iv: row.webhook_iv, authTag: row.webhook_auth_tag } : null
}

function publicSettings(row: AlertSettingsRow): OperationsAlertSettings {
  return {
    enabled: Boolean(row.enabled),
    failureThreshold: Number(row.failure_threshold),
    backlogThreshold: Number(row.backlog_threshold),
    cooldownMinutes: Number(row.cooldown_minutes),
    webhookConfigured: Boolean(envelope(row)),
    ...(row.last_alert_at ? { lastAlertAt: String(row.last_alert_at) } : {}),
    ...(row.last_alert_key ? { lastAlertKey: row.last_alert_key } : {}),
    ...(row.last_delivery_error ? { lastDeliveryError: row.last_delivery_error } : {}),
    ...(row.updated_at ? { updatedAt: String(row.updated_at) } : {}),
  }
}

function webhookUrl(value: unknown): string {
  const raw = String(value ?? '').trim()
  let parsed: URL
  try { parsed = new URL(raw) } catch { throw new ApiError(400, 'INVALID_WEBHOOK_URL', '请输入有效的 HTTPS Webhook 地址') }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || raw.length > 2000) throw new ApiError(400, 'INVALID_WEBHOOK_URL', 'Webhook 必须使用不含账号密码的 HTTPS 地址')
  return parsed.toString()
}

export class OperationsAlertService implements JobAlertReporter {
  constructor(private readonly db: Pool, private readonly vault: CredentialVault) {}

  private async row(): Promise<AlertSettingsRow> {
    const [rows] = await this.db.query<AlertSettingsRow[]>('SELECT * FROM operations_alert_settings WHERE id=1 LIMIT 1')
    if (!rows[0]) throw new ApiError(503, 'ALERT_SETTINGS_UNAVAILABLE', '告警配置暂不可用')
    return rows[0]
  }

  async settings(): Promise<OperationsAlertSettings> {
    return publicSettings(await this.row())
  }

  async update(input: Record<string, unknown>, adminId?: number): Promise<OperationsAlertSettings> {
    const current = await this.row()
    const enabled = input.enabled === undefined ? Boolean(current.enabled) : Boolean(input.enabled)
    const failureThreshold = boundedInteger(input.failureThreshold ?? current.failure_threshold, 1, 100, '连续失败阈值')
    const backlogThreshold = boundedInteger(input.backlogThreshold ?? current.backlog_threshold, 1, 1_000_000, '积压阈值')
    const cooldownMinutes = boundedInteger(input.cooldownMinutes ?? current.cooldown_minutes, 1, 1440, '告警冷却时间')
    const url = String(input.webhookUrl ?? '').trim()
    const clearWebhook = input.clearWebhook === true
    const secret = url ? this.vault.encryptWebhookUrl(webhookUrl(url)) : null
    const webhookAvailable = !clearWebhook && Boolean(secret || envelope(current))
    if (enabled && !webhookAvailable) throw new ApiError(400, 'WEBHOOK_REQUIRED', '启用外部告警前请配置 Webhook')
    await this.db.query(`UPDATE operations_alert_settings SET enabled=?, failure_threshold=?, backlog_threshold=?, cooldown_minutes=?,
      webhook_key_id=CASE WHEN ? THEN NULL WHEN ? IS NOT NULL THEN ? ELSE webhook_key_id END,
      webhook_ciphertext=CASE WHEN ? THEN NULL WHEN ? IS NOT NULL THEN ? ELSE webhook_ciphertext END,
      webhook_iv=CASE WHEN ? THEN NULL WHEN ? IS NOT NULL THEN ? ELSE webhook_iv END,
      webhook_auth_tag=CASE WHEN ? THEN NULL WHEN ? IS NOT NULL THEN ? ELSE webhook_auth_tag END,
      updated_by=? WHERE id=1`, [enabled, failureThreshold, backlogThreshold, cooldownMinutes,
      clearWebhook, secret?.keyId ?? null, secret?.keyId ?? null,
      clearWebhook, secret?.ciphertext ?? null, secret?.ciphertext ?? null,
      clearWebhook, secret?.iv ?? null, secret?.iv ?? null,
      clearWebhook, secret?.authTag ?? null, secret?.authTag ?? null,
      adminId ?? null])
    return this.settings()
  }

  async test(): Promise<void> {
    const row = await this.row()
    await this.deliver(row, { event: 'operations.alert.test', title: '后台任务告警测试', message: 'Webhook 配置可正常接收告警。', occurredAt: new Date().toISOString() })
  }

  async reportJobFailure(jobName: string, error: unknown): Promise<void> {
    const [rows] = await this.db.query<(RowDataPacket & { failures: number })[]>('SELECT consecutive_failures AS failures FROM background_job_status WHERE job_name=? LIMIT 1', [jobName])
    const settings = await this.row()
    const failures = Number(rows[0]?.failures ?? 0)
    if (!settings.enabled || failures < Number(settings.failure_threshold)) return
    const message = error instanceof Error ? error.message : String(error)
    await this.claimAndDeliver(settings, `job_failure:${jobName}`, { event: 'operations.job.failed', title: `后台任务连续失败：${jobName}`, message: message.slice(0, 1000), jobName, consecutiveFailures: failures, occurredAt: new Date().toISOString() })
  }

  async evaluateOperationalHealth(): Promise<void> {
    const settings = await this.row()
    if (!settings.enabled) return
    const [[counts], [stale]] = await Promise.all([
      this.db.query<(RowDataPacket & { notifications: number; dns: number; removals: number; renewals: number })[]>(`SELECT
        (SELECT COUNT(*) FROM notifications WHERE status IN ('pending','sending')) AS notifications,
        (SELECT COUNT(*) FROM dns_operations WHERE status IN ('reconcile_required','reconciling','manual_review')) AS dns,
        (SELECT COUNT(*) FROM domain_removal_jobs WHERE status IN ('pending','processing')) AS removals,
        (SELECT COUNT(*) FROM orders WHERE source='renewal' AND status IN ('pending','review')) AS renewals`),
      this.db.query<(RowDataPacket & { job_name: string })[]>("SELECT job_name FROM background_job_status WHERE running=TRUE AND last_started_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 15 MINUTE) ORDER BY job_name"),
    ])
    const backlog = counts[0]
    const threshold = Number(settings.backlog_threshold)
    const exceeded = backlog ? Object.entries(backlog).filter(([, value]) => Number(value) >= threshold) : []
    if (!exceeded.length && !stale.length) return
    const key = stale.length ? `stale:${stale.map(item => item.job_name).join(',')}` : `backlog:${exceeded.map(([name]) => name).join(',')}`
    await this.claimAndDeliver(settings, key, { event: 'operations.health.degraded', title: '后台任务运行状态异常', message: stale.length ? `状态过期任务：${stale.map(item => item.job_name).join('、')}` : `任务积压达到阈值 ${threshold}`, backlog, staleJobs: stale.map(item => item.job_name), occurredAt: new Date().toISOString() })
  }

  private async claimAndDeliver(settings: AlertSettingsRow, key: string, payload: Record<string, unknown>): Promise<void> {
    const [claim] = await this.db.query<ResultSetHeader>(`UPDATE operations_alert_settings SET last_alert_at=UTC_TIMESTAMP(6), last_alert_key=?, last_delivery_error=NULL WHERE id=1 AND enabled=TRUE AND (last_alert_at IS NULL OR last_alert_at<DATE_SUB(UTC_TIMESTAMP(6), INTERVAL cooldown_minutes MINUTE))`, [key])
    if (claim.affectedRows !== 1) return
    try { await this.deliver(settings, payload) }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await this.db.query('UPDATE operations_alert_settings SET last_delivery_error=? WHERE id=1', [message.slice(0, 1000)]).catch(() => undefined)
    }
  }

  private async deliver(settings: AlertSettingsRow, payload: Record<string, unknown>): Promise<void> {
    const secret = envelope(settings)
    if (!secret) throw new ApiError(409, 'WEBHOOK_NOT_CONFIGURED', '尚未配置告警 Webhook')
    const response = await fetch(this.vault.decryptWebhookUrl(secret), { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'chengyu-dns-operations-alert/1.0' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000), redirect: 'error' })
    if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}`)
  }
}

function boundedInteger(value: unknown, minimum: number, maximum: number, label: string): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) throw new ApiError(400, 'INVALID_ALERT_SETTINGS', `${label}必须在 ${minimum} 到 ${maximum} 之间`)
  return parsed
}
