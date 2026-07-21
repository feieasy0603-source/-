import { randomUUID } from 'node:crypto'
import nodemailer, { type Transporter } from 'nodemailer'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { ServerConfig } from '../config.js'
import type { NotificationJob, NotificationRepository, NotificationSender } from './worker.js'

export async function enqueueNotification(db: Pool, email: string, template: string, payload: Record<string, unknown>, userId?: number): Promise<void> { await db.query('INSERT INTO notifications (public_id, user_id, email, template, payload) VALUES (?, ?, ?, ?, ?)', [`notification-${randomUUID()}`, userId ?? null, email, template, JSON.stringify(payload)]) }

export class MySqlNotificationRepository implements NotificationRepository {
  constructor(private readonly db: Pool) {}
  async takeDue(now: Date): Promise<NotificationJob[]> { await this.db.query("UPDATE notifications SET status='pending' WHERE status='sending' AND updated_at<DATE_SUB(?, INTERVAL 10 MINUTE)", [now]); const [rows] = await this.db.query<(RowDataPacket & { id: number; email: string; template: string; payload: string | Record<string, unknown>; attempts: number })[]>("SELECT id, email, template, payload, attempts FROM notifications WHERE status='pending' AND next_attempt_at<=? ORDER BY id LIMIT 20", [now]); if (rows.length) await this.db.query(`UPDATE notifications SET status='sending' WHERE id IN (${rows.map(() => '?').join(',')})`, rows.map(row => row.id)); return rows.map(row => ({ id: row.id, email: row.email, template: row.template, payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload, attempts: row.attempts })) }
  async markSent(id: number, sentAt: Date): Promise<void> { await this.db.query("UPDATE notifications SET status='sent', sent_at=?, last_error=NULL WHERE id=?", [sentAt, id]) }
  async reschedule(id: number, attempts: number, nextAttemptAt: Date, error: string): Promise<void> { await this.db.query("UPDATE notifications SET status='pending', attempts=?, next_attempt_at=?, last_error=? WHERE id=?", [attempts, nextAttemptAt, error, id]) }
  async markFailed(id: number, attempts: number, error: string): Promise<void> { await this.db.query("UPDATE notifications SET status='failed', attempts=?, last_error=? WHERE id=?", [attempts, error, id]) }
}

const subjects: Record<string, string> = { verify_email: '澄域 DNS 邮箱验证码', reset_password: '澄域 DNS 密码重置验证码', payment_success: '澄域 DNS 付款成功', offline_payment_confirmed: '澄域 DNS 线下付款已确认', order_created: '澄域 DNS 订单已创建', grant_updated: '澄域 DNS 主域名授权状态更新', expiry_reminder: '澄域 DNS 服务即将到期' }
function body(job: NotificationJob): string { if (job.template === 'verify_email') return `您的注册验证码是 ${String(job.payload.code)}，10 分钟内有效。`; if (job.template === 'reset_password') return `您的密码重置验证码是 ${String(job.payload.code)}，10 分钟内有效。`; if (['payment_success', 'offline_payment_confirmed'].includes(job.template)) return `订单 ${String(job.payload.orderNumber)} 已付款成功，解析服务已生效。`; if (job.template === 'order_created') return `订单 ${String(job.payload.orderNumber)} 已创建，服务为 ${String(job.payload.serviceName)}。`; if (job.template === 'grant_updated') return `主域名 ${String(job.payload.domainName)} 的授权状态已更新为 ${String(job.payload.status)}。`; if (job.template === 'expiry_reminder') return `解析服务 ${String(job.payload.serviceName)} 将于 ${String(job.payload.expiresAt)} 到期。`; return `澄域 DNS 通知：${JSON.stringify(job.payload)}` }

export class SmtpNotificationSender implements NotificationSender {
  constructor(private readonly transporter: Transporter, private readonly from: string) {}
  async send(job: NotificationJob): Promise<void> { await this.transporter.sendMail({ from: this.from, to: job.email, subject: subjects[job.template] ?? '澄域 DNS 通知', text: body(job) }) }
}
export function createSmtpSender(config: ServerConfig): SmtpNotificationSender | null { if (!config.smtpHost || !config.smtpFrom) return null; const transporter = nodemailer.createTransport({ host: config.smtpHost, port: config.smtpPort ?? 465, secure: (config.smtpPort ?? 465) === 465, auth: config.smtpUser ? { user: config.smtpUser, pass: config.smtpPassword ?? '' } : undefined }); return new SmtpNotificationSender(transporter, config.smtpFrom) }
