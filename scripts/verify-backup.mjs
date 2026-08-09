import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const target = resolve(process.argv[2] || '')
if (!process.argv[2]) throw new Error('Usage: npm run backup:verify -- /path/to/backup')
const manifest = JSON.parse(await readFile(join(target, 'manifest.json'), 'utf8'))
for (const name of ['database.sql', 'installation.json']) {
  const content = await readFile(join(target, name))
  const actual = createHash('sha256').update(content).digest('hex')
  if (actual !== manifest.sha256?.[name]) throw new Error(`${name} checksum mismatch`)
}
const installation = JSON.parse(await readFile(join(target, 'installation.json'), 'utf8'))
if (typeof installation.mysqlUrl !== 'string' || !installation.mysqlUrl.startsWith('mysql://')) throw new Error('installation.json does not contain a valid MySQL URL')
const sql = await readFile(join(target, 'database.sql'), 'utf8')
for (const table of ['app_runtime_secrets', 'admins', 'orders', 'dns_records', 'schema_migrations']) if (!sql.includes(`\`${table}\``)) throw new Error(`database.sql is missing required table ${table}`)
console.log(`Backup verified: ${target}`)
