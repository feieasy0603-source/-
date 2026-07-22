import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import helmet from 'helmet'
import type { Pool } from 'mysql2/promise'
import { loadConfig, type ServerConfig } from './config.js'
import { authRoutes, portalAuthRoutes, requireAdmin, requireUser } from './routes/auth.js'
import { ApiError } from './errors.js'
import { customerRoutes } from './routes/customer.js'
import { dnsRoutes } from './routes/dns.js'
import { platformRoutes } from './routes/platform.js'
import { portalDomainRoutes } from './routes/portal-domains.js'
import { adminGrantRoutes, portalGrantRoutes } from './routes/grants.js'
import { AlipayProvider } from './payment/alipay.js'
import { publicPaymentRoutes, portalPaymentRoutes } from './routes/payments.js'
import { enqueueNotification } from './notifications/mailer.js'
import { AliyunDnsProvider } from './aliyun-provider.js'
import { CredentialVault } from './credential-vault.js'
import { FixedDnsProviderResolver, MySqlAliyunAccountRepository, MySqlDnsProviderResolver } from './aliyun-accounts.js'
import { domainSourceRoutes } from './routes/domain-sources.js'

const unavailableProvider: DnsProvider = {
  listZones: async () => { throw new ApiError(503, 'CREDENTIALS_UNAVAILABLE', '阿里云账号凭据暂不可用') },
  listRecords: async () => { throw new ApiError(503, 'CREDENTIALS_UNAVAILABLE', '阿里云账号凭据暂不可用') },
  createRecord: async () => { throw new ApiError(503, 'CREDENTIALS_UNAVAILABLE', '阿里云账号凭据暂不可用') },
  updateRecord: async () => { throw new ApiError(503, 'CREDENTIALS_UNAVAILABLE', '阿里云账号凭据暂不可用') },
  deleteRecord: async () => { throw new ApiError(503, 'CREDENTIALS_UNAVAILABLE', '阿里云账号凭据暂不可用') },
}
import type { AliyunProviderFactory, DnsProvider, DnsProviderResolver } from './provider.js'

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
  app.use(helmet())
  app.use(express.json({ limit: '1mb' }))
  app.use(express.urlencoded({ extended: false, limit: '1mb' }))
  const vault = new CredentialVault(config.credentialEncryptionKeys, config.credentialEncryptionActiveKeyId)
  const aliyunProviderFactory = options.aliyunProviderFactory ?? ((id: string, secret: string) => new AliyunDnsProvider(id, secret))
  const providerResolver = options.providerResolver
    ?? (options.dnsProvider
      ? new FixedDnsProviderResolver(options.dnsProvider)
      : new MySqlDnsProviderResolver(options.db as Pool, vault, aliyunProviderFactory))
  const aliyunAccounts = new MySqlAliyunAccountRepository(options.db as Pool, vault)
  app.locals.providerResolver = providerResolver
  app.locals.aliyunProviderFactory = aliyunProviderFactory
  app.get('/api/health', (_request, response) => response.json({ ok: true }))
  app.use('/api/auth', authRoutes({ db: options.db, cookieSecure: config.isProduction, sessionSecret: config.sessionSecret }))
  app.use('/api/portal/auth', portalAuthRoutes({ db: options.db, cookieSecure: config.isProduction, sessionSecret: config.sessionSecret, sendVerificationCode: options.sendVerificationCode ?? (async (email, purpose, code) => { if (options.db) await enqueueNotification(options.db, email, purpose, { code }) }) }))
  app.get('/api/portal/me', requireUser(options.db, config.sessionSecret), (request: Request & { userId?: number; customerId?: number }, response: Response) => response.json({ user: { id: request.userId, customerId: request.customerId } }))
  app.get('/api/me', requireAdmin(options.db, config.sessionSecret), (request: Request & { adminId?: number }, response: Response) => response.json({ user: { id: request.adminId } }))
  const provider = options.dnsProvider ?? unavailableProvider
  const baseUrl = (config.publicBaseUrl ?? `http://127.0.0.1:${config.port}`).replace(/\/$/, '')
  const alipay = config.alipayAppId && config.alipayPrivateKey && config.alipayPublicKey ? new AlipayProvider({ appId: config.alipayAppId, privateKey: config.alipayPrivateKey, alipayPublicKey: config.alipayPublicKey, gateway: config.alipayGateway ?? 'https://openapi.alipay.com/gateway.do', notifyUrl: `${baseUrl}/api/payments/alipay/callback`, returnUrl: `${baseUrl}/portal.html` }) : null
  app.use('/api/payments', publicPaymentRoutes(options.db, alipay))
  app.use('/api/portal/payments', requireUser(options.db, config.sessionSecret), portalPaymentRoutes(options.db, alipay))
  app.use('/api/portal/domains', requireUser(options.db, config.sessionSecret), portalDomainRoutes(options.db, provider))
  app.use('/api/portal/root-grants', requireUser(options.db, config.sessionSecret), portalGrantRoutes(options.db, provider))
  app.use('/api/domain-sources/aliyun', requireAdmin(options.db, config.sessionSecret), domainSourceRoutes({ db: options.db, repository: aliyunAccounts, vault, providerFactory: aliyunProviderFactory, providers: providerResolver }))
  app.use('/api', requireAdmin(options.db, config.sessionSecret), platformRoutes(options.db, provider))
  app.use('/api', requireAdmin(options.db, config.sessionSecret), adminGrantRoutes(options.db))
  app.use('/api/my', requireAdmin(options.db, config.sessionSecret), customerRoutes(options.db))
  app.use('/api/domains', requireAdmin(options.db, config.sessionSecret), dnsRoutes(options.db, provider))
  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    if (error instanceof ApiError) return response.status(error.status).json({ error: { code: error.code, message: error.message, ...(error.fields ? { fields: error.fields } : {}) } })
    console.error(error)
    response.status(500).json({ error: { code: 'INTERNAL_ERROR', message: '服务器暂时无法处理请求' } })
  })
  return app
}
