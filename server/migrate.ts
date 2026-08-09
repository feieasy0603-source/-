import { readdir, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RowDataPacket } from 'mysql2'
import { assertDatabaseConfig, loadConfig } from './config.js'
import { createDbPool } from './db.js'
import { runMigrationStatementsWithProgress, splitMigrationStatements } from './migration-runner.js'

interface MigrationLockRow extends RowDataPacket { acquired: number | null }

const config = loadConfig()
assertDatabaseConfig(config)
const pool = createDbPool(config.mysqlUrl)
const migrationsDir = fileURLToPath(new URL('./migrations', import.meta.url))

try {
  const connection = await pool.getConnection()
  const lockExpression = "CONCAT('chengyu:', LEFT(SHA2(DATABASE(), 256), 48))"
  let locked = false
  try {
    const [locks] = await connection.query<MigrationLockRow[]>(`SELECT GET_LOCK(${lockExpression}, 60) AS acquired`)
    if (locks[0]?.acquired !== 1) throw new Error('Could not acquire the database migration lock within 60 seconds')
    locked = true
    await connection.query('CREATE TABLE IF NOT EXISTS schema_migrations (name VARCHAR(255) PRIMARY KEY, applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci')
    await connection.query('CREATE TABLE IF NOT EXISTS schema_migration_statements (migration_name VARCHAR(255) NOT NULL, statement_index INT UNSIGNED NOT NULL, statement_hash CHAR(64) NOT NULL, applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), PRIMARY KEY (migration_name, statement_index)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci')
    const [files] = await connection.query<(RowDataPacket & { name: string })[]>('SELECT name FROM schema_migrations')
    const applied = new Set(files.map(file => file.name))
    const migrationFiles = (await readdir(migrationsDir)).filter(file => /^\d+_.+\.sql$/.test(file)).sort()
    for (const file of migrationFiles) {
      if (applied.has(file)) continue
      const sql = await readFile(join(migrationsDir, file), 'utf8')
      const statements = splitMigrationStatements(sql)
      const [progressRows] = await connection.query<(RowDataPacket & { statement_index: number; statement_hash: string })[]>('SELECT statement_index, statement_hash FROM schema_migration_statements WHERE migration_name=? ORDER BY statement_index', [file])
      for (const row of progressRows) {
        const statement = statements[Number(row.statement_index)]
        const hash = statement ? createHash('sha256').update(statement).digest('hex') : ''
        if (!statement || hash !== row.statement_hash) throw new Error(`Migration ${file} statement ${row.statement_index} changed after it was applied`)
      }
      await runMigrationStatementsWithProgress(connection, file, sql, {
        completedStatements: new Set(progressRows.map(row => Number(row.statement_index))),
        onStatementComplete: async (index, statement) => {
          const hash = createHash('sha256').update(statement).digest('hex')
          await connection.query('INSERT INTO schema_migration_statements (migration_name, statement_index, statement_hash) VALUES (?, ?, ?)', [file, index, hash])
        },
      })
      await connection.query('INSERT INTO schema_migrations (name) VALUES (?)', [file])
      console.log(`Applied ${file}`)
    }
  } finally {
    if (locked) await connection.query(`SELECT RELEASE_LOCK(${lockExpression})`).catch(() => undefined)
    connection.release()
  }
} finally { await pool.end() }
