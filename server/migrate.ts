import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RowDataPacket } from 'mysql2'
import { assertDatabaseConfig, loadConfig } from './config.js'
import { createDbPool } from './db.js'

const config = loadConfig()
assertDatabaseConfig(config)
const pool = createDbPool(config.mysqlUrl)
const migrationsDir = fileURLToPath(new URL('./migrations', import.meta.url))

try {
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name VARCHAR(255) PRIMARY KEY, applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci')
  const [files] = await pool.query<(RowDataPacket & { name: string })[]>('SELECT name FROM schema_migrations')
  const applied = new Set(files.map(file => file.name))
  const migrationFiles = (await readdir(migrationsDir)).filter(file => /^\d+_.+\.sql$/.test(file)).sort()
  for (const file of migrationFiles) {
    if (applied.has(file)) continue
    const sql = await readFile(join(migrationsDir, file), 'utf8')
    const connection = await pool.getConnection()
    try {
      await connection.beginTransaction()
      for (const statement of sql.split(';').map(value => value.trim()).filter(Boolean)) await connection.query(statement)
      await connection.query('INSERT INTO schema_migrations (name) VALUES (?)', [file])
      await connection.commit()
      console.log(`Applied ${file}`)
    } catch (error) {
      await connection.rollback()
      throw error
    } finally { connection.release() }
  }
} finally { await pool.end() }
