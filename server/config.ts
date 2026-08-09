import 'dotenv/config'
import { hkdfSync } from 'node:crypto'
import { CredentialVault } from './credential-vault.js'

export interface ServerConfig {
  port: number
  host: string
  trustProxy: string | boolean
  mysqlUrl: string
  appSecret?: string
  sessionSecret: string
  adminEmail: string
  adminPassword: string
  credentialEncryptionKeys: Record<string, string>
  credentialEncryptionActiveKeyId: string
  aliyunAccessKeyId?: string
  aliyunAccessKeySecret?: string
  aliyunAccountName: string
  seedDemoData?: boolean
  isProduction: boolean
  publicBaseUrl?: string
  allowedOrigins?: string[]
  alipayAppId?: string
  alipaySellerId?: string
  alipayPrivateKey?: string
  alipayPublicKey?: string
  alipayGateway?: string
  smtpHost?: string
  smtpPort?: number
  smtpUser?: string
  smtpPassword?: string
  smtpFrom?: string
  setupToken?: string
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const mysqlUrl = env.MYSQL_URL ?? ''
  const appSecret = env.APP_SECRET?.trim() || undefined
  const sessionSecret = env.SESSION_SECRET ?? (appSecret ? deriveSecret(appSecret, 'session-signing', 48).toString('base64url') : '')
  const hasLegacyCredentialConfig = env.CREDENTIAL_ENCRYPTION_KEYS !== undefined || env.CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID !== undefined
  const credentialEncryptionKeys = hasLegacyCredentialConfig
    ? parseCredentialEncryptionKeys(env.CREDENTIAL_ENCRYPTION_KEYS)
    : appSecret ? { app: deriveSecret(appSecret, 'credential-encryption', 32).toString('base64') } : {}
  const credentialEncryptionActiveKeyId = hasLegacyCredentialConfig ? env.CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID ?? '' : appSecret ? 'app' : ''
  new CredentialVault(credentialEncryptionKeys, credentialEncryptionActiveKeyId)
  if ((Object.keys(credentialEncryptionKeys).length || credentialEncryptionActiveKeyId) && !Object.hasOwn(credentialEncryptionKeys, credentialEncryptionActiveKeyId)) throw new Error('CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID must reference a configured key')
  const publicBaseUrl = env.PUBLIC_BASE_URL ?? `http://127.0.0.1:${Number(env.PORT ?? 4173)}`
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim().replace(/\/$/, '')).filter(Boolean)
  const legacyAdmin = normalizeLegacyAdmin(env.ADMIN_EMAIL, env.ADMIN_PASSWORD)
  try { allowedOrigins.push(new URL(publicBaseUrl).origin) } catch { /* Startup validation reports malformed public URLs at their consumer. */ }
  if (env.NODE_ENV !== 'production') {
    allowedOrigins.push('http://127.0.0.1:5173', 'http://localhost:5173')
  }
  return {
    port: Number(env.PORT ?? 4173),
    host: env.HOST ?? (env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1'),
    trustProxy: env.TRUST_PROXY === 'true' ? true : env.TRUST_PROXY === 'false' ? false : env.TRUST_PROXY ?? 'loopback, linklocal, uniquelocal',
    mysqlUrl,
    appSecret,
    sessionSecret,
    adminEmail: legacyAdmin.email,
    adminPassword: legacyAdmin.password,
    credentialEncryptionKeys,
    credentialEncryptionActiveKeyId,
    aliyunAccessKeyId: env.ALIYUN_ACCESS_KEY_ID || undefined,
    aliyunAccessKeySecret: env.ALIYUN_ACCESS_KEY_SECRET || undefined,
    aliyunAccountName: env.ALIYUN_ACCOUNT_NAME?.trim() || '统一阿里云账号',
    seedDemoData: env.SEED_DEMO_DATA === 'true',
    isProduction: env.NODE_ENV === 'production',
    publicBaseUrl,
    allowedOrigins: [...new Set(allowedOrigins)],
    alipayAppId: env.ALIPAY_APP_ID ?? '',
    alipaySellerId: env.ALIPAY_SELLER_ID ?? '',
    alipayPrivateKey: env.ALIPAY_PRIVATE_KEY ?? '',
    alipayPublicKey: env.ALIPAY_PUBLIC_KEY ?? '',
    alipayGateway: env.ALIPAY_GATEWAY ?? 'https://openapi.alipay.com/gateway.do',
    smtpHost: env.SMTP_HOST ?? '', smtpPort: Number(env.SMTP_PORT ?? 465), smtpUser: env.SMTP_USER ?? '', smtpPassword: env.SMTP_PASSWORD ?? '', smtpFrom: env.SMTP_FROM ?? '',
    setupToken: env.SETUP_TOKEN?.trim() || undefined,
  }
}

function normalizeLegacyAdmin(emailValue: string | undefined, passwordValue: string | undefined): { email: string; password: string } {
  const email = emailValue?.trim() ?? ''
  const password = passwordValue ?? ''
  const normalized = password.trim().toLowerCase()
  const placeholder = email === 'admin@example.com' || email.startsWith('replace-with-') || normalized === 'change-me-on-first-login' || normalized.startsWith('replace-with-')
  return !email || !password || placeholder ? { email: '', password: '' } : { email, password }
}

function deriveSecret(secret: string, purpose: string, length: number): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret), Buffer.from('chengyu-dns-v1'), Buffer.from(purpose), length))
}

function parseCredentialEncryptionKeys(value: string | undefined): Record<string, string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(value ?? '{}')
  } catch {
    throw new Error('CREDENTIAL_ENCRYPTION_KEYS must be a JSON object')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('CREDENTIAL_ENCRYPTION_KEYS must be a JSON object')
  return parsed as Record<string, string>
}

export function assertDatabaseConfig(config: ServerConfig): void {
  if (!config.mysqlUrl) throw new Error('MYSQL_URL is required')
  if (config.adminEmail || config.adminPassword) assertAdminConfig(config)
  if (config.setupToken && config.setupToken.length < 16) throw new Error('SETUP_TOKEN must be at least 16 characters')
  if (config.isProduction && config.seedDemoData) throw new Error('SEED_DEMO_DATA=true is not allowed in production')
}

export function applyAppSecret(config: ServerConfig, appSecret: string): ServerConfig {
  const hasCredentialKey = Object.hasOwn(config.credentialEncryptionKeys, config.credentialEncryptionActiveKeyId)
  return {
    ...config,
    appSecret,
    sessionSecret: config.sessionSecret || deriveSecret(appSecret, 'session-signing', 48).toString('base64url'),
    credentialEncryptionKeys: hasCredentialKey ? config.credentialEncryptionKeys : { app: deriveSecret(appSecret, 'credential-encryption', 32).toString('base64') },
    credentialEncryptionActiveKeyId: hasCredentialKey ? config.credentialEncryptionActiveKeyId : 'app',
  }
}

export function assertRuntimeConfig(config: ServerConfig): void {
  if (config.isProduction && config.appSecret && config.appSecret.length < 32) throw new Error('APP_SECRET must be at least 32 characters in production')
  if (config.isProduction && config.sessionSecret.length < 32) throw new Error('APP_SECRET or SESSION_SECRET must provide at least 32 characters in production')
  if (config.isProduction && !Object.hasOwn(config.credentialEncryptionKeys, config.credentialEncryptionActiveKeyId)) throw new Error('CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID must reference a configured key')
}

function assertAdminConfig(config: Pick<ServerConfig, 'adminEmail' | 'adminPassword'>): void {
  const email = config.adminEmail.trim().toLowerCase()
  if (!email || email === 'admin@example.com' || email.startsWith('replace-with-')) throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD must be configured together without placeholders')
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('ADMIN_EMAIL must be a valid email address')

  const normalizedPassword = config.adminPassword.trim().toLowerCase()
  if (!normalizedPassword || normalizedPassword === 'change-me-on-first-login' || normalizedPassword.startsWith('replace-with-')) throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD must be configured together without placeholders')
  if (config.adminPassword.length < 8 || config.adminPassword.length > 1024) throw new Error('ADMIN_PASSWORD must be between 8 and 1024 characters')
}
