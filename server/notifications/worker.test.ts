import { describe, expect, it, vi } from 'vitest'
import { processNotificationBatch, type NotificationJob, type NotificationRepository, type NotificationSender } from './worker.js'
import { MySqlNotificationRepository, renderNotificationEmail, renderNotificationTemplate } from './mailer.js'
import type { Pool } from 'mysql2/promise'

class MemoryNotifications implements NotificationRepository {
  job: NotificationJob = { id: 1, email: 'customer@example.com', template: 'verify_email', payload: { code: '123456' }, attempts: 0 }
  due = true
  async takeDue() { if (!this.due) return []; this.due = false; return [this.job] }
  async markSent() { this.job.status = 'sent' }
  async reschedule(_id: number, attempts: number, nextAttemptAt: Date, error: string) { this.job.attempts = attempts; this.job.nextAttemptAt = nextAttemptAt; this.job.lastError = error; this.job.status = 'pending' }
}

describe('notification worker', () => {
  it('renders only declared placeholder syntax from notification payloads', () => {
    expect(renderNotificationTemplate('订单 {{orderNumber}} · {{missing}}', { orderNumber: 'DNS-1' })).toBe('订单 DNS-1 · ')
  })

  it('renders a branded email card while escaping template and payload HTML', () => {
    const html = renderNotificationEmail('订单 {{orderNumber}} 已创建', '服务：{{serviceName}}', { orderNumber: 'DNS-1', serviceName: '<script>alert(1)</script>', amount: '29.00' }, '祈雪域名')
    expect(html).toContain('祈雪域名')
    expect(html).toContain('订单 DNS-1 已创建')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('¥29.00')
  })

  it('shows a verification code in a dedicated block without repeating its body line', () => {
    const html = renderNotificationEmail('请完成验证', '您好\n\n验证码为：{{code}}\n10 分钟内有效', { code: '583921' })
    expect(html.match(/583921/g)).toHaveLength(1)
    expect(html).toContain('验证码')
    expect(html).toContain('10 分钟内有效')
  })
  it('reschedules failures with capped exponential backoff', async () => {
    const repository = new MemoryNotifications()
    const sender: NotificationSender = { send: async () => { throw new Error('SMTP unavailable') } }
    const result = await processNotificationBatch(repository, sender, new Date('2026-07-21T10:00:00Z'))
    expect(repository.job).toMatchObject({ attempts: 1, status: 'pending', lastError: 'SMTP unavailable' })
    expect(repository.job.nextAttemptAt?.toISOString()).toBe('2026-07-21T10:01:00.000Z')
    expect(result).toEqual({ claimed: 1, sent: 0, retried: 1, failed: 0 })
  })

  it('claims due notifications inside a locking transaction', async () => {
    const queries: string[] = []
    const connection = {
      beginTransaction: vi.fn(async () => undefined), commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined), release: vi.fn(),
      query: vi.fn(async (sql: string) => { queries.push(sql); return sql.startsWith('SELECT id') ? [[{ id: 1, email: 'one@example.com', template: 'order_created', payload: '{}', attempts: 0 }], []] : [{ affectedRows: 1 }, []] }),
    }
    const repository = new MySqlNotificationRepository({ getConnection: vi.fn(async () => connection) } as unknown as Pool)

    await expect(repository.takeDue(new Date('2026-08-01T00:00:00Z'))).resolves.toHaveLength(1)
    expect(queries.some(sql => sql.includes('FOR UPDATE SKIP LOCKED'))).toBe(true)
    expect(queries.some(sql => sql.includes('next_attempt_at<=CURRENT_TIMESTAMP(6)'))).toBe(true)
    expect(connection.commit).toHaveBeenCalledOnce()
    expect(connection.release).toHaveBeenCalledOnce()
  })

  it('marks a delivered notification as sent', async () => {
    const repository = new MemoryNotifications()
    const sender: NotificationSender = { send: async () => undefined }
    const result = await processNotificationBatch(repository, sender, new Date('2026-07-21T10:00:00Z'))
    expect(repository.job.status).toBe('sent')
    expect(result).toEqual({ claimed: 1, sent: 1, retried: 0, failed: 0 })
  })
})
