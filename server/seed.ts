import { pathToFileURL } from 'node:url'
import type { PoolConnection } from 'mysql2/promise'
import { hashPassword } from './auth.js'
import { assertDatabaseConfig, loadConfig, type ServerConfig } from './config.js'
import { CredentialVault, type CredentialEnvelope } from './credential-vault.js'
import { createDbPool } from './db.js'

export function seedPlanRows() {
  return [
    { publicId: 'plan-subdomain', kind: 'subdomain', name: '二级域名解析', description: '适合单一业务入口或活动站点', monthlyPrice: 6, yearlyPrice: 60, recordLimit: 10 },
    { publicId: 'plan-root', kind: 'root', name: '主域名解析', description: '完整管理主域名与全部子域名', monthlyPrice: 29, yearlyPrice: 299, recordLimit: 100 },
  ] as const
}

const customers = [
  ['customer-1', '陈屿', '杭州澄行科技', 'chenyu@example.com', '138 0000 1628', 'active'],
  ['customer-2', '林序', '原点设计工作室', 'linxu@example.com', '136 0000 3381', 'active'],
  ['customer-3', '周岚', '上海青禾贸易', 'zhoulan@example.com', '139 0000 5209', 'active'],
  ['customer-4', '杜恒', '北辰数据服务', 'duheng@example.com', '135 0000 7114', 'active'],
  ['customer-5', '罗然', '自由开发者', 'luoran@example.com', '137 0000 9420', 'paused'],
] as const

const domains = [
  ['domain-1', 'ali-1', 'nimbus.cn', 'assigned'], ['domain-2', 'ali-2', 'mintdesk.cn', 'available'],
  ['domain-3', 'ali-3', 'orbitbox.cn', 'available'], ['domain-4', 'ali-4', 'inkbyte.cn', 'assigned'],
  ['domain-5', 'ali-5', 'tealops.cn', 'available'], ['domain-6', 'ali-6', 'northdns.cn', 'assigned'],
  ['domain-7', 'ali-7', 'framehub.cn', 'available'], ['domain-8', 'ali-8', 'cloudnote.cn', 'error'],
] as const

interface SeedSourceInitialization {
  name: string
  provider: 'aliyun' | 'manual'
  status: 'connected' | 'disabled'
  credentialState: 'encrypted' | 'missing'
  lastError: string | null
  credentials?: CredentialEnvelope
}

type SeedCredentialConfig = Pick<ServerConfig,
  'aliyunAccessKeyId' | 'aliyunAccessKeySecret' | 'aliyunAccountName' |
  'credentialEncryptionKeys' | 'credentialEncryptionActiveKeyId'
>

export type SeedConfig = Pick<ServerConfig,
  'adminEmail' | 'adminPassword' | 'isProduction' | 'seedDemoData' |
  'aliyunAccessKeyId' | 'aliyunAccessKeySecret' | 'aliyunAccountName' |
  'credentialEncryptionKeys' | 'credentialEncryptionActiveKeyId'
>

type SeedConnection = Pick<PoolConnection, 'execute'>

export function seedSourceInitialization(config: SeedCredentialConfig): SeedSourceInitialization {
  const hasAccessKeyId = Boolean(config.aliyunAccessKeyId)
  const hasAccessKeySecret = Boolean(config.aliyunAccessKeySecret)
  if (hasAccessKeyId !== hasAccessKeySecret) {
    throw new Error('ALIYUN_ACCESS_KEY_ID and ALIYUN_ACCESS_KEY_SECRET must be configured together')
  }
  if (!hasAccessKeyId || !hasAccessKeySecret) {
    return {
      name: config.aliyunAccountName,
      provider: 'manual',
      status: 'disabled',
      credentialState: 'missing',
      lastError: '未配置阿里云凭据',
    }
  }
  const vault = new CredentialVault(config.credentialEncryptionKeys, config.credentialEncryptionActiveKeyId)
  return {
    name: config.aliyunAccountName,
    provider: 'aliyun',
    status: 'connected',
    credentialState: 'encrypted',
    lastError: null,
    credentials: vault.encrypt({ accessKeyId: config.aliyunAccessKeyId!, accessKeySecret: config.aliyunAccessKeySecret! }),
  }
}

async function seedDomainSource(connection: SeedConnection, config: SeedConfig): Promise<void> {
  const source = seedSourceInitialization(config)
  if (source.credentials) {
    await connection.execute(
      "INSERT INTO domain_sources (public_id, provider, name, config_summary, status, last_sync_at, last_error) VALUES ('source-aliyun', ?, ?, JSON_OBJECT('credentials', ?), ?, UTC_TIMESTAMP(6), NULL) ON DUPLICATE KEY UPDATE provider=VALUES(provider), name=VALUES(name), config_summary=VALUES(config_summary), status=VALUES(status), last_sync_at=VALUES(last_sync_at), last_error=NULL",
      [source.provider, source.name, source.credentialState, source.status],
    )
    await connection.execute(
      "INSERT INTO domain_source_credentials (source_id, key_id, ciphertext, iv, auth_tag) SELECT id, ?, ?, ?, ? FROM domain_sources WHERE public_id='source-aliyun' ON DUPLICATE KEY UPDATE key_id=VALUES(key_id), ciphertext=VALUES(ciphertext), iv=VALUES(iv), auth_tag=VALUES(auth_tag)",
      [source.credentials.keyId, source.credentials.ciphertext, source.credentials.iv, source.credentials.authTag],
    )
    return
  }
  await connection.execute(
    "INSERT IGNORE INTO domain_sources (public_id, provider, name, config_summary, status, last_sync_at, last_error) VALUES ('source-aliyun', ?, ?, JSON_OBJECT('credentials', ?), ?, NULL, ?)",
    [source.provider, source.name, source.credentialState, source.status, source.lastError],
  )
}

export async function seedDatabase(connection: SeedConnection, config: SeedConfig): Promise<void> {
  if (config.isProduction && config.seedDemoData) throw new Error('SEED_DEMO_DATA=true is not allowed in production')

  if (config.adminEmail && config.adminPassword) {
    const passwordHash = await hashPassword(config.adminPassword)
    await connection.execute("INSERT IGNORE INTO admins (email, password_hash, status) VALUES (?, ?, 'active')", [config.adminEmail.toLowerCase(), passwordHash])
  }
  for (const plan of seedPlanRows()) await connection.execute('INSERT INTO plans (public_id, kind, name, description, monthly_price, yearly_price, record_limit) VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE name=VALUES(name), description=VALUES(description), monthly_price=VALUES(monthly_price), yearly_price=VALUES(yearly_price), record_limit=VALUES(record_limit)', [plan.publicId, plan.kind, plan.name, plan.description, plan.monthlyPrice, plan.yearlyPrice, plan.recordLimit])
  await seedDomainSource(connection, config)
  if (!config.seedDemoData) return

  for (const customer of customers) await connection.execute('INSERT INTO customers (public_id, name, company, email, phone, status) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE name=VALUES(name), company=VALUES(company), email=VALUES(email), phone=VALUES(phone), status=VALUES(status)', [...customer])
  for (const domain of domains) await connection.execute('INSERT INTO domains (public_id, source_id, remote_id, name, status, synced_at) VALUES (?, (SELECT id FROM domain_sources WHERE public_id = ?), ?, ?, ?, UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE remote_id=VALUES(remote_id), name=VALUES(name)', [domain[0], 'source-aliyun', domain[1], domain[2], domain[3]])

  const orders = [
    ['ord-review-1', 'DNS20260720018', 'customer-3', 'domain-3', 'orbitbox.cn', 'root', 'yearly', 279, 'customer', 'review', '招商银行转账尾号 6631'],
    ['ord-pending-1', 'DNS20260720017', 'customer-1', 'domain-5', 'docs.tealops.cn', 'subdomain', 'monthly', 6, 'customer', 'pending', null],
    ['ord-active-1', 'DNS20260714011', 'customer-1', 'domain-1', 'nimbus.cn', 'root', 'yearly', 299, 'customer', 'active', '支付宝转账 20260714'],
    ['ord-active-2', 'DNS20260628092', 'customer-2', 'domain-2', 'docs.mintdesk.cn', 'subdomain', 'yearly', 60, 'admin', 'active', '线下现金收款'],
  ] as const
  for (const order of orders) await connection.execute('INSERT INTO orders (public_id, number, customer_id, domain_id, service_name, plan_kind, cycle, amount, source, status, payment_proof) VALUES (?, ?, (SELECT id FROM customers WHERE public_id=?), (SELECT id FROM domains WHERE public_id=?), ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE number=VALUES(number)', [...order])
  const subscriptions = [
    ['sub-1', 'ord-active-1', 'customer-1', 'domain-1', 'nimbus.cn', 'root', 'yearly', 'active', '2026-07-14', '2027-07-14', true],
    ['sub-2', 'ord-active-2', 'customer-2', 'domain-2', 'docs.mintdesk.cn', 'subdomain', 'yearly', 'active', '2026-06-28', '2027-06-28', true],
  ] as const
  for (const item of subscriptions) await connection.execute('INSERT INTO subscriptions (public_id, order_id, customer_id, domain_id, service_name, plan_kind, cycle, status, started_at, expires_at, auto_renew) VALUES (?, (SELECT id FROM orders WHERE public_id=?), (SELECT id FROM customers WHERE public_id=?), (SELECT id FROM domains WHERE public_id=?), ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE expires_at=VALUES(expires_at), auto_renew=VALUES(auto_renew)', [...item])
  await connection.execute("UPDATE domains SET customer_id=(SELECT id FROM customers WHERE public_id='customer-1'), subscription_id=(SELECT id FROM subscriptions WHERE public_id='sub-1'), status='assigned' WHERE public_id='domain-1'")
  const records = [
    ['rec-1', 'domain-1', 'rr-1001', 'A', '@', '47.98.120.16', 600, null],
    ['rec-2', 'domain-1', 'rr-1002', 'AAAA', 'www', '2408:4004:10a:21::16', 600, null],
    ['rec-3', 'domain-1', 'rr-1003', 'CNAME', 'app', 'edge.nimbus.cn', 600, null],
    ['rec-4', 'domain-1', 'rr-1004', 'MX', '@', 'mx1.qiye.aliyun.com', 3600, 10],
    ['rec-5', 'domain-1', 'rr-1005', 'TXT', '@', 'v=spf1 include:spf.mxhichina.com -all', 600, null],
    ['rec-6', 'domain-1', 'rr-1006', 'NS', 'dev', 'ns1.alidns.com', 86400, null],
    ['rec-7', 'domain-1', 'rr-1007', 'CAA', '@', '0 issue letsencrypt.org', 3600, null],
  ] as const
  for (const record of records) await connection.execute("INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, priority, enabled, source) VALUES (?, (SELECT id FROM domains WHERE public_id=?), ?, ?, ?, ?, ?, ?, TRUE, 'aliyun') ON DUPLICATE KEY UPDATE type=VALUES(type), host=VALUES(host), value=VALUES(value), ttl=VALUES(ttl), priority=VALUES(priority)", [...record])
  await connection.execute('UPDATE domains d SET record_count=(SELECT COUNT(*) FROM dns_records r WHERE r.domain_id=d.id)')
  await connection.execute("INSERT INTO activities (type, title, detail) SELECT 'sync', '阿里云域名池已初始化', '种子数据已写入' WHERE NOT EXISTS (SELECT 1 FROM activities WHERE title='阿里云域名池已初始化')")
}

export async function seedConfiguredDatabase() {
  const config = loadConfig()
  assertDatabaseConfig(config)
  const pool = createDbPool(config.mysqlUrl)
  const connection = await pool.getConnection()
  try { await connection.beginTransaction(); await seedDatabase(connection, config); await connection.commit(); console.log('Database seed complete') }
  catch (error) { await connection.rollback(); throw error }
  finally { connection.release(); await pool.end() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await seedConfiguredDatabase()
