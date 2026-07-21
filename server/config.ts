import 'dotenv/config'

export interface ServerConfig {
  port: number
  mysqlUrl: string
  sessionSecret: string
  adminEmail: string
  adminPassword: string
  aliyunAccessKeyId: string
  aliyunAccessKeySecret: string
  isProduction: boolean
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const mysqlUrl = env.MYSQL_URL ?? ''
  const sessionSecret = env.SESSION_SECRET ?? ''
  return {
    port: Number(env.PORT ?? 4173),
    mysqlUrl,
    sessionSecret,
    adminEmail: env.ADMIN_EMAIL ?? 'admin@example.com',
    adminPassword: env.ADMIN_PASSWORD ?? 'change-me-on-first-login',
    aliyunAccessKeyId: env.ALIYUN_ACCESS_KEY_ID ?? '',
    aliyunAccessKeySecret: env.ALIYUN_ACCESS_KEY_SECRET ?? '',
    isProduction: env.NODE_ENV === 'production',
  }
}

export function assertDatabaseConfig(config: ServerConfig): void {
  if (!config.mysqlUrl) throw new Error('MYSQL_URL is required')
  if (config.isProduction && config.sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters in production')
}
