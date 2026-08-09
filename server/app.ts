import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import helmet from 'helmet'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { loadConfig, type ServerConfig } from './config.js'
import { authRoutes, portalAuthRoutes, requireAdmin, requireUser } from './routes/auth.js'
import { ApiError } from './errors.js'
import { customerRoutes } from './routes/customer.js'
import { dnsRoutes } from './routes/dns.js'
import { platformRoutes } from './routes/platform.js'
import { portalDomainRoutes } from './routes/portal-domains.js'
import { adminGrantRoutes, portalGrantRoutes } from './routes/grants.js'
import { ManagedAlipayProvider } from './payment/managed-alipay.js'
import { portalCapabilityRoutes, publicPaymentRoutes, portalPaymentRoutes } from './routes/payments.js'
import { enqueueNotification, ManagedSmtpNotificationSender } from './notifications/mailer.js'
import { AliyunDnsProvider } from './aliyun-provider.js'
import { CredentialVault } from './credential-vault.js'
import { FixedDnsProviderResolver, MySqlAliyunAccountRepository, MySqlDnsProviderResolver } from './aliyun-accounts.js'
import { domainSourceRoutes } from './routes/domain-sources.js'
import { domainAssetRoutes } from './routes/domain-assets.js'
import { dnsOperationRoutes } from './routes/dns-operations.js'
import { csrfTokenRoute, requestIntegrity } from './security.js'
import { publicSiteSettingsRoutes } from './routes/site-settings.js'
import { adminSettingsRoutes } from './routes/admin-settings.js'
import { auditPortalMutations } from './audit.js'
import { setupRoutes } from './routes/setup.js'
import { authorizeAdminMutation, type AdminRequest } from './admin-access.js'
import { adminMutationAudit } from './admin-audit.js'
import { operationsRoutes } from './routes/operations.js'
import { requestContext, type RequestWithContext } from './request-context.js'
import { adminManagementRoutes } from './routes/admin-management.js'
import { OperationsAlertService } from './operations-alerts.js'

import type { AliyunProviderFactory, DnsProvider, DnsProviderResolver } from './provider.js'

const requiredSchemaMigration = '033_operations_hardening.sql'

export interface AppOptions {
  db: Pool | null
  config?: ServerConfig
  dnsProvider?: DnsProvider
  providerResolver?: DnsProviderResolver
  aliyunProviderFactory?: AliyunProviderFactory
  sendVerificationCode?: (email: string, purpose: 'verify_email' | 'reset_password', code: string) => Promise<void>
}

export function createApp(options: AppOptions): Express {
  const config = options.config ?? loadConfig()
  const app = express()
  app.set('trust proxy', config.trustProxy)
  app.disable('x-powered-by')
  app.use(requestContext())
  app.use(helmet())
  app.use(['/api/auth', '/api/portal/auth'], express.json({ limit: '16kb' }))
  app.use(express.json({ limit: '1mb' }))
  app.use(['/api/payments/alipay/callback', '/api/payments/alipay/message'], express.urlencoded({ extended: false, limit: '1mb' }))
  app.get('/api/installation/status', (_request, response) => response.set('cache-control', 'no-store').json({ required: false }))
  app.get('/api/csrf', csrfTokenRoute(config.isProduction))
  app.use(requestIntegrity({ allowedOrigins: config.allowedOrigins, isProduction: config.isProduction }))
  app.post('/api/installation/database', (_request, response) => response.status(409).json({ error: { code: 'INSTALLATION_ALREADY_COMPLETED', message: '数据库已经配置完成' } }))
  app.use('/api/setup', setupRoutes({ db: options.db, setupToken: config.setupToken }))
  const vault = new CredentialVault(config.credentialEncryptionKeys, config.credentialEncryptionActiveKeyId)
  const aliyunProviderFactory = options.aliyunProviderFactory ?? ((id: string, secret: string) => new AliyunDnsProvider(id, secret))
  const providerResolver = options.providerResolver
    ?? (options.dnsProvider
      ? new FixedDnsProviderResolver(options.dnsProvider)
      : new MySqlDnsProviderResolver(options.db as Pool, vault, aliyunProviderFactory))
  const aliyunAccounts = new MySqlAliyunAccountRepository(options.db as Pool, vault)
  app.locals.providerResolver = providerResolver
  app.locals.aliyunProviderFactory = aliyunProviderFactory
  app.get(['/api/health', '/api/health/live'], (_request, response) => response.json({ ok: true }))
  app.use('/api/site-settings', publicSiteSettingsRoutes(options.db))
  app.get(['/api/ready', '/api/health/ready'], async (_request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    if (!options.db) return response.status(503).json({ ok: false, reason: 'database_unavailable' })
    try {
      const [rows] = await options.db.query<(RowDataPacket & { ready: number })[]>('SELECT 1 AS ready FROM schema_migrations WHERE name=? LIMIT 1', [requiredSchemaMigration])
      if (rows[0]?.ready !== 1) return response.status(503).json({ ok: false, reason: 'database_migration_required' })
      response.json({ ok: true })
    } catch {
      response.status(503).json({ ok: false, reason: 'database_unavailable' })
    }
  })
  app.use('/api/auth', authRoutes({ db: options.db, cookieSecure: config.isProduction, sessionSecret: config.sessionSecret }))
  app.use('/api/portal/auth', portalAuthRoutes({ db: options.db, cookieSecure: config.isProduction, sessionSecret: config.sessionSecret, sendVerificationCode: options.sendVerificationCode ?? (async (email, purpose, code) => { if (options.db) await enqueueNotification(options.db, email, purpose, { code }) }) }))
  app.get('/api/portal/me', requireUser(options.db, config.sessionSecret), (request: Request & { userId?: number; customerId?: number; portalAdminId?: number; userEmail?: string }, response: Response) => response.json({ user: { id: request.userId, customerId: request.customerId, email: request.userEmail, canAccessAdmin: Boolean(request.portalAdminId) } }))
  app.get('/api/me', requireAdmin(options.db, config.sessionSecret), (request: AdminRequest, response: Response) => response.json({ user: { id: request.adminId, role: request.adminRole } }))
  const baseUrl = (config.publicBaseUrl ?? `http://127.0.0.1:${config.port}`).replace(/\/$/, '')
  const alipay = new ManagedAlipayProvider(options.db, vault, config, baseUrl)
  app.use('/api/payments', publicPaymentRoutes(options.db, alipay))
  app.use('/api/portal', requireUser(options.db, config.sessionSecret), auditPortalMutations(options.db), portalCapabilityRoutes(options.db, alipay))
  app.use('/api/portal/payments', requireUser(options.db, config.sessionSecret), portalPaymentRoutes(options.db, alipay))
  app.use('/api/portal/domains', requireUser(options.db, config.sessionSecret), portalDomainRoutes(options.db, providerResolver, { alipayAvailable: async () => Boolean(await alipay.provider()) }))
  app.use('/api/portal/root-grants', requireUser(options.db, config.sessionSecret), portalGrantRoutes(options.db, providerResolver, { alipayAvailable: async () => Boolean(await alipay.provider()) }))
  app.use('/api', requireAdmin(options.db, config.sessionSecret), adminMutationAudit(options.db), authorizeAdminMutation())
  const managedSender = options.db ? new ManagedSmtpNotificationSender(options.db, vault, config) : null
  const operationsAlerts = options.db ? new OperationsAlertService(options.db, vault) : null
  app.locals.operationsAlerts = operationsAlerts
  if (managedSender && operationsAlerts) app.use('/api', operationsRoutes(options.db, providerResolver, managedSender, operationsAlerts))
  app.use('/api', adminManagementRoutes(options.db))
  app.use('/api/domain-sources/aliyun', requireAdmin(options.db, config.sessionSecret), domainSourceRoutes({ db: options.db, repository: aliyunAccounts, vault, providerFactory: aliyunProviderFactory, providers: providerResolver }))
  app.use('/api', requireAdmin(options.db, config.sessionSecret), adminSettingsRoutes(options.db, vault, config))
  app.use('/api/dns-operations', requireAdmin(options.db, config.sessionSecret), dnsOperationRoutes(options.db, providerResolver))
  app.use('/api', requireAdmin(options.db, config.sessionSecret), platformRoutes(options.db))
  app.use('/api', requireAdmin(options.db, config.sessionSecret), adminGrantRoutes(options.db))
  app.use('/api/my', requireAdmin(options.db, config.sessionSecret), customerRoutes(options.db))
  app.use('/api/domains', requireAdmin(options.db, config.sessionSecret), domainAssetRoutes(options.db, providerResolver))
  app.use('/api/domains', requireAdmin(options.db, config.sessionSecret), dnsRoutes(options.db, providerResolver))
  app.use((error: unknown, request: RequestWithContext, response: Response, _next: NextFunction) => {
    if (error instanceof ApiError) return response.status(error.status).json({ error: { code: error.code, message: error.message, ...(error.fields ? { fields: error.fields } : {}) } })
    console.error(JSON.stringify({ level: 'error', type: 'unhandled_error', requestId: request.requestId, method: request.method, path: request.originalUrl.split('?')[0], error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error) }))
    response.status(500).json({ error: { code: 'INTERNAL_ERROR', message: '服务器暂时无法处理请求' } })
  })
  return app
}
