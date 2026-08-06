import { describe, expect, it } from 'vitest'
import { CredentialVault } from './credential-vault.js'
import { seedDatabase, seedPlanRows, seedSourceInitialization, type SeedConfig } from './seed.js'

const encryptionKey = Buffer.alloc(32, 7).toString('base64')
const credentialConfig = {
  aliyunAccountName: '生产阿里云账号',
  credentialEncryptionKeys: { v1: encryptionKey },
  credentialEncryptionActiveKeyId: 'v1',
}

const seedConfig: SeedConfig = {
  adminEmail: 'admin@dns.example.test',
  adminPassword: 'a-strong-initial-password',
  isProduction: false,
  seedDemoData: false,
  ...credentialConfig,
}

function recordingConnection() {
  const statements: string[] = []
  const connection = {
    execute: async (sql: string) => {
      statements.push(sql)
      return [[], []]
    },
  } as unknown as Parameters<typeof seedDatabase>[0]
  return { connection, statements }
}

describe('database seed data', () => {
  it('defines stable unique plan keys for idempotent inserts', () => {
    const first = seedPlanRows()
    const second = seedPlanRows()
    expect(first.map(plan => plan.kind)).toEqual(['subdomain', 'root'])
    expect(new Set(first.map(plan => plan.kind)).size).toBe(first.length)
    expect(second).toEqual(first)
  })

  it('encrypts a complete Aliyun credential pair for initialization', () => {
    const source = seedSourceInitialization({ ...credentialConfig, aliyunAccessKeyId: 'LTAI-seed-id', aliyunAccessKeySecret: 'seed-secret' })
    expect(source).toMatchObject({ provider: 'aliyun', status: 'connected', credentialState: 'encrypted', name: '生产阿里云账号' })
    expect(source.credentials).toBeDefined()
    expect(new CredentialVault(credentialConfig.credentialEncryptionKeys, 'v1').decrypt(source.credentials!)).toEqual({ accessKeyId: 'LTAI-seed-id', accessKeySecret: 'seed-secret' })
    expect(JSON.stringify(source.credentials)).not.toContain('seed-secret')
  })

  it.each([
    [{ aliyunAccessKeyId: 'LTAI-only-id' }],
    [{ aliyunAccessKeySecret: 'only-secret' }],
  ])('rejects a partial Aliyun credential configuration', partial => {
    expect(() => seedSourceInitialization({ ...credentialConfig, ...partial })).toThrow('ALIYUN_ACCESS_KEY_ID and ALIYUN_ACCESS_KEY_SECRET must be configured together')
  })

  it('creates only a disabled placeholder when Aliyun credentials are absent', () => {
    expect(seedSourceInitialization(credentialConfig)).toEqual({
      name: '生产阿里云账号',
      provider: 'manual',
      status: 'disabled',
      credentialState: 'missing',
      lastError: '未配置阿里云凭据',
    })
  })

  it('writes only production initialization data when demo data is disabled', async () => {
    const { connection, statements } = recordingConnection()

    await seedDatabase(connection, { ...seedConfig, isProduction: true })

    expect(statements).toEqual(expect.arrayContaining([
      expect.stringContaining('INSERT IGNORE INTO admins'),
      expect.stringContaining('INSERT INTO plans'),
      expect.stringContaining('INSERT IGNORE INTO domain_sources'),
    ]))
    expect(statements.some(sql => /\b(?:customers|domains|orders|subscriptions|dns_records|activities)\b/.test(sql))).toBe(false)
  })

  it('leaves the administrator table empty when legacy credentials are not configured', async () => {
    const { connection, statements } = recordingConnection()
    await seedDatabase(connection, { ...seedConfig, adminEmail: '', adminPassword: '' })
    expect(statements.some(sql => sql.includes('INTO admins'))).toBe(false)
    expect(statements.some(sql => sql.includes('INTO plans'))).toBe(true)
  })

  it('writes sample business data only when explicitly enabled outside production', async () => {
    const { connection, statements } = recordingConnection()

    await seedDatabase(connection, { ...seedConfig, seedDemoData: true })

    for (const table of ['customers', 'domains', 'orders', 'subscriptions', 'dns_records', 'activities']) {
      expect(statements.some(sql => new RegExp(`\\b${table}\\b`).test(sql))).toBe(true)
    }
  })

  it('refuses production demo data before writing any rows', async () => {
    const { connection, statements } = recordingConnection()

    await expect(seedDatabase(connection, { ...seedConfig, isProduction: true, seedDemoData: true })).rejects.toThrow('SEED_DEMO_DATA=true is not allowed in production')
    expect(statements).toEqual([])
  })
})
