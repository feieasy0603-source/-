import { randomUUID } from 'node:crypto'
import nodemailer, { type Transporter } from 'nodemailer'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { ServerConfig } from '../config.js'
import { CredentialVault, type CredentialEnvelope } from '../credential-vault.js'
import { loadSiteSettings } from '../site-settings.js'
import type { NotificationJob, NotificationRepository, NotificationSender } from './worker.js'

export async function enqueueNotification(db: Pool, email: string, template: string, payload: Record<string, unknown>, userId?: number): Promise<void> {
  const dedupeKey = ['verify_email', 'reset_password'].includes(template) ? `${template}:${email.trim().toLowerCase()}` : null
  await db.query("INSERT INTO notifications (public_id, dedupe_key, user_id, email, template, payload, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE user_id=VALUES(user_id), email=VALUES(email), payload=VALUES(payload), status='pending', attempts=0, next_attempt_at=CURRENT_TIMESTAMP(6), sent_at=NULL, last_error=NULL", [`notification-${randomUUID()}`, dedupeKey, userId ?? null, email, template, JSON.stringify(payload)])
}

export class MySqlNotificationRepository implements NotificationRepository {
  constructor(private readonly db: Pool) {}
  async takeDue(_now: Date): Promise<NotificationJob[]> {
    const connection = await this.db.getConnection()
    try {
      await connection.beginTransaction()
      await connection.query("UPDATE notifications SET status='pending' WHERE status='sending' AND updated_at<DATE_SUB(CURRENT_TIMESTAMP(6), INTERVAL 10 MINUTE)")
      const [rows] = await connection.query<(RowDataPacket & { id: number; email: string; template: string; payload: string | Record<string, unknown>; attempts: number })[]>("SELECT id, email, template, payload, attempts FROM notifications WHERE status='pending' AND next_attempt_at<=CURRENT_TIMESTAMP(6) ORDER BY id LIMIT 20 FOR UPDATE SKIP LOCKED")
      if (rows.length) await connection.query(`UPDATE notifications SET status='sending' WHERE id IN (${rows.map(() => '?').join(',')})`, rows.map(row => row.id))
      await connection.commit()
      return rows.map(row => ({ id: row.id, email: row.email, template: row.template, payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload, attempts: row.attempts }))
    } catch (error) {
      await connection.rollback()
      throw error
    } finally { connection.release() }
  }
  async markSent(id: number, _sentAt: Date): Promise<void> { await this.db.query("UPDATE notifications SET status='sent', sent_at=CURRENT_TIMESTAMP(6), last_error=NULL WHERE id=?", [id]) }
  async reschedule(id: number, attempts: number, nextAttemptAt: Date, error: string): Promise<void> { const delaySeconds = Math.max(1, Math.ceil((nextAttemptAt.getTime() - Date.now()) / 1000)); await this.db.query("UPDATE notifications SET status='pending', attempts=?, next_attempt_at=DATE_ADD(CURRENT_TIMESTAMP(6), INTERVAL ? SECOND), last_error=? WHERE id=?", [attempts, delaySeconds, error, id]) }
  async markFailed(id: number, attempts: number, error: string): Promise<void> { await this.db.query("UPDATE notifications SET status='failed', attempts=?, last_error=? WHERE id=?", [attempts, error, id]) }
}

export const defaultNotificationTemplates: Record<string, { name: string; subject: string; body: string; variables: string[] }> = {
  verify_email: { name: '邮箱验证码', subject: '请完成邮箱验证', body: '您好，\n\n您正在验证邮箱地址，本次验证码为：{{code}}\n验证码 10 分钟内有效，请勿转发给他人。\n\n如果这不是您的操作，可以安全地忽略本邮件。', variables: ['code'] },
  reset_password: { name: '密码重置', subject: '您正在重置登录密码', body: '您好，\n\n我们收到了您的密码重置请求，本次验证码为：{{code}}\n验证码 10 分钟内有效，请勿转发给他人。\n\n如果不是您本人操作，请忽略本邮件，您的密码不会被更改。', variables: ['code'] },
  payment_success: { name: '在线付款成功', subject: '付款成功，解析服务已生效', body: '您好，\n\n订单 {{orderNumber}} 已成功付款，解析服务 {{serviceName}} 现已生效。\n本次支付金额：¥{{amount}}\n\n感谢您的使用，可前往客户门户查看服务详情。', variables: ['orderNumber', 'serviceName', 'amount'] },
  offline_payment_confirmed: { name: '线下付款确认', subject: '收款已确认，解析服务已生效', body: '您好，\n\n订单 {{orderNumber}} 的线下款项已确认，解析服务 {{serviceName}} 现已生效。\n确认金额：¥{{amount}}\n\n感谢您的配合，可前往客户门户查看服务详情。', variables: ['orderNumber', 'serviceName', 'amount'] },
  order_created: { name: '订单创建', subject: '订单已创建，请确认服务信息', body: '您好，\n\n您的订单 {{orderNumber}} 已创建。\n解析服务：{{serviceName}}\n订单金额：¥{{amount}}\n\n请前往客户门户完成后续操作。如果您已完成付款，可忽略本提醒。', variables: ['orderNumber', 'serviceName', 'amount'] },
  grant_updated: { name: '主域名授权更新', subject: '主域名授权状态已更新', body: '您好，\n\n主域名 {{domainName}} 的授权状态已更新为：{{status}}。\n\n可前往客户门户查看授权详情。如对此次变更有疑问，请联系平台管理员。', variables: ['domainName', 'status'] },
  expiry_reminder: { name: '服务到期提醒', subject: '解析服务即将到期', body: '您好，\n\n您的解析服务 {{serviceName}} 将于 {{expiresAt}} 到期。\n\n为避免解析服务中断，请在到期前前往客户门户完成续费。如果您已续费，请忽略本提醒。', variables: ['serviceName', 'expiresAt'] },
}

export function renderNotificationTemplate(template: string, payload: Record<string, unknown>): string {
  return template.replace(/\{\{([A-Za-z][A-Za-z0-9]*)\}\}/g, (_match, key: string) => String(payload[key] ?? ''))
}

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character)
}

const detailLabels: Record<string, string> = { orderNumber: '订单编号', serviceName: '解析服务', amount: '金额', domainName: '主域名', status: '当前状态', expiresAt: '到期时间' }

export function renderNotificationEmail(subject: string, body: string, payload: Record<string, unknown>, brandName = '澄域 DNS'): string {
  const renderedSubject = renderNotificationTemplate(subject, payload)
  const renderedBody = renderNotificationTemplate(body, payload)
  const code = payload.code == null ? '' : String(payload.code)
  const displayBody = code ? renderedBody.split('\n').filter(line => !line.includes(code)).join('\n') : renderedBody
  const paragraphs = displayBody.split(/\n{2,}/).map(paragraph => `<p style="margin:0 0 16px;color:#3f3f46;font-size:15px;line-height:1.8;">${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`).join('')
  const details = Object.entries(detailLabels).filter(([key]) => payload[key] !== undefined && payload[key] !== '').map(([key, label]) => `<tr><td style="padding:7px 0;color:#71717a;font-size:13px;">${escapeHtml(label)}</td><td style="padding:7px 0;color:#18181b;font-size:13px;font-weight:600;text-align:right;">${key === 'amount' ? '¥' : ''}${escapeHtml(payload[key])}</td></tr>`).join('')
  const mark = [...brandName.trim()][0] ?? '域'
  const preheader = escapeHtml(displayBody.replace(/\s+/g, ' ').slice(0, 110))
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(renderedSubject)}</title></head><body style="margin:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',Arial,sans-serif;"><div style="display:none;max-height:0;overflow:hidden;opacity:0;">${preheader}</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f4f5;"><tr><td align="center" style="padding:36px 16px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;overflow:hidden;border:1px solid #e4e4e7;border-radius:16px;background:#ffffff;box-shadow:0 12px 34px rgba(24,24,27,.08);"><tr><td style="height:5px;background:#2563eb;"></td></tr><tr><td style="padding:28px 34px 8px;"><table role="presentation" cellspacing="0" cellpadding="0"><tr><td style="width:38px;height:38px;border-radius:10px;background:#2563eb;color:#ffffff;font-size:17px;font-weight:700;text-align:center;vertical-align:middle;">${escapeHtml(mark)}</td><td style="padding-left:12px;color:#18181b;font-size:16px;font-weight:700;">${escapeHtml(brandName)}<div style="margin-top:2px;color:#71717a;font-size:11px;font-weight:500;letter-spacing:.08em;">服务通知</div></td></tr></table></td></tr><tr><td style="padding:20px 34px 30px;"><div style="margin-bottom:10px;color:#2563eb;font-size:12px;font-weight:700;letter-spacing:.08em;">账户与服务</div><h1 style="margin:0 0 22px;color:#18181b;font-size:25px;line-height:1.35;">${escapeHtml(renderedSubject)}</h1>${code ? `<div style="margin:0 0 22px;padding:18px;border:1px solid #bfdbfe;border-radius:12px;background:#eff6ff;text-align:center;"><div style="margin-bottom:7px;color:#64748b;font-size:11px;font-weight:600;letter-spacing:.12em;">验证码</div><div style="color:#1d4ed8;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:30px;font-weight:750;letter-spacing:.2em;">${escapeHtml(code)}</div></div>` : ''}${paragraphs}${details ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:6px;padding:12px 16px;border:1px solid #e4e4e7;border-radius:11px;background:#fafafa;">${details}</table>` : ''}</td></tr><tr><td style="padding:20px 34px;border-top:1px solid #e4e4e7;background:#fafafa;color:#71717a;font-size:12px;line-height:1.7;">这是一封由 ${escapeHtml(brandName)} 自动发送的事务通知，请勿直接回复。<br>如果您未发起相关操作，可以安全地忽略本邮件。</td></tr></table><div style="padding:18px 0;color:#a1a1aa;font-size:11px;text-align:center;">© ${new Date().getUTCFullYear()} ${escapeHtml(brandName)}</div></td></tr></table></body></html>`
}

export class SmtpNotificationSender implements NotificationSender {
  constructor(private readonly transporter: Transporter, private readonly from: string) {}
  async send(job: NotificationJob): Promise<void> { const template = defaultNotificationTemplates[job.template]; const subject = template?.subject ?? '澄域 DNS 通知'; const body = template?.body ?? `澄域 DNS 通知：${JSON.stringify(job.payload)}`; await this.transporter.sendMail({ from: this.from, to: job.email, subject: renderNotificationTemplate(subject, job.payload), text: renderNotificationTemplate(body, job.payload), html: renderNotificationEmail(subject, body, job.payload) }) }
}
export function createSmtpSender(config: ServerConfig): SmtpNotificationSender | null { if (!config.smtpHost || !config.smtpFrom) return null; const transporter = nodemailer.createTransport({ host: config.smtpHost, port: config.smtpPort ?? 465, secure: (config.smtpPort ?? 465) === 465, auth: config.smtpUser ? { user: config.smtpUser, pass: config.smtpPassword ?? '' } : undefined }); return new SmtpNotificationSender(transporter, config.smtpFrom) }

interface SettingsRow extends RowDataPacket { smtp_host: string; smtp_port: number; smtp_secure: number; smtp_user: string; smtp_from: string; password_key_id: string | null; password_ciphertext: string | null; password_iv: string | null; password_auth_tag: string | null }

export class ManagedSmtpNotificationSender implements NotificationSender {
  constructor(private readonly db: Pool, private readonly vault: CredentialVault, private readonly fallback: ServerConfig) {}

  private async settings() {
    const [rows] = await this.db.query<SettingsRow[]>('SELECT smtp_host, smtp_port, smtp_secure, smtp_user, smtp_from, password_key_id, password_ciphertext, password_iv, password_auth_tag FROM notification_settings WHERE id=1')
    const row = rows[0]
    if (!row?.smtp_host) return { host: this.fallback.smtpHost ?? '', port: this.fallback.smtpPort ?? 465, secure: (this.fallback.smtpPort ?? 465) === 465, user: this.fallback.smtpUser ?? '', password: this.fallback.smtpPassword ?? '', from: this.fallback.smtpFrom ?? '' }
    let password = ''
    if (row.password_key_id && row.password_ciphertext && row.password_iv && row.password_auth_tag) password = this.vault.decryptSmtpPassword({ keyId: row.password_key_id, ciphertext: row.password_ciphertext, iv: row.password_iv, authTag: row.password_auth_tag } satisfies CredentialEnvelope)
    return { host: row.smtp_host, port: Number(row.smtp_port), secure: Boolean(row.smtp_secure), user: row.smtp_user, password, from: row.smtp_from }
  }

  async isConfigured(): Promise<boolean> { const settings = await this.settings(); return Boolean(settings.host && settings.from) }

  async send(job: NotificationJob): Promise<void> {
    const settings = await this.settings()
    if (!settings.host || !settings.from) throw new Error('邮件服务尚未配置')
    const defaults = defaultNotificationTemplates[job.template]
    const [rows] = await this.db.query<(RowDataPacket & { subject: string; body: string; enabled: number })[]>('SELECT subject, body, enabled FROM notification_templates WHERE template_key=? LIMIT 1', [job.template])
    const template = rows[0]
    if (template && !template.enabled) return
    const site = await loadSiteSettings(this.db)
    const subject = template?.subject ?? defaults?.subject ?? '澄域 DNS 通知'
    const body = template?.body ?? defaults?.body ?? `澄域 DNS 通知：${JSON.stringify(job.payload)}`
    const transporter = nodemailer.createTransport({ host: settings.host, port: settings.port, secure: settings.secure, auth: settings.user ? { user: settings.user, pass: settings.password } : undefined })
    await transporter.sendMail({ from: settings.from, to: job.email, subject: renderNotificationTemplate(subject, job.payload), text: renderNotificationTemplate(body, job.payload), html: renderNotificationEmail(subject, body, job.payload, site.brandName) })
  }
}
