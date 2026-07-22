import { generateKeyPairSync } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import mysql, { type Pool } from 'mysql2/promise'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from './app.js'
import { hashPassword } from './auth.js'
import { loadConfig, type ServerConfig } from './config.js'
import { createDbPool } from './db.js'
import { runMaintenanceJobs } from './jobs.js'
import { signAlipayFields } from './payment/alipay.js'
import type { DnsProvider, RecordPayload, RemoteRecord, RemoteZone } from './provider.js'

class MemoryDnsProvider implements DnsProvider {
  records: RemoteRecord[] = []
  async listZones() { return [{ remoteId: 'zone-1', name: 'example.com' }] }
  async listRecords() { return this.records }
  async createRecord(_zone: RemoteZone, record: RecordPayload) { const created = { remoteId: `rr-${this.records.length + 1}`, ...record }; this.records.push(created); return created }
  async updateRecord(_zone: RemoteZone, remoteId: string, record: RecordPayload) { const updated = { remoteId, ...record }; this.records = this.records.map(item => item.remoteId === remoteId ? updated : item); if (record.value === 'concurrent-a') await new Promise(resolve => setTimeout(resolve, 50)); return updated }
  async deleteRecord(_zone: RemoteZone, remoteId: string) { this.records = this.records.filter(item => item.remoteId !== remoteId) }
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
  for (const file of selectedFiles ? files.filter(file => selectedFiles.includes(file)) : files) { const sql = await readFile(join(directory, file), 'utf8'); for (const statement of sql.split(';').map(value => value.trim()).filter(Boolean)) await db.query(statement) }
}

describe.sequential('MySQL-backed portal workflow', () => {
  const codes = new Map<string, string>(); const dns = new MemoryDnsProvider(); const keys = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  let app: ReturnType<typeof createApp>
  let admin: ReturnType<typeof request.agent>; let first: ReturnType<typeof request.agent>; let second: ReturnType<typeof request.agent>
  const config: ServerConfig = { ...baseConfig, mysqlUrl: testUrl.toString(), sessionSecret: 'e2e-session-secret-with-more-than-32-characters', adminEmail: 'admin@example.com', adminPassword: 'correct admin password', credentialEncryptionKeys: {}, credentialEncryptionActiveKeyId: '', isProduction: false, publicBaseUrl: 'https://dns.example.com', alipayAppId: '2026000000000000', alipayPrivateKey: keys.privateKey, alipayPublicKey: keys.publicKey, alipayGateway: 'https://openapi.alipay.test/gateway.do' }

  beforeAll(async () => {
    const root = await mysql.createConnection({ uri: serverUrl.toString() }); await root.query(`DROP DATABASE IF EXISTS \`${testDatabase}\``); await root.query(`CREATE DATABASE \`${testDatabase}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`); await root.end()
    pool = createDbPool(testUrl.toString()); await migrate(pool)
    const adminHash = await hashPassword(config.adminPassword)
    await pool.query("INSERT INTO admins (email, password_hash, status) VALUES (?, ?, 'active')", [config.adminEmail, adminHash])
    await pool.query("INSERT INTO plans (public_id, kind, name, description, monthly_price, yearly_price, record_limit) VALUES ('plan-subdomain','subdomain','二级域名解析','测试',6,60,10), ('plan-root','root','主域名解析','测试',29,299,100)")
    await pool.query("INSERT INTO domain_sources (public_id, provider, name, status) VALUES ('source-test','manual','测试域名源','connected')")
    await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES ('domain-1',(SELECT id FROM domain_sources WHERE public_id='source-test'),'zone-1','example.com','available'), ('domain-2',(SELECT id FROM domain_sources WHERE public_id='source-test'),'zone-2','exclusive.test','available'), ('domain-3',(SELECT id FROM domain_sources WHERE public_id='source-test'),'zone-3','race.test','available')")
    app = createApp({ db: pool, config, dnsProvider: dns, sendVerificationCode: async (email, purpose, code) => { codes.set(`${email}:${purpose}`, code) } })
    admin = request.agent(app); first = request.agent(app); second = request.agent(app)
  }, 30_000)

  afterAll(async () => { if (pool) await pool.end(); const root = await mysql.createConnection({ uri: serverUrl.toString() }); await root.query(`DROP DATABASE IF EXISTS \`${testDatabase}\``); await root.end() })

  it('completes customer purchase, payment, DNS, grant and expiry workflows', async () => {
    for (const [agent, email] of [[first, 'first@example.com'], [second, 'second@example.com']] as const) {
      expect((await agent.post('/api/portal/auth/register').send({ email, password: 'correct horse battery staple' })).status).toBe(201)
      expect((await agent.post('/api/portal/auth/verify-email').send({ email, code: codes.get(`${email}:verify_email`) })).status).toBe(200)
      expect((await agent.post('/api/portal/auth/login').send({ email, password: 'correct horse battery staple' })).status).toBe(200)
    }
    expect((await admin.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })).status).toBe(200)
    expect((await first.get('/api/me')).status).toBe(401)
    expect((await admin.get('/api/portal/me')).status).toBe(401)

    expect((await first.get('/api/portal/domains/domain-1/availability?prefix=Shop')).body.available).toBe(true)
    const created = await first.post('/api/portal/domains/orders').send({ domainId: 'domain-1', prefix: 'Shop', cycle: 'monthly', paymentMethod: 'offline' })
    expect(created.status).toBe(201); const orderId = created.body.order.id
    expect((await second.post('/api/portal/domains/orders').send({ domainId: 'domain-1', prefix: 'shop', cycle: 'monthly', paymentMethod: 'offline' })).status).toBe(409)
    expect((await first.post(`/api/portal/domains/orders/${orderId}/offline-proof`).send({ proof: 'bank transfer 8206' })).status).toBe(200)
    expect((await admin.post(`/api/orders/${orderId}/payment-confirm`).send()).status).toBe(200)

    const namespace = (await first.get('/api/portal/domains/namespaces/mine')).body[0]
    expect(namespace).toMatchObject({ fqdn: 'shop.example.com', status: 'active', autoRenew: true })
    expect((await first.patch(`/api/portal/domains/namespaces/${namespace.id}/renewal`).send({ enabled: false })).status).toBe(200)
    expect((await first.post(`/api/portal/domains/namespaces/${namespace.id}/records`).send({ type: 'A', host: 'www', value: '192.0.2.10', ttl: 600 })).status).toBe(201)
    expect(dns.records.at(-1)?.host).toBe('www.shop')
    expect((await first.post(`/api/portal/domains/namespaces/${namespace.id}/records`).send({ type: 'TXT', host: '*', value: 'wildcard', ttl: 600 })).status).toBe(201)
    expect(dns.records.at(-1)?.host).toBe('*.shop')
    expect((await first.post(`/api/portal/domains/namespaces/${namespace.id}/records`).send({ type: 'TXT', host: '_sip._tcp', value: 'service', ttl: 600 })).status).toBe(201)
    expect(dns.records.at(-1)?.host).toBe('_sip._tcp.shop')

    const conflictingGrant = await first.post('/api/portal/root-grants').send({ domainId: 'domain-1', useCase: '整域管理', contact: 'first@example.com' })
    expect(conflictingGrant.status).toBe(409)
    expect(conflictingGrant.body.error.code).toBe('ROOT_DOMAIN_HAS_NAMESPACES')

    const grantResponse = await first.post('/api/portal/root-grants').send({ domainId: 'domain-2', useCase: '企业官网', contact: 'first@example.com' })
    expect(grantResponse.status).toBe(201); const grantId = grantResponse.body.grant.id
    expect((await admin.patch(`/api/root-grants/${grantId}`).send({ action: 'approve' })).status).toBe(200)
    expect((await second.post('/api/portal/root-grants').send({ domainId: 'domain-2', useCase: '其他业务', contact: 'second@example.com', cycle: 'monthly', paymentMethod: 'offline' })).status).toBe(409)
    const rootOrder = (await first.get('/api/portal/domains/orders/mine')).body.find((item: { serviceName: string; status: string }) => item.serviceName === 'exclusive.test' && item.status === 'pending')
    expect(rootOrder).toBeTruthy()
    expect((await first.post(`/api/portal/domains/orders/${rootOrder.id}/offline-proof`).send({ proof: 'root domain transfer' })).status).toBe(200)
    expect((await admin.post(`/api/orders/${rootOrder.id}/payment-confirm`).send()).status).toBe(200)
    expect((await first.post(`/api/portal/root-grants/${grantId}/records`).send({ type: 'TXT', host: '@', value: 'verified', ttl: 600 })).status).toBe(201)
    const blockedAvailability = await second.get('/api/portal/domains/domain-2/availability?prefix=other')
    expect(blockedAvailability.status).toBe(409)
    expect(blockedAvailability.body.error.code).toBe('ROOT_DOMAIN_OCCUPIED')
    expect((await second.post('/api/portal/domains/orders').send({ domainId: 'domain-2', prefix: 'other', cycle: 'monthly', paymentMethod: 'offline' })).status).toBe(409)

    const alipayOrder = await first.post('/api/portal/domains/orders').send({ domainId: 'domain-1', prefix: 'pay', cycle: 'monthly', paymentMethod: 'alipay' })
    const fields = { app_id: config.alipayAppId!, out_trade_no: alipayOrder.body.order.number, trade_no: '2026072122000001', trade_status: 'TRADE_SUCCESS', total_amount: '6.00' }
    const callback = { ...fields, sign: signAlipayFields(fields, keys.privateKey), sign_type: 'RSA2' }
    expect((await request(app).post('/api/payments/alipay/callback').type('form').send(callback)).text).toBe('success')
    expect((await request(app).post('/api/payments/alipay/callback').type('form').send(callback)).text).toBe('success')
    const [payments] = await pool.query<mysql.RowDataPacket[]>('SELECT id FROM payment_transactions WHERE provider_trade_no=?', [fields.trade_no]); expect(payments).toHaveLength(1)

    const lateOrder = await first.post('/api/portal/domains/orders').send({ domainId: 'domain-1', prefix: 'latepay', cycle: 'monthly', paymentMethod: 'alipay' })
    await pool.query('UPDATE orders SET reservation_expires_at=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE public_id=?', [lateOrder.body.order.id])
    const lateFields = { app_id: config.alipayAppId!, out_trade_no: lateOrder.body.order.number, trade_no: '2026072122000002', trade_status: 'TRADE_SUCCESS', total_amount: '6.00' }
    const lateCallback = { ...lateFields, sign: signAlipayFields(lateFields, keys.privateKey), sign_type: 'RSA2' }
    expect((await request(app).post('/api/payments/alipay/callback').type('form').send(lateCallback)).text).toBe('failure')

    const expiring = await first.post('/api/portal/domains/orders').send({ domainId: 'domain-1', prefix: 'expire', cycle: 'monthly', paymentMethod: 'offline' })
    await pool.query('UPDATE orders SET reservation_expires_at=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE) WHERE public_id=?', [expiring.body.order.id])
    await pool.query('UPDATE domain_namespaces SET reserved_until=DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE) WHERE public_id=?', [expiring.body.order.namespaceId])
    await pool.query("UPDATE subscriptions SET expires_at=DATE_ADD(UTC_DATE(), INTERVAL 3 DAY) WHERE service_name='shop.example.com'")
    await first.patch(`/api/portal/domains/namespaces/${namespace.id}/renewal`).send({ enabled: true })
    expect((await runMaintenanceJobs(pool)).released).toBe(2)
    await runMaintenanceJobs(pool)
    expect((await second.get('/api/portal/domains/domain-1/availability?prefix=expire')).body.available).toBe(true)
    const [renewals] = await pool.query<mysql.RowDataPacket[]>("SELECT id FROM orders WHERE source='renewal' AND service_name='shop.example.com'")
    expect(renewals).toHaveLength(1)
    const [notifications] = await pool.query<(mysql.RowDataPacket & { template: string })[]>('SELECT template FROM notifications')
    expect([...new Set(notifications.map(item => item.template))]).toEqual(expect.arrayContaining(['order_created', 'offline_payment_confirmed', 'payment_success', 'grant_updated', 'expiry_reminder']))
  }, 30_000)

  it('blocks root-record access when legacy namespace data conflicts with an active grant', async () => {
    const [grants] = await pool.query<(mysql.RowDataPacket & { public_id: string; domain_id: number; customer_id: number })[]>("SELECT public_id, domain_id, customer_id FROM root_domain_grants WHERE status='active' LIMIT 1")
    const grant = grants[0]
    const [records] = await pool.query<(mysql.RowDataPacket & { public_id: string })[]>('SELECT public_id FROM dns_records WHERE domain_id=? AND namespace_id IS NULL LIMIT 1', [grant.domain_id])
    await pool.query("INSERT INTO domain_namespaces (public_id, domain_id, customer_id, normalized_prefix, fqdn, status) VALUES ('namespace-legacy-conflict', ?, ?, 'legacy', 'legacy.exclusive.test', 'active')", [grant.domain_id, grant.customer_id])

    const list = await first.get(`/api/portal/root-grants/${grant.public_id}/records`)
    const update = await first.patch(`/api/portal/root-grants/${grant.public_id}/records/${records[0].public_id}`).send({ type: 'TXT', host: '@', value: 'changed', ttl: 600 })
    const remove = await first.delete(`/api/portal/root-grants/${grant.public_id}/records/${records[0].public_id}`)

    expect([list, update, remove].map(response => response.status)).toEqual([409, 409, 409])
    expect([list, update, remove].map(response => response.body.error.code)).toEqual(['ROOT_DOMAIN_HAS_NAMESPACES', 'ROOT_DOMAIN_HAS_NAMESPACES', 'ROOT_DOMAIN_HAS_NAMESPACES'])
    await pool.query("DELETE FROM domain_namespaces WHERE public_id='namespace-legacy-conflict'")
  })

  it('serializes concurrent updates of the same DNS record', async () => {
    const [grants] = await pool.query<(mysql.RowDataPacket & { public_id: string; domain_id: number })[]>("SELECT public_id, domain_id FROM root_domain_grants WHERE status='active' LIMIT 1")
    const [records] = await pool.query<(mysql.RowDataPacket & { public_id: string; remote_id: string })[]>('SELECT public_id, remote_id FROM dns_records WHERE domain_id=? AND namespace_id IS NULL LIMIT 1', [grants[0].domain_id])
    const path = `/api/portal/root-grants/${grants[0].public_id}/records/${records[0].public_id}`

    const [firstUpdate, secondUpdate] = await Promise.all([
      first.patch(path).send({ type: 'TXT', host: '@', value: 'concurrent-a', ttl: 600 }),
      first.patch(path).send({ type: 'TXT', host: '@', value: 'concurrent-b', ttl: 600 }),
    ])

    expect([firstUpdate.status, secondUpdate.status]).toEqual([200, 200])
    const [stored] = await pool.query<(mysql.RowDataPacket & { value: string })[]>('SELECT value FROM dns_records WHERE public_id=?', [records[0].public_id])
    expect(dns.records.find(record => record.remoteId === records[0].remote_id)?.value).toBe(stored[0].value)
  })

  it('allows only one winner between a namespace reservation and root grant request', async () => {
    const [namespace, grant] = await Promise.all([
      first.post('/api/portal/domains/orders').send({ domainId: 'domain-3', prefix: 'race', cycle: 'monthly', paymentMethod: 'offline' }),
      second.post('/api/portal/root-grants').send({ domainId: 'domain-3', useCase: '并发隔离测试', contact: 'second@example.com' }),
    ])

    expect([namespace.status, grant.status].sort()).toEqual([201, 409])
    expect(namespace.status === 409 ? namespace.body.error.code : grant.body.error.code).toMatch(/^(ROOT_DOMAIN_OCCUPIED|ROOT_DOMAIN_HAS_NAMESPACES)$/)
  })

  it('clears recovered sync errors without hiding DNS inconsistency errors', async () => {
    expect((await admin.post('/api/domains/sync')).status).toBe(200)
    const findAliyunZone = async () => {
      const [rows] = await pool.query<(mysql.RowDataPacket & { id: number; status: string; error_source: string | null })[]>("SELECT d.id, d.status, d.error_source FROM domains d JOIN domain_sources s ON s.id=d.source_id WHERE s.public_id='source-aliyun' AND d.remote_id='zone-1' LIMIT 1")
      return rows[0]
    }
    const zone = await findAliyunZone()

    await pool.query("UPDATE domains SET status='error', error_source='sync' WHERE id=?", [zone.id])
    expect((await admin.post('/api/domains/sync')).status).toBe(200)
    expect(await findAliyunZone()).toMatchObject({ status: 'available', error_source: null })

    await pool.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [zone.id])
    expect((await admin.post('/api/domains/sync')).status).toBe(200)
    expect(await findAliyunZone()).toMatchObject({ status: 'error', error_source: 'dns' })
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
