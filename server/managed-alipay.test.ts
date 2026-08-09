import express, { type Request } from 'express'
import type { Pool, PoolConnection } from 'mysql2/promise'
import request from 'supertest'
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { CredentialVault } from './credential-vault.js'
import type { ServerConfig } from './config.js'
import { alipaySettingsInput, ManagedAlipayProvider } from './payment/managed-alipay.js'
import { adminSettingsRoutes } from './routes/admin-settings.js'

function config(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return { port: 4173, host: '127.0.0.1', trustProxy: false, mysqlUrl: 'unused', appSecret: 'a'.repeat(32), sessionSecret: 's'.repeat(48), adminEmail: '', adminPassword: '', credentialEncryptionKeys: { app: Buffer.alloc(32, 1).toString('base64') }, credentialEncryptionActiveKeyId: 'app', aliyunAccountName: 'test', isProduction: false, publicBaseUrl: 'https://dns.example.com', alipayGateway: 'https://openapi.alipay.com/gateway.do', ...overrides }
}

describe('managed Alipay settings', () => {
  it('validates HTTPS gateways and paired RSA2 keys', () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    expect(alipaySettingsInput({ enabled: true, appId: '2024', gateway: 'https://openapi.alipay.com/gateway.do/', publicBaseUrl: 'https://dns.example.com', privateKey, alipayPublicKey: publicKey })).toMatchObject({ enabled: true, appId: '2024', gateway: 'https://openapi.alipay.com/gateway.do', publicBaseUrl: 'https://dns.example.com' })
    expect(alipaySettingsInput({ enabled: true, appId: '2024', gateway: 'https://openapi.alipay.com/gateway.do', publicBaseUrl: 'https://dns.example.com', privateKey: privateKey.replace(/-----[^-]+-----|\s/g, ''), alipayPublicKey: publicKey.replace(/-----[^-]+-----|\s/g, '') })).toMatchObject({ privateKey: expect.stringContaining('BEGIN PRIVATE KEY'), alipayPublicKey: expect.stringContaining('BEGIN PUBLIC KEY') })
    expect(() => alipaySettingsInput({ enabled: true, appId: '2024', gateway: 'http://example.com', publicBaseUrl: 'https://dns.example.com', privateKey, alipayPublicKey: publicKey })).toThrowError(expect.objectContaining({ code: 'INVALID_ALIPAY_SETTINGS' }))
    expect(() => alipaySettingsInput({ enabled: true, appId: '2024', gateway: 'https://example.com', publicBaseUrl: 'https://dns.example.com', privateKey })).toThrowError(expect.objectContaining({ code: 'INVALID_ALIPAY_SETTINGS' }))
    expect(() => alipaySettingsInput({ enabled: true, appId: '2024', gateway: 'https://example.com', publicBaseUrl: 'http://dns.example.com', privateKey, alipayPublicKey: publicKey })).toThrowError(expect.objectContaining({ code: 'INVALID_ALIPAY_SETTINGS' }))
    expect(() => alipaySettingsInput({ enabled: true, appId: '2024', gateway: 'https://openapi.alipay.com/gateway.do?debug=1', publicBaseUrl: 'https://dns.example.com', privateKey, alipayPublicKey: publicKey })).toThrowError(expect.objectContaining({ code: 'INVALID_ALIPAY_SETTINGS' }))
    expect(() => alipaySettingsInput({ enabled: true, appId: '2024', gateway: 'https://example.com', publicBaseUrl: 'https://dns.example.com', privateKey: 'bad', alipayPublicKey: 'bad' })).toThrowError(expect.objectContaining({ code: 'INVALID_ALIPAY_SETTINGS' }))
    expect(createPrivateKey(privateKey)).toBeTruthy()
    expect(createPublicKey(publicKey)).toBeTruthy()
  })

  it('uses environment credentials until a database profile is configured', async () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const provider = new ManagedAlipayProvider(null, new CredentialVault(config().credentialEncryptionKeys, 'app'), config({ alipayAppId: 'env-app', alipaySellerId: '2088000000000000', alipayPrivateKey: privateKey, alipayPublicKey: publicKey }), 'https://dns.example.com')
    await expect(provider.settings()).resolves.toMatchObject({ source: 'environment', available: true, notifyUrl: 'https://dns.example.com/api/payments/alipay/callback' })
    await expect(provider.provider()).resolves.toBeTruthy()
  })

  it('does not restore legacy environment payment after an administrator disables it', async () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const db = { query: vi.fn(async () => [[{
      enabled: 0,
      app_id: '',
      seller_id: '',
      gateway: 'https://openapi.alipay.com/gateway.do',
      public_base_url: 'https://dns.example.com',
      credentials_key_id: null,
      credentials_ciphertext: null,
      credentials_iv: null,
      credentials_auth_tag: null,
      updated_by: 7,
    }], []]) } as unknown as Pool
    const fallback = config({ alipayAppId: 'env-app', alipaySellerId: '2088000000000000', alipayPrivateKey: privateKey, alipayPublicKey: publicKey })
    const provider = new ManagedAlipayProvider(db, new CredentialVault(fallback.credentialEncryptionKeys, 'app'), fallback, 'https://dns.example.com')

    await expect(provider.settings()).resolves.toMatchObject({ source: 'database', enabled: false, available: false, appId: '' })
    await expect(provider.provider()).resolves.toBeNull()
  })

  it('repairs a legacy official gateway with HTTP and a trailing slash', async () => {
    const db = { query: vi.fn(async () => [[{
      enabled: 1,
      app_id: 'db-app',
      seller_id: '2088000000000000',
      gateway: 'http://openapi.alipay.com/gateway.do/',
      public_base_url: 'https://dns.example.com',
      credentials_key_id: 'app',
      credentials_ciphertext: 'encrypted',
      credentials_iv: 'iv',
      credentials_auth_tag: 'tag',
      updated_by: 7,
    }], []]) } as unknown as Pool
    const provider = new ManagedAlipayProvider(db, new CredentialVault(config().credentialEncryptionKeys, 'app'), config(), 'https://dns.example.com')

    await expect(provider.settings()).resolves.toMatchObject({
      gateway: 'https://openapi.alipay.com/gateway.do',
      available: true,
    })
  })

  it('allows an administrator to save encrypted database settings', async () => {
    let profile = { enabled: 0, app_id: '', seller_id: '', gateway: 'https://openapi.alipay.com/gateway.do', public_base_url: '', credentials_key_id: null as string | null, credentials_ciphertext: null as string | null, credentials_iv: null as string | null, credentials_auth_tag: null as string | null }
    const connection = { beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), query: vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.includes('FROM payment_settings')) return [[profile], []]
      if (sql.startsWith('UPDATE payment_settings')) { profile = { enabled: Number(values[0]), app_id: String(values[1]), seller_id: String(values[2]), gateway: String(values[3]), public_base_url: String(values[4]), credentials_key_id: values[5] as string, credentials_ciphertext: values[6] as string, credentials_iv: values[7] as string, credentials_auth_tag: values[8] as string }; return [{ affectedRows: 1 }, []] }
      return [[], []]
    }) } as unknown as PoolConnection
    const db = { getConnection: vi.fn(async () => connection), query: vi.fn(async (sql: string) => sql.includes('FROM payment_settings') ? [[profile], []] : [[], []]) } as unknown as Pool
    const app = express(); app.use(express.json()); app.use((req, _res, next) => { (req as Request & { adminId: number }).adminId = 3; next() }); app.use(adminSettingsRoutes(db, new CredentialVault(config().credentialEncryptionKeys, 'app'), config()))
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const response = await request(app).patch('/payment-settings').send({ enabled: true, appId: 'db-app', sellerId: '2088000000000000', gateway: 'https://openapi.alipay.com/gateway.do', publicBaseUrl: 'https://pay.example.com', privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), alipayPublicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() })

    expect(response.status).toBe(200)
    expect(response.body.settings).toMatchObject({ source: 'database', enabled: true, sellerId: '2088000000000000', publicBaseUrl: 'https://pay.example.com', notifyUrl: 'https://pay.example.com/api/payments/alipay/callback', messageUrl: 'https://pay.example.com/api/payments/alipay/message', credentialsConfigured: true, available: true })
    expect(profile.credentials_ciphertext).toBeTruthy()
    expect(profile.credentials_ciphertext).not.toContain('BEGIN PRIVATE KEY')
  })
})
