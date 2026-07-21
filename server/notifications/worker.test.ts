import { describe, expect, it } from 'vitest'
import { processNotificationBatch, type NotificationJob, type NotificationRepository, type NotificationSender } from './worker.js'

class MemoryNotifications implements NotificationRepository {
  job: NotificationJob = { id: 1, email: 'customer@example.com', template: 'verify_email', payload: { code: '123456' }, attempts: 0 }
  due = true
  async takeDue() { if (!this.due) return []; this.due = false; return [this.job] }
  async markSent() { this.job.status = 'sent' }
  async reschedule(_id: number, attempts: number, nextAttemptAt: Date, error: string) { this.job.attempts = attempts; this.job.nextAttemptAt = nextAttemptAt; this.job.lastError = error; this.job.status = 'pending' }
}

describe('notification worker', () => {
  it('reschedules failures with capped exponential backoff', async () => {
    const repository = new MemoryNotifications()
    const sender: NotificationSender = { send: async () => { throw new Error('SMTP unavailable') } }
    await processNotificationBatch(repository, sender, new Date('2026-07-21T10:00:00Z'))
    expect(repository.job).toMatchObject({ attempts: 1, status: 'pending', lastError: 'SMTP unavailable' })
    expect(repository.job.nextAttemptAt?.toISOString()).toBe('2026-07-21T10:01:00.000Z')
  })

  it('marks a delivered notification as sent', async () => {
    const repository = new MemoryNotifications()
    const sender: NotificationSender = { send: async () => undefined }
    await processNotificationBatch(repository, sender, new Date('2026-07-21T10:00:00Z'))
    expect(repository.job.status).toBe('sent')
  })
})
