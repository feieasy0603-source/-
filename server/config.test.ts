import { describe, expect, it } from 'vitest'
import { assertDatabaseConfig, loadConfig } from './config.js'

const validKey = Buffer.alloc(32, 1).toString('base64')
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
    expect(() => assertDatabaseConfig(loadConfig(productionEnv))).toThrow('CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID must reference a configured key')
  })

  it.each([
    [{ ...validProductionEnv, SMTP_FROM: '' }],
    [{ ...validProductionEnv, SMTP_HOST: '' }],
  ])('requires SMTP host and sender configuration in production', env => {
    expect(() => assertDatabaseConfig(loadConfig(env))).toThrow('SMTP_HOST and SMTP_FROM must be configured in production')
  })

  it('accepts SMTP host and sender configuration in production without SMTP authentication', () => {
    expect(() => assertDatabaseConfig(loadConfig(validProductionEnv))).not.toThrow()
  })

  it('allows development startup without SMTP configuration', () => {
    expect(() => assertDatabaseConfig(loadConfig({ NODE_ENV: 'development', MYSQL_URL: productionEnv.MYSQL_URL }))).not.toThrow()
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
    expect(loadConfig({ NODE_ENV: 'development' }).host).toBe('127.0.0.1')
    expect(loadConfig({ NODE_ENV: 'production', HOST: '127.0.0.1' }).host).toBe('127.0.0.1')
  })

  it.each([
    ['missing', undefined],
    ['default', 'admin@example.com'],
    ['sample placeholder', 'replace-with-admin-email'],
  ])('rejects a %s production administrator email', (_label, adminEmail) => {
    expect(() => assertDatabaseConfig(loadConfig({ ...validProductionEnv, ADMIN_EMAIL: adminEmail }))).toThrow('ADMIN_EMAIL')
  })

  it('rejects an invalid production administrator email', () => {
    expect(() => assertDatabaseConfig(loadConfig({ ...validProductionEnv, ADMIN_EMAIL: 'not-an-email' }))).toThrow('ADMIN_EMAIL must be a valid email address in production')
  })

  it.each([
    ['missing', undefined],
    ['default', 'change-me-on-first-login'],
    ['sample placeholder', 'replace-with-a-strong-initial-password'],
  ])('rejects a %s production administrator password without revealing it', (_label, adminPassword) => {
    try {
      assertDatabaseConfig(loadConfig({ ...validProductionEnv, ADMIN_PASSWORD: adminPassword }))
      throw new Error('expected production administrator password validation to fail')
    } catch (error) {
      expect(String(error)).toContain('ADMIN_PASSWORD')
      if (adminPassword) expect(String(error)).not.toContain(adminPassword)
    }
  })

  it('rejects a short production administrator password', () => {
    expect(() => assertDatabaseConfig(loadConfig({ ...validProductionEnv, ADMIN_PASSWORD: 'short-pass' }))).toThrow('ADMIN_PASSWORD must be between 12 and 1024 characters in production')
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
