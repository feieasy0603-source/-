import type { RowDataPacket } from 'mysql2'
import type { PoolConnection } from 'mysql2/promise'

const domainPoolRemovalMigration = '008_domain_pool_removal.sql'
const addRemovedAt = 'ALTER TABLE domains ADD COLUMN removed_at DATETIME(6) NULL AFTER synced_at'
const addDomainPoolIndex = 'ALTER TABLE domains ADD INDEX idx_domains_pool (removed_at, status)'

interface ExistingColumn extends RowDataPacket {
  COLUMN_TYPE: string
  IS_NULLABLE: string
  COLUMN_DEFAULT: string | null
}

interface ExistingIndexColumn extends RowDataPacket {
  SEQ_IN_INDEX: number
  COLUMN_NAME: string
  NON_UNIQUE: number
  SUB_PART: number | null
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

async function replaySafeError(connection: PoolConnection, file: string, statement: string, error: unknown): Promise<boolean> {
  if (file !== domainPoolRemovalMigration) return false
  const code = (error as { code?: unknown })?.code
  if (statement === addRemovedAt && code === 'ER_DUP_FIELDNAME') return hasExpectedRemovedAtColumn(connection)
  if (statement === addDomainPoolIndex && code === 'ER_DUP_KEYNAME') return hasExpectedDomainPoolIndex(connection)
  return false
}

export async function runMigrationStatements(connection: PoolConnection, file: string, sql: string): Promise<void> {
  for (const statement of sql.split(';').map(value => value.trim()).filter(Boolean)) {
    try {
      await connection.query(statement)
    } catch (error) {
      if (!await replaySafeError(connection, file, statement, error)) throw error
    }
  }
}
