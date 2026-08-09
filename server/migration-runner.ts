import type { RowDataPacket } from 'mysql2'
import type { PoolConnection } from 'mysql2/promise'

const domainPoolRemovalMigration = '008_domain_pool_removal.sql'
const dnsReconciliationMigration = '016_dns_reconciliation.sql'
const addRemovedAt = 'ALTER TABLE domains ADD COLUMN removed_at DATETIME(6) NULL AFTER synced_at'
const addDomainPoolIndex = 'ALTER TABLE domains ADD INDEX idx_domains_pool (removed_at, status)'

interface ExistingColumn extends RowDataPacket {
  COLUMN_NAME?: string
  COLUMN_TYPE: string
  IS_NULLABLE: string
  COLUMN_DEFAULT: string | null
  EXTRA?: string
  GENERATION_EXPRESSION?: string
}

interface ExistingIndexColumn extends RowDataPacket {
  SEQ_IN_INDEX: number
  COLUMN_NAME: string
  NON_UNIQUE: number
  SUB_PART: number | null
  COLLATION?: string | null
}

interface ExpectedIndex {
  table: string
  unique?: boolean
  columns: Array<{ name: string; direction?: 'A' | 'D' }>
}

const replayableIndexes: Record<string, ExpectedIndex> = {
  'orders.uq_orders_active_renewal': { table: 'orders', unique: true, columns: [{ name: 'active_renewal_of' }] },
  'notifications.uq_notifications_dedupe': { table: 'notifications', unique: true, columns: [{ name: 'dedupe_key' }] },
  'domains.idx_domains_active_id': { table: 'domains', columns: [{ name: 'removed_at' }, { name: 'id' }] },
  'domains.idx_domains_error_name': { table: 'domains', columns: [{ name: 'removed_at' }, { name: 'status' }, { name: 'name' }] },
  'subscriptions.idx_subscriptions_status_domain': { table: 'subscriptions', columns: [{ name: 'status' }, { name: 'domain_id' }] },
  'subscriptions.idx_subscriptions_status_renewal': { table: 'subscriptions', columns: [{ name: 'status' }, { name: 'auto_renew' }] },
  'payment_transactions.idx_payment_transactions_status': { table: 'payment_transactions', columns: [{ name: 'status' }] },
  'orders.idx_orders_customer_created': { table: 'orders', columns: [{ name: 'customer_id' }, { name: 'created_at', direction: 'D' }] },
  'root_domain_grants.idx_root_grants_customer_created': { table: 'root_domain_grants', columns: [{ name: 'customer_id' }, { name: 'created_at', direction: 'D' }] },
  'dns_records.idx_records_namespace_updated': { table: 'dns_records', columns: [{ name: 'namespace_id' }, { name: 'updated_at', direction: 'D' }] },
  'dns_records.idx_records_root_updated': { table: 'dns_records', columns: [{ name: 'domain_id' }, { name: 'namespace_id' }, { name: 'updated_at', direction: 'D' }] },
  'orders.idx_orders_status_created': { table: 'orders', columns: [{ name: 'status' }, { name: 'created_at', direction: 'D' }] },
  'domains.idx_domains_market': { table: 'domains', columns: [{ name: 'removed_at' }, { name: 'status' }, { name: 'name' }] },
  'domains.idx_domains_portal': { table: 'domains', columns: [{ name: 'removed_at' }, { name: 'portal_visible' }, { name: 'status' }, { name: 'name' }] },
  'domain_namespaces.idx_namespaces_customer_status_fqdn': { table: 'domain_namespaces', columns: [{ name: 'customer_id' }, { name: 'status' }, { name: 'fqdn' }] },
  'root_domain_grants.idx_root_grants_created': { table: 'root_domain_grants', columns: [{ name: 'created_at', direction: 'D' }] },
  'dns_records.idx_records_domain_updated': { table: 'dns_records', columns: [{ name: 'domain_id' }, { name: 'updated_at', direction: 'D' }] },
  'dns_operations.uq_dns_operations_active_domain': { table: 'dns_operations', unique: true, columns: [{ name: 'active_domain_id' }] },
  'dns_operations.idx_dns_operations_pending': { table: 'dns_operations', columns: [{ name: 'status' }, { name: 'next_reconcile_at' }, { name: 'updated_at' }] },
  'customers.idx_customers_name': { table: 'customers', columns: [{ name: 'name' }] },
  'customers.idx_customers_company': { table: 'customers', columns: [{ name: 'company' }] },
  'customers.idx_customers_email': { table: 'customers', columns: [{ name: 'email' }] },
  'customers.idx_customers_phone': { table: 'customers', columns: [{ name: 'phone' }] },
  'domains.idx_domains_name': { table: 'domains', columns: [{ name: 'name' }] },
  'orders.idx_orders_service_name': { table: 'orders', columns: [{ name: 'service_name' }] },
  'dns_records.idx_records_domain_host': { table: 'dns_records', columns: [{ name: 'domain_id' }, { name: 'host' }] },
  'dns_records.idx_records_domain_type': { table: 'dns_records', columns: [{ name: 'domain_id' }, { name: 'type' }] },
}

const dnsReconciliationColumns = [
  'operation_scope', 'resource_id', 'response_mode', 'active_domain_id', 'source_id', 'zone_remote_id', 'zone_name',
  'target_remote_record_id', 'previous_payload', 'baseline_remote_ids', 'local_record_updated_at', 'dispatch_started_at',
  'reconcile_attempts', 'reconcile_token', 'reconcile_lease_until', 'next_reconcile_at', 'observation_hash',
  'observation_count', 'reconciled_at',
]

async function hasExpectedDnsReconciliationSchema(connection: PoolConnection): Promise<boolean> {
  const [rows] = await connection.query<ExistingColumn[]>(`
    SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, GENERATION_EXPRESSION
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='dns_operations'
      AND COLUMN_NAME IN ('status', ${dnsReconciliationColumns.map(() => '?').join(', ')})
  `, dnsReconciliationColumns)
  const byName = new Map(rows.map(row => [row.COLUMN_NAME, row]))
  const status = byName.get('status')
  const active = byName.get('active_domain_id')
  if (!status || !['dispatching', 'reconciling', 'manual_review'].every(value => status.COLUMN_TYPE.toLowerCase().includes(value))) return false
  if (!dnsReconciliationColumns.every(column => byName.has(column))) return false
  if (active?.COLUMN_TYPE.toLowerCase() !== 'bigint unsigned' || active.EXTRA?.toUpperCase() !== 'VIRTUAL GENERATED') return false
  const expression = (active.GENERATION_EXPRESSION ?? '').toLowerCase()
  if (!['dispatching', 'remote_applied', 'reconcile_required', 'reconciling', 'manual_review', 'domain_id'].every(value => expression.includes(value)) || expression.includes("'processing'")) return false
  return await hasExpectedReplayIndex(connection, 'dns_operations', 'uq_dns_operations_active_domain')
    && await hasExpectedReplayIndex(connection, 'dns_operations', 'idx_dns_operations_pending')
}

async function hasExpectedRemovedAtColumn(connection: PoolConnection): Promise<boolean> {
  const [rows] = await connection.query<ExistingColumn[]>(`
    SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='domains' AND COLUMN_NAME='removed_at'
  `)
  const column = rows[0]
  return rows.length === 1
    && column.COLUMN_TYPE.toLowerCase() === 'datetime(6)'
    && column.IS_NULLABLE === 'YES'
    && column.COLUMN_DEFAULT === null
}

async function hasExpectedDomainPoolIndex(connection: PoolConnection): Promise<boolean> {
  const [rows] = await connection.query<ExistingIndexColumn[]>(`
    SELECT SEQ_IN_INDEX, COLUMN_NAME, NON_UNIQUE, SUB_PART
    FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='domains' AND INDEX_NAME='idx_domains_pool'
    ORDER BY SEQ_IN_INDEX
  `)
  return rows.length === 2
    && rows.every((row, index) => row.SEQ_IN_INDEX === index + 1 && row.NON_UNIQUE === 1 && row.SUB_PART === null)
    && rows[0].COLUMN_NAME === 'removed_at'
    && rows[1].COLUMN_NAME === 'status'
}

async function hasExpectedReplayColumn(connection: PoolConnection, table: string, column: string): Promise<boolean> {
  const [rows] = await connection.query<ExistingColumn[]>(`
    SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, GENERATION_EXPRESSION
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?
  `, [table, column])
  const existing = rows[0]
  if (table === 'site_settings' && column === 'theme_mode') {
    return rows.length === 1
      && existing?.COLUMN_TYPE.toLowerCase() === "enum('light','dark')"
      && existing.IS_NULLABLE === 'NO'
      && existing.COLUMN_DEFAULT === 'light'
      && !existing.EXTRA
  }
  if (table === 'domains' && column === 'registration_status') {
    return rows.length === 1
      && existing?.COLUMN_TYPE.toLowerCase() === "enum('unknown','unfiled','filed')"
      && existing.IS_NULLABLE === 'NO'
      && existing.COLUMN_DEFAULT === 'unknown'
  }
  if (table === 'domains' && column === 'portal_visible') {
    return rows.length === 1
      && existing?.COLUMN_TYPE.toLowerCase() === 'tinyint(1)'
      && existing.IS_NULLABLE === 'NO'
      && String(existing.COLUMN_DEFAULT) === '1'
  }
  if (table === 'domains' && ['icp_number', 'registration_note'].includes(column)) {
    const expected = column === 'icp_number' ? 'varchar(120)' : 'varchar(255)'
    return rows.length === 1 && existing?.COLUMN_TYPE.toLowerCase() === expected && existing.IS_NULLABLE === 'YES' && existing.COLUMN_DEFAULT === null
  }
  if (table === 'payment_settings' && column === 'seller_id') {
    return rows.length === 1
      && existing?.COLUMN_TYPE.toLowerCase() === 'varchar(32)'
      && existing.IS_NULLABLE === 'NO'
      && existing.COLUMN_DEFAULT === ''
  }
  if (!existing || rows.length !== 1 || existing.IS_NULLABLE !== 'YES' || existing.COLUMN_DEFAULT !== null) return false
  if (table === 'notifications' && column === 'dedupe_key') return existing.COLUMN_TYPE.toLowerCase() === 'varchar(255)' && !existing.EXTRA
  if (table !== 'orders' || column !== 'active_renewal_of' || existing.COLUMN_TYPE.toLowerCase() !== 'bigint unsigned' || existing.EXTRA?.toUpperCase() !== 'VIRTUAL GENERATED') return false
  const expression = (existing.GENERATION_EXPRESSION ?? '').toLowerCase()
  return ['source', 'renewal', 'status', 'pending', 'review', 'active', 'renewal_of'].every(token => expression.includes(token))
}

async function hasExpectedReplayIndex(connection: PoolConnection, table: string, index: string): Promise<boolean> {
  const expected = replayableIndexes[`${table}.${index}`]
  if (!expected) return false
  const [rows] = await connection.query<ExistingIndexColumn[]>(`
    SELECT SEQ_IN_INDEX, COLUMN_NAME, NON_UNIQUE, SUB_PART, COLLATION
    FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?
    ORDER BY SEQ_IN_INDEX
  `, [table, index])
  return rows.length === expected.columns.length && rows.every((row, position) => {
    const column = expected.columns[position]
    return row.SEQ_IN_INDEX === position + 1
      && row.COLUMN_NAME === column.name
      && row.NON_UNIQUE === (expected.unique ? 0 : 1)
      && row.SUB_PART === null
      && (!column.direction || row.COLLATION === column.direction)
  })
}

async function hasExpectedReplayAdditions(connection: PoolConnection, statement: string): Promise<boolean> {
  const table = statement.match(/^ALTER\s+TABLE\s+`?([a-z0-9_]+)`?/i)?.[1]
  if (!table) return false
  const columns = [...statement.matchAll(/\bADD\s+COLUMN\s+`?([a-z0-9_]+)`?/gi)].map(match => match[1])
  const indexes = [...statement.matchAll(/\bADD\s+(?:UNIQUE\s+)?(?:KEY|INDEX)\s+`?([a-z0-9_]+)`?/gi)].map(match => match[1])
  if (!columns.length && !indexes.length) return false
  const checks = [
    ...columns.map(column => hasExpectedReplayColumn(connection, table, column)),
    ...indexes.map(index => hasExpectedReplayIndex(connection, table, index)),
  ]
  return (await Promise.all(checks)).every(Boolean)
}

async function replaySafeError(connection: PoolConnection, file: string, statement: string, error: unknown): Promise<boolean> {
  const code = (error as { code?: unknown })?.code
  if (file === domainPoolRemovalMigration) {
    if (statement === addRemovedAt && code === 'ER_DUP_FIELDNAME') return hasExpectedRemovedAtColumn(connection)
    if (statement === addDomainPoolIndex && code === 'ER_DUP_KEYNAME') return hasExpectedDomainPoolIndex(connection)
    return false
  }
  if (file === dnsReconciliationMigration && (code === 'ER_DUP_FIELDNAME' || code === 'ER_DUP_KEYNAME')) return hasExpectedDnsReconciliationSchema(connection)
  if (!/^0(?:09|1[0-5]|21|2[78]|29|33)_/.test(file) || (code !== 'ER_DUP_FIELDNAME' && code !== 'ER_DUP_KEYNAME')) return false
  if (statement.startsWith('ALTER TABLE')) return hasExpectedReplayAdditions(connection, statement)
  return false
}

export async function runMigrationStatements(connection: PoolConnection, file: string, sql: string): Promise<void> {
  return runMigrationStatementsWithProgress(connection, file, sql)
}

export interface MigrationProgressOptions {
  completedStatements?: ReadonlySet<number>
  onStatementComplete?: (index: number, statement: string) => Promise<void>
}

export function splitMigrationStatements(sql: string): string[] {
  return sql.split(';').map(value => value.trim()).filter(Boolean)
}

export async function runMigrationStatementsWithProgress(connection: PoolConnection, file: string, sql: string, options: MigrationProgressOptions = {}): Promise<void> {
  for (const [index, statement] of splitMigrationStatements(sql).entries()) {
    if (options.completedStatements?.has(index)) continue
    try {
      await connection.query(statement)
    } catch (error) {
      if (!await replaySafeError(connection, file, statement, error)) throw error
    }
    await options.onStatementComplete?.(index, statement)
  }
}
