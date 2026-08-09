export interface NotificationJob { id: number; email: string; template: string; payload: Record<string, unknown>; attempts: number; status?: 'pending' | 'sent' | 'failed'; nextAttemptAt?: Date; lastError?: string }
export interface NotificationRepository { takeDue(now: Date): Promise<NotificationJob[]>; markSent(id: number, sentAt: Date): Promise<void>; reschedule(id: number, attempts: number, nextAttemptAt: Date, error: string): Promise<void>; markFailed?(id: number, attempts: number, error: string): Promise<void> }
export interface NotificationSender { send(job: NotificationJob): Promise<void> }
export interface NotificationBatchResult { claimed: number; sent: number; retried: number; failed: number }
export async function processNotificationBatch(repository: NotificationRepository, sender: NotificationSender, now = new Date()): Promise<NotificationBatchResult> {
  const jobs = await repository.takeDue(now)
  const result: NotificationBatchResult = { claimed: jobs.length, sent: 0, retried: 0, failed: 0 }
  for (const job of jobs) {
    try { await sender.send(job); await repository.markSent(job.id, now); result.sent += 1 }
    catch (error) {
      const attempts = job.attempts + 1; const message = error instanceof Error ? error.message.slice(0, 1000) : String(error).slice(0, 1000)
      if (attempts >= 5 && repository.markFailed) { await repository.markFailed(job.id, attempts, message); result.failed += 1 }
      else { const delay = Math.min(60 * 2 ** (attempts - 1), 3600) * 1000; await repository.reschedule(job.id, attempts, new Date(now.getTime() + delay), message); result.retried += 1 }
    }
  }
  return result
}
