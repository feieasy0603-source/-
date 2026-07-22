import { describe, expect, it } from 'vitest'
import { assertDatabaseConfig, loadConfig } from './config.js'

const validKey = Buffer.alloc(32, 1).toString('base64')
const productionEnv = {
  NODE_ENV: 'production',
  MYSQL_URL: 'mysql://user:password@127.0.0.1:3306/chengyu_dns',
  SESSION_SECRET: 'a-session-secret-that-is-at-least-32-characters',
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
    [{ ...validProductionEnv, SMTP_FROM: 'DNS <dns@example.com>' }],
    [{ ...validProductionEnv, SMTP_HOST: 'smtp.example.com' }],
  ])('requires SMTP host and sender configuration in production', env => {
    expect(() => assertDatabaseConfig(loadConfig(env))).toThrow('SMTP_HOST and SMTP_FROM must be configured in production')
  })

  it('accepts SMTP host and sender configuration in production without SMTP authentication', () => {
    expect(() => assertDatabaseConfig(loadConfig({ ...validProductionEnv, SMTP_HOST: 'smtp.example.com', SMTP_FROM: 'DNS <dns@example.com>' }))).not.toThrow()
  })

  it('allows development startup without SMTP configuration', () => {
    expect(() => assertDatabaseConfig(loadConfig({ NODE_ENV: 'development', MYSQL_URL: productionEnv.MYSQL_URL }))).not.toThrow()
  })
})
