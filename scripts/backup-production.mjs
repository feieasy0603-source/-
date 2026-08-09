import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { finished } from 'node:stream/promises'

const dataDir = resolve(process.env.CHENGYU_DATA_DIR?.trim() || '.data')
const installationPath = join(dataDir, 'installation.json')
const parsed = JSON.parse(await readFile(installationPath, 'utf8'))
const url = new URL(String(parsed.mysqlUrl ?? ''))
if (url.protocol !== 'mysql:' || !url.hostname || !url.pathname.slice(1)) throw new Error('installation.json 中的 MySQL 配置无效')
const timestamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '')
const target = resolve(process.argv[2] || join('backups', timestamp))
await mkdir(target, { recursive: true, mode: 0o700 })
const databasePath = join(target, 'database.sql')
const output = createWriteStream(databasePath, { mode: 0o600 })
const child = spawn('mysqldump', ['--single-transaction', '--routines', '--triggers', '--events', '--set-gtid-purged=OFF', '-h', url.hostname, '-P', url.port || '3306', '-u', decodeURIComponent(url.username), decodeURIComponent(url.pathname.slice(1))], { env: { ...process.env, MYSQL_PWD: decodeURIComponent(url.password) }, stdio: ['ignore', 'pipe', 'inherit'] })
child.stdout.pipe(output)
await new Promise((resolveChild, rejectChild) => { child.once('error', rejectChild); child.once('exit', code => code === 0 ? resolveChild() : rejectChild(new Error(`mysqldump exited with status ${code}`))) })
await finished(output)
const copiedInstallation = join(target, 'installation.json')
await copyFile(installationPath, copiedInstallation); await chmod(copiedInstallation, 0o600)
const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex')
const manifest = { createdAt: new Date().toISOString(), database: 'database.sql', installation: 'installation.json', sha256: { 'database.sql': await sha256(databasePath), 'installation.json': await sha256(copiedInstallation) }, restoreRequirement: 'database.sql and installation.json must be restored together' }
await writeFile(join(target, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
console.log(`Backup created: ${target}`)
