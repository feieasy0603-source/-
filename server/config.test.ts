import { describe, expect, it } from 'vitest'
import { assertDatabaseConfig, assertRuntimeConfig, loadConfig } from './config.js'

const validKey = Buffer.alloc(32, 1).toString('base64')
const appSecret = 'an-application-secret-that-is-at-least-32-characters'
const productionEnv = {
  NODE_ENV: 'production',
  MYSQL_URL: 'mysql://user:password@127.0.0.1:3306/chengyu_dns',
  SESSION_SECRET: 'a-session-secret-that-is-at-least-32-characters',
  ADMIN_EMAIL: 'admin@dns.example.test',
  ADMIN_PASSWORD: 'a-strong-initial-password',
  SMTP_HOST: 'smtp.example.com',
  SMTP_FROM: 'DNS <dns@example.com>',
}
const validProductionEnv = {
  ...productionEnv,
  CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ v1: validKey }),
  CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID: 'v1',
}

describe('credential encryption configuration', () => {
  it('allows an empty key ring in development', () => {
    expect(loadConfig({ NODE_ENV: 'development' }).credentialEncryptionKeys).toEqual({})
  })

  it('parses a valid key ring and active key id', () => {
    expect(loadConfig({ CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ v1: validKey }), CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID: 'v1' })).toMatchObject({ credentialEncryptionKeys: { v1: validKey }, credentialEncryptionActiveKeyId: 'v1' })
  })

  it('loads optional Aliyun seed credentials and account name', () => {
    expect(loadConfig({ ALIYUN_ACCESS_KEY_ID: 'access-id', ALIYUN_ACCESS_KEY_SECRET: 'access-secret', ALIYUN_ACCOUNT_NAME: '  业务账号  ' })).toMatchObject({
      aliyunAccessKeyId: 'access-id',
      aliyunAccessKeySecret: 'access-secret',
      aliyunAccountName: '业务账号',
    })
  })

  it.each(['not-json', 'null', '[]', '"key"'])('rejects %s as a credential key object', value => {
    expect(() => loadConfig({ CREDENTIAL_ENCRYPTION_KEYS: value })).toThrow('CREDENTIAL_ENCRYPTION_KEYS must be a JSON object')
  })

  it('rejects a missing active key id without leaking key material', () => {
    expect(() => loadConfig({ CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ v1: validKey }), CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID: 'missing' })).toThrow('CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID must reference a configured key')
  })

  it('rejects an active key id inherited from the object prototype', () => {
    expect(() => loadConfig({ CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID: 'toString' })).toThrow('CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID must reference a configured key')
  })

  it.each([
    ['invalid base64', 'not-a-base64-key'],
    ['invalid decoded length', Buffer.alloc(31, 1).toString('base64')],
  ])('rejects %s without leaking key material', (_label, key) => {
    try {
      loadConfig({ CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ v1: key }), CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID: 'v1' })
      throw new Error('expected loadConfig to reject the key')
    } catch (error) {
      expect(String(error)).toContain('CREDENTIAL_ENCRYPTION_KEYS contains an invalid key')
      expect(String(error)).not.toContain(key)
    }
  })

  it('requires a configured active key in production startup validation', () => {
    expect(() => assertRuntimeConfig(loadConfig(productionEnv))).toThrow('CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID must reference a configured key')
  })

  it('derives stable, purpose-separated runtime keys from APP_SECRET', () => {
    const first = loadConfig({ APP_SECRET: appSecret })
    const second = loadConfig({ APP_SECRET: appSecret })
    expect(first.sessionSecret).toBe(second.sessionSecret)
    expect(first.credentialEncryptionKeys).toEqual(second.credentialEncryptionKeys)
    expect(first.credentialEncryptionActiveKeyId).toBe('app')
    expect(first.credentialEncryptionKeys.app).not.toBe(first.sessionSecret)
  })

  it('keeps explicit legacy keys when APP_SECRET is also configured', () => {
    const config = loadConfig({ APP_SECRET: appSecret, SESSION_SECRET: productionEnv.SESSION_SECRET, CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ v1: validKey }), CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID: 'v1' })
    expect(config.sessionSecret).toBe(productionEnv.SESSION_SECRET)
    expect(config.credentialEncryptionKeys).toEqual({ v1: validKey })
    expect(config.credentialEncryptionActiveKeyId).toBe('v1')
  })

  it('allows SMTP to be configured after production startup', () => {
    expect(() => assertDatabaseConfig(loadConfig({ ...validProductionEnv, SMTP_HOST: '', SMTP_FROM: '' }))).not.toThrow()
  })

  it('accepts SMTP host and sender configuration in production without SMTP authentication', () => {
    expect(() => assertDatabaseConfig(loadConfig(validProductionEnv))).not.toThrow()
  })

  it('allows development startup without SMTP configuration', () => {
    expect(() => assertDatabaseConfig(loadConfig({ NODE_ENV: 'development', MYSQL_URL: productionEnv.MYSQL_URL }))).not.toThrow()
  })

  it('starts production with APP_SECRET and no preconfigured administrator', () => {
    const config = loadConfig({ NODE_ENV: 'production', MYSQL_URL: productionEnv.MYSQL_URL, APP_SECRET: appSecret, PUBLIC_BASE_URL: 'https://dns.example.test' })
    expect(() => assertDatabaseConfig(config)).not.toThrow()
    expect(() => assertRuntimeConfig(config)).not.toThrow()
  })

  it('allows migration and first startup to begin with only MYSQL_URL', () => {
    const config = loadConfig({ NODE_ENV: 'production', MYSQL_URL: productionEnv.MYSQL_URL })
    expect(() => assertDatabaseConfig(config)).not.toThrow()
    expect(() => assertRuntimeConfig(config)).toThrow('APP_SECRET or SESSION_SECRET')
  })

  it('derives the public origin and merges explicitly allowed administration origins', () => {
    expect(loadConfig({ NODE_ENV: 'production', PUBLIC_BASE_URL: 'https://dns.example.com/portal', ALLOWED_ORIGINS: 'https://admin.example.net/, https://dns.example.com' }).allowedOrigins).toEqual(['https://admin.example.net', 'https://dns.example.com'])
  })

  it('trusts only the default Vite loopback origins automatically during development', () => {
    expect(loadConfig({ NODE_ENV: 'development' }).allowedOrigins).toEqual([
      'http://127.0.0.1:4173',
      'http://127.0.0.1:5173',
      'http://localhost:5173',
    ])
  })

  it('binds production deployments to all interfaces unless HOST is explicit', () => {
    expect(loadConfig({ NODE_ENV: 'production' }).host).toBe('0.0.0.0')
    expect(loadConfig({ NODE_ENV: 'production' }).trustProxy).toBe('loopback, linklocal, uniquelocal')
    expect(loadConfig({ NODE_ENV: 'development' }).host).toBe('127.0.0.1')
    expect(loadConfig({ NODE_ENV: 'production', HOST: '127.0.0.1' }).host).toBe('127.0.0.1')
  })

  it('allows the first administrator to be omitted for browser setup', () => {
    expect(() => assertDatabaseConfig(loadConfig({ ...validProductionEnv, ADMIN_EMAIL: undefined, ADMIN_PASSWORD: undefined }))).not.toThrow()
  })

  it('treats a pair of legacy placeholders as an unconfigured browser setup', () => {
    const config = loadConfig({ ...validProductionEnv, ADMIN_EMAIL: 'replace-with-admin-email', ADMIN_PASSWORD: 'replace-with-a-strong-initial-password' })
    expect(config).toMatchObject({ adminEmail: '', adminPassword: '' })
    expect(() => assertDatabaseConfig(config)).not.toThrow()
  })

  it.each([
    ['default', 'admin@example.com'],
    ['sample placeholder', 'replace-with-admin-email'],
  ])('ignores a %s legacy administrator email and uses browser setup', (_label, adminEmail) => {
    expect(loadConfig({ ...validProductionEnv, ADMIN_EMAIL: adminEmail })).toMatchObject({ adminEmail: '', adminPassword: '' })
  })

  it('rejects an invalid production administrator email', () => {
    expect(() => assertDatabaseConfig(loadConfig({ ...validProductionEnv, ADMIN_EMAIL: 'not-an-email' }))).toThrow('ADMIN_EMAIL must be a valid email address')
  })

  it.each([
    ['missing', undefined],
    ['default', 'change-me-on-first-login'],
    ['sample placeholder', 'replace-with-a-strong-initial-password'],
  ])('ignores a %s legacy administrator password and uses browser setup', (_label, adminPassword) => {
    expect(loadConfig({ ...validProductionEnv, ADMIN_PASSWORD: adminPassword })).toMatchObject({ adminEmail: '', adminPassword: '' })
  })

  it('rejects a short production administrator password', () => {
    expect(() => assertDatabaseConfig(loadConfig({ ...validProductionEnv, ADMIN_PASSWORD: 'short' }))).toThrow('ADMIN_PASSWORD must be between 8 and 1024 characters')
  })

  it('rejects a weak configured setup token', () => {
    expect(() => assertDatabaseConfig(loadConfig({ ...validProductionEnv, SETUP_TOKEN: 'too-short' }))).toThrow('SETUP_TOKEN must be at least 16 characters')
  })

  it('rejects production demo data seeding', () => {
    expect(() => assertDatabaseConfig(loadConfig({ ...validProductionEnv, SEED_DEMO_DATA: 'true' }))).toThrow('SEED_DEMO_DATA=true is not allowed in production')
  })

  it('allows demo data seeding outside production', () => {
    const config = loadConfig({ NODE_ENV: 'development', MYSQL_URL: productionEnv.MYSQL_URL, SEED_DEMO_DATA: 'true' })
    expect(config.seedDemoData).toBe(true)
    expect(() => assertDatabaseConfig(config)).not.toThrow()
  })
})
