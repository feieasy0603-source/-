import 'dotenv/config'
import { CredentialVault } from './credential-vault.js'

export interface ServerConfig {
  port: number
  host: string
  trustProxy: string | boolean
  mysqlUrl: string
  sessionSecret: string
  adminEmail: string
  adminPassword: string
  credentialEncryptionKeys: Record<string, string>
  credentialEncryptionActiveKeyId: string
  isProduction: boolean
  publicBaseUrl?: string
  alipayAppId?: string
  alipayPrivateKey?: string
  alipayPublicKey?: string
  alipayGateway?: string
  smtpHost?: string
  smtpPort?: number
  smtpUser?: string
  smtpPassword?: string
  smtpFrom?: string
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const mysqlUrl = env.MYSQL_URL ?? ''
  const sessionSecret = env.SESSION_SECRET ?? ''
  const credentialEncryptionKeys = parseCredentialEncryptionKeys(env.CREDENTIAL_ENCRYPTION_KEYS)
  const credentialEncryptionActiveKeyId = env.CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID ?? ''
  new CredentialVault(credentialEncryptionKeys, credentialEncryptionActiveKeyId)
  if ((Object.keys(credentialEncryptionKeys).length || credentialEncryptionActiveKeyId) && !Object.hasOwn(credentialEncryptionKeys, credentialEncryptionActiveKeyId)) throw new Error('CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID must reference a configured key')
  return {
    port: Number(env.PORT ?? 4173),
    host: env.HOST ?? '127.0.0.1',
    trustProxy: env.TRUST_PROXY === 'true' ? true : env.TRUST_PROXY === 'false' ? false : env.TRUST_PROXY ?? 'loopback',
    mysqlUrl,
    sessionSecret,
    adminEmail: env.ADMIN_EMAIL ?? 'admin@example.com',
    adminPassword: env.ADMIN_PASSWORD ?? 'change-me-on-first-login',
    credentialEncryptionKeys,
    credentialEncryptionActiveKeyId,
    isProduction: env.NODE_ENV === 'production',
    publicBaseUrl: env.PUBLIC_BASE_URL ?? `http://127.0.0.1:${Number(env.PORT ?? 4173)}`,
    alipayAppId: env.ALIPAY_APP_ID ?? '',
    alipayPrivateKey: env.ALIPAY_PRIVATE_KEY ?? '',
    alipayPublicKey: env.ALIPAY_PUBLIC_KEY ?? '',
    alipayGateway: env.ALIPAY_GATEWAY ?? 'https://openapi.alipay.com/gateway.do',
    smtpHost: env.SMTP_HOST ?? '', smtpPort: Number(env.SMTP_PORT ?? 465), smtpUser: env.SMTP_USER ?? '', smtpPassword: env.SMTP_PASSWORD ?? '', smtpFrom: env.SMTP_FROM ?? '',
  }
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
  if (config.isProduction && config.sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters in production')
  if (config.isProduction && !Object.hasOwn(config.credentialEncryptionKeys, config.credentialEncryptionActiveKeyId)) throw new Error('CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID must reference a configured key')
  if (config.isProduction && (!config.smtpHost || !config.smtpFrom)) throw new Error('SMTP_HOST and SMTP_FROM must be configured in production')
}
