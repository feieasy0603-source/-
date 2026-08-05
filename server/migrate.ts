import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RowDataPacket } from 'mysql2'
import { assertDatabaseConfig, loadConfig } from './config.js'
import { createDbPool } from './db.js'
import { runMigrationStatements } from './migration-runner.js'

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
    const [files] = await connection.query<(RowDataPacket & { name: string })[]>('SELECT name FROM schema_migrations')
    const applied = new Set(files.map(file => file.name))
    const migrationFiles = (await readdir(migrationsDir)).filter(file => /^\d+_.+\.sql$/.test(file)).sort()
    for (const file of migrationFiles) {
      if (applied.has(file)) continue
      const sql = await readFile(join(migrationsDir, file), 'utf8')
      try {
        await connection.beginTransaction()
        await runMigrationStatements(connection, file, sql)
        await connection.query('INSERT INTO schema_migrations (name) VALUES (?)', [file])
        await connection.commit()
        console.log(`Applied ${file}`)
      } catch (error) {
        await connection.rollback()
        throw error
      }
    }
  } finally {
    if (locked) await connection.query(`SELECT RELEASE_LOCK(${lockExpression})`).catch(() => undefined)
    connection.release()
  }
} finally { await pool.end() }
