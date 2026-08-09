import { generateKeyPairSync } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import mysql, { type Pool } from 'mysql2/promise'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from './app.js'
import { hashPassword } from './auth.js'
import { loadConfig, type ServerConfig } from './config.js'
import { CredentialVault } from './credential-vault.js'
import { createDbPool } from './db.js'
import { ApiError } from './errors.js'
import { runDomainRemovalJobs, runMaintenanceJobs } from './jobs.js'
import { runMigrationStatements } from './migration-runner.js'
import { signAlipayFields } from './payment/alipay.js'
import type { DnsProvider, DnsProviderResolver, RecordPayload, RemoteRecord, RemoteZone } from './provider.js'
import { reconcileDnsOperation } from './dns-reconciliation.js'

class MemoryDnsProvider implements DnsProvider {
  records: RemoteRecord[] = []
  zones: RemoteZone[] = [{ remoteId: 'zone-1', name: 'example.com' }]
  async listZones() { return this.zones }
  async listRecords() { return this.records }
  async createRecord(_zone: RemoteZone, record: RecordPayload) { const created = { remoteId: `rr-${this.records.length + 1}`, ...record }; this.records.push(created); return created }
  async updateRecord(_zone: RemoteZone, remoteId: string, record: RecordPayload) { const updated = { remoteId, ...record }; this.records = this.records.map(item => item.remoteId === remoteId ? updated : item); if (record.value === 'concurrent-a') await new Promise(resolve => setTimeout(resolve, 50)); return updated }
  async deleteRecord(_zone: RemoteZone, remoteId: string) { this.records = this.records.filter(item => item.remoteId !== remoteId) }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

let dnsKeySequence = 0
function dnsKey(label = 'request'): string {
  dnsKeySequence += 1
  return `e2e-${label}-${String(dnsKeySequence).padStart(4, '0')}`
}

const baseConfig = loadConfig()
const sourceUrl = new URL(baseConfig.mysqlUrl)
const sourceDatabase = sourceUrl.pathname.slice(1)
const testDatabase = `${sourceDatabase}_test`
if (!/^[a-zA-Z0-9_]+_test$/.test(testDatabase)) throw new Error('Refusing to use an unsafe test database name')
const serverUrl = new URL(sourceUrl); serverUrl.pathname = ''
const testUrl = new URL(sourceUrl); testUrl.pathname = `/${testDatabase}`
let pool: Pool

async function migrate(db: Pool, selectedFiles?: string[]) {
  const directory = fileURLToPath(new URL('./migrations', import.meta.url)); const files = (await readdir(directory)).filter(file => /^\d+_.+\.sql$/.test(file)).sort()
  for (const file of selectedFiles ? files.filter(file => selectedFiles.includes(file)) : files) {
    const sql = await readFile(join(directory, file), 'utf8')
    const connection = await db.getConnection()
    try { await runMigrationStatements(connection, file, sql) }
    finally { connection.release() }
  }
}

async function createActiveFixtureSubscription(input: { tag: string; domainId: string; customerId: number; serviceName: string; kind: 'subdomain' | 'root' }) {
  const [plans] = await pool.query<(mysql.RowDataPacket & { id: number })[]>("SELECT id FROM plans WHERE kind=? AND status='active' ORDER BY sort_order, id LIMIT 1", [input.kind])
  const [order] = await pool.query<mysql.ResultSetHeader>("INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, plan_id, cycle, amount, source, status, payment_method, payment_status) VALUES (?, ?, ?, (SELECT id FROM domains WHERE public_id=?), ?, ?, ?, 'monthly', 1, 'admin', 'active', 'offline', 'paid')", [`order-fixture-${input.tag}`, `DNSFIXTURE${input.tag.toUpperCase().replace(/[^A-Z0-9]/g, '')}`, input.customerId, input.domainId, input.serviceName, input.kind, plans[0].id])
  const [subscription] = await pool.query<mysql.ResultSetHeader>("INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, plan_id, cycle, status, started_at, expires_at, auto_renew) VALUES (?, ?, ?, (SELECT id FROM domains WHERE public_id=?), ?, ?, ?, 'monthly', 'active', UTC_DATE(), DATE_ADD(UTC_DATE(), INTERVAL 1 MONTH), FALSE)", [`subscription-fixture-${input.tag}`, order.insertId, input.customerId, input.domainId, input.serviceName, input.kind, plans[0].id])
  if (input.kind === 'root') await pool.query('UPDATE domains SET customer_id=?, subscription_id=? WHERE public_id=?', [input.customerId, subscription.insertId, input.domainId])
  return { orderId: order.insertId, subscriptionId: subscription.insertId, planId: plans[0].id }
}

describe.sequential('MySQL-backed portal workflow', () => {
  const codes = new Map<string, string>(); const dns = new MemoryDnsProvider(); const keys = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  let app: ReturnType<typeof createApp>
  let admin: ReturnType<typeof request.agent>; let first: ReturnType<typeof request.agent>; let second: ReturnType<typeof request.agent>
  const config: ServerConfig = { ...baseConfig, mysqlUrl: testUrl.toString(), sessionSecret: 'e2e-session-secret-with-more-than-32-characters', adminEmail: 'admin@example.com', adminPassword: 'correct admin password', credentialEncryptionKeys: { v1: Buffer.alloc(32, 4).toString('base64') }, credentialEncryptionActiveKeyId: 'v1', isProduction: false, publicBaseUrl: 'https://dns.example.com', alipayAppId: '2026000000000000', alipaySellerId: '2088000000000000', alipayPrivateKey: keys.privateKey, alipayPublicKey: keys.publicKey, alipayGateway: 'https://openapi.alipay.test/gateway.do' }

  beforeAll(async () => {
    const root = await mysql.createConnection({ uri: serverUrl.toString() }); await root.query(`DROP DATABASE IF EXISTS \`${testDatabase}\``); await root.query(`CREATE DATABASE \`${testDatabase}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`); await root.end()
    pool = createDbPool(testUrl.toString()); await migrate(pool)
    const adminHash = await hashPassword(config.adminPassword)
    await pool.query("INSERT INTO admins (email, password_hash, status) VALUES (?, ?, 'active')", [config.adminEmail, adminHash])
    await pool.query("INSERT INTO plans (public_id, kind, name, description, monthly_price, yearly_price, record_limit) VALUES ('plan-subdomain','subdomain','二级域名解析','测试',6,60,10), ('plan-root','root','主域名解析','测试',29,299,100)")
    await pool.query("INSERT INTO domain_sources (public_id, provider, name, status) VALUES ('source-test','manual','测试域名源','connected')")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-1',(SELECT id FROM domain_sources WHERE public_id='source-test'),'zone-1','example.com','available'), ('domain-2',(SELECT id FROM domain_sources WHERE public_id='source-test'),'zone-2','exclusive.test','available'), ('domain-3',(SELECT id FROM domain_sources WHERE public_id='source-test'),'zone-3','race.test','available')")
    const credentials = new CredentialVault(config.credentialEncryptionKeys, config.credentialEncryptionActiveKeyId).encrypt({ accessKeyId: 'LTAI-e2e-account', accessKeySecret: 'e2e-secret' })
    await pool.query("INSERT INTO domain_sources (public_id, provider, name, status) VALUES ('source-aliyun-a','aliyun','Primary account','connected'), ('source-aliyun-b','aliyun','Other account','connected')")
    await pool.query('INSERT INTO domain_source_credentials (source_id, key_id, ciphertext, iv, auth_tag) VALUES ((SELECT id FROM domain_sources WHERE public_id=?), ?, ?, ?, ?)', ['source-aliyun-a', credentials.keyId, credentials.ciphertext, credentials.iv, credentials.authTag])
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-conflict',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-b'),'zone-conflict','conflict.example','available')")
    app = createApp({ db: pool, config, dnsProvider: dns, sendVerificationCode: async (email, purpose, code) => { codes.set(`${email}:${purpose}`, code) } })
    admin = request.agent(app); first = request.agent(app); second = request.agent(app)
  }, 30_000)

  afterAll(async () => { if (pool) await pool.end(); const root = await mysql.createConnection({ uri: serverUrl.toString() }); await root.query(`DROP DATABASE IF EXISTS \`${testDatabase}\``); await root.end() })

  it('lets an administrator use the customer portal and switch to administration without another login', async () => {
    const unified = request.agent(app)
    const login = await unified.post('/api/portal/auth/login').send({ email: config.adminEmail, password: config.adminPassword })

    expect(login.status).toBe(200)
    expect(login.body.user).toMatchObject({ email: config.adminEmail, canAccessAdmin: true })
    expect(login.headers['set-cookie']).toEqual(expect.arrayContaining([
      expect.stringContaining('chengyu_portal_session='),
      expect.stringContaining('chengyu_session='),
    ]))
    expect((await unified.get('/api/portal/me')).body.user).toMatchObject({ email: config.adminEmail, canAccessAdmin: true })
    expect((await unified.get('/api/me')).status).toBe(200)
    const [users] = await pool.query<(mysql.RowDataPacket & { admin_id: number | null; status: string; verified: number })[]>('SELECT admin_id, status, email_verified_at IS NOT NULL AS verified FROM users WHERE email=?', [config.adminEmail])
    expect(users).toEqual([expect.objectContaining({ admin_id: expect.any(Number), status: 'active', verified: 1 })])
  })

  it('imports selected zones, reconnects legacy rows, and reports conflicts without auto-importing', async () => {
    dns.zones = [
      { remoteId: 'zone-1', name: 'example.com' },
      { remoteId: 'zone-2', name: 'exclusive.test' },
      { remoteId: 'zone-3', name: 'race.test' },
      { remoteId: 'zone-new', name: 'new.example' },
      { remoteId: 'zone-conflict', name: 'conflict.example' },
      { remoteId: 'zone-unselected', name: 'unselected.example' },
    ]
    expect((await admin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)

    const response = await admin.post('/api/domain-sources/aliyun/source-aliyun-a/import').send({ remoteIds: ['zone-1', 'zone-2', 'zone-3', 'zone-new', 'zone-conflict'] })

    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      imported: ['new.example'],
      reconnected: ['example.com', 'exclusive.test', 'race.test'],
      restored: [],
      alreadyImported: [],
      conflicts: [{ remoteId: 'zone-conflict', name: 'conflict.example', sourceName: 'Other account' }],
    })
    const [domains] = await pool.query<(mysql.RowDataPacket & { public_id: string; source: string; remote_id: string })[]>("SELECT d.public_id, s.public_id AS source, d.remote_id FROM domains d JOIN domain_sources s ON s.id=d.source_id WHERE d.public_id IN ('domain-1', 'domain-2', 'domain-3', 'domain-conflict') OR d.remote_id IN ('zone-new', 'zone-unselected') ORDER BY d.public_id")
    expect(domains).toHaveLength(5)
    expect(domains).toEqual(expect.arrayContaining([
      { public_id: 'domain-1', source: 'source-aliyun-a', remote_id: 'zone-1' },
      { public_id: 'domain-2', source: 'source-aliyun-a', remote_id: 'zone-2' },
      { public_id: 'domain-3', source: 'source-aliyun-a', remote_id: 'zone-3' },
      { public_id: 'domain-conflict', source: 'source-aliyun-b', remote_id: 'zone-conflict' },
      expect.objectContaining({ source: 'source-aliyun-a', remote_id: 'zone-new' }),
    ]))
  })

  it('allows only one account to claim equivalent case, IDN, and terminal-dot names', async () => {
    const [sources] = await pool.query<(mysql.RowDataPacket & { id: number; public_id: string })[]>("SELECT id, public_id FROM domain_sources WHERE public_id IN ('source-aliyun-a','source-aliyun-b')")
    const sourceA = sources.find(source => source.public_id === 'source-aliyun-a')!
    const sourceB = sources.find(source => source.public_id === 'source-aliyun-b')!
    const providerA = new MemoryDnsProvider()
    const providerB = new MemoryDnsProvider()
    providerA.zones = [{ remoteId: 'zone-idn-a', name: 'BÜCHER.Example.' }]
    providerB.zones = [{ remoteId: 'zone-idn-b', name: 'xn--bcher-kva.example' }]
    const providers: DnsProviderResolver = {
      withSourceProvider: async (sourceId, work) => work(sourceId === sourceA.id ? providerA : providerB),
      withDomainProvider: async (_domainId, work) => work(dns),
    }
    const concurrentAdmin = request.agent(createApp({ db: pool, config, dnsProvider: dns, providerResolver: providers }))
    expect((await concurrentAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)

    const [firstImport, secondImport] = await Promise.all([
      concurrentAdmin.post('/api/domain-sources/aliyun/source-aliyun-a/import').send({ remoteIds: ['zone-idn-a'] }),
      concurrentAdmin.post('/api/domain-sources/aliyun/source-aliyun-b/import').send({ remoteIds: ['zone-idn-b'] }),
    ])

    expect([firstImport.status, secondImport.status]).toEqual([200, 200])
    expect([firstImport.body, secondImport.body].flatMap(result => result.imported)).toEqual(['xn--bcher-kva.example'])
    expect([firstImport.body, secondImport.body].flatMap(result => result.conflicts)).toHaveLength(1)
    const [claimed] = await pool.query<(mysql.RowDataPacket & { source: string })[]>("SELECT s.public_id AS source FROM domains d JOIN domain_sources s ON s.id=d.source_id WHERE d.name='xn--bcher-kva.example'")
    expect(claimed).toHaveLength(1)
    expect(['source-aliyun-a', 'source-aliyun-b']).toContain(claimed[0].source)
    await pool.query("DELETE FROM domains WHERE name='xn--bcher-kva.example'")
  })

  it('syncs only attached zones and preserves DNS-origin errors', async () => {
    dns.zones = [
      { remoteId: 'zone-2', name: 'conflict.example' },
      { remoteId: 'zone-3', name: 'race.test' },
      { remoteId: 'zone-new', name: 'new.example' },
      { remoteId: 'zone-unselected', name: 'unselected.example' },
    ]
    await pool.query("UPDATE domains SET status='error', error_source='dns' WHERE remote_id='zone-new'")

    const response = await admin.post('/api/domain-sources/aliyun/source-aliyun-a/sync').send()

    expect(response.status).toBe(200)
    const [domains] = await pool.query<(mysql.RowDataPacket & { remote_id: string; name: string; status: string; error_source: string | null })[]>("SELECT remote_id, name, status, error_source FROM domains WHERE remote_id IN ('zone-1', 'zone-2', 'zone-new', 'zone-unselected') ORDER BY remote_id")
    expect(domains).toEqual([
      { remote_id: 'zone-1', name: 'example.com', status: 'error', error_source: 'sync' },
      { remote_id: 'zone-2', name: 'exclusive.test', status: 'error', error_source: 'sync' },
      { remote_id: 'zone-new', name: 'new.example', status: 'error', error_source: 'dns' },
    ])

    dns.zones = [
      { remoteId: 'zone-1', name: 'example.com' },
      { remoteId: 'zone-2', name: 'exclusive.test' },
      { remoteId: 'zone-3', name: 'race.test' },
      { remoteId: 'zone-new', name: 'new.example' },
      { remoteId: 'zone-unselected', name: 'unselected.example' },
    ]
    expect((await admin.post('/api/domain-sources/aliyun/source-aliyun-a/sync').send()).status).toBe(200)
    const [restored] = await pool.query<(mysql.RowDataPacket & { remote_id: string; status: string; error_source: string | null })[]>("SELECT remote_id, status, error_source FROM domains WHERE remote_id IN ('zone-1','zone-2') ORDER BY remote_id")
    expect(restored).toEqual([
      { remote_id: 'zone-1', status: 'available', error_source: null },
      { remote_id: 'zone-2', status: 'available', error_source: null },
    ])
  })

  it('does not sync removed domains and restores the same row only by explicit import', async () => {
    expect((await admin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
    const [before] = await pool.query<(mysql.RowDataPacket & { id: number; public_id: string; source_id: number; remote_id: string; name: string; status: string; error_source: string | null; removed_at: Date | null; record_count: number })[]>("SELECT id, public_id, source_id, remote_id, name, status, error_source, removed_at, record_count FROM domains WHERE public_id='domain-1'")
    const [cachedBefore] = await pool.query<(mysql.RowDataPacket & { public_id: string; remote_id: string; type: string; host: string; value: string; ttl: number; priority: number | null; enabled: number; source: string })[]>("SELECT public_id, remote_id, type, host, value, ttl, priority, enabled, source FROM dns_records WHERE domain_id=?", [before[0].id])
    const zonesBefore = [...dns.zones]
    const recordsBefore = [...dns.records]
    try {
      await pool.query("INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, enabled, source) VALUES ('record-untouched', (SELECT id FROM domains WHERE public_id='domain-2'), 'rr-untouched', 'A', '@', '192.0.2.7', 600, TRUE, 'aliyun')")
      await pool.query("UPDATE domains SET source_id=(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'), name='removed-local.example', status='error', error_source='sync', removed_at=UTC_TIMESTAMP(6) WHERE public_id='domain-1'")
      dns.zones = [...zonesBefore.filter(zone => zone.remoteId !== 'zone-1'), { remoteId: 'zone-1', name: 'example.com' }]
      dns.records = [{ remoteId: 'rr-current', type: 'A', host: '@', value: '192.0.2.8', ttl: 600 }]

      const choices = await admin.get('/api/domain-sources/aliyun/source-aliyun-a/zones')
      expect(choices.status, JSON.stringify(choices.body)).toBe(200)
      expect(choices.body.zones).toContainEqual({ remoteId: 'zone-1', name: 'example.com', state: 'removed' })
      expect((await admin.post('/api/domain-sources/aliyun/source-aliyun-a/sync').send()).status).toBe(200)
      const [stillRemoved] = await pool.query<(mysql.RowDataPacket & { name: string; removed_at: Date | null })[]>("SELECT name, removed_at FROM domains WHERE public_id='domain-1'")
      expect(stillRemoved[0]).toMatchObject({ name: 'removed-local.example' })
      expect(stillRemoved[0].removed_at).not.toBeNull()

      const restored = await admin.post('/api/domain-sources/aliyun/source-aliyun-a/import').send({ remoteIds: ['zone-1'] })
      expect(restored.body).toEqual({ imported: [], reconnected: [], restored: ['example.com'], alreadyImported: [], conflicts: [] })
      const [after] = await pool.query<(mysql.RowDataPacket & { id: number; public_id: string; removed_at: Date | null; name: string; record_count: number })[]>("SELECT id, public_id, removed_at, name, record_count FROM domains WHERE public_id='domain-1'")
      expect(after).toEqual([{ id: before[0].id, public_id: before[0].public_id, removed_at: null, name: 'example.com', record_count: 1 }])
      const [records] = await pool.query<(mysql.RowDataPacket & { domain: string; remote_id: string; value: string })[]>("SELECT d.public_id AS domain, r.remote_id, r.value FROM dns_records r JOIN domains d ON d.id=r.domain_id WHERE d.public_id IN ('domain-1','domain-2') ORDER BY d.public_id, r.remote_id")
      expect(records).toEqual(expect.arrayContaining([
        { domain: 'domain-1', remote_id: 'rr-current', value: '192.0.2.8' },
        { domain: 'domain-2', remote_id: 'rr-untouched', value: '192.0.2.7' },
      ]))
      expect(records.filter(record => record.domain === 'domain-1')).toEqual([{ domain: 'domain-1', remote_id: 'rr-current', value: '192.0.2.8' }])
      expect((await admin.get('/api/bootstrap')).body.domains.some((domain: { id: string }) => domain.id === 'domain-1')).toBe(true)
    } finally {
      dns.zones = zonesBefore
      dns.records = recordsBefore
      await pool.query("DELETE FROM dns_records WHERE domain_id=? OR public_id='record-untouched'", [before[0].id])
      for (const record of cachedBefore) {
        await pool.query("INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, priority, enabled, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [record.public_id, before[0].id, record.remote_id, record.type, record.host, record.value, record.ttl, record.priority, record.enabled, record.source])
      }
      await pool.query('UPDATE domains SET source_id=?, remote_id=?, name=?, status=?, error_source=?, removed_at=?, record_count=? WHERE id=?', [before[0].source_id, before[0].remote_id, before[0].name, before[0].status, before[0].error_source, before[0].removed_at, before[0].record_count, before[0].id])
    }
  })

  it('imports a recreated remote zone without restoring a same-name tombstone', async () => {
    expect((await admin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
    const zonesBefore = [...dns.zones]
    try {
      await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, removed_at) VALUES ('domain-recreated-tombstone', (SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'), 'zone-recreated-old', 'recreated.test', 'available', UTC_TIMESTAMP(6))")
      dns.zones = [{ remoteId: 'zone-recreated-new', name: 'recreated.test' }]

      const response = await admin.post('/api/domain-sources/aliyun/source-aliyun-a/import').send({ remoteIds: ['zone-recreated-new'] })

      expect(response.status).toBe(200)
      expect(response.body).toEqual({ imported: ['recreated.test'], reconnected: [], restored: [], alreadyImported: [], conflicts: [] })
      const [domains] = await pool.query<(mysql.RowDataPacket & { remote_id: string; active: number })[]>("SELECT remote_id, removed_at IS NULL AS active FROM domains WHERE remote_id IN ('zone-recreated-old', 'zone-recreated-new') ORDER BY remote_id")
      expect(domains).toEqual([
        { remote_id: 'zone-recreated-new', active: 1 },
        { remote_id: 'zone-recreated-old', active: 0 },
      ])
    } finally {
      dns.zones = zonesBefore
      await pool.query("DELETE FROM domains WHERE public_id='domain-recreated-tombstone' OR remote_id='zone-recreated-new'")
    }
  })

  it('completes customer purchase, payment, DNS, grant and expiry workflows', async () => {
    for (const [agent, email] of [[first, 'first@example.com'], [second, 'second@example.com']] as const) {
      expect((await agent.post('/api/portal/auth/register').send({ email, password: 'correct horse battery staple' })).status).toBe(201)
      expect((await agent.post('/api/portal/auth/verify-email').send({ email, code: codes.get(`${email}:verify_email`) })).status).toBe(200)
      expect((await agent.post('/api/portal/auth/login').send({ email, password: 'correct horse battery staple' })).status).toBe(200)
    }
    expect((await admin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
    expect((await first.get('/api/me')).status).toBe(401)
    expect((await admin.get('/api/portal/me')).body.user).toMatchObject({ email: config.adminEmail, canAccessAdmin: true })

    expect((await first.get('/api/portal/domains/domain-1/availability?prefix=Shop')).body.available).toBe(true)
    const created = await first.post('/api/portal/domains/orders').send({ domainId: 'domain-1', prefix: 'Shop', cycle: 'monthly', paymentMethod: 'offline' })
    expect(created.status).toBe(201); const orderId = created.body.order.id
    expect((await second.post('/api/portal/domains/orders').send({ domainId: 'domain-1', prefix: 'shop', cycle: 'monthly', paymentMethod: 'offline' })).status).toBe(409)
    expect((await first.post(`/api/portal/domains/orders/${orderId}/offline-proof`).send({ proof: 'bank transfer 8206' })).status).toBe(200)
    const [reviewedOrder] = await pool.query<(mysql.RowDataPacket & { has_review_hold: number })[]>('SELECT reservation_expires_at>=DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1430 MINUTE) AS has_review_hold FROM orders WHERE public_id=?', [orderId])
    expect(reviewedOrder[0].has_review_hold).toBe(1)
    expect((await admin.post(`/api/orders/${orderId}/payment-confirm`).send()).status).toBe(200)

    const namespace = (await first.get('/api/portal/domains/namespaces/mine')).body.items[0]
    expect(namespace).toMatchObject({ fqdn: 'shop.example.com', status: 'active', autoRenew: true })
    expect((await first.patch(`/api/portal/domains/namespaces/${namespace.id}/renewal`).send({ enabled: false })).status).toBe(200)
    expect((await first.post(`/api/portal/domains/namespaces/${namespace.id}/records`).set('Idempotency-Key', dnsKey('namespace-create')).send({ type: 'A', host: 'www', value: '192.0.2.10', ttl: 600 })).status).toBe(201)
    expect(dns.records.at(-1)?.host).toBe('www.shop')
    expect((await first.post(`/api/portal/domains/namespaces/${namespace.id}/records`).set('Idempotency-Key', dnsKey('namespace-create')).send({ type: 'TXT', host: '*', value: 'wildcard', ttl: 600 })).status).toBe(201)
    expect(dns.records.at(-1)?.host).toBe('*.shop')
    expect((await first.post(`/api/portal/domains/namespaces/${namespace.id}/records`).set('Idempotency-Key', dnsKey('namespace-create')).send({ type: 'TXT', host: '_sip._tcp', value: 'service', ttl: 600 })).status).toBe(201)
    expect(dns.records.at(-1)?.host).toBe('_sip._tcp.shop')

    const conflictingGrant = await first.post('/api/portal/root-grants').send({ domainId: 'domain-1', useCase: '整域管理', contact: 'first@example.com' })
    expect(conflictingGrant.status).toBe(409)
    expect(conflictingGrant.body.error.code).toBe('ROOT_DOMAIN_HAS_NAMESPACES')

    const grantResponse = await first.post('/api/portal/root-grants').send({ domainId: 'domain-2', useCase: '企业官网', contact: 'first@example.com' })
    expect(grantResponse.status).toBe(201); const grantId = grantResponse.body.grant.id
    expect((await admin.patch(`/api/root-grants/${grantId}`).send({ action: 'approve' })).status).toBe(200)
    expect((await second.post('/api/portal/root-grants').send({ domainId: 'domain-2', useCase: '其他业务', contact: 'second@example.com', cycle: 'monthly', paymentMethod: 'offline' })).status).toBe(409)
    const rootOrder = (await first.get('/api/portal/domains/orders/mine')).body.items.find((item: { serviceName: string; status: string }) => item.serviceName === 'exclusive.test' && item.status === 'pending')
    expect(rootOrder).toBeTruthy()
    expect((await first.post(`/api/portal/domains/orders/${rootOrder.id}/offline-proof`).send({ proof: 'root domain transfer' })).status).toBe(200)
    expect((await admin.post(`/api/orders/${rootOrder.id}/payment-confirm`).send()).status).toBe(200)
    const activeResources = (await first.get('/api/portal/domains/resources/mine')).body.items
    expect(activeResources.find((item: { fqdn: string }) => item.fqdn === 'shop.example.com')).toMatchObject({ kind: 'namespace', expiresAt: expect.any(String) })
    expect(activeResources.find((item: { fqdn: string }) => item.fqdn === 'exclusive.test')).toMatchObject({ kind: 'grant', expiresAt: expect.any(String) })
    expect((await first.post(`/api/portal/root-grants/${grantId}/records`).set('Idempotency-Key', dnsKey('grant-create')).send({ type: 'TXT', host: '@', value: 'verified', ttl: 600 })).status).toBe(201)
    const sharedAvailability = await second.get('/api/portal/domains/domain-2/availability?prefix=other')
    expect(sharedAvailability.status).toBe(200)
    expect(sharedAvailability.body.available).toBe(true)
    const sharedOrder = await second.post('/api/portal/domains/orders').send({ domainId: 'domain-2', prefix: 'other', cycle: 'monthly', paymentMethod: 'offline' })
    expect(sharedOrder.status).toBe(201)
    expect((await admin.post(`/api/orders/${sharedOrder.body.order.id}/cancel`).send()).status).toBe(200)

    const alipayOrder = await first.post('/api/portal/domains/orders').send({ domainId: 'domain-1', prefix: 'pay', cycle: 'monthly', paymentMethod: 'alipay' })
    const paymentPage = await first.get(`/api/portal/payments/alipay/${alipayOrder.body.order.id}`)
    expect(paymentPage.status).toBe(200)
    expect(paymentPage.headers['content-type']).toContain('text/html')
      expect(paymentPage.headers['content-security-policy']).toContain('form-action https://openapi.alipay.test')
      expect(paymentPage.headers['content-security-policy']).toContain('https://*.alipay.com')
    expect(paymentPage.text).toContain('method="post"')
    expect(paymentPage.text).toContain('FAST_INSTANT_TRADE_PAY')
    const fields = { app_id: config.alipayAppId!, auth_app_id: config.alipayAppId!, seller_id: config.alipaySellerId!, out_trade_no: alipayOrder.body.order.number, trade_no: '2026072122000001', trade_status: 'TRADE_SUCCESS', total_amount: '6.00' }
    const callback = { ...fields, sign: signAlipayFields(fields, keys.privateKey), sign_type: 'RSA2' }
    expect((await request(app).post('/api/payments/alipay/callback').type('form').send(callback)).text).toBe('success')
    expect((await request(app).post('/api/payments/alipay/callback').type('form').send(callback)).text).toBe('success')
    const [payments] = await pool.query<mysql.RowDataPacket[]>('SELECT id FROM payment_transactions WHERE provider_trade_no=?', [fields.trade_no]); expect(payments).toHaveLength(1)

    const refundFields = { app_id: config.alipayAppId!, notify_id: 'refund-notify-e2e', msg_method: 'alipay.trade.refund.depositback.completed', version: '1.1', charset: 'UTF-8', biz_content: JSON.stringify({ trade_no: fields.trade_no, out_trade_no: fields.out_trade_no, out_request_no: 'REFUND_E2E_1', dback_status: 'S', dback_amount: '6.00' }) }
    const refundMessage = { ...refundFields, sign: signAlipayFields(refundFields, keys.privateKey), sign_type: 'RSA2' }
    expect((await request(app).post('/api/payments/alipay/message').type('form').send(refundMessage)).text).toBe('success')
    expect((await request(app).post('/api/payments/alipay/message').type('form').send(refundMessage)).text).toBe('success')
    const [refundReceipts] = await pool.query<mysql.RowDataPacket[]>('SELECT notify_id FROM alipay_message_receipts WHERE notify_id=?', [refundFields.notify_id]); expect(refundReceipts).toHaveLength(1)
    const [refundedOrder] = await pool.query<(mysql.RowDataPacket & { status: string; payment_status: string })[]>('SELECT status, payment_status FROM orders WHERE number=?', [fields.out_trade_no]); expect(refundedOrder[0]).toMatchObject({ status: 'cancelled', payment_status: 'refunded' })
    const [refundedPayment] = await pool.query<(mysql.RowDataPacket & { status: string; refunded_amount: string })[]>('SELECT status, refunded_amount FROM payment_transactions WHERE provider_trade_no=?', [fields.trade_no]); expect(refundedPayment[0]).toMatchObject({ status: 'refunded', refunded_amount: '6.00' })

    const lateOrder = await first.post('/api/portal/domains/orders').send({ domainId: 'domain-1', prefix: 'latepay', cycle: 'monthly', paymentMethod: 'alipay' })
    await pool.query('UPDATE orders SET reservation_expires_at=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE public_id=?', [lateOrder.body.order.id])
    const lateFields = { app_id: config.alipayAppId!, auth_app_id: config.alipayAppId!, seller_id: config.alipaySellerId!, out_trade_no: lateOrder.body.order.number, trade_no: '2026072122000002', trade_status: 'TRADE_SUCCESS', total_amount: '6.00' }
    const lateCallback = { ...lateFields, sign: signAlipayFields(lateFields, keys.privateKey), sign_type: 'RSA2' }
    expect((await request(app).post('/api/payments/alipay/callback').type('form').send(lateCallback)).text).toBe('success')
    const [latePayments] = await pool.query<(mysql.RowDataPacket & { status: string })[]>('SELECT status FROM payment_transactions WHERE provider_trade_no=?', [lateFields.trade_no]); expect(latePayments[0].status).toBe('success')

    const reviewOrder = await first.post('/api/portal/domains/orders').send({ domainId: 'domain-1', prefix: 'reviewpay', cycle: 'monthly', paymentMethod: 'alipay' })
    const reviewFields = { app_id: config.alipayAppId!, auth_app_id: config.alipayAppId!, seller_id: config.alipaySellerId!, out_trade_no: reviewOrder.body.order.number, trade_no: '2026072122000003', trade_status: 'TRADE_SUCCESS', total_amount: '5.00' }
    const reviewCallback = { ...reviewFields, sign: signAlipayFields(reviewFields, keys.privateKey), sign_type: 'RSA2' }
    expect((await request(app).post('/api/payments/alipay/callback').type('form').send(reviewCallback)).text).toBe('success')
    const reviewRows = (await admin.get('/api/orders?status=review')).body.items
    expect(reviewRows.find((item: { id: string }) => item.id === reviewOrder.body.order.id)).toMatchObject({ paymentTransactionStatus: 'manual_review' })
    expect((await admin.post(`/api/orders/${reviewOrder.body.order.id}/cancel`).send()).body.error.code).toBe('PAYMENT_REVIEW_REQUIRED')
    expect((await admin.post(`/api/orders/${reviewOrder.body.order.id}/payment-confirm`).send()).status).toBe(200)
    const [reviewPayments] = await pool.query<(mysql.RowDataPacket & { status: string })[]>('SELECT status FROM payment_transactions WHERE provider_trade_no=?', [reviewFields.trade_no]); expect(reviewPayments).toEqual([{ status: 'success' }])

    const expiring = await first.post('/api/portal/domains/orders').send({ domainId: 'domain-1', prefix: 'expire', cycle: 'monthly', paymentMethod: 'offline' })
    await pool.query('UPDATE orders SET reservation_expires_at=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE) WHERE public_id=?', [expiring.body.order.id])
    await pool.query('UPDATE domain_namespaces SET reserved_until=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE) WHERE public_id=?', [expiring.body.order.namespaceId])
    await pool.query("UPDATE subscriptions SET expires_at=DATE_ADD(UTC_DATE(), INTERVAL 3 DAY) WHERE service_name='shop.example.com'")
    await first.patch(`/api/portal/domains/namespaces/${namespace.id}/renewal`).send({ enabled: true })
    expect((await runMaintenanceJobs(pool)).released).toBe(1)
    await runMaintenanceJobs(pool)
    expect((await second.get('/api/portal/domains/domain-1/availability?prefix=expire')).body.available).toBe(true)
    const [renewals] = await pool.query<mysql.RowDataPacket[]>("SELECT id FROM orders WHERE source='renewal' AND service_name='shop.example.com'")
    expect(renewals).toHaveLength(1)
    const [notifications] = await pool.query<(mysql.RowDataPacket & { template: string })[]>('SELECT template FROM notifications')
    expect([...new Set(notifications.map(item => item.template))]).toEqual(expect.arrayContaining(['order_created', 'offline_payment_confirmed', 'payment_success', 'grant_updated', 'expiry_reminder']))
  }, 30_000)

  it('creates a custom unlimited plan, exposes it to the portal, and binds the selected plan to an order', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT c.public_id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-custom-plan',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-custom-plan','custom-plan.test','available')")
    let planId = ''
    let orderId = ''
    try {
      const created = await admin.post('/api/plans').send({ kind: 'subdomain', name: '无限三级套餐', description: '自定义套餐测试', monthlyPrice: 12.34, yearlyPrice: 123.4, recordLimit: null, maxHostDepth: 2, status: 'active', sortOrder: 5 })
      expect(created.status).toBe(201)
      const plan = created.body.plans.find((item: { name: string }) => item.name === '无限三级套餐')
      expect(plan).toMatchObject({ kind: 'subdomain', monthlyPrice: 12.34, yearlyPrice: 123.4, recordLimit: null, maxHostDepth: 2, status: 'active', sortOrder: 5 })
      planId = plan.id

      const portalPlans = await first.get('/api/portal/plans')
      expect(portalPlans.status).toBe(200)
      expect(portalPlans.body).toContainEqual(expect.objectContaining({ id: planId, recordLimit: null, maxHostDepth: 2 }))

      const disposableCreated = await admin.post('/api/plans').send({ kind: 'root', name: '临时可删除套餐', description: '未使用套餐', monthlyPrice: 1, yearlyPrice: 10, recordLimit: 1, maxHostDepth: 0, status: 'disabled', sortOrder: 999 })
      const disposable = disposableCreated.body.plans.find((item: { name: string }) => item.name === '临时可删除套餐')
      const deleted = await admin.delete(`/api/plans/${disposable.id}`)
      expect(deleted.status).toBe(200)
      expect(deleted.body.plans.some((item: { id: string }) => item.id === disposable.id)).toBe(false)

      const order = await admin.post('/api/orders?compact=1').send({ customerId: customers[0].public_id, domainId: 'domain-custom-plan', plan: 'subdomain', planId, prefix: 'tenant', cycle: 'monthly' })
      expect(order.status).toBe(201)
      expect(order.body.order).toMatchObject({ serviceName: 'tenant.custom-plan.test', amount: 12.34, status: 'review' })
      orderId = order.body.order.id
      const [bound] = await pool.query<(mysql.RowDataPacket & { plan_public_id: string })[]>('SELECT p.public_id AS plan_public_id FROM orders o JOIN plans p ON p.id=o.plan_id WHERE o.public_id=?', [orderId])
      expect(bound).toEqual([{ plan_public_id: planId }])

      const blockedDelete = await admin.delete(`/api/plans/${planId}`)
      expect([blockedDelete.status, blockedDelete.body.error.code]).toEqual([409, 'PLAN_IN_USE'])

      const changedKind = await admin.patch(`/api/plans/${planId}`).send({ ...plan, kind: 'root' })
      expect([changedKind.status, changedKind.body.error.code]).toEqual([409, 'PLAN_KIND_IMMUTABLE'])
      expect((await admin.post(`/api/orders/${orderId}/cancel?compact=1`).send()).status).toBe(200)
    } finally {
      await pool.query("DELETE FROM domain_namespaces WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-custom-plan')")
      await pool.query("DELETE FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-custom-plan')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-custom-plan'")
      if (planId) await pool.query('DELETE FROM plans WHERE public_id=?', [planId])
    }
  })

  it('persists public branding while restricting updates to administrators', async () => {
    const original = (await request(app).get('/api/site-settings')).body
    const customized = { ...original, brandName: '星河 DNS', brandMark: '星', adminTitle: '星河 DNS 管理端', portalTitle: '星河 DNS 客户门户', faviconUrl: '/custom.ico', themeMode: 'dark' }
    try {
      expect((await first.put('/api/site-settings').send(customized)).status).toBe(401)
      const saved = await admin.put('/api/site-settings').send(customized)
      expect(saved.status).toBe(200)
      expect(saved.body).toEqual(customized)
      expect((await request(app).get('/api/site-settings')).body).toEqual(customized)
      const invalid = await admin.put('/api/site-settings').send({ ...customized, faviconUrl: 'javascript:alert(1)' })
      expect([invalid.status, invalid.body.error.code]).toEqual([400, 'INVALID_SITE_SETTINGS'])
      const invalidTheme = await admin.put('/api/site-settings').send({ ...customized, themeMode: 'system' })
      expect([invalidTheme.status, invalidTheme.body.error.code]).toEqual([400, 'INVALID_SITE_SETTINGS'])
    } finally {
      await admin.put('/api/site-settings').send(original)
    }
  })

  it('caps concurrent verification guesses at five database attempts', async () => {
    const email = 'verification-race@example.com'
    const verificationAgent = request.agent(app)
    try {
      expect((await verificationAgent.post('/api/portal/auth/register').send({ email, password: 'correct horse battery staple' })).status).toBe(201)
      const [usersBeforeVerification] = await pool.query<(mysql.RowDataPacket & { count: number })[]>('SELECT COUNT(*) AS count FROM users WHERE email=?', [email])
      expect(Number(usersBeforeVerification[0].count)).toBe(0)
      const validCode = codes.get(`${email}:verify_email`)!; const invalidCode = validCode === '000000' ? '999999' : '000000'
      const guesses = await Promise.all(Array.from({ length: 10 }, () => request(app).post('/api/portal/auth/verify-email').set('X-Forwarded-For', '198.51.100.41').send({ email, code: invalidCode })))
      expect(guesses.every(response => response.status === 400)).toBe(true)
      const [attempts] = await pool.query<(mysql.RowDataPacket & { attempts: number })[]>('SELECT attempts FROM pending_registrations WHERE email=?', [email])
      expect(attempts[0].attempts).toBe(5)
      const valid = await request(app).post('/api/portal/auth/verify-email').set('X-Forwarded-For', '198.51.100.42').send({ email, code: validCode })
      expect([valid.status, valid.body.error.code]).toEqual([400, 'CODE_ATTEMPTS_EXCEEDED'])
    } finally {
      await pool.query('DELETE FROM pending_registrations WHERE email=?', [email])
      codes.delete(`${email}:verify_email`)
    }
  })

  it('creates the customer only after email verification and supports resending the code', async () => {
    const email = 'verified-registration@example.com'
    try {
      const registered = await request(app).post('/api/portal/auth/register').set('X-Forwarded-For', '198.51.100.60').send({ email, password: 'passw0rd' })
      expect([registered.status, registered.body.message]).toEqual([201, '验证码已发送，验证通过后才会创建账号'])
      const [before] = await pool.query<(mysql.RowDataPacket & { users: number; customers: number })[]>('SELECT (SELECT COUNT(*) FROM users WHERE email=?) AS users, (SELECT COUNT(*) FROM customers WHERE email=?) AS customers', [email, email])
      expect({ users: Number(before[0].users), customers: Number(before[0].customers) }).toEqual({ users: 0, customers: 0 })

      expect((await request(app).post('/api/portal/auth/resend-verification').set('X-Forwarded-For', '198.51.100.60').send({ email })).status).toBe(202)
      const verified = await request(app).post('/api/portal/auth/verify-email').set('X-Forwarded-For', '198.51.100.60').send({ email, code: codes.get(`${email}:verify_email`) })
      expect([verified.status, verified.body.user.status]).toEqual([200, 'active'])
      const [after] = await pool.query<(mysql.RowDataPacket & { users: number; customers: number; pending: number })[]>('SELECT (SELECT COUNT(*) FROM users WHERE email=?) AS users, (SELECT COUNT(*) FROM customers WHERE email=?) AS customers, (SELECT COUNT(*) FROM pending_registrations WHERE email=?) AS pending', [email, email, email])
      expect({ users: Number(after[0].users), customers: Number(after[0].customers), pending: Number(after[0].pending) }).toEqual({ users: 1, customers: 1, pending: 0 })
    } finally {
      await pool.query('DELETE FROM pending_registrations WHERE email=?', [email])
      await pool.query('DELETE FROM customers WHERE email=?', [email])
      codes.delete(`${email}:verify_email`)
    }
  })

  it('hides a removed domain from inventory and new sales while preserving history', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { id: number })[]>("SELECT c.id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    if (!customers[0]) {
      expect((await first.post('/api/portal/auth/register').send({ email: 'first@example.com', password: 'correct horse battery staple' })).status).toBe(201)
      expect((await first.post('/api/portal/auth/verify-email').send({ email: 'first@example.com', code: codes.get('first@example.com:verify_email') })).status).toBe(200)
      expect((await first.post('/api/portal/auth/login').send({ email: 'first@example.com', password: 'correct horse battery staple' })).status).toBe(200)
      await pool.query("UPDATE domains SET source_id=(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a') WHERE public_id='domain-1'")
      const [createdCustomers] = await pool.query<(mysql.RowDataPacket & { id: number })[]>("SELECT c.id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
      const [order] = await pool.query<mysql.ResultSetHeader>("INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, cycle, amount, source, status, payment_method, payment_status) VALUES ('order-removed-domain', 'DNSREMOVED', ?, (SELECT id FROM domains WHERE public_id='domain-1'), 'history.example.com', 'subdomain', 'monthly', 6, 'customer', 'active', 'offline', 'paid')", [createdCustomers[0].id])
      await pool.query("INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, cycle, status, started_at, expires_at, auto_renew) VALUES ('subscription-removed-domain', ?, ?, (SELECT id FROM domains WHERE public_id='domain-1'), 'history.example.com', 'subdomain', 'monthly', 'active', UTC_DATE(), DATE_ADD(UTC_DATE(), INTERVAL 30 DAY), FALSE)", [order.insertId, createdCustomers[0].id])
    }
    expect((await admin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
    await pool.query("UPDATE domains SET removed_at=UTC_TIMESTAMP(6) WHERE public_id='domain-1'")
    try {
      const bootstrap = (await admin.get('/api/bootstrap')).body
      expect(bootstrap.domains.some((domain: { id: string }) => domain.id === 'domain-1')).toBe(false)
      expect(bootstrap.orders.some((order: { domainId: string }) => order.domainId === 'domain-1')).toBe(true)
      expect(bootstrap.subscriptions.some((subscription: { domainId: string }) => subscription.domainId === 'domain-1')).toBe(true)
      expect((await first.get('/api/portal/domains')).body.items.some((domain: { id: string }) => domain.id === 'domain-1')).toBe(false)

      const staleOrder = await admin.post('/api/orders').send({
        customerId: 'customer-1', domainId: 'domain-1', plan: 'root', cycle: 'monthly',
      })
      expect(staleOrder.status).toBe(404)
      expect(staleOrder.body.error.code).toBe('DOMAIN_NOT_FOUND')
    } finally {
      await pool.query("UPDATE domains SET removed_at=NULL WHERE public_id='domain-1'")
    }
  })

  it('lets administrators suspend, reactivate, audit, and safely delete customers', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT c.public_id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    const customerId = customers[0].public_id

    expect((await admin.patch(`/api/customers/${customerId}/status`).send({ status: 'paused' })).status).toBe(200)
    expect((await first.get('/api/portal/me')).status).toBe(401)
    const disabledLogin = await first.post('/api/portal/auth/login').send({ email: 'first@example.com', password: 'correct horse battery staple' })
    expect(disabledLogin.status).toBe(403)
    expect(disabledLogin.body.error.code).toBe('ACCOUNT_DISABLED')

    expect((await admin.patch(`/api/customers/${customerId}/status`).send({ status: 'active' })).status).toBe(200)
    expect((await first.post('/api/portal/auth/login').send({ email: 'first@example.com', password: 'correct horse battery staple' })).status).toBe(200)
    const inUse = await admin.delete(`/api/customers/${customerId}`)
    expect(inUse.status).toBe(409)
    expect(inUse.body.error.code).toBe('CUSTOMER_IN_USE')

    await pool.query("INSERT INTO customers (public_id, name, company, email, phone, status) VALUES ('customer-empty-delete','Empty','','empty-delete@example.com','','active')")
    expect((await admin.delete('/api/customers/customer-empty-delete')).status).toBe(204)
    const logs = await admin.get('/api/audit-logs?actorType=user&page=1&pageSize=25&query=first%40example.com')
    expect(logs.status).toBe(200)
    expect(logs.body.items.some((item: { action: string }) => item.action === 'portal.login')).toBe(true)
  })

  it('derives and reserves administrator orders without trusting client-owned fields', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT c.public_id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-admin-subdomain',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-admin-subdomain','admin-orders.test','available'), ('domain-admin-root',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-admin-root','admin-root.test','available')")

    try {
      const subdomain = await admin.post('/api/orders').send({
        customerId: customers[0].public_id,
        domainId: 'domain-admin-subdomain',
        plan: 'subdomain',
        prefix: 'managed',
        cycle: 'monthly',
        amount: 8,
        serviceName: 'forged.example',
        source: 'customer',
        status: 'active',
      })

      expect(subdomain.status).toBe(201)
      const subdomainOrder = subdomain.body.orders.find((order: { serviceName: string }) => order.serviceName === 'managed.admin-orders.test')
      expect(subdomainOrder).toMatchObject({ status: 'review', source: 'admin', paymentMethod: 'offline', amount: 8 })
      const [namespaces] = await pool.query<mysql.RowDataPacket[]>("SELECT status, order_id FROM domain_namespaces WHERE fqdn='managed.admin-orders.test'")
      expect(namespaces).toHaveLength(1)
      expect(namespaces[0]).toMatchObject({ status: 'reserved' })
      expect(namespaces[0].order_id).toBeTruthy()

      const root = await admin.post('/api/orders').send({
        customerId: customers[0].public_id,
        domainId: 'domain-admin-root',
        plan: 'root',
        cycle: 'yearly',
      })

      expect(root.status).toBe(201)
      const rootOrder = root.body.orders.find((order: { domainId: string; plan: string }) => order.domainId === 'domain-admin-root' && order.plan === 'root')
      expect(rootOrder).toMatchObject({ serviceName: 'admin-root.test', status: 'review', source: 'admin', paymentMethod: 'offline' })
      const [grants] = await pool.query<mysql.RowDataPacket[]>("SELECT status, order_id FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-admin-root')")
      expect(grants).toHaveLength(1)
      expect(grants[0]).toMatchObject({ status: 'approved' })
      expect(grants[0].order_id).toBeTruthy()

      const shared = await second.post('/api/portal/domains/orders').send({ domainId: 'domain-admin-root', prefix: 'shared', cycle: 'monthly', paymentMethod: 'offline' })
      expect(shared.status).toBe(201)
    } finally {
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-admin-subdomain','domain-admin-root'))")
      await pool.query("DELETE FROM domain_namespaces WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-admin-subdomain','domain-admin-root'))")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-admin-root')")
      await pool.query("DELETE FROM domains WHERE public_id IN ('domain-admin-subdomain','domain-admin-root')")
    }
  })

  it('keeps expired review reservations from being replaced by a root order', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT c.public_id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-review-conflict',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-review-conflict','review-conflict.test','available')")

    try {
      const subdomain = await admin.post('/api/orders').send({ customerId: customers[0].public_id, domainId: 'domain-review-conflict', plan: 'subdomain', prefix: 'held', cycle: 'monthly' })
      expect(subdomain.status).toBe(201)
      const heldOrder = subdomain.body.orders.find((order: { serviceName: string }) => order.serviceName === 'held.review-conflict.test')
      await pool.query('UPDATE orders SET reservation_expires_at=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE) WHERE public_id=?', [heldOrder.id])
      await pool.query("UPDATE domain_namespaces SET reserved_until=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE) WHERE order_id=(SELECT id FROM orders WHERE public_id=?)", [heldOrder.id])

      const root = await admin.post('/api/orders').send({ customerId: customers[0].public_id, domainId: 'domain-review-conflict', plan: 'root', cycle: 'yearly' })
      expect(root.status).toBe(409)
      expect(root.body.error.code).toBe('ROOT_DOMAIN_HAS_NAMESPACES')
    } finally {
      await pool.query("DELETE FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-review-conflict')")
      await pool.query("DELETE FROM domain_namespaces WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-review-conflict')")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-review-conflict')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-review-conflict'")
    }
  })

  it('cancels a revoked administrator root order before the grant is reused', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string; email: string })[]>("SELECT c.public_id, u.email FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email IN ('first@example.com','second@example.com') ORDER BY u.email")
    const firstCustomer = customers.find(customer => customer.email === 'first@example.com')!
    const secondCustomer = customers.find(customer => customer.email === 'second@example.com')!
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-grant-reuse',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-grant-reuse','grant-reuse.test','available')")

    try {
      const firstOrder = await admin.post('/api/orders').send({ customerId: firstCustomer.public_id, domainId: 'domain-grant-reuse', plan: 'root', cycle: 'yearly' })
      expect(firstOrder.status).toBe(201)
      const original = firstOrder.body.orders.find((order: { domainId: string; plan: string }) => order.domainId === 'domain-grant-reuse' && order.plan === 'root')
      const [grants] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT public_id FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-grant-reuse')")
      expect((await admin.patch(`/api/root-grants/${grants[0].public_id}`).send({ action: 'revoke' })).status).toBe(200)

      const replacement = await admin.post('/api/orders').send({ customerId: secondCustomer.public_id, domainId: 'domain-grant-reuse', plan: 'root', cycle: 'monthly' })
      expect(replacement.status).toBe(201)
      const staleConfirmation = await admin.post(`/api/orders/${original.id}/payment-confirm`).send()
      expect(staleConfirmation.status).toBe(409)
      expect(staleConfirmation.body.error.code).toBe('ORDER_NOT_REVIEWABLE')
    } finally {
      await pool.query("DELETE FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-grant-reuse')")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-grant-reuse')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-grant-reuse'")
    }
  })

  it('does not replace an expired review namespace with a root reservation before release', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT c.public_id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-expired-review',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-expired-review','expired-review.test','available')")

    try {
      const subdomain = await admin.post('/api/orders').send({ customerId: customers[0].public_id, domainId: 'domain-expired-review', plan: 'subdomain', prefix: 'held', cycle: 'monthly' })
      expect(subdomain.status).toBe(201)
      const order = subdomain.body.orders.find((item: { serviceName: string }) => item.serviceName === 'held.expired-review.test')
      await pool.query("UPDATE orders SET reservation_expires_at=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE) WHERE public_id=?", [order.id])
      await pool.query("UPDATE domain_namespaces SET reserved_until=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE) WHERE order_id=(SELECT id FROM orders WHERE public_id=?)", [order.id])

      const root = await admin.post('/api/orders').send({ customerId: customers[0].public_id, domainId: 'domain-expired-review', plan: 'root', cycle: 'monthly' })
      expect(root.status).toBe(409)
      expect(root.body.error.code).toBe('ROOT_DOMAIN_HAS_NAMESPACES')
    } finally {
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-expired-review')")
      await pool.query("DELETE FROM domain_namespaces WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-expired-review')")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-expired-review')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-expired-review'")
    }
  })

  it('cancels a revoked review order before its root grant is reused', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string; email: string })[]>("SELECT c.public_id, u.email FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email IN ('first@example.com','second@example.com') ORDER BY u.email")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-reused-grant',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-reused-grant','reused-grant.test','available')")

    try {
      const original = await admin.post('/api/orders').send({ customerId: customers[0].public_id, domainId: 'domain-reused-grant', plan: 'root', cycle: 'monthly' })
      expect(original.status).toBe(201)
      const originalOrder = original.body.orders.find((item: { domainId: string; plan: string }) => item.domainId === 'domain-reused-grant' && item.plan === 'root')
      const [grants] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT public_id FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-reused-grant')")

      expect((await admin.patch(`/api/root-grants/${grants[0].public_id}`).send({ action: 'revoke' })).status).toBe(200)
      const [cancelled] = await pool.query<(mysql.RowDataPacket & { status: string })[]>('SELECT status FROM orders WHERE public_id=?', [originalOrder.id])
      expect(cancelled[0].status).toBe('cancelled')

      const replacement = await admin.post('/api/orders').send({ customerId: customers[1].public_id, domainId: 'domain-reused-grant', plan: 'root', cycle: 'yearly' })
      expect(replacement.status).toBe(201)
      const staleConfirmation = await admin.post(`/api/orders/${originalOrder.id}/payment-confirm`).send()
      expect(staleConfirmation.status).toBe(409)
      expect(staleConfirmation.body.error.code).toBe('ORDER_NOT_REVIEWABLE')
    } finally {
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-reused-grant')")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-reused-grant')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-reused-grant'")
    }
  })

  it('suspends, resumes, and fully revokes an active root grant', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>('SELECT c.public_id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email=\'first@example.com\' LIMIT 1')
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-active-revoke',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-active-revoke','active-revoke.test','available')")
    try {
      const created = await admin.post('/api/orders').send({ customerId: customers[0].public_id, domainId: 'domain-active-revoke', plan: 'root', cycle: 'monthly' })
      expect(created.status).toBe(201)
      const order = created.body.orders.find((item: { domainId: string; plan: string }) => item.domainId === 'domain-active-revoke' && item.plan === 'root')
      expect((await admin.post(`/api/orders/${order.id}/payment-confirm`).send()).status).toBe(200)
      const [[grant]] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>('SELECT public_id FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id=?)', ['domain-active-revoke'])
      expect((await admin.patch(`/api/root-grants/${grant.public_id}`).send({ action: 'suspend' })).body.status).toBe('suspended')
      expect((await admin.patch(`/api/root-grants/${grant.public_id}`).send({ action: 'resume' })).body.status).toBe('active')
      expect((await admin.patch(`/api/root-grants/${grant.public_id}`).send({ action: 'revoke' })).body.status).toBe('revoked')
      const [[domain]] = await pool.query<(mysql.RowDataPacket & { status: string; customer_id: number | null; subscription_id: number | null })[]>('SELECT status, customer_id, subscription_id FROM domains WHERE public_id=?', ['domain-active-revoke'])
      const [[subscription]] = await pool.query<(mysql.RowDataPacket & { status: string; auto_renew: number })[]>('SELECT status, auto_renew FROM subscriptions WHERE domain_id=(SELECT id FROM domains WHERE public_id=?)', ['domain-active-revoke'])
      expect(domain).toMatchObject({ status: 'available', customer_id: null, subscription_id: null })
      expect(subscription).toMatchObject({ status: 'expired', auto_renew: 0 })
    } finally {
      await pool.query("DELETE FROM payment_transactions WHERE order_id IN (SELECT id FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-active-revoke'))")
      await pool.query("DELETE FROM subscriptions WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-active-revoke')")
      await pool.query("DELETE FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-active-revoke')")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-active-revoke')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-active-revoke'")
    }
  })

  it('rejects payment confirmation after its source becomes unavailable without recording a payment', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT c.public_id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-payment-guard',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-payment-guard','payment-guard.test','available')")

    try {
      const created = await admin.post('/api/orders').send({ customerId: customers[0].public_id, domainId: 'domain-payment-guard', plan: 'subdomain', prefix: 'guarded', cycle: 'monthly' })
      expect(created.status).toBe(201)
      const order = created.body.orders.find((item: { serviceName: string }) => item.serviceName === 'guarded.payment-guard.test')
      await pool.query("UPDATE domain_sources SET status='disabled' WHERE public_id='source-aliyun-a'")

      const rejected = await admin.post(`/api/orders/${order.id}/payment-confirm`).send()
      expect(rejected.status).toBe(409)
      expect(rejected.body.error.code).toBe('DOMAIN_SOURCE_UNAVAILABLE')
      const [payments] = await pool.query<mysql.RowDataPacket[]>('SELECT id FROM payment_transactions WHERE order_id=(SELECT id FROM orders WHERE public_id=?)', [order.id])
      expect(payments).toEqual([])

      await pool.query("UPDATE domain_sources SET status='connected' WHERE public_id='source-aliyun-a'")
      expect((await admin.post(`/api/orders/${order.id}/payment-confirm`).send()).status).toBe(200)
      expect((await admin.post(`/api/orders/${order.id}/payment-confirm`).send()).status).toBe(409)
      const [appliedPayments] = await pool.query<mysql.RowDataPacket[]>('SELECT id FROM payment_transactions WHERE order_id=(SELECT id FROM orders WHERE public_id=?)', [order.id])
      expect(appliedPayments).toHaveLength(1)
    } finally {
      await pool.query("UPDATE domain_sources SET status='connected' WHERE public_id='source-aliyun-a'")
      await pool.query("DELETE FROM payment_transactions WHERE order_id IN (SELECT id FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-payment-guard'))")
      await pool.query("DELETE FROM domain_namespaces WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-payment-guard')")
      await pool.query("DELETE FROM subscriptions WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-payment-guard')")
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-payment-guard')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-payment-guard'")
    }
  })

  it('rejects Alipay orders before reserving resources when no provider is configured', async () => {
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-no-alipay-sub',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-no-alipay-sub','no-alipay-sub.test','available'), ('domain-no-alipay-root',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-no-alipay-root','no-alipay-root.test','available')")
    const noAlipayApp = createApp({ db: pool, config: { ...config, alipayAppId: undefined, alipayPrivateKey: undefined, alipayPublicKey: undefined }, dnsProvider: dns })
    const noAlipayCustomer = request.agent(noAlipayApp)

    try {
      expect((await noAlipayCustomer.post('/api/portal/auth/login').send({ email: 'first@example.com', password: 'correct horse battery staple' })).status).toBe(200)
      const subdomain = await noAlipayCustomer.post('/api/portal/domains/orders').send({ domainId: 'domain-no-alipay-sub', prefix: 'blocked', cycle: 'monthly', paymentMethod: 'alipay' })
      const root = await noAlipayCustomer.post('/api/portal/root-grants').send({ domainId: 'domain-no-alipay-root', useCase: 'payment capability test', contact: 'first@example.com', cycle: 'monthly', paymentMethod: 'alipay' })
      expect(subdomain.status).toBe(409)
      expect(subdomain.body.error.code).toBe('ALIPAY_NOT_CONFIGURED')
      expect(root.status).toBe(409)
      expect(root.body.error.code).toBe('ALIPAY_NOT_CONFIGURED')
      const [orders] = await pool.query<mysql.RowDataPacket[]>("SELECT id FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-no-alipay-sub')")
      const [grants] = await pool.query<mysql.RowDataPacket[]>("SELECT id FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-no-alipay-root')")
      expect(orders).toEqual([])
      expect(grants).toEqual([])
    } finally {
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-no-alipay-sub','domain-no-alipay-root'))")
      await pool.query("DELETE FROM domain_namespaces WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-no-alipay-sub')")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-no-alipay-root')")
      await pool.query("DELETE FROM domains WHERE public_id IN ('domain-no-alipay-sub','domain-no-alipay-root')")
    }
  })

  it('rejects and releases expired review root orders', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT c.public_id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-expired-root',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-expired-root','expired-root.test','available')")

    try {
      const created = await admin.post('/api/orders').send({ customerId: customers[0].public_id, domainId: 'domain-expired-root', plan: 'root', cycle: 'monthly' })
      expect(created.status).toBe(201)
      const order = created.body.orders.find((item: { domainId: string; plan: string }) => item.domainId === 'domain-expired-root' && item.plan === 'root')
      await pool.query('UPDATE orders SET reservation_expires_at=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE) WHERE public_id=?', [order.id])

      const rejected = await admin.post(`/api/orders/${order.id}/payment-confirm`).send()
      expect(rejected.status).toBe(409)
      expect(rejected.body.error.code).toBe('ORDER_EXPIRED')
      const [payments] = await pool.query<mysql.RowDataPacket[]>('SELECT id FROM payment_transactions WHERE order_id=(SELECT id FROM orders WHERE public_id=?)', [order.id])
      expect(payments).toEqual([])

      expect((await runMaintenanceJobs(pool)).released).toBe(1)
      const [orders] = await pool.query<(mysql.RowDataPacket & { status: string; payment_status: string })[]>('SELECT status, payment_status FROM orders WHERE public_id=?', [order.id])
      const [grants] = await pool.query<(mysql.RowDataPacket & { status: string; order_id: number | null })[]>('SELECT status, order_id FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id=?)', ['domain-expired-root'])
      expect(orders[0]).toMatchObject({ status: 'cancelled', payment_status: 'failed' })
      expect(grants[0]).toMatchObject({ status: 'revoked', order_id: null })
    } finally {
      await pool.query("DELETE FROM payment_transactions WHERE order_id IN (SELECT id FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-expired-root'))")
      await pool.query("DELETE FROM subscriptions WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-expired-root')")
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-expired-root')")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-expired-root')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-expired-root'")
    }
  })

  it('cancels the old order before reusing an expired namespace reservation', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { id: number; public_id: string; email: string })[]>("SELECT c.id, c.public_id, u.email FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email IN ('first@example.com','second@example.com') ORDER BY u.email")
    const firstCustomer = customers.find(customer => customer.email === 'first@example.com')!
    const secondCustomer = customers.find(customer => customer.email === 'second@example.com')!
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-namespace-reuse',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-namespace-reuse','namespace-reuse.test','available')")

    try {
      const firstOrder = await admin.post('/api/orders').send({ customerId: firstCustomer.public_id, domainId: 'domain-namespace-reuse', plan: 'subdomain', prefix: 'reused', cycle: 'monthly' })
      expect(firstOrder.status).toBe(201)
      const oldOrder = firstOrder.body.orders.find((item: { serviceName: string }) => item.serviceName === 'reused.namespace-reuse.test')
      await pool.query('UPDATE orders SET reservation_expires_at=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE) WHERE public_id=?', [oldOrder.id])
      await pool.query('UPDATE domain_namespaces SET reserved_until=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE) WHERE order_id=(SELECT id FROM orders WHERE public_id=?)', [oldOrder.id])

      const replacement = await admin.post('/api/orders').send({ customerId: secondCustomer.public_id, domainId: 'domain-namespace-reuse', plan: 'subdomain', prefix: 'reused', cycle: 'yearly' })
      expect(replacement.status).toBe(201)
      const [oldRows] = await pool.query<(mysql.RowDataPacket & { status: string; payment_status: string })[]>('SELECT status, payment_status FROM orders WHERE public_id=?', [oldOrder.id])
      const [namespaceRows] = await pool.query<(mysql.RowDataPacket & { customer_id: number; order_id: number })[]>('SELECT n.customer_id, n.order_id FROM domain_namespaces n WHERE n.domain_id=(SELECT id FROM domains WHERE public_id=?) AND n.normalized_prefix=?', ['domain-namespace-reuse', 'reused'])
      const [newOrderRows] = await pool.query<(mysql.RowDataPacket & { id: number; customer_id: number })[]>("SELECT id, customer_id FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id=?) AND status='review'", ['domain-namespace-reuse'])
      expect(oldRows[0]).toMatchObject({ status: 'cancelled', payment_status: 'failed' })
      expect(namespaceRows[0]).toMatchObject({ customer_id: secondCustomer.id, order_id: newOrderRows[0].id })
      expect(newOrderRows[0].customer_id).toBe(secondCustomer.id)
    } finally {
      await pool.query("DELETE FROM payment_transactions WHERE order_id IN (SELECT id FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-namespace-reuse'))")
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-namespace-reuse')")
      await pool.query("DELETE FROM domain_namespaces WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-namespace-reuse')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-namespace-reuse'")
    }
  })

  it('allows an administrator to cancel an unpaid reservation and release its namespace', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT c.public_id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-admin-cancel',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-admin-cancel','admin-cancel.test','available')")

    try {
      const created = await admin.post('/api/orders').send({ customerId: customers[0].public_id, domainId: 'domain-admin-cancel', plan: 'subdomain', prefix: 'cancelled', cycle: 'monthly' })
      expect(created.status).toBe(201)
      const order = created.body.orders.find((item: { serviceName: string }) => item.serviceName === 'cancelled.admin-cancel.test')

      const cancelled = await admin.post(`/api/orders/${order.id}/cancel`).send()
      expect(cancelled.status).toBe(200)
      const [orders] = await pool.query<(mysql.RowDataPacket & { status: string; payment_status: string })[]>('SELECT status, payment_status FROM orders WHERE public_id=?', [order.id])
      const [namespaces] = await pool.query<(mysql.RowDataPacket & { status: string; order_id: number | null; reserved_until: Date | null })[]>('SELECT status, order_id, reserved_until FROM domain_namespaces WHERE domain_id=(SELECT id FROM domains WHERE public_id=?)', ['domain-admin-cancel'])
      expect(orders[0]).toMatchObject({ status: 'cancelled', payment_status: 'failed' })
      expect(namespaces[0]).toMatchObject({ status: 'released', order_id: null, reserved_until: null })
      expect((await admin.post(`/api/orders/${order.id}/cancel`).send()).status).toBe(409)
    } finally {
      await pool.query("DELETE FROM payment_transactions WHERE order_id IN (SELECT id FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-admin-cancel'))")
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-admin-cancel')")
      await pool.query("DELETE FROM domain_namespaces WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-admin-cancel')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-admin-cancel'")
    }
  })

  it('repairs a consistently owned legacy root subscription before it renews', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { id: number; public_id: string })[]>("SELECT c.id, c.public_id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    const customer = customers[0]
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-legacy-root',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-legacy-root','legacy-root.test','available')")

    try {
      const [originalOrders] = await pool.query<mysql.ResultSetHeader>("INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, cycle, amount, source, status, payment_method, payment_status) VALUES ('order-legacy-root', 'DNSLEGACYROOT', ?, (SELECT id FROM domains WHERE public_id='domain-legacy-root'), 'legacy-root.test', 'root', 'monthly', 29, 'admin', 'active', 'offline', 'paid')", [customer.id])
      const [subscriptions] = await pool.query<mysql.ResultSetHeader>("INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, cycle, status, started_at, expires_at, auto_renew) VALUES ('subscription-legacy-root', ?, ?, (SELECT id FROM domains WHERE public_id='domain-legacy-root'), 'legacy-root.test', 'root', 'monthly', 'expiring', UTC_DATE(), DATE_ADD(UTC_DATE(), INTERVAL 1 DAY), TRUE)", [originalOrders.insertId, customer.id])
      await pool.query("UPDATE domains SET status='assigned', customer_id=?, subscription_id=? WHERE public_id='domain-legacy-root'", [customer.id, subscriptions.insertId])

      await runMaintenanceJobs(pool)
      const [renewals] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT public_id FROM orders WHERE renewal_of=? AND source='renewal'", [originalOrders.insertId])
      expect(renewals).toHaveLength(1)
      expect((await first.post(`/api/portal/domains/orders/${renewals[0].public_id}/offline-proof`).send({ proof: 'legacy renewal transfer' })).status).toBe(200)
      const [grants] = await pool.query<(mysql.RowDataPacket & { status: string; customer_id: number; order_id: number | null })[]>('SELECT status, customer_id, order_id FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id=?)', ['domain-legacy-root'])
      const [audit] = await pool.query<mysql.RowDataPacket[]>("SELECT id FROM audit_logs WHERE action='root_grant.legacy_repaired' AND resource_id=(SELECT CAST(id AS CHAR) FROM domains WHERE public_id='domain-legacy-root')")
      expect(grants[0]).toMatchObject({ status: 'active', customer_id: customer.id, order_id: originalOrders.insertId })
      expect(audit).toHaveLength(1)
      expect((await admin.post(`/api/orders/${renewals[0].public_id}/payment-confirm`).send()).status).toBe(200)
    } finally {
      await pool.query("DELETE FROM payment_transactions WHERE order_id IN (SELECT id FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-legacy-root'))")
      await pool.query("DELETE FROM subscriptions WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-legacy-root')")
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-legacy-root')")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-legacy-root')")
      await pool.query("DELETE FROM audit_logs WHERE action='root_grant.legacy_repaired' AND resource_id=(SELECT CAST(id AS CHAR) FROM domains WHERE public_id='domain-legacy-root')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-legacy-root'")
    }
  })

  it('creates root renewals even when delegated namespaces coexist', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { id: number; public_id: string })[]>('SELECT c.id, c.public_id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email IN (\'first@example.com\', \'second@example.com\') ORDER BY u.email')
    const firstCustomer = customers[0]
    const secondCustomer = customers[1]
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-root-renew-coexist',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-root-renew-coexist','root-renew-coexist.test','assigned')")
    const fixture = await createActiveFixtureSubscription({ tag: 'root-renew-coexist', domainId: 'domain-root-renew-coexist', customerId: firstCustomer.id, serviceName: 'root-renew-coexist.test', kind: 'root' })
    try {
      await pool.query("UPDATE subscriptions SET expires_at=DATE_SUB(UTC_DATE(), INTERVAL 1 DAY), auto_renew=TRUE WHERE id=?", [fixture.subscriptionId])
      await pool.query("INSERT INTO root_domain_grants (public_id, domain_id, customer_id, order_id, plan_id, status, use_case, contact, cycle, payment_method) VALUES ('grant-root-renew-coexist',(SELECT id FROM domains WHERE public_id='domain-root-renew-coexist'),?,?,?,'active','续费共存测试','first@example.com','monthly','offline')", [firstCustomer.id, fixture.orderId, fixture.planId])
      await pool.query("INSERT INTO domain_namespaces (public_id, domain_id, customer_id, normalized_prefix, fqdn, status) VALUES ('namespace-root-renew-coexist',(SELECT id FROM domains WHERE public_id='domain-root-renew-coexist'),?,'tenant','tenant.root-renew-coexist.test','active')", [secondCustomer.id])
      await runMaintenanceJobs(pool)
      const [renewals] = await pool.query<(mysql.RowDataPacket & { plan_kind: string; renewal_of: number })[]>('SELECT plan_kind, renewal_of FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id=?) AND source=\'renewal\'', ['domain-root-renew-coexist'])
      expect(renewals).toEqual([expect.objectContaining({ plan_kind: 'root', renewal_of: fixture.orderId })])
    } finally {
      await pool.query("DELETE FROM payment_transactions WHERE order_id IN (SELECT id FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-root-renew-coexist'))")
      await pool.query("DELETE FROM subscriptions WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-root-renew-coexist')")
      await pool.query("DELETE FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-root-renew-coexist')")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-root-renew-coexist')")
      await pool.query("DELETE FROM domain_namespaces WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-root-renew-coexist')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-root-renew-coexist'")
    }
  })

  it('does not repair a legacy root subscription with conflicting domain ownership', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { id: number; public_id: string; email: string })[]>("SELECT c.id, c.public_id, u.email FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email IN ('first@example.com','second@example.com') ORDER BY u.email")
    const firstCustomer = customers.find(customer => customer.email === 'first@example.com')!
    const secondCustomer = customers.find(customer => customer.email === 'second@example.com')!
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-legacy-conflict',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-legacy-conflict','legacy-conflict.test','available')")

    try {
      const [originalOrders] = await pool.query<mysql.ResultSetHeader>("INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, cycle, amount, source, status, payment_method, payment_status) VALUES ('order-legacy-conflict', 'DNSLEGACYCONFLICT', ?, (SELECT id FROM domains WHERE public_id='domain-legacy-conflict'), 'legacy-conflict.test', 'root', 'monthly', 29, 'admin', 'active', 'offline', 'paid')", [firstCustomer.id])
      const [subscriptions] = await pool.query<mysql.ResultSetHeader>("INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, cycle, status, started_at, expires_at, auto_renew) VALUES ('subscription-legacy-conflict', ?, ?, (SELECT id FROM domains WHERE public_id='domain-legacy-conflict'), 'legacy-conflict.test', 'root', 'monthly', 'expiring', UTC_DATE(), DATE_ADD(UTC_DATE(), INTERVAL 1 DAY), TRUE)", [originalOrders.insertId, firstCustomer.id])
      await pool.query("UPDATE domains SET status='assigned', customer_id=?, subscription_id=? WHERE public_id='domain-legacy-conflict'", [secondCustomer.id, subscriptions.insertId])

      await runMaintenanceJobs(pool)
      const [renewals] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT public_id FROM orders WHERE renewal_of=? AND source='renewal'", [originalOrders.insertId])
      expect(renewals).toEqual([])
      const [grants] = await pool.query<mysql.RowDataPacket[]>('SELECT id FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id=?)', ['domain-legacy-conflict'])
      expect(grants).toEqual([])
    } finally {
      await pool.query("DELETE FROM payment_transactions WHERE order_id IN (SELECT id FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-legacy-conflict'))")
      await pool.query("DELETE FROM subscriptions WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-legacy-conflict')")
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-legacy-conflict')")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-legacy-conflict')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-legacy-conflict'")
    }
  })

  it('reports dashboard metrics from persisted payments, subscriptions, and domain errors', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { id: number })[]>('SELECT id FROM customers ORDER BY id LIMIT 1')
    const [domainThree] = await pool.query<(mysql.RowDataPacket & { status: string; error_source: string | null })[]>('SELECT status, error_source FROM domains WHERE public_id=?', ['domain-3'])
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-dashboard-active',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-dashboard-active','dashboard-active.test','available'), ('domain-dashboard-expired',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-dashboard-expired','dashboard-expired.test','available')")

    try {
      const [activeOrder] = await pool.query<mysql.ResultSetHeader>("INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, cycle, amount, source, status, payment_method, payment_status) VALUES ('order-dashboard-active', 'DNSDASHACTIVE', ?, (SELECT id FROM domains WHERE public_id='domain-dashboard-active'), 'dashboard-active.test', 'subdomain', 'monthly', 71, 'admin', 'active', 'offline', 'paid')", [customers[0].id])
      const [expiredOrder] = await pool.query<mysql.ResultSetHeader>("INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, cycle, amount, source, status, payment_method, payment_status) VALUES ('order-dashboard-expired', 'DNSDASHEXPIRED', ?, (SELECT id FROM domains WHERE public_id='domain-dashboard-expired'), 'dashboard-expired.test', 'subdomain', 'monthly', 83, 'admin', 'active', 'offline', 'paid')", [customers[0].id])
      const [activeSubscription] = await pool.query<mysql.ResultSetHeader>("INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, cycle, status, started_at, expires_at, auto_renew) VALUES ('subscription-dashboard-active', ?, ?, (SELECT id FROM domains WHERE public_id='domain-dashboard-active'), 'dashboard-active.test', 'subdomain', 'monthly', 'active', UTC_DATE(), DATE_ADD(UTC_DATE(), INTERVAL 20 DAY), FALSE)", [activeOrder.insertId, customers[0].id])
      const [expiredSubscription] = await pool.query<mysql.ResultSetHeader>("INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, cycle, status, started_at, expires_at, auto_renew) VALUES ('subscription-dashboard-expired', ?, ?, (SELECT id FROM domains WHERE public_id='domain-dashboard-expired'), 'dashboard-expired.test', 'subdomain', 'monthly', 'expired', UTC_DATE(), DATE_SUB(UTC_DATE(), INTERVAL 1 DAY), FALSE)", [expiredOrder.insertId, customers[0].id])
      await pool.query("UPDATE domains SET status='assigned', customer_id=?, subscription_id=? WHERE public_id='domain-dashboard-active'", [customers[0].id, activeSubscription.insertId])
      await pool.query("UPDATE domains SET status='assigned', customer_id=?, subscription_id=? WHERE public_id='domain-dashboard-expired'", [customers[0].id, expiredSubscription.insertId])
      await pool.query("INSERT INTO payment_transactions (public_id, order_id, provider, provider_trade_no, status, amount, raw_payload, paid_at) VALUES ('payment-dashboard-active', ?, 'offline', 'offline-dashboard-active', 'success', 71, '{}', UTC_TIMESTAMP(6)), ('payment-dashboard-expired', ?, 'offline', 'offline-dashboard-expired', 'success', 83, '{}', UTC_TIMESTAMP(6))", [activeOrder.insertId, expiredOrder.insertId])
      await pool.query("UPDATE domains SET status='error', error_source='sync' WHERE public_id='domain-3'")

      const [[expected]] = await pool.query<(mysql.RowDataPacket & { review_order_count: number; active_subscription_count: number; active_domain_count: number; expiring_subscription_count: number; expired_subscription_count: number; confirmed_revenue: string; error_domain_count: number })[]>("SELECT (SELECT COUNT(*) FROM orders WHERE status='review') AS review_order_count, (SELECT COUNT(*) FROM subscriptions WHERE status='active') AS active_subscription_count, (SELECT COUNT(DISTINCT domain_id) FROM subscriptions WHERE status='active') AS active_domain_count, (SELECT COUNT(*) FROM subscriptions WHERE expires_at BETWEEN UTC_DATE() AND DATE_ADD(UTC_DATE(), INTERVAL 30 DAY)) AS expiring_subscription_count, (SELECT COUNT(*) FROM subscriptions WHERE expires_at<UTC_DATE()) AS expired_subscription_count, (SELECT COALESCE(SUM(amount), 0) FROM payment_transactions WHERE status='success') AS confirmed_revenue, (SELECT COUNT(*) FROM domains WHERE status='error' AND removed_at IS NULL) AS error_domain_count")
      const [errorRows] = await pool.query<(mysql.RowDataPacket & { name: string })[]>("SELECT name FROM domains WHERE status='error' AND removed_at IS NULL ORDER BY name LIMIT 10")
      const dashboard = await admin.get('/api/dashboard')
      const bootstrap = await admin.get('/api/bootstrap')

      expect(dashboard.status).toBe(200)
      expect(dashboard.body).toEqual({
        reviewOrderCount: Number(expected.review_order_count),
        activeSubscriptionCount: Number(expected.active_subscription_count),
        activeDomainCount: Number(expected.active_domain_count),
        expiringSubscriptionCount: Number(expected.expiring_subscription_count),
        expiredSubscriptionCount: Number(expected.expired_subscription_count),
        confirmedRevenue: Number(expected.confirmed_revenue),
        errorDomainCount: Number(expected.error_domain_count),
        errorDomains: errorRows.map(row => row.name),
      })
      expect(bootstrap.body.dashboard).toEqual(dashboard.body)
    } finally {
      await pool.query("UPDATE domains SET status=?, error_source=? WHERE public_id='domain-3'", [domainThree[0].status, domainThree[0].error_source])
      await pool.query("DELETE FROM payment_transactions WHERE order_id IN (SELECT id FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-dashboard-active','domain-dashboard-expired')))")
      await pool.query("DELETE FROM subscriptions WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-dashboard-active','domain-dashboard-expired'))")
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-dashboard-active','domain-dashboard-expired'))")
      await pool.query("DELETE FROM domains WHERE public_id IN ('domain-dashboard-active','domain-dashboard-expired')")
    }
  })

  it('does not create renewals for subscriptions whose live resource belongs to another customer', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { id: number; email: string })[]>("SELECT c.id, u.email FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email IN ('first@example.com','second@example.com') ORDER BY u.email")
    const firstCustomer = customers.find(customer => customer.email === 'first@example.com')!
    const secondCustomer = customers.find(customer => customer.email === 'second@example.com')!
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-renewal-sub-conflict',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-renewal-sub-conflict','renewal-sub-conflict.test','available'), ('domain-renewal-root-conflict',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-renewal-root-conflict','renewal-root-conflict.test','assigned')")

    try {
      const [subOrder] = await pool.query<mysql.ResultSetHeader>("INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, cycle, amount, source, status, payment_method, payment_status) VALUES ('order-renewal-sub-conflict', 'DNSRENEWSUBCONFLICT', ?, (SELECT id FROM domains WHERE public_id='domain-renewal-sub-conflict'), 'orphan.renewal-sub-conflict.test', 'subdomain', 'monthly', 6, 'admin', 'active', 'offline', 'paid')", [firstCustomer.id])
      const [rootOrder] = await pool.query<mysql.ResultSetHeader>("INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, cycle, amount, source, status, payment_method, payment_status) VALUES ('order-renewal-root-conflict', 'DNSRENEWROOTCONFLICT', ?, (SELECT id FROM domains WHERE public_id='domain-renewal-root-conflict'), 'renewal-root-conflict.test', 'root', 'monthly', 29, 'admin', 'active', 'offline', 'paid')", [firstCustomer.id])
      const [subSubscription] = await pool.query<mysql.ResultSetHeader>("INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, cycle, status, started_at, expires_at, auto_renew) VALUES ('subscription-renewal-sub-conflict', ?, ?, (SELECT id FROM domains WHERE public_id='domain-renewal-sub-conflict'), 'orphan.renewal-sub-conflict.test', 'subdomain', 'monthly', 'expiring', UTC_DATE(), DATE_ADD(UTC_DATE(), INTERVAL 1 DAY), TRUE)", [subOrder.insertId, firstCustomer.id])
      const [rootSubscription] = await pool.query<mysql.ResultSetHeader>("INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, cycle, status, started_at, expires_at, auto_renew) VALUES ('subscription-renewal-root-conflict', ?, ?, (SELECT id FROM domains WHERE public_id='domain-renewal-root-conflict'), 'renewal-root-conflict.test', 'root', 'monthly', 'expiring', UTC_DATE(), DATE_ADD(UTC_DATE(), INTERVAL 1 DAY), TRUE)", [rootOrder.insertId, firstCustomer.id])
      await pool.query("INSERT INTO domain_namespaces (public_id, domain_id, customer_id, normalized_prefix, fqdn, status, order_id, subscription_id) VALUES ('namespace-renewal-sub-conflict', (SELECT id FROM domains WHERE public_id='domain-renewal-sub-conflict'), ?, 'orphan', 'orphan.renewal-sub-conflict.test', 'active', ?, ?)", [secondCustomer.id, subOrder.insertId, subSubscription.insertId])
      await pool.query("INSERT INTO root_domain_grants (public_id, domain_id, customer_id, status, use_case, contact, cycle, payment_method) VALUES ('grant-renewal-root-conflict', (SELECT id FROM domains WHERE public_id='domain-renewal-root-conflict'), ?, 'active', 'conflicting ownership', 'second@example.com', 'monthly', 'offline')", [secondCustomer.id])
      await pool.query("UPDATE domains SET customer_id=?, subscription_id=? WHERE public_id='domain-renewal-root-conflict'", [firstCustomer.id, rootSubscription.insertId])

      await runMaintenanceJobs(pool)
      const [renewals] = await pool.query<mysql.RowDataPacket[]>("SELECT id FROM orders WHERE source='renewal' AND domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-renewal-sub-conflict','domain-renewal-root-conflict'))")
      expect(renewals).toEqual([])
    } finally {
      await pool.query("DELETE FROM payment_transactions WHERE order_id IN (SELECT id FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-renewal-sub-conflict','domain-renewal-root-conflict')))")
      await pool.query("DELETE FROM domain_namespaces WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-renewal-sub-conflict')")
      await pool.query("DELETE FROM subscriptions WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-renewal-sub-conflict','domain-renewal-root-conflict'))")
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-renewal-sub-conflict','domain-renewal-root-conflict'))")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id IN (SELECT id FROM domains WHERE public_id='domain-renewal-root-conflict')")
      await pool.query("DELETE FROM domains WHERE public_id IN ('domain-renewal-sub-conflict','domain-renewal-root-conflict')")
    }
  })

  it('locks expired DNS resources and restores them after an idempotent renewal flow', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { id: number })[]>("SELECT c.id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    const [plans] = await pool.query<(mysql.RowDataPacket & { id: number; kind: 'subdomain' | 'root' })[]>("SELECT id, kind FROM plans WHERE kind IN ('subdomain','root') AND status='active' ORDER BY sort_order, id")
    const customerId = customers[0].id
    const subdomainPlanId = plans.find(plan => plan.kind === 'subdomain')!.id
    const rootPlanId = plans.find(plan => plan.kind === 'root')!.id
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-expiry-lifecycle-sub',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-expiry-lifecycle-sub','expiry-lifecycle-sub.test','available'), ('domain-expiry-lifecycle-root',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-expiry-lifecycle-root','expiry-lifecycle-root.test','assigned')")

    try {
      const [subdomainOrder] = await pool.query<mysql.ResultSetHeader>("INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, plan_id, cycle, amount, source, status, payment_method, payment_status) VALUES ('order-expiry-lifecycle-sub', 'DNSEXPIRYLIFECYCLESUB', ?, (SELECT id FROM domains WHERE public_id='domain-expiry-lifecycle-sub'), 'tenant.expiry-lifecycle-sub.test', 'subdomain', ?, 'monthly', 6, 'admin', 'active', 'offline', 'paid')", [customerId, subdomainPlanId])
      const [rootOrder] = await pool.query<mysql.ResultSetHeader>("INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, plan_id, cycle, amount, source, status, payment_method, payment_status) VALUES ('order-expiry-lifecycle-root', 'DNSEXPIRYLIFECYCLEROOT', ?, (SELECT id FROM domains WHERE public_id='domain-expiry-lifecycle-root'), 'expiry-lifecycle-root.test', 'root', ?, 'monthly', 29, 'admin', 'active', 'offline', 'paid')", [customerId, rootPlanId])
      const [subdomainSubscription] = await pool.query<mysql.ResultSetHeader>("INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, plan_id, cycle, status, started_at, expires_at, auto_renew) VALUES ('subscription-expiry-lifecycle-sub', ?, ?, (SELECT id FROM domains WHERE public_id='domain-expiry-lifecycle-sub'), 'tenant.expiry-lifecycle-sub.test', 'subdomain', ?, 'monthly', 'active', DATE_SUB(UTC_DATE(), INTERVAL 1 MONTH), DATE_SUB(UTC_DATE(), INTERVAL 1 DAY), FALSE)", [subdomainOrder.insertId, customerId, subdomainPlanId])
      const [rootSubscription] = await pool.query<mysql.ResultSetHeader>("INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, plan_id, cycle, status, started_at, expires_at, auto_renew) VALUES ('subscription-expiry-lifecycle-root', ?, ?, (SELECT id FROM domains WHERE public_id='domain-expiry-lifecycle-root'), 'expiry-lifecycle-root.test', 'root', ?, 'monthly', 'active', DATE_SUB(UTC_DATE(), INTERVAL 1 MONTH), DATE_SUB(UTC_DATE(), INTERVAL 1 DAY), FALSE)", [rootOrder.insertId, customerId, rootPlanId])
      const [namespace] = await pool.query<mysql.ResultSetHeader>("INSERT INTO domain_namespaces (public_id, domain_id, customer_id, normalized_prefix, fqdn, status, order_id, subscription_id) VALUES ('namespace-expiry-lifecycle', (SELECT id FROM domains WHERE public_id='domain-expiry-lifecycle-sub'), ?, 'tenant', 'tenant.expiry-lifecycle-sub.test', 'active', ?, ?)", [customerId, subdomainOrder.insertId, subdomainSubscription.insertId])
      await pool.query("UPDATE orders SET namespace_id=? WHERE id=?", [namespace.insertId, subdomainOrder.insertId])
      await pool.query("UPDATE domains SET customer_id=?, subscription_id=? WHERE public_id='domain-expiry-lifecycle-root'", [customerId, rootSubscription.insertId])
      await pool.query("INSERT INTO root_domain_grants (public_id, domain_id, customer_id, order_id, plan_id, status, use_case, contact, cycle, payment_method) VALUES ('grant-expiry-lifecycle', (SELECT id FROM domains WHERE public_id='domain-expiry-lifecycle-root'), ?, ?, ?, 'active', '到期恢复测试', 'first@example.com', 'monthly', 'offline')", [customerId, rootOrder.insertId, rootPlanId])

      await runMaintenanceJobs(pool)
      const expiredResources = (await first.get('/api/portal/domains/resources/mine')).body.items
      expect(expiredResources.find((item: { sourceId: string }) => item.sourceId === 'namespace-expiry-lifecycle')).toMatchObject({ kind: 'namespace', status: 'suspended', autoRenew: false })
      expect(expiredResources.find((item: { sourceId: string }) => item.sourceId === 'grant-expiry-lifecycle')).toMatchObject({ kind: 'grant', status: 'suspended', autoRenew: false })
      const blockedNamespace = await first.get('/api/portal/domains/namespaces/namespace-expiry-lifecycle/records')
      const blockedGrant = await first.get('/api/portal/root-grants/grant-expiry-lifecycle/records')
      expect([blockedNamespace.status, blockedNamespace.body.error.code]).toEqual([409, 'SUBSCRIPTION_INACTIVE'])
      expect([blockedGrant.status, blockedGrant.body.error.code]).toEqual([409, 'SUBSCRIPTION_INACTIVE'])

      for (const path of ['/api/portal/domains/namespaces/namespace-expiry-lifecycle/renewal', '/api/portal/root-grants/grant-expiry-lifecycle/renewal']) {
        expect((await first.patch(path).send({ enabled: true })).status).toBe(200)
        expect((await first.patch(path).send({ enabled: true })).status).toBe(200)
      }
      await runMaintenanceJobs(pool)
      const [renewals] = await pool.query<(mysql.RowDataPacket & { public_id: string; service_name: string })[]>("SELECT public_id, service_name FROM orders WHERE source='renewal' AND domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-expiry-lifecycle-sub','domain-expiry-lifecycle-root')) ORDER BY service_name")
      expect(renewals).toHaveLength(2)
      for (const renewal of renewals) {
        expect((await first.post(`/api/portal/domains/orders/${renewal.public_id}/offline-proof`).send({ proof: `renew ${renewal.service_name}` })).status).toBe(200)
        expect((await admin.post(`/api/orders/${renewal.public_id}/payment-confirm`).send()).status).toBe(200)
      }

      const restoredResources = (await first.get('/api/portal/domains/resources/mine')).body.items
      expect(restoredResources.find((item: { sourceId: string }) => item.sourceId === 'namespace-expiry-lifecycle')).toMatchObject({ status: 'active', autoRenew: true })
      expect(restoredResources.find((item: { sourceId: string }) => item.sourceId === 'grant-expiry-lifecycle')).toMatchObject({ status: 'active', autoRenew: true })
      expect((await first.get('/api/portal/domains/namespaces/namespace-expiry-lifecycle/records')).status).toBe(200)
      expect((await first.get('/api/portal/root-grants/grant-expiry-lifecycle/records')).status).toBe(200)
    } finally {
      await pool.query("DELETE FROM payment_transactions WHERE order_id IN (SELECT id FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-expiry-lifecycle-sub','domain-expiry-lifecycle-root')))")
      await pool.query("DELETE FROM domain_namespaces WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-expiry-lifecycle-sub')")
      await pool.query("DELETE FROM root_domain_grants WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-expiry-lifecycle-root')")
      await pool.query("UPDATE domains SET subscription_id=NULL, customer_id=NULL WHERE public_id IN ('domain-expiry-lifecycle-sub','domain-expiry-lifecycle-root')")
      await pool.query("DELETE FROM subscriptions WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-expiry-lifecycle-sub','domain-expiry-lifecycle-root'))")
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-expiry-lifecycle-sub','domain-expiry-lifecycle-root'))")
      await pool.query("DELETE FROM notifications WHERE JSON_UNQUOTE(JSON_EXTRACT(payload, '$.serviceName')) LIKE '%expiry-lifecycle%'")
      await pool.query("DELETE FROM activities WHERE detail LIKE '%expiry-lifecycle%'")
      await pool.query("DELETE FROM domains WHERE public_id IN ('domain-expiry-lifecycle-sub','domain-expiry-lifecycle-root')")
    }
  })

  it('reconnects legacy domains without replacing IDs or dependent records', async () => {
    const relationships = async () => {
      const [domains] = await pool.query<(mysql.RowDataPacket & { id: number })[]>("SELECT id FROM domains WHERE public_id IN ('domain-1','domain-2') ORDER BY id")
      const ids = domains.map(domain => domain.id)
      const placeholders = ids.map(() => '?').join(',')
      const [[orders], [subscriptions], [namespaces], [grants], [records]] = await Promise.all([
        pool.query<mysql.RowDataPacket[]>(`SELECT id, domain_id FROM orders WHERE domain_id IN (${placeholders}) ORDER BY id`, ids),
        pool.query<mysql.RowDataPacket[]>(`SELECT id, domain_id FROM subscriptions WHERE domain_id IN (${placeholders}) ORDER BY id`, ids),
        pool.query<mysql.RowDataPacket[]>(`SELECT id, domain_id FROM domain_namespaces WHERE domain_id IN (${placeholders}) ORDER BY id`, ids),
        pool.query<mysql.RowDataPacket[]>(`SELECT id, domain_id FROM root_domain_grants WHERE domain_id IN (${placeholders}) ORDER BY id`, ids),
        pool.query<mysql.RowDataPacket[]>(`SELECT id, domain_id, remote_id FROM dns_records WHERE domain_id IN (${placeholders}) ORDER BY id`, ids),
      ])
      return { domains, orders, subscriptions, namespaces, grants, records }
    }
    const before = await relationships()
    expect(before.orders.length).toBeGreaterThan(0)
    expect(before.subscriptions.length).toBeGreaterThan(0)
    expect(before.namespaces.length).toBeGreaterThan(0)
    expect(before.grants.length).toBeGreaterThan(0)
    expect(before.records.length).toBeGreaterThan(0)
    await pool.query("UPDATE domains SET source_id=(SELECT id FROM domain_sources WHERE public_id='source-test'), remote_id=CONCAT('manual:', name), status='error', error_source='sync' WHERE public_id IN ('domain-1','domain-2')")
    dns.zones = [
      { remoteId: 'zone-1', name: 'example.com' },
      { remoteId: 'zone-2', name: 'exclusive.test' },
      { remoteId: 'zone-3', name: 'race.test' },
      { remoteId: 'zone-new', name: 'new.example' },
    ]

    const response = await admin.post('/api/domain-sources/aliyun/source-aliyun-a/import').send({ remoteIds: ['zone-2', 'zone-1'] })

    expect(response.status).toBe(200)
    expect(response.body.reconnected).toEqual(['example.com', 'exclusive.test'])
    const after = await relationships()
    expect(after).toEqual(before)
    const [ownership] = await pool.query<(mysql.RowDataPacket & { public_id: string; source: string; remote_id: string })[]>("SELECT d.public_id, s.public_id AS source, d.remote_id FROM domains d JOIN domain_sources s ON s.id=d.source_id WHERE d.public_id IN ('domain-1','domain-2') ORDER BY d.public_id")
    expect(ownership).toEqual([
      { public_id: 'domain-1', source: 'source-aliyun-a', remote_id: 'zone-1' },
      { public_id: 'domain-2', source: 'source-aliyun-a', remote_id: 'zone-2' },
    ])
  })

  it('exposes each domain source in the admin platform state', async () => {
    const response = await admin.get('/api/bootstrap')

    expect(response.status).toBe(200)
    expect(response.body.domains.find((domain: { id: string }) => domain.id === 'domain-1')).toMatchObject({
      sourceId: 'source-aliyun-a',
      sourceName: 'Primary account',
      sourceProvider: 'aliyun',
      sourceStatus: 'connected',
    })
  })

  it('excludes legacy and disabled-source domains from the marketplace', async () => {
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-legacy-blocked',(SELECT id FROM domain_sources WHERE public_id='source-test'),'manual:legacy-blocked','legacy-blocked.test','available')")
    await pool.query("UPDATE domain_sources SET status='disabled' WHERE public_id='source-aliyun-b'")
    try {
      const list = await first.get('/api/portal/domains')
      expect(list.status).toBe(200)
      expect(list.body.items.map((domain: { id: string }) => domain.id)).not.toEqual(expect.arrayContaining(['domain-legacy-blocked', 'domain-conflict']))

      const legacy = await first.get('/api/portal/domains/domain-legacy-blocked/availability?prefix=blocked')
      const disabled = await first.get('/api/portal/domains/domain-conflict/availability?prefix=blocked')
      expect([legacy.status, disabled.status]).toEqual([404, 404])
    } finally {
      await pool.query("UPDATE domain_sources SET status='connected' WHERE public_id='source-aliyun-b'")
      await pool.query("DELETE FROM domains WHERE public_id='domain-legacy-blocked'")
    }
  })

  it('rejects crafted customer and admin orders for unmanaged domains', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>('SELECT public_id FROM customers ORDER BY id LIMIT 1')
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-order-blocked',(SELECT id FROM domain_sources WHERE public_id='source-test'),'manual:order-blocked','order-blocked.test','available')")
    await pool.query("UPDATE domain_sources SET status='disabled' WHERE public_id='source-aliyun-b'")
    try {
      const customerLegacy = await first.post('/api/portal/domains/orders').send({ domainId: 'domain-order-blocked', prefix: 'blocked', cycle: 'monthly', paymentMethod: 'offline' })
      const customerDisabled = await first.post('/api/portal/domains/orders').send({ domainId: 'domain-conflict', prefix: 'blocked', cycle: 'monthly', paymentMethod: 'offline' })
      const adminLegacy = await admin.post('/api/orders').send({ customerId: customers[0].public_id, domainId: 'domain-order-blocked', serviceName: 'order-blocked.test', plan: 'root', cycle: 'monthly', amount: 1 })
      const adminDisabled = await admin.post('/api/orders').send({ customerId: customers[0].public_id, domainId: 'domain-conflict', serviceName: 'disabled-conflict.example', plan: 'root', cycle: 'monthly', amount: 1 })
      const grantLegacy = await first.post('/api/portal/root-grants').send({ domainId: 'domain-order-blocked', useCase: 'blocked', contact: 'first@example.com' })
      const grantDisabled = await first.post('/api/portal/root-grants').send({ domainId: 'domain-conflict', useCase: 'blocked', contact: 'first@example.com' })

      expect([customerLegacy.status, customerDisabled.status, adminLegacy.status, adminDisabled.status, grantLegacy.status, grantDisabled.status]).toEqual([404, 404, 404, 404, 404, 404])
    } finally {
      await pool.query("DELETE FROM orders WHERE service_name IN ('order-blocked.test','disabled-conflict.example')")
      await pool.query("DELETE g FROM root_domain_grants g JOIN domains d ON d.id=g.domain_id WHERE d.public_id IN ('domain-order-blocked','domain-conflict')")
      await pool.query("UPDATE domain_sources SET status='connected' WHERE public_id='source-aliyun-b'")
      await pool.query("DELETE FROM domains WHERE public_id='domain-order-blocked'")
    }
  })

  it('revalidates the domain source before approving a root grant', async () => {
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-approval-blocked',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-approval-blocked','approval-blocked.test','available')")
    const requested = await first.post('/api/portal/root-grants').send({ domainId: 'domain-approval-blocked', useCase: 'approval barrier', contact: 'first@example.com' })
    expect(requested.status).toBe(201)
    await pool.query("UPDATE domain_sources SET status='disabled' WHERE public_id='source-aliyun-a'")
    try {
      const approved = await admin.patch(`/api/root-grants/${requested.body.grant.id}`).send({ action: 'approve' })

      expect(approved.status).toBe(409)
      expect(approved.body.error.code).toBe('DOMAIN_SOURCE_UNAVAILABLE')
      const [orders] = await pool.query<mysql.RowDataPacket[]>("SELECT id FROM orders WHERE service_name='approval-blocked.test'")
      expect(orders).toEqual([])
    } finally {
      await pool.query('DELETE FROM root_domain_grants WHERE public_id=?', [requested.body.grant.id])
      await pool.query("DELETE FROM orders WHERE service_name='approval-blocked.test'")
      await pool.query("DELETE FROM domains WHERE public_id='domain-approval-blocked'")
      await pool.query("UPDATE domain_sources SET status='connected' WHERE public_id='source-aliyun-a'")
    }
  })

  it('serializes account disable behind an in-flight domain import', async () => {
    const entered = deferred()
    const release = deferred()
    const provider = new MemoryDnsProvider()
    provider.zones = [{ remoteId: 'zone-barrier', name: 'barrier-import.example' }]
    provider.listZones = async () => { entered.resolve(); await release.promise; return provider.zones }
    const barrierAdmin = request.agent(createApp({ db: pool, config, aliyunProviderFactory: () => provider }))
    expect((await barrierAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)

    const importing = barrierAdmin.post('/api/domain-sources/aliyun/source-aliyun-a/import').send({ remoteIds: ['zone-barrier'] }).then(response => response)
    await entered.promise
    const disabling = barrierAdmin.patch('/api/domain-sources/aliyun/source-aliyun-a').send({ status: 'disabled' }).then(response => response)
    release.resolve()

    try {
      const [imported, disabled] = await Promise.all([importing, disabling])
      expect([imported.status, disabled.status]).toEqual([200, 200])
      const [rows] = await pool.query<(mysql.RowDataPacket & { source_status: string; domain_status: string; error_source: string | null })[]>("SELECT s.status AS source_status, d.status AS domain_status, d.error_source FROM domain_sources s JOIN domains d ON d.source_id=s.id WHERE s.public_id='source-aliyun-a' AND d.remote_id='zone-barrier'")
      expect(rows).toEqual([{ source_status: 'disabled', domain_status: 'error', error_source: 'sync' }])
    } finally {
      provider.listZones = async () => provider.zones
      await barrierAdmin.patch('/api/domain-sources/aliyun/source-aliyun-a').send({ status: 'connected' })
      await pool.query("DELETE FROM domains WHERE remote_id='zone-barrier'")
    }
  }, 30_000)

  it('serializes credential replacement behind an in-flight account sync', async () => {
    const entered = deferred()
    const release = deferred()
    const oldProvider = new MemoryDnsProvider()
    const newProvider = new MemoryDnsProvider()
    const zones = [
      { remoteId: 'zone-1', name: 'example.com' },
      { remoteId: 'zone-2', name: 'exclusive.test' },
      { remoteId: 'zone-3', name: 'race.test' },
      { remoteId: 'zone-new', name: 'new.example' },
    ]
    oldProvider.zones = zones
    newProvider.zones = zones
    let blockOldProvider = true
    oldProvider.listZones = async () => {
      if (blockOldProvider) { entered.resolve(); await release.promise }
      return oldProvider.zones
    }
    const factory = vi.fn((accessKeyId: string) => accessKeyId === 'LTAI-e2e-account-b' ? newProvider : oldProvider)
    const barrierAdmin = request.agent(createApp({ db: pool, config, aliyunProviderFactory: factory }))
    expect((await barrierAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)

    const syncing = barrierAdmin.post('/api/domain-sources/aliyun/source-aliyun-a/sync').send().then(response => response)
    await entered.promise
    const replacing = barrierAdmin.patch('/api/domain-sources/aliyun/source-aliyun-a').send({ accessKeyId: 'LTAI-e2e-account-b', accessKeySecret: 'replacement-secret' }).then(response => response)
    release.resolve()

    try {
      const [synced, replaced] = await Promise.all([syncing, replacing])
      expect([synced.status, replaced.status]).toEqual([200, 200])
      const validationCalls = factory.mock.calls.filter(([accessKeyId]) => accessKeyId === 'LTAI-e2e-account-b').length
      expect((await barrierAdmin.post('/api/domain-sources/aliyun/source-aliyun-a/sync').send()).status).toBe(200)
      expect(factory.mock.calls.filter(([accessKeyId]) => accessKeyId === 'LTAI-e2e-account-b')).toHaveLength(validationCalls + 1)
    } finally {
      blockOldProvider = false
      await barrierAdmin.patch('/api/domain-sources/aliyun/source-aliyun-a').send({ accessKeyId: 'LTAI-e2e-account', accessKeySecret: 'e2e-secret' })
    }
  }, 30_000)

  it('serializes local domain removal behind an in-flight provider-backed sync', async () => {
    const entered = deferred()
    const release = deferred()
    const provider = new MemoryDnsProvider()
    provider.zones = [{ remoteId: 'zone-remove-barrier', name: 'remove-barrier.example' }]
    provider.listZones = async () => { entered.resolve(); await release.promise; return provider.zones }
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-remove-barrier',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-remove-barrier','remove-barrier.example','available')")
    const barrierAdmin = request.agent(createApp({ db: pool, config, aliyunProviderFactory: () => provider }))
    expect((await barrierAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)

    const syncing = barrierAdmin.post('/api/domain-sources/aliyun/source-aliyun-a/sync').send().then(response => response)
    await entered.promise
    const deleteLockAttempted = deferred()
    const originalGetConnection = pool.getConnection.bind(pool)
    const getConnection = vi.spyOn(pool, 'getConnection').mockImplementation(async () => {
      const connection = await originalGetConnection()
      const originalQuery = connection.query.bind(connection)
      connection.query = (async (statement: string, ...values: unknown[]) => {
        if (statement.includes('GET_LOCK')) deleteLockAttempted.resolve()
        return originalQuery(statement, ...values)
      }) as typeof connection.query
      return connection
    })
    let removalSettled = false
    try {
      const removing = barrierAdmin.delete('/api/domains/domain-remove-barrier').then(response => {
        removalSettled = true
        return response
      })
      await deleteLockAttempted.promise
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(removalSettled).toBe(false)
      release.resolve()

      const [synced, removed] = await Promise.all([syncing, removing])
      expect([synced.status, removed.status]).toEqual([200, 204])
      expect(removalSettled).toBe(true)
      const [removedRows] = await pool.query<(mysql.RowDataPacket & { removed: number })[]>("SELECT removed_at IS NOT NULL AS removed FROM domains WHERE public_id='domain-remove-barrier'")
      expect(removedRows).toEqual([{ removed: 1 }])
      expect(provider.zones.some(zone => zone.remoteId === 'zone-remove-barrier')).toBe(true)
    } finally {
      release.resolve()
      getConnection.mockRestore()
      provider.listZones = async () => provider.zones
      await pool.query("DELETE FROM domains WHERE public_id='domain-remove-barrier'")
    }
  }, 30_000)

  it('removes a local domain without calling its DNS provider', async () => {
    const provider = new MemoryDnsProvider()
    provider.zones = [{ remoteId: 'zone-remove-provider-free', name: 'remove-provider-free.example' }]
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-remove-provider-free',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-remove-provider-free','remove-provider-free.example','available')")
    const barrierAdmin = request.agent(createApp({ db: pool, config, aliyunProviderFactory: () => provider }))
    expect((await barrierAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
    const providerMethods = [
      vi.spyOn(provider, 'listZones'), vi.spyOn(provider, 'listRecords'),
      vi.spyOn(provider, 'createRecord'), vi.spyOn(provider, 'updateRecord'),
      vi.spyOn(provider, 'deleteRecord'),
    ]

    try {
      expect((await barrierAdmin.delete('/api/domains/domain-remove-provider-free')).status).toBe(204)
      for (const method of providerMethods) expect(method).not.toHaveBeenCalled()
    } finally {
      await pool.query("DELETE FROM domains WHERE public_id='domain-remove-provider-free'")
    }
  })

  it('soft-removes an assigned domain while preserving history and remote DNS', async () => {
    const domainId = 'domain-remove-preserve'
    const provider = new MemoryDnsProvider()
    provider.zones = [{ remoteId: 'zone-remove-preserve', name: 'remove-preserve.example' }]
    provider.records = [{ remoteId: 'rr-preserve', type: 'A', host: '@', value: '192.0.2.20', ttl: 600 }]
    const preserveAdmin = request.agent(createApp({ db: pool, config, dnsProvider: provider }))
    const providerMethods = [vi.spyOn(provider, 'listRecords'), vi.spyOn(provider, 'deleteRecord')]
    await pool.query("INSERT INTO customers (public_id, name, company, email, phone) VALUES ('customer-remove-preserve','Preserve customer','Preserve company','preserve@example.test','10000')")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, customer_id, record_count) VALUES (?,(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-remove-preserve','remove-preserve.example','assigned',(SELECT id FROM customers WHERE public_id='customer-remove-preserve'),1)", [domainId])
    await pool.query("INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, cycle, amount, source, status, payment_status) VALUES ('order-remove-preserve','ORD-REMOVE-PRESERVE',(SELECT id FROM customers WHERE public_id='customer-remove-preserve'),(SELECT id FROM domains WHERE public_id=?),'remove-preserve.example','root','monthly',29,'admin','active','paid')", [domainId])
    await pool.query("INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, cycle, status, started_at, expires_at) VALUES ('subscription-remove-preserve',(SELECT id FROM orders WHERE public_id='order-remove-preserve'),(SELECT id FROM customers WHERE public_id='customer-remove-preserve'),(SELECT id FROM domains WHERE public_id=?),'remove-preserve.example','root','monthly','active',UTC_DATE(),DATE_ADD(UTC_DATE(), INTERVAL 1 MONTH))", [domainId])
    await pool.query("UPDATE domains SET subscription_id=(SELECT id FROM subscriptions WHERE public_id='subscription-remove-preserve') WHERE public_id=?", [domainId])
    await pool.query("INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, enabled, source) VALUES ('record-remove-preserve',(SELECT id FROM domains WHERE public_id=?),'rr-preserve','A','@','192.0.2.20',600,TRUE,'aliyun')", [domainId])
    try {
      expect((await preserveAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
      expect((await preserveAdmin.delete(`/api/domains/${domainId}?dns=preserve`)).status).toBe(204)
      for (const method of providerMethods) expect(method).not.toHaveBeenCalled()
      const [rows] = await pool.query<(mysql.RowDataPacket & { removed: number; order_count: number; subscription_count: number; record_count: number })[]>("SELECT d.removed_at IS NOT NULL AS removed, (SELECT COUNT(*) FROM orders WHERE domain_id=d.id) AS order_count, (SELECT COUNT(*) FROM subscriptions WHERE domain_id=d.id) AS subscription_count, (SELECT COUNT(*) FROM dns_records WHERE domain_id=d.id) AS record_count FROM domains d WHERE d.public_id=?", [domainId])
      expect(rows).toEqual([{ removed: 1, order_count: 1, subscription_count: 1, record_count: 1 }])
      expect((await preserveAdmin.get('/api/bootstrap')).body.domains.some((domain: { id: string }) => domain.id === domainId)).toBe(false)
    } finally {
      for (const method of providerMethods) method.mockRestore()
      await pool.query('UPDATE domains SET subscription_id=NULL WHERE public_id=?', [domainId])
      await pool.query("DELETE FROM subscriptions WHERE public_id='subscription-remove-preserve'")
      await pool.query("DELETE FROM orders WHERE public_id='order-remove-preserve'")
      await pool.query('DELETE FROM domains WHERE public_id=?', [domainId])
      await pool.query("DELETE FROM customers WHERE public_id='customer-remove-preserve'")
    }
  })

  it('deletes every fresh remote record before soft-removing the domain', async () => {
    const domainId = 'domain-remove-delete'
    const provider = new MemoryDnsProvider()
    provider.zones = [{ remoteId: 'zone-remove-delete', name: 'remove-delete.example' }]
    provider.records = [
      { remoteId: 'rr-delete-a', type: 'A', host: '@', value: '192.0.2.21', ttl: 600 },
      { remoteId: 'rr-delete-b', type: 'TXT', host: '@', value: 'verify', ttl: 600 },
    ]
    const deleteRecord = vi.spyOn(provider, 'deleteRecord')
    const deleteAdmin = request.agent(createApp({ db: pool, config, dnsProvider: provider }))
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, record_count) VALUES (?,(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-remove-delete','remove-delete.example','available',99)", [domainId])
    try {
      expect((await deleteAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
      expect((await deleteAdmin.delete(`/api/domains/${domainId}?dns=delete`)).status).toBe(204)
      expect(deleteRecord.mock.calls.map(call => call[1])).toEqual(['rr-delete-a', 'rr-delete-b'])
      const [rows] = await pool.query<(mysql.RowDataPacket & { removed: number; record_count: number; local_records: number })[]>("SELECT removed_at IS NOT NULL AS removed, record_count, (SELECT COUNT(*) FROM dns_records WHERE domain_id=d.id) AS local_records FROM domains d WHERE public_id=?", [domainId])
      expect(rows).toEqual([{ removed: 1, record_count: 0, local_records: 0 }])
      const [audits] = await pool.query<(mysql.RowDataPacket & { detail: string | Record<string, unknown> })[]>("SELECT detail FROM audit_logs WHERE action='domain.removed' AND resource_id=? ORDER BY id DESC LIMIT 1", [domainId])
      const detail = typeof audits[0].detail === 'string' ? JSON.parse(audits[0].detail) : audits[0].detail
      expect(detail).toMatchObject({ dnsAction: 'delete', remoteRecordCount: 2, deletedRecords: 2 })
    } finally {
      deleteRecord.mockRestore()
      await pool.query('DELETE FROM domains WHERE public_id=?', [domainId])
    }
  })

  it('keeps the domain visible after a partial provider failure and completes from the outbox', async () => {
    const domainId = 'domain-remove-retry'
    const provider = new MemoryDnsProvider()
    provider.zones = [{ remoteId: 'zone-remove-retry', name: 'remove-retry.example' }]
    provider.records = [
      { remoteId: 'rr-retry-a', type: 'A', host: '@', value: '192.0.2.22', ttl: 600 },
      { remoteId: 'rr-retry-b', type: 'TXT', host: '@', value: 'retry', ttl: 600 },
    ]
    const originalDelete = provider.deleteRecord.bind(provider)
    let failed = false
    const deletion = vi.spyOn(provider, 'deleteRecord').mockImplementation(async (zone, remoteId) => {
      if (remoteId === 'rr-retry-b' && !failed) { failed = true; throw new ApiError(502, 'PROVIDER_ERROR', 'delete failed') }
      return originalDelete(zone, remoteId)
    })
    const retryAdmin = request.agent(createApp({ db: pool, config, dnsProvider: provider }))
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES (?,(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-remove-retry','remove-retry.example','available')", [domainId])
    try {
      expect((await retryAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
      const firstAttempt = await retryAdmin.delete(`/api/domains/${domainId}?dns=delete`)
      expect(firstAttempt.status).toBe(202)
      expect(firstAttempt.body).toMatchObject({ queued: true, operationId: expect.stringMatching(/^domain-removal-/) })
      const [visible] = await pool.query<(mysql.RowDataPacket & { removed_at: Date | null })[]>('SELECT removed_at FROM domains WHERE public_id=?', [domainId])
      expect(visible[0].removed_at).toBeNull()
      expect(provider.records.map(record => record.remoteId)).toEqual(['rr-retry-b'])
      const [queued] = await pool.query<(mysql.RowDataPacket & { status: string; attempts: number; last_error: string | null })[]>('SELECT status, attempts, last_error FROM domain_removal_jobs WHERE public_id=?', [firstAttempt.body.operationId])
      expect(queued).toEqual([{ status: 'pending', attempts: 1, last_error: 'delete failed' }])
      await pool.query('UPDATE domain_removal_jobs SET next_attempt_at=UTC_TIMESTAMP(6) WHERE public_id=?', [firstAttempt.body.operationId])
      const resolver: DnsProviderResolver = { withDomainProvider: async (_domainId, work) => work(provider), withSourceProvider: async (_sourceId, work) => work(provider) }
      expect(await runDomainRemovalJobs(pool, resolver)).toMatchObject({ processed: 1, succeeded: 1, deferred: 0 })
      expect(provider.records).toEqual([])
      const [completed] = await pool.query<(mysql.RowDataPacket & { status: string; attempts: number })[]>('SELECT status, attempts FROM domain_removal_jobs WHERE public_id=?', [firstAttempt.body.operationId])
      expect(completed).toEqual([{ status: 'succeeded', attempts: 2 }])
      const [removed] = await pool.query<(mysql.RowDataPacket & { removed: number; local_records: number; record_count: number })[]>('SELECT removed_at IS NOT NULL AS removed, (SELECT COUNT(*) FROM dns_records WHERE domain_id=d.id) AS local_records, record_count FROM domains d WHERE public_id=?', [domainId])
      expect(removed).toEqual([{ removed: 1, local_records: 0, record_count: 0 }])
    } finally {
      deletion.mockRestore()
      await pool.query('DELETE FROM domains WHERE public_id=?', [domainId])
    }
  })

  it('reclaims an expired domain-removal lease after a process exits', async () => {
    const domainId = 'domain-remove-orphaned-job'
    const provider = new MemoryDnsProvider()
    provider.records = [{ remoteId: 'rr-orphaned-job', type: 'TXT', host: '@', value: 'orphaned', ttl: 600 }]
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, record_count) VALUES (?,(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-remove-orphaned','remove-orphaned.example','available',1)", [domainId])
    await pool.query("INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, enabled, source) VALUES ('record-remove-orphaned',(SELECT id FROM domains WHERE public_id=?),'rr-orphaned-job','TXT','@','orphaned',600,TRUE,'platform')", [domainId])
    await pool.query(`INSERT INTO domain_removal_jobs
      (public_id, domain_id, actor_admin_id, source_id, zone_remote_id, zone_name, status, attempts, lease_token, lease_until)
      SELECT 'domain-removal-orphaned', d.id, (SELECT id FROM admins ORDER BY id LIMIT 1), d.source_id, d.remote_id, d.name, 'processing', 1, UUID(), DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE)
      FROM domains d WHERE d.public_id=?`, [domainId])
    const resolver: DnsProviderResolver = { withDomainProvider: async (_domainId, work) => work(provider), withSourceProvider: async (_sourceId, work) => work(provider) }
    try {
      const blockedAdmin = request.agent(createApp({ db: pool, config, providerResolver: resolver }))
      expect((await blockedAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
      const blockedWrite = await blockedAdmin.post(`/api/domains/${domainId}/records?compact=1`).set('Idempotency-Key', dnsKey('removal-pending')).send({ type: 'TXT', host: 'blocked', value: 'blocked', ttl: 600 })
      expect([blockedWrite.status, blockedWrite.body.error.code]).toEqual([409, 'DOMAIN_REMOVAL_PENDING'])
      expect(await runDomainRemovalJobs(pool, resolver)).toMatchObject({ processed: 1, succeeded: 1, deferred: 0 })
      expect(provider.records).toEqual([])
      const [jobs] = await pool.query<(mysql.RowDataPacket & { status: string; attempts: number; leased: number; completed: number })[]>("SELECT status, attempts, lease_token IS NOT NULL AS leased, completed_at IS NOT NULL AS completed FROM domain_removal_jobs WHERE public_id='domain-removal-orphaned'")
      expect(jobs).toEqual([{ status: 'succeeded', attempts: 2, leased: 0, completed: 1 }])
      const [domains] = await pool.query<(mysql.RowDataPacket & { removed: number; local_records: number; record_count: number })[]>('SELECT removed_at IS NOT NULL AS removed, (SELECT COUNT(*) FROM dns_records WHERE domain_id=d.id) AS local_records, record_count FROM domains d WHERE public_id=?', [domainId])
      expect(domains).toEqual([{ removed: 1, local_records: 0, record_count: 0 }])
    } finally {
      await pool.query('DELETE FROM domains WHERE public_id=?', [domainId])
    }
  })

  it('blocks remote domain removal while DNS reconciliation is pending', async () => {
    const domainId = 'domain-remove-pending-dns'
    const provider = new MemoryDnsProvider()
    const listRecords = vi.spyOn(provider, 'listRecords')
    const removalAdmin = request.agent(createApp({ db: pool, config, dnsProvider: provider }))
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES (?,(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-remove-pending-dns','remove-pending-dns.example','error')", [domainId])
    await pool.query(`INSERT INTO dns_operations
      (public_id, actor_scope, idempotency_key, request_hash, domain_id, operation_scope, response_mode, source_id, zone_remote_id, zone_name, action, record_public_id, status)
      SELECT 'dns-operation-remove-pending', 'admin:1', 'remove-pending-key', REPEAT('b',64), d.id, 'admin', 'admin_compact', d.source_id, d.remote_id, d.name, 'delete', 'record-pending', 'manual_review'
      FROM domains d WHERE d.public_id=?`, [domainId])
    try {
      expect((await removalAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
      const response = await removalAdmin.delete(`/api/domains/${domainId}?dns=delete`)
      expect([response.status, response.body.error.code]).toEqual([409, 'DNS_RECONCILIATION_PENDING'])
      expect(listRecords).not.toHaveBeenCalled()
      const [domains] = await pool.query<(mysql.RowDataPacket & { removed_at: Date | null })[]>('SELECT removed_at FROM domains WHERE public_id=?', [domainId])
      expect(domains[0].removed_at).toBeNull()
    } finally {
      await pool.query("DELETE FROM dns_operations WHERE public_id='dns-operation-remove-pending'")
      await pool.query('DELETE FROM domains WHERE public_id=?', [domainId])
    }
  })

  it('routes admin, namespace, and root-grant DNS writes through the owning source', async () => {
    const [sources] = await pool.query<(mysql.RowDataPacket & { id: number; public_id: string })[]>("SELECT id, public_id FROM domain_sources WHERE public_id IN ('source-aliyun-a','source-aliyun-b')")
    const sourceA = sources.find(source => source.public_id === 'source-aliyun-a')!
    const sourceB = sources.find(source => source.public_id === 'source-aliyun-b')!
    const [customers] = await pool.query<(mysql.RowDataPacket & { id: number })[]>("SELECT c.id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    const customerId = customers[0].id
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, customer_id) VALUES ('domain-route-a',?,'zone-route-a','route-a.example','available',NULL), ('domain-route-namespace-b',?,'zone-route-namespace-b','route-namespace-b.example','assigned',?), ('domain-route-grant-b',?,'zone-route-grant-b','route-grant-b.example','assigned',?)", [sourceA.id, sourceB.id, customerId, sourceB.id, customerId])
    const namespaceFixture = await createActiveFixtureSubscription({ tag: 'route-namespace-b', domainId: 'domain-route-namespace-b', customerId, serviceName: 'tenant.route-namespace-b.example', kind: 'subdomain' })
    const grantFixture = await createActiveFixtureSubscription({ tag: 'route-grant-b', domainId: 'domain-route-grant-b', customerId, serviceName: 'route-grant-b.example', kind: 'root' })
    const [namespace] = await pool.query<mysql.ResultSetHeader>("INSERT INTO domain_namespaces (public_id, domain_id, customer_id, normalized_prefix, fqdn, status, order_id, subscription_id) VALUES ('namespace-route-b',(SELECT id FROM domains WHERE public_id='domain-route-namespace-b'),?,'tenant','tenant.route-namespace-b.example','active',?,?)", [customerId, namespaceFixture.orderId, namespaceFixture.subscriptionId])
    await pool.query('UPDATE orders SET namespace_id=? WHERE id=?', [namespace.insertId, namespaceFixture.orderId])
    await pool.query("INSERT INTO root_domain_grants (public_id, domain_id, customer_id, order_id, plan_id, status, use_case, contact) VALUES ('grant-route-b',(SELECT id FROM domains WHERE public_id='domain-route-grant-b'),?,?,?,'active','routing test','first@example.com')", [customerId, grantFixture.orderId, grantFixture.planId])
    const providerA = new MemoryDnsProvider()
    const providerB = new MemoryDnsProvider()
    const createA = vi.spyOn(providerA, 'createRecord')
    const createB = vi.spyOn(providerB, 'createRecord')
    const updateA = vi.spyOn(providerA, 'updateRecord')
    const updateB = vi.spyOn(providerB, 'updateRecord')
    const deleteA = vi.spyOn(providerA, 'deleteRecord')
    const deleteB = vi.spyOn(providerB, 'deleteRecord')
    const providers: DnsProviderResolver = {
      withSourceProvider: async (sourceId, work) => work(sourceId === sourceA.id ? providerA : providerB),
      withDomainProvider: async (domainId, work) => {
        const [rows] = await pool.query<(mysql.RowDataPacket & { source_id: number; status: string })[]>('SELECT d.source_id, s.status FROM domains d JOIN domain_sources s ON s.id=d.source_id WHERE d.id=? LIMIT 1', [domainId])
        if (!rows[0]) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
        if (rows[0].status === 'disabled') throw new ApiError(409, 'SOURCE_DISABLED', '阿里云账号已停用')
        return work(rows[0].source_id === sourceA.id ? providerA : providerB)
      },
    }
    const routedApp = createApp({ db: pool, config, providerResolver: providers })
    const routedAdmin = request.agent(routedApp)
    const routedPortal = request.agent(routedApp)
    expect((await routedAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
    expect((await routedPortal.post('/api/portal/auth/login').send({ email: 'first@example.com', password: 'correct horse battery staple' })).status).toBe(200)

    try {
      const adminCreate = await routedAdmin.post('/api/domains/domain-route-a/records').set('Idempotency-Key', dnsKey('admin-create')).send({ type: 'TXT', host: '@', value: 'admin-a', ttl: 600 })
      const namespaceCreate = await routedPortal.post('/api/portal/domains/namespaces/namespace-route-b/records').set('Idempotency-Key', dnsKey('namespace-create')).send({ type: 'TXT', host: 'www', value: 'namespace-b', ttl: 600 })
      const grantCreate = await routedPortal.post('/api/portal/root-grants/grant-route-b/records').set('Idempotency-Key', dnsKey('grant-create')).send({ type: 'TXT', host: '@', value: 'grant-b', ttl: 600 })

      expect([adminCreate.status, namespaceCreate.status, grantCreate.status]).toEqual([201, 201, 201])
      expect(createA).toHaveBeenCalledTimes(1)
      expect(createA).toHaveBeenCalledWith({ remoteId: 'zone-route-a', name: 'route-a.example' }, expect.objectContaining({ value: 'admin-a' }))
      expect(createB).toHaveBeenCalledTimes(2)
      expect(createB).toHaveBeenCalledWith({ remoteId: 'zone-route-namespace-b', name: 'route-namespace-b.example' }, expect.objectContaining({ value: 'namespace-b' }))
      expect(createB).toHaveBeenCalledWith({ remoteId: 'zone-route-grant-b', name: 'route-grant-b.example' }, expect.objectContaining({ value: 'grant-b' }))

      const [records] = await pool.query<(mysql.RowDataPacket & { domain_public_id: string; public_id: string })[]>("SELECT d.public_id AS domain_public_id, r.public_id FROM dns_records r JOIN domains d ON d.id=r.domain_id WHERE d.public_id IN ('domain-route-a','domain-route-namespace-b','domain-route-grant-b')")
      const recordId = (domainId: string) => records.find(record => record.domain_public_id === domainId)!.public_id
      const adminRecordPath = `/api/domains/domain-route-a/records/${recordId('domain-route-a')}`
      const namespaceRecordPath = `/api/portal/domains/namespaces/namespace-route-b/records/${recordId('domain-route-namespace-b')}`
      const grantRecordPath = `/api/portal/root-grants/grant-route-b/records/${recordId('domain-route-grant-b')}`
      const adminUpdate = await routedAdmin.patch(adminRecordPath).set('Idempotency-Key', dnsKey('admin-update')).send({ type: 'TXT', host: '@', value: 'admin-a-updated', ttl: 600 })
      const namespaceUpdate = await routedPortal.patch(namespaceRecordPath).set('Idempotency-Key', dnsKey('namespace-update')).send({ type: 'TXT', host: 'www', value: 'namespace-b-updated', ttl: 600 })
      const grantUpdate = await routedPortal.patch(grantRecordPath).set('Idempotency-Key', dnsKey('grant-update')).send({ type: 'TXT', host: '@', value: 'grant-b-updated', ttl: 600 })
      expect([adminUpdate.status, namespaceUpdate.status, grantUpdate.status]).toEqual([200, 200, 200])
      expect(updateA).toHaveBeenCalledTimes(1)
      expect(updateB).toHaveBeenCalledTimes(2)

      const adminDelete = await routedAdmin.delete(adminRecordPath).set('Idempotency-Key', dnsKey('admin-delete'))
      const namespaceDelete = await routedPortal.delete(namespaceRecordPath).set('Idempotency-Key', dnsKey('namespace-delete'))
      const grantDelete = await routedPortal.delete(grantRecordPath).set('Idempotency-Key', dnsKey('grant-delete'))
      expect([adminDelete.status, namespaceDelete.status, grantDelete.status]).toEqual([204, 204, 204])
      expect(deleteA).toHaveBeenCalledTimes(1)
      expect(deleteB).toHaveBeenCalledTimes(2)

      await pool.query("UPDATE domain_sources SET status='disabled' WHERE id=?", [sourceA.id])
      const disabled = await routedAdmin.post('/api/domains/domain-route-a/records').set('Idempotency-Key', dnsKey('admin-disabled')).send({ type: 'TXT', host: 'blocked', value: 'blocked-a', ttl: 600 })
      const stillConnected = await routedPortal.post('/api/portal/domains/namespaces/namespace-route-b/records').set('Idempotency-Key', dnsKey('namespace-create')).send({ type: 'TXT', host: 'still', value: 'still-b', ttl: 600 })
      expect([disabled.status, disabled.body.error.code, stillConnected.status]).toEqual([409, 'SOURCE_DISABLED', 201])
    } finally {
      await pool.query("UPDATE domain_sources SET status='connected' WHERE id=?", [sourceA.id])
      await pool.query("DELETE FROM dns_records WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-route-a','domain-route-namespace-b','domain-route-grant-b'))")
      await pool.query("DELETE FROM dns_operations WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-route-a','domain-route-namespace-b','domain-route-grant-b'))")
      await pool.query("DELETE FROM root_domain_grants WHERE public_id='grant-route-b'")
      await pool.query("DELETE FROM domain_namespaces WHERE public_id='namespace-route-b'")
      await pool.query("UPDATE domains SET subscription_id=NULL, customer_id=NULL WHERE public_id IN ('domain-route-namespace-b','domain-route-grant-b')")
      await pool.query("DELETE FROM subscriptions WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-route-namespace-b','domain-route-grant-b'))")
      await pool.query("DELETE FROM orders WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN ('domain-route-namespace-b','domain-route-grant-b'))")
      await pool.query("DELETE FROM domains WHERE public_id IN ('domain-route-a','domain-route-namespace-b','domain-route-grant-b')")
    }
  }, 30_000)

  it('returns compact DNS changes with authoritative record counts and rejects removed domains', async () => {
    const domainId = 'domain-dns-compact'
    const provider = new MemoryDnsProvider()
    provider.zones = [{ remoteId: 'zone-dns-compact', name: 'dns-compact.example' }]
    const createRecord = vi.spyOn(provider, 'createRecord')
    const updateRecord = vi.spyOn(provider, 'updateRecord')
    const deleteRecord = vi.spyOn(provider, 'deleteRecord')
    const compactAdmin = request.agent(createApp({ db: pool, config, dnsProvider: provider }))
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES (?,(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-dns-compact','dns-compact.example','available')", [domainId])

    try {
      expect((await compactAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
      const createKey = 'dns-compact-create-0001'
      const createPayload = { type: 'TXT', host: '@', value: 'created', ttl: 600 }
      const created = await compactAdmin.post(`/api/domains/${domainId}/records?compact=1`).set('Idempotency-Key', createKey).send(createPayload)
      expect(created.status).toBe(201)
      expect(created.body).toMatchObject({ record: { domainId, remoteId: 'rr-1', type: 'TXT', host: '@', value: 'created' }, recordCount: 1 })
      const replayed = await compactAdmin.post(`/api/domains/${domainId}/records?compact=1`).set('Idempotency-Key', createKey).send(createPayload)
      expect(replayed.status).toBe(201)
      expect(replayed.body).toEqual(created.body)
      expect(createRecord).toHaveBeenCalledTimes(1)
      const mismatched = await compactAdmin.post(`/api/domains/${domainId}/records?compact=1`).set('Idempotency-Key', createKey).send({ ...createPayload, value: 'different' })
      expect([mismatched.status, mismatched.body.error.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED'])
      expect(createRecord).toHaveBeenCalledTimes(1)

      const recordId = created.body.record.id as string
      const updateKey = 'dns-compact-update-0001'
      const updated = await compactAdmin.patch(`/api/domains/${domainId}/records/${recordId}?compact=1`).set('Idempotency-Key', updateKey).send({ type: 'TXT', host: '@', value: 'updated', ttl: 600 })
      expect(updated.status).toBe(200)
      expect(updated.body).toMatchObject({ record: { id: recordId, domainId, remoteId: 'rr-1', value: 'updated' }, recordCount: 1 })

      const deleteKey = 'dns-compact-delete-0001'
      const deleted = await compactAdmin.delete(`/api/domains/${domainId}/records/${recordId}?compact=1`).set('Idempotency-Key', deleteKey)
      expect(deleted.status).toBe(200)
      expect(deleted.body).toEqual({ deletedId: recordId, domainId, recordCount: 0 })
      const replayedDelete = await compactAdmin.delete(`/api/domains/${domainId}/records/${recordId}?compact=1`).set('Idempotency-Key', deleteKey)
      expect(replayedDelete.status).toBe(200)
      expect(replayedDelete.body).toEqual(deleted.body)
      expect(deleteRecord).toHaveBeenCalledTimes(1)

      const recreated = await compactAdmin.post(`/api/domains/${domainId}/records?compact=1`).set('Idempotency-Key', dnsKey('admin-create')).send({ type: 'TXT', host: '@', value: 'recreated', ttl: 600 })
      expect(recreated.status).toBe(201)
      await pool.query('UPDATE domains SET removed_at=UTC_TIMESTAMP(6) WHERE public_id=?', [domainId])
      const providerCallCounts = [createRecord.mock.calls.length, updateRecord.mock.calls.length, deleteRecord.mock.calls.length]

      const [postAfterRemoval, patchAfterRemoval, deleteAfterRemoval] = await Promise.all([
        compactAdmin.post(`/api/domains/${domainId}/records?compact=1`).set('Idempotency-Key', dnsKey('removed-create')).send({ type: 'TXT', host: '@', value: 'blocked', ttl: 600 }),
        compactAdmin.patch(`/api/domains/${domainId}/records/${recreated.body.record.id}?compact=1`).set('Idempotency-Key', dnsKey('removed-update')).send({ type: 'TXT', host: 'bad..host', value: 'blocked', ttl: 600 }),
        compactAdmin.delete(`/api/domains/${domainId}/records/${recreated.body.record.id}?compact=1`).set('Idempotency-Key', dnsKey('removed-delete')),
      ])
      expect([postAfterRemoval.status, patchAfterRemoval.status, deleteAfterRemoval.status]).toEqual([404, 404, 404])
      expect([createRecord.mock.calls.length, updateRecord.mock.calls.length, deleteRecord.mock.calls.length]).toEqual(providerCallCounts)
    } finally {
      await pool.query('DELETE FROM dns_operations WHERE domain_id=(SELECT id FROM domains WHERE public_id=?)', [domainId])
      await pool.query('DELETE FROM domains WHERE public_id=?', [domainId])
    }
  }, 30_000)

  it('holds the source lock through an admin DNS create before disabling the account', async () => {
    const entered = deferred()
    const release = deferred()
    const provider = new MemoryDnsProvider()
    provider.createRecord = async (_zone, record) => { entered.resolve(); await release.promise; return { remoteId: 'rr-dns-barrier', ...record } }
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-dns-barrier',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-dns-barrier','dns-barrier.example','available')")
    const barrierAdmin = request.agent(createApp({ db: pool, config, aliyunProviderFactory: () => provider }))
    expect((await barrierAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)

    const creating = barrierAdmin.post('/api/domains/domain-dns-barrier/records?compact=1').set('Idempotency-Key', dnsKey('barrier-create')).send({ type: 'TXT', host: '@', value: 'barrier', ttl: 600 }).then(response => response)
    await entered.promise
    const disabling = barrierAdmin.patch('/api/domain-sources/aliyun/source-aliyun-a').send({ status: 'disabled' }).then(response => response)
    release.resolve()

    try {
      const [created, disabled] = await Promise.all([creating, disabling])
      expect([created.status, disabled.status]).toEqual([201, 200])
      expect(created.body).toMatchObject({ record: { domainId: 'domain-dns-barrier', value: 'barrier' }, recordCount: 1 })
      const [rows] = await pool.query<(mysql.RowDataPacket & { source_status: string; domain_status: string; error_source: string | null })[]>("SELECT s.status AS source_status, d.status AS domain_status, d.error_source FROM domains d JOIN domain_sources s ON s.id=d.source_id WHERE d.public_id='domain-dns-barrier'")
      expect(rows).toEqual([{ source_status: 'disabled', domain_status: 'error', error_source: 'sync' }])
    } finally {
      await barrierAdmin.patch('/api/domain-sources/aliyun/source-aliyun-a').send({ status: 'connected' })
      await pool.query("DELETE FROM dns_records WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-dns-barrier')")
      await pool.query("DELETE FROM dns_operations WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-dns-barrier')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-dns-barrier'")
    }
  }, 30_000)

  it('holds the source lock through a DNS update before replacing credentials', async () => {
    const entered = deferred()
    const release = deferred()
    const oldProvider = new MemoryDnsProvider()
    const newProvider = new MemoryDnsProvider()
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-dns-credentials',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-dns-credentials','dns-credentials.example','available')")
    const factory = vi.fn((accessKeyId: string) => accessKeyId === 'LTAI-e2e-account-b' ? newProvider : oldProvider)
    const barrierAdmin = request.agent(createApp({ db: pool, config, aliyunProviderFactory: factory }))
    expect((await barrierAdmin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
    expect((await barrierAdmin.post('/api/domains/domain-dns-credentials/records').set('Idempotency-Key', dnsKey('credential-create')).send({ type: 'TXT', host: '@', value: 'before', ttl: 600 })).status).toBe(201)
    const [records] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT public_id FROM dns_records WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-dns-credentials') LIMIT 1")
    const recordPath = `/api/domains/domain-dns-credentials/records/${records[0].public_id}`
    const originalUpdate = oldProvider.updateRecord.bind(oldProvider)
    let blockUpdate = true
    oldProvider.updateRecord = async (zone, remoteId, record) => {
      if (blockUpdate) { entered.resolve(); await release.promise }
      return originalUpdate(zone, remoteId, record)
    }
    const newUpdate = vi.spyOn(newProvider, 'updateRecord')

    const updating = barrierAdmin.patch(recordPath).set('Idempotency-Key', dnsKey('credential-update')).send({ type: 'TXT', host: '@', value: 'during', ttl: 600 }).then(response => response)
    await entered.promise
    const replacing = barrierAdmin.patch('/api/domain-sources/aliyun/source-aliyun-a').send({ accessKeyId: 'LTAI-e2e-account-b', accessKeySecret: 'replacement-secret' }).then(response => response)
    release.resolve()

    try {
      const [updated, replaced] = await Promise.all([updating, replacing])
      expect([updated.status, replaced.status]).toEqual([200, 200])
      expect(newUpdate).not.toHaveBeenCalled()
      newProvider.records = oldProvider.records.map(record => ({ ...record }))
      expect((await barrierAdmin.patch(recordPath).set('Idempotency-Key', dnsKey('credential-update')).send({ type: 'TXT', host: '@', value: 'after', ttl: 600 })).status).toBe(200)
      expect(newUpdate).toHaveBeenCalledWith({ remoteId: 'zone-dns-credentials', name: 'dns-credentials.example' }, expect.any(String), expect.objectContaining({ value: 'after' }))
    } finally {
      blockUpdate = false
      await barrierAdmin.patch('/api/domain-sources/aliyun/source-aliyun-a').send({ accessKeyId: 'LTAI-e2e-account', accessKeySecret: 'e2e-secret' })
      await pool.query("DELETE FROM dns_records WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-dns-credentials')")
      await pool.query("DELETE FROM dns_operations WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-dns-credentials')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-dns-credentials'")
    }
  }, 30_000)

  it('reconciles uncertain DNS creates, updates, deletes, drift, and competing workers', async () => {
    const provider = new MemoryDnsProvider()
    const resolver: DnsProviderResolver = {
      withDomainProvider: async (_domainId, work) => work(provider),
      withSourceProvider: async (_sourceId, work) => work(provider),
    }
    const domainId = 'domain-dns-reconcile'
    const claimDomainId = 'domain-dns-reconcile-claim'
    const operationIds: string[] = []
    let operationSequence = 0
    const insertOperation = async (input: {
      domainId?: string
      action: 'create' | 'update' | 'delete'
      recordId: string
      payload?: RecordPayload
      previous?: RecordPayload
      targetRemoteId?: string
      remoteRecordId?: string
      baselineRemoteIds?: string[]
      localUpdatedAt?: Date | string
    }) => {
      operationSequence += 1
      const publicId = `dns-reconcile-${operationSequence}`
      operationIds.push(publicId)
      await pool.query(`INSERT INTO dns_operations
        (public_id, actor_scope, idempotency_key, request_hash, domain_id, operation_scope, response_mode,
         source_id, zone_remote_id, zone_name, action, record_public_id, payload, status, remote_record_id,
         target_remote_record_id, previous_payload, baseline_remote_ids, local_record_updated_at)
        SELECT ?, 'admin:1', ?, REPEAT('a', 64), d.id, 'admin', 'admin_compact', d.source_id, d.remote_id, d.name,
               ?, ?, ?, 'reconcile_required', ?, ?, ?, ?, ?
          FROM domains d WHERE d.public_id=?`, [
        publicId,
        `reconcile-key-${operationSequence}`,
        input.action,
        input.recordId,
        input.payload ? JSON.stringify(input.payload) : null,
        input.remoteRecordId ?? null,
        input.targetRemoteId ?? null,
        input.previous ? JSON.stringify(input.previous) : null,
        JSON.stringify(input.baselineRemoteIds ?? []),
        input.localUpdatedAt ?? null,
        input.domainId ?? domainId,
      ])
      return publicId
    }
    const localUpdatedAt = async (recordId: string) => {
      const [rows] = await pool.query<(mysql.RowDataPacket & { updated_at: string })[]>("SELECT DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at FROM dns_records WHERE public_id=? LIMIT 1", [recordId])
      return rows[0].updated_at
    }

    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES (?,(SELECT id FROM domain_sources WHERE public_id='source-test'),'zone-reconcile','reconcile.example','available'), (?,(SELECT id FROM domain_sources WHERE public_id='source-test'),'zone-reconcile-claim','reconcile-claim.example','available')", [domainId, claimDomainId])
    try {
      const createdPayload = { type: 'TXT', host: '@', value: 'created-remotely', ttl: 600 }
      provider.records = [{ remoteId: 'rr-reconcile-create', ...createdPayload }]
      const createId = await insertOperation({ action: 'create', recordId: 'record-reconcile-create', payload: createdPayload })
      expect(await reconcileDnsOperation(pool, resolver, createId)).toMatchObject({ status: 'succeeded' })
      const [created] = await pool.query<(mysql.RowDataPacket & { remote_id: string; value: string })[]>("SELECT remote_id, value FROM dns_records WHERE public_id='record-reconcile-create'")
      expect(created).toEqual([{ remote_id: 'rr-reconcile-create', value: 'created-remotely' }])

      const updatePrevious = createdPayload
      const updateDesired = { ...updatePrevious, value: 'updated-remotely' }
      provider.records = [{ remoteId: 'rr-reconcile-create', ...updateDesired }]
      const updateId = await insertOperation({ action: 'update', recordId: 'record-reconcile-create', payload: updateDesired, previous: updatePrevious, targetRemoteId: 'rr-reconcile-create', localUpdatedAt: await localUpdatedAt('record-reconcile-create') })
      const updateSummary = await reconcileDnsOperation(pool, resolver, updateId)
      expect(updateSummary?.status, JSON.stringify(updateSummary)).toBe('succeeded')
      const [updated] = await pool.query<(mysql.RowDataPacket & { value: string })[]>("SELECT value FROM dns_records WHERE public_id='record-reconcile-create'")
      expect(updated).toEqual([{ value: 'updated-remotely' }])

      provider.records = []
      const deleteId = await insertOperation({ action: 'delete', recordId: 'record-reconcile-create', previous: updateDesired, targetRemoteId: 'rr-reconcile-create', localUpdatedAt: await localUpdatedAt('record-reconcile-create') })
      expect(await reconcileDnsOperation(pool, resolver, deleteId)).toMatchObject({ status: 'succeeded' })
      const [deleted] = await pool.query<mysql.RowDataPacket[]>("SELECT id FROM dns_records WHERE public_id='record-reconcile-create'")
      expect(deleted).toHaveLength(0)

      const missingPayload = { type: 'TXT', host: 'missing', value: 'not-applied', ttl: 600 }
      const missingId = await insertOperation({ action: 'create', recordId: 'record-reconcile-missing', payload: missingPayload })
      expect(await reconcileDnsOperation(pool, resolver, missingId)).toMatchObject({ status: 'reconcile_required', lastError: expect.stringContaining('second consistent check') })
      expect(await reconcileDnsOperation(pool, resolver, missingId)).toMatchObject({ status: 'failed', lastError: expect.stringContaining('confirmed not applied') })

      const driftPrevious = { type: 'TXT', host: 'drift', value: 'local-before', ttl: 600 }
      await pool.query("INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, enabled, source) VALUES ('record-reconcile-drift',(SELECT id FROM domains WHERE public_id=?),'rr-reconcile-drift','TXT','drift','local-before',600,TRUE,'platform')", [domainId])
      provider.records = [{ remoteId: 'rr-reconcile-drift', type: 'TXT', host: 'drift', value: 'unexpected-remote-value', ttl: 600 }]
      const driftId = await insertOperation({ action: 'update', recordId: 'record-reconcile-drift', payload: { ...driftPrevious, value: 'desired' }, previous: driftPrevious, targetRemoteId: 'rr-reconcile-drift', localUpdatedAt: await localUpdatedAt('record-reconcile-drift') })
      expect(await reconcileDnsOperation(pool, resolver, driftId)).toMatchObject({ status: 'manual_review', lastError: expect.stringContaining('drifted') })

      provider.records = []
      const claimId = await insertOperation({ domainId: claimDomainId, action: 'create', recordId: 'record-reconcile-claim', payload: { type: 'TXT', host: '@', value: 'claim', ttl: 600 } })
      const entered = deferred(); const release = deferred()
      provider.listRecords = async () => { entered.resolve(); await release.promise; return [] }
      const firstWorker = reconcileDnsOperation(pool, resolver, claimId)
      await entered.promise
      const secondWorker = await reconcileDnsOperation(pool, resolver, claimId)
      expect(secondWorker).toMatchObject({ status: 'reconciling', reconcileAttempts: 1 })
      release.resolve()
      expect(await firstWorker).toMatchObject({ status: 'reconcile_required', reconcileAttempts: 1 })
      const [claims] = await pool.query<(mysql.RowDataPacket & { reconcile_attempts: number })[]>('SELECT reconcile_attempts FROM dns_operations WHERE public_id=?', [claimId])
      expect(claims).toEqual([{ reconcile_attempts: 1 }])
    } finally {
      await pool.query('DELETE FROM dns_operations WHERE public_id IN (?)', [operationIds])
      await pool.query('DELETE FROM dns_records WHERE domain_id IN (SELECT id FROM domains WHERE public_id IN (?,?))', [domainId, claimDomainId])
      await pool.query('DELETE FROM domains WHERE public_id IN (?,?)', [domainId, claimDomainId])
    }
  }, 30_000)

  it('protects delegated namespace hosts while keeping root-level access active', async () => {
    const [grants] = await pool.query<(mysql.RowDataPacket & { public_id: string; domain_id: number; customer_id: number })[]>("SELECT public_id, domain_id, customer_id FROM root_domain_grants WHERE status='active' LIMIT 1")
    const grant = grants[0]
    const [records] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>('SELECT public_id FROM dns_records WHERE domain_id=? AND namespace_id IS NULL LIMIT 1', [grant.domain_id])
    await pool.query("INSERT INTO domain_namespaces (public_id, domain_id, customer_id, normalized_prefix, fqdn, status) VALUES ('namespace-legacy-conflict', ?, ?, 'legacy', 'legacy.exclusive.test', 'active')", [grant.domain_id, grant.customer_id])

    const list = await first.get(`/api/portal/root-grants/${grant.public_id}/records`)
    const createProtected = await first.post(`/api/portal/root-grants/${grant.public_id}/records`).set('Idempotency-Key', dnsKey('protected-create')).send({ type: 'TXT', host: 'legacy', value: 'blocked', ttl: 600 })
    const updateProtected = await first.patch(`/api/portal/root-grants/${grant.public_id}/records/${records[0].public_id}`).set('Idempotency-Key', dnsKey('protected-update')).send({ type: 'TXT', host: 'www.legacy', value: 'blocked', ttl: 600 })

    expect(list.status).toBe(200)
    expect([createProtected, updateProtected].map(response => response.status)).toEqual([409, 409])
    expect([createProtected, updateProtected].map(response => response.body.error.code)).toEqual(['NAMESPACE_PROTECTED', 'NAMESPACE_PROTECTED'])
    await pool.query("DELETE FROM domain_namespaces WHERE public_id='namespace-legacy-conflict'")
  })

  it('serializes concurrent updates of the same DNS record', async () => {
    const [grants] = await pool.query<(mysql.RowDataPacket & { public_id: string; domain_id: number })[]>("SELECT public_id, domain_id FROM root_domain_grants WHERE status='active' LIMIT 1")
    const [records] = await pool.query<(mysql.RowDataPacket & { public_id: string; remote_id: string })[]>('SELECT public_id, remote_id FROM dns_records WHERE domain_id=? AND namespace_id IS NULL LIMIT 1', [grants[0].domain_id])
    const path = `/api/portal/root-grants/${grants[0].public_id}/records/${records[0].public_id}`

    const [firstUpdate, secondUpdate] = await Promise.all([
      first.patch(path).set('Idempotency-Key', dnsKey('concurrent-update')).send({ type: 'TXT', host: '@', value: 'concurrent-a', ttl: 600 }),
      first.patch(path).set('Idempotency-Key', dnsKey('concurrent-update')).send({ type: 'TXT', host: '@', value: 'concurrent-b', ttl: 600 }),
    ])

    expect([firstUpdate.status, secondUpdate.status]).toEqual([200, 200])
    const [stored] = await pool.query<(mysql.RowDataPacket & { value: string })[]>('SELECT value FROM dns_records WHERE public_id=?', [records[0].public_id])
    expect(dns.records.find(record => record.remoteId === records[0].remote_id)?.value).toBe(stored[0].value)
  })

  it('atomically enforces namespace record quotas and synchronizes the domain count', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { id: number })[]>("SELECT c.id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, record_count) VALUES ('domain-quota-namespace',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-quota-namespace','quota-namespace.test','assigned',99)")
    const fixture = await createActiveFixtureSubscription({ tag: 'quota-namespace', domainId: 'domain-quota-namespace', customerId: customers[0].id, serviceName: 'tenant.quota-namespace.test', kind: 'subdomain' })
    const [namespace] = await pool.query<mysql.ResultSetHeader>("INSERT INTO domain_namespaces (public_id, domain_id, customer_id, normalized_prefix, fqdn, status, order_id, subscription_id) VALUES ('namespace-quota',(SELECT id FROM domains WHERE public_id='domain-quota-namespace'),?,'tenant','tenant.quota-namespace.test','active',?,?)", [customers[0].id, fixture.orderId, fixture.subscriptionId])
    await pool.query('UPDATE orders SET namespace_id=? WHERE id=?', [namespace.insertId, fixture.orderId])
    await pool.query("UPDATE plans SET record_limit=1 WHERE kind='subdomain'")

    try {
      const path = '/api/portal/domains/namespaces/namespace-quota/records'
      const [a, b] = await Promise.all([
        first.post(path).set('Idempotency-Key', dnsKey('namespace-quota')).send({ type: 'TXT', host: 'one', value: 'one', ttl: 600 }),
        first.post(path).set('Idempotency-Key', dnsKey('namespace-quota')).send({ type: 'TXT', host: 'two', value: 'two', ttl: 600 }),
      ])
      expect([a.status, b.status].sort()).toEqual([201, 409])
      expect((a.status === 409 ? a : b).body.error.code).toBe('RECORD_LIMIT_REACHED')
      const winner = a.status === 201 ? a : b
      const [created] = await pool.query<(mysql.RowDataPacket & { record_count: number; actual_count: number })[]>("SELECT d.record_count, (SELECT COUNT(*) FROM dns_records r WHERE r.domain_id=d.id) AS actual_count FROM domains d WHERE d.public_id='domain-quota-namespace'")
      expect(created[0]).toEqual({ record_count: 1, actual_count: 1 })

      expect((await first.delete(`${path}/${winner.body.record.id}`).set('Idempotency-Key', dnsKey('namespace-delete'))).status).toBe(204)
      const [removed] = await pool.query<(mysql.RowDataPacket & { record_count: number; actual_count: number })[]>("SELECT d.record_count, (SELECT COUNT(*) FROM dns_records r WHERE r.domain_id=d.id) AS actual_count FROM domains d WHERE d.public_id='domain-quota-namespace'")
      expect(removed[0]).toEqual({ record_count: 0, actual_count: 0 })
    } finally {
      await pool.query("UPDATE plans SET record_limit=10 WHERE kind='subdomain'")
      await pool.query("DELETE FROM dns_records WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-quota-namespace')")
      await pool.query("DELETE FROM dns_operations WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-quota-namespace')")
      await pool.query("DELETE FROM domain_namespaces WHERE public_id='namespace-quota'")
      await pool.query("DELETE FROM subscriptions WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-quota-namespace')")
      await pool.query("DELETE FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-quota-namespace')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-quota-namespace'")
    }
  })

  it('atomically enforces root grant record quotas and synchronizes the domain count', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { id: number })[]>("SELECT c.id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, record_count) VALUES ('domain-quota-root',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-quota-root','quota-root.test','assigned',99)")
    const fixture = await createActiveFixtureSubscription({ tag: 'quota-root', domainId: 'domain-quota-root', customerId: customers[0].id, serviceName: 'quota-root.test', kind: 'root' })
    await pool.query("INSERT INTO root_domain_grants (public_id, domain_id, customer_id, order_id, plan_id, status, use_case, contact) VALUES ('grant-quota',(SELECT id FROM domains WHERE public_id='domain-quota-root'),?,?,?,'active','额度测试','first@example.com')", [customers[0].id, fixture.orderId, fixture.planId])
    await pool.query("UPDATE plans SET record_limit=1 WHERE kind='root'")

    try {
      const path = '/api/portal/root-grants/grant-quota/records'
      const [a, b] = await Promise.all([
        first.post(path).set('Idempotency-Key', dnsKey('grant-quota')).send({ type: 'TXT', host: 'one', value: 'one', ttl: 600 }),
        first.post(path).set('Idempotency-Key', dnsKey('grant-quota')).send({ type: 'TXT', host: 'two', value: 'two', ttl: 600 }),
      ])
      expect([a.status, b.status].sort()).toEqual([201, 409])
      expect((a.status === 409 ? a : b).body.error.code).toBe('RECORD_LIMIT_REACHED')
      const winner = a.status === 201 ? a : b
      expect((await first.delete(`${path}/${winner.body.record.id}`).set('Idempotency-Key', dnsKey('grant-delete'))).status).toBe(204)
      const [rows] = await pool.query<(mysql.RowDataPacket & { record_count: number; actual_count: number })[]>("SELECT d.record_count, (SELECT COUNT(*) FROM dns_records r WHERE r.domain_id=d.id) AS actual_count FROM domains d WHERE d.public_id='domain-quota-root'")
      expect(rows[0]).toEqual({ record_count: 0, actual_count: 0 })
    } finally {
      await pool.query("UPDATE plans SET record_limit=100 WHERE kind='root'")
      await pool.query("DELETE FROM dns_records WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-quota-root')")
      await pool.query("DELETE FROM dns_operations WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-quota-root')")
      await pool.query("DELETE FROM root_domain_grants WHERE public_id='grant-quota'")
      await pool.query("UPDATE domains SET subscription_id=NULL, customer_id=NULL WHERE public_id='domain-quota-root'")
      await pool.query("DELETE FROM subscriptions WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-quota-root')")
      await pool.query("DELETE FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-quota-root')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-quota-root'")
    }
  })

  it('returns compact order mutations and paginated portal collections', async () => {
    const [customers] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>("SELECT c.public_id FROM customers c JOIN users u ON u.customer_id=c.id WHERE u.email='first@example.com' LIMIT 1")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-compact-order',(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-compact-order','compact-order.test','available')")

    try {
      const created = await admin.post('/api/orders?compact=1').send({ customerId: customers[0].public_id, domainId: 'domain-compact-order', plan: 'subdomain', prefix: 'compact', cycle: 'monthly' })
      expect(created.status).toBe(201)
      expect(created.body).toMatchObject({ order: { serviceName: 'compact.compact-order.test', status: 'review' }, dashboard: expect.any(Object) })
      expect(created.body.orders).toBeUndefined()
      const cancelled = await admin.post(`/api/orders/${created.body.order.id}/cancel?compact=1`).send()
      expect(cancelled.status).toBe(200)
      expect(cancelled.body).toMatchObject({ order: { id: created.body.order.id, status: 'cancelled' }, dashboard: expect.any(Object) })

      const orders = await first.get('/api/portal/domains/orders/mine?page=1&pageSize=10')
      const grants = await first.get('/api/portal/root-grants?page=1&pageSize=10')
      const domains = await first.get('/api/portal/domains')
      const namespaces = await first.get('/api/portal/domains/namespaces/mine')
      const resources = await first.get('/api/portal/domains/resources/mine')
      const adminRecords = await admin.get('/api/domains/domain-3/records')
      const adminGrants = await admin.get('/api/root-grants')
      expect(orders.body).toMatchObject({ items: expect.any(Array), page: 1, pageSize: 10, total: expect.any(Number), totalPages: expect.any(Number) })
      expect(grants.body).toMatchObject({ items: expect.any(Array), page: 1, pageSize: 10, total: expect.any(Number), totalPages: expect.any(Number) })
      for (const response of [domains, namespaces, resources, adminRecords, adminGrants]) {
        expect(response.body).toMatchObject({ items: expect.any(Array), page: 1, pageSize: 25, total: expect.any(Number), totalPages: expect.any(Number) })
      }
    } finally {
      await pool.query("DELETE FROM orders WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-compact-order')")
      await pool.query("DELETE FROM domain_namespaces WHERE domain_id=(SELECT id FROM domains WHERE public_id='domain-compact-order')")
      await pool.query("DELETE FROM domains WHERE public_id='domain-compact-order'")
    }
  })

  it('allows only one winner between a namespace reservation and root grant request', async () => {
    const [namespace, grant] = await Promise.all([
      first.post('/api/portal/domains/orders').send({ domainId: 'domain-3', prefix: 'race', cycle: 'monthly', paymentMethod: 'offline' }),
      second.post('/api/portal/root-grants').send({ domainId: 'domain-3', useCase: '并发隔离测试', contact: 'second@example.com' }),
    ])

    expect([namespace.status, grant.status].sort()).toEqual([201, 409])
    expect(namespace.status === 409 ? namespace.body.error.code : grant.body.error.code).toMatch(/^(ROOT_DOMAIN_OCCUPIED|ROOT_DOMAIN_HAS_NAMESPACES)$/)
  })

  it('safely replays the post-008 DDL migrations after an interrupted marker write', async () => {
    const directory = fileURLToPath(new URL('./migrations', import.meta.url))
    const files = (await readdir(directory)).filter(file => /^0(?:09|1[0-5])_.*\.sql$/.test(file)).sort()
    const connection = await pool.getConnection()
    try {
      for (const file of files) await runMigrationStatements(connection, file, await readFile(join(directory, file), 'utf8'))
    } finally { connection.release() }
  })

})

describe.sequential('007 Aliyun credential migration', () => {
  const migrationDatabase = `${sourceDatabase}_migration_test`
  const migrationUrl = new URL(sourceUrl); migrationUrl.pathname = `/${migrationDatabase}`
  let migrationPool: Pool

  beforeAll(async () => {
    const root = await mysql.createConnection({ uri: serverUrl.toString() })
    await root.query(`DROP DATABASE IF EXISTS \`${migrationDatabase}\``)
    await root.query(`CREATE DATABASE \`${migrationDatabase}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
    await root.end()
    migrationPool = createDbPool(migrationUrl.toString())
    const files = (await readdir(fileURLToPath(new URL('./migrations', import.meta.url)))).filter(file => /^00[1-6]_.*\.sql$/.test(file))
    await migrate(migrationPool, files)
    await migrationPool.query("INSERT INTO domain_sources (public_id, provider, name, config_summary, status) VALUES ('legacy-environment', 'aliyun', '旧环境账号', JSON_OBJECT('credentials', 'environment'), 'connected'), ('legacy-manual', 'manual', '旧手动清单', JSON_OBJECT('managed', 'platform'), 'connected')")
    await migrationPool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, error_source) VALUES ('environment-available', (SELECT id FROM domain_sources WHERE public_id='legacy-environment'), 'environment-available', 'environment-available.test', 'available', NULL), ('environment-assigned', (SELECT id FROM domain_sources WHERE public_id='legacy-environment'), 'environment-assigned', 'environment-assigned.test', 'assigned', NULL), ('environment-dns-error', (SELECT id FROM domain_sources WHERE public_id='legacy-environment'), 'environment-dns-error', 'environment-dns-error.test', 'error', 'dns'), ('manual-available', (SELECT id FROM domain_sources WHERE public_id='legacy-manual'), 'manual-available', 'manual-available.test', 'available', NULL), ('manual-assigned', (SELECT id FROM domain_sources WHERE public_id='legacy-manual'), 'manual-assigned', 'manual-assigned.test', 'assigned', NULL), ('manual-dns-error', (SELECT id FROM domain_sources WHERE public_id='legacy-manual'), 'manual-dns-error', 'manual-dns-error.test', 'error', 'dns')")
  }, 30_000)

  afterAll(async () => {
    if (migrationPool) await migrationPool.end()
    const root = await mysql.createConnection({ uri: serverUrl.toString() })
    await root.query(`DROP DATABASE IF EXISTS \`${migrationDatabase}\``)
    await root.end()
  })

  it('reclassifies legacy sources while preserving assigned and DNS-error inventory', async () => {
    await migrate(migrationPool, ['007_aliyun_source_credentials.sql'])

    const [sources] = await migrationPool.query<(mysql.RowDataPacket & { public_id: string; provider: string; status: string; last_error: string | null })[]>('SELECT public_id, provider, status, last_error FROM domain_sources WHERE public_id IN (?, ?) ORDER BY public_id', ['legacy-environment', 'legacy-manual'])
    expect(sources).toEqual([
      expect.objectContaining({ public_id: 'legacy-environment', provider: 'manual', status: 'disabled', last_error: '请在管理端添加阿里云账号并重新选择域名' }),
      expect.objectContaining({ public_id: 'legacy-manual', provider: 'manual', status: 'connected', last_error: null }),
    ])

    const [domains] = await migrationPool.query<(mysql.RowDataPacket & { public_id: string; source_id: number; status: string; error_source: string | null })[]>('SELECT public_id, source_id, status, error_source FROM domains WHERE public_id LIKE ? ORDER BY public_id', ['%-available'])
    expect(domains).toEqual([
      expect.objectContaining({ public_id: 'environment-available', status: 'error', error_source: 'sync' }),
      expect.objectContaining({ public_id: 'manual-available', status: 'error', error_source: 'sync' }),
    ])

    const [preserved] = await migrationPool.query<(mysql.RowDataPacket & { public_id: string; status: string; error_source: string | null })[]>('SELECT public_id, status, error_source FROM domains WHERE public_id IN (?, ?, ?, ?) ORDER BY public_id', ['environment-assigned', 'environment-dns-error', 'manual-assigned', 'manual-dns-error'])
    expect(preserved).toEqual([
      { public_id: 'environment-assigned', status: 'assigned', error_source: null },
      { public_id: 'environment-dns-error', status: 'error', error_source: 'dns' },
      { public_id: 'manual-assigned', status: 'assigned', error_source: null },
      { public_id: 'manual-dns-error', status: 'error', error_source: 'dns' },
    ])
    const [saleable] = await migrationPool.query<mysql.RowDataPacket[]>('SELECT public_id FROM domains WHERE public_id IN (?, ?) AND status = ?', ['environment-available', 'manual-available', 'available'])
    expect(saleable).toEqual([])
    const [relationships] = await migrationPool.query<(mysql.RowDataPacket & { public_id: string; source: string })[]>('SELECT d.public_id, s.public_id AS source FROM domains d JOIN domain_sources s ON s.id=d.source_id WHERE d.public_id IN (?, ?) ORDER BY d.public_id', ['environment-available', 'manual-available'])
    expect(relationships).toEqual([{ public_id: 'environment-available', source: 'legacy-environment' }, { public_id: 'manual-available', source: 'legacy-manual' }])
  })
})

describe.sequential('007 Aliyun credential migration duplicate preflight', () => {
  const duplicateDatabase = `${sourceDatabase}_migration_duplicate_test`
  const duplicateUrl = new URL(sourceUrl); duplicateUrl.pathname = `/${duplicateDatabase}`
  let duplicatePool: Pool

  beforeAll(async () => {
    const root = await mysql.createConnection({ uri: serverUrl.toString() })
    await root.query(`DROP DATABASE IF EXISTS \`${duplicateDatabase}\``)
    await root.query(`CREATE DATABASE \`${duplicateDatabase}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
    await root.end()
    duplicatePool = createDbPool(duplicateUrl.toString())
    const files = (await readdir(fileURLToPath(new URL('./migrations', import.meta.url)))).filter(file => /^00[1-6]_.*\.sql$/.test(file))
    await migrate(duplicatePool, files)
    await duplicatePool.query("INSERT INTO domain_sources (public_id, provider, name, config_summary, status) VALUES ('duplicate-environment', 'aliyun', '重复来源', JSON_OBJECT('credentials', 'environment'), 'connected'), ('duplicate-manual', 'manual', '重复来源', JSON_OBJECT('managed', 'platform'), 'connected')")
    await duplicatePool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, error_source) VALUES ('duplicate-environment-domain', (SELECT id FROM domain_sources WHERE public_id='duplicate-environment'), 'duplicate-environment-domain', 'environment-duplicate.test', 'available', NULL), ('duplicate-manual-domain', (SELECT id FROM domain_sources WHERE public_id='duplicate-manual'), 'duplicate-manual-domain', 'manual-duplicate.test', 'assigned', NULL)")
  }, 30_000)

  afterAll(async () => {
    if (duplicatePool) await duplicatePool.end()
    const root = await mysql.createConnection({ uri: serverUrl.toString() })
    await root.query(`DROP DATABASE IF EXISTS \`${duplicateDatabase}\``)
    await root.end()
  })

  it('stops before reclassifying effective duplicate source labels', async () => {
    let migrationError: unknown
    try {
      await migrate(duplicatePool, ['007_aliyun_source_credentials.sql'])
    } catch (error) {
      migrationError = error
    }

    expect(migrationError).toMatchObject({ code: 'ER_DUP_ENTRY' })
    expect(String(migrationError)).toContain('duplicate (provider, name) source labels block migration 007')
    const [sources] = await duplicatePool.query<(mysql.RowDataPacket & { public_id: string; provider: string; status: string })[]>('SELECT public_id, provider, status FROM domain_sources ORDER BY public_id')
    expect(sources).toEqual([
      { public_id: 'duplicate-environment', provider: 'aliyun', status: 'connected' },
      { public_id: 'duplicate-manual', provider: 'manual', status: 'connected' },
    ])
    const [domains] = await duplicatePool.query<(mysql.RowDataPacket & { public_id: string; source: string; status: string; error_source: string | null })[]>('SELECT d.public_id, s.public_id AS source, d.status, d.error_source FROM domains d JOIN domain_sources s ON s.id=d.source_id ORDER BY d.public_id')
    expect(domains).toEqual([
      { public_id: 'duplicate-environment-domain', source: 'duplicate-environment', status: 'available', error_source: null },
      { public_id: 'duplicate-manual-domain', source: 'duplicate-manual', status: 'assigned', error_source: null },
    ])
  })
})

describe.sequential('008 domain pool removal migration retry', () => {
  const retryDatabase = `${sourceDatabase}_migration_008_retry_test`
  const retryUrl = new URL(sourceUrl); retryUrl.pathname = `/${retryDatabase}`
  let retryPool: Pool

  beforeAll(async () => {
    const root = await mysql.createConnection({ uri: serverUrl.toString() })
    await root.query(`DROP DATABASE IF EXISTS \`${retryDatabase}\``)
    await root.query(`CREATE DATABASE \`${retryDatabase}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
    await root.end()
    retryPool = createDbPool(retryUrl.toString())
    const files = (await readdir(fileURLToPath(new URL('./migrations', import.meta.url)))).filter(file => /^00[1-7]_.*\.sql$/.test(file))
    await migrate(retryPool, files)
  }, 30_000)

  afterAll(async () => {
    if (retryPool) await retryPool.end()
    const root = await mysql.createConnection({ uri: serverUrl.toString() })
    await root.query(`DROP DATABASE IF EXISTS \`${retryDatabase}\``)
    await root.end()
  })

  it('replays completed DDL when its migration record is absent', async () => {
    await migrate(retryPool, ['008_domain_pool_removal.sql'])
    await expect(migrate(retryPool, ['008_domain_pool_removal.sql'])).resolves.toBeUndefined()

    const [columns] = await retryPool.query<(mysql.RowDataPacket & { COLUMN_TYPE: string; IS_NULLABLE: string; COLUMN_DEFAULT: string | null })[]>("SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='domains' AND COLUMN_NAME='removed_at'")
    const [index] = await retryPool.query<(mysql.RowDataPacket & { SEQ_IN_INDEX: number; COLUMN_NAME: string; NON_UNIQUE: number; SUB_PART: number | null })[]>("SELECT SEQ_IN_INDEX, COLUMN_NAME, NON_UNIQUE, SUB_PART FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='domains' AND INDEX_NAME='idx_domains_pool' ORDER BY SEQ_IN_INDEX")
    expect(columns).toEqual([{ COLUMN_TYPE: 'datetime(6)', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null }])
    expect(index).toEqual([
      { SEQ_IN_INDEX: 1, COLUMN_NAME: 'removed_at', NON_UNIQUE: 1, SUB_PART: null },
      { SEQ_IN_INDEX: 2, COLUMN_NAME: 'status', NON_UNIQUE: 1, SUB_PART: null },
    ])
  })
})
