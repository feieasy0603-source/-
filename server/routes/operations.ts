import { Router as createRouter } from 'express'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { requireAdminRoles, type AdminRequest } from '../admin-access.js'
import { ApiError } from '../errors.js'
import { runDnsReconciliationJobs, runDomainRemovalJobs, runMaintenanceJobs, runNotificationJobs } from '../jobs.js'
import type { NotificationSender } from '../notifications/worker.js'
import { OperationsAlertService } from '../operations-alerts.js'
import type { DnsProviderResolver } from '../provider.js'

interface JobRow extends RowDataPacket { jobName: string; running: number; lastStartedAt: string | null; lastFinishedAt: string | null; lastSucceededAt: string | null; lastError: string | null; consecutiveFailures: number; lastProcessedCount: number; lastDurationMs: number; lastDetail: unknown; updatedAt: string }

async function snapshot(db: Pool, alerts: OperationsAlertService) {
  const [[jobs], [counts], alertSettings] = await Promise.all([
    db.query<JobRow[]>(`SELECT job_name AS jobName, running, last_started_at AS lastStartedAt, last_finished_at AS lastFinishedAt, last_succeeded_at AS lastSucceededAt, last_error AS lastError, consecutive_failures AS consecutiveFailures, last_processed_count AS lastProcessedCount, last_duration_ms AS lastDurationMs, last_detail AS lastDetail, updated_at AS updatedAt FROM background_job_status ORDER BY FIELD(job_name, 'maintenance','notifications','dns_reconciliation','domain_removal'), job_name`),
    db.query<(RowDataPacket & { pendingNotifications: number; dnsReconciliationBacklog: number; domainRemovalBacklog: number; expiringSubscriptions: number; expiredSubscriptions: number; unpaidRenewals: number })[]>(`SELECT
      (SELECT COUNT(*) FROM notifications WHERE status IN ('pending','sending')) AS pendingNotifications,
      (SELECT COUNT(*) FROM dns_operations WHERE status IN ('reconcile_required','reconciling','manual_review')) AS dnsReconciliationBacklog,
      (SELECT COUNT(*) FROM domain_removal_jobs WHERE status IN ('pending','processing')) AS domainRemovalBacklog,
      (SELECT COUNT(*) FROM subscriptions WHERE status='expiring') AS expiringSubscriptions,
      (SELECT COUNT(*) FROM subscriptions WHERE status='expired') AS expiredSubscriptions,
      (SELECT COUNT(*) FROM orders WHERE source='renewal' AND status IN ('pending','review')) AS unpaidRenewals`),
    alerts.settings(),
  ])
  const backlog = counts[0] ?? {}
  return {
    jobs: jobs.map(row => ({ ...row, running: Boolean(row.running) && Boolean(row.lastStartedAt) && Date.now() - new Date(String(row.lastStartedAt)).getTime() < 15 * 60_000, stale: Boolean(row.running) && (!row.lastStartedAt || Date.now() - new Date(String(row.lastStartedAt)).getTime() >= 15 * 60_000), consecutiveFailures: Number(row.consecutiveFailures), lastProcessedCount: Number(row.lastProcessedCount), lastDurationMs: Number(row.lastDurationMs) })),
    backlog: Object.fromEntries(Object.entries(backlog).map(([key, value]) => [key, Number(value)])),
    alertSettings,
  }
}

export function operationsRoutes(db: Pool | null, providers: DnsProviderResolver, sender: NotificationSender & { isConfigured?: () => Promise<boolean> }, alerts: OperationsAlertService) {
  const router = createRouter()
  const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }
  router.use('/operations', requireAdminRoles('super_admin'))
  router.get('/operations/jobs', async (_request, response, next) => { try { response.json(await snapshot(requireDb(), alerts)) } catch (error) { next(error) } })
  router.patch('/operations/alerts', async (request: AdminRequest, response, next) => { try { await alerts.update(request.body ?? {}, request.adminId); response.json(await snapshot(requireDb(), alerts)) } catch (error) { next(error) } })
  router.post('/operations/alerts/test', async (_request, response, next) => { try { await alerts.test(); response.status(204).end() } catch (error) { next(error) } })
  router.post('/operations/jobs/:name/run', async (request, response, next) => {
    try {
      const database = requireDb(); const name = String(request.params.name)
      if (name === 'maintenance') await runMaintenanceJobs(database, null, alerts)
      else if (name === 'dns_reconciliation') await runDnsReconciliationJobs(database, providers, 10, alerts)
      else if (name === 'domain_removal') await runDomainRemovalJobs(database, providers, 5, alerts)
      else if (name === 'notifications') {
        if (sender.isConfigured && !await sender.isConfigured()) throw new ApiError(409, 'SMTP_NOT_CONFIGURED', '邮件服务尚未配置')
        await runNotificationJobs(database, sender, alerts)
      } else throw new ApiError(404, 'JOB_NOT_FOUND', '后台任务不存在')
      response.json(await snapshot(database, alerts))
    } catch (error) { next(error) }
  })
  return router
}
