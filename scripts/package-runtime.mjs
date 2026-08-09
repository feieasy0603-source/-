import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const packageJson = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8'))
const archiveDir = join(projectRoot, 'artifacts')
const archivePath = join(archiveDir, `chengyu-dns-runtime-${packageJson.version}.zip`)
const stagingRoot = await mkdtemp(join(tmpdir(), 'chengyu-dns-runtime-'))
const stagingProject = join(stagingRoot, 'chengyu-dns')
const included = ['package.json', 'package-lock.json', 'README.deploy.md', 'dist', 'dist-server']
const archiveTimestamp = new Date('2000-01-01T00:00:00.000Z')

async function normalizedFiles(directory, relativeDirectory = '') {
  const files = []
  const entries = await readdir(directory, { withFileTypes: true })
  entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))
  for (const entry of entries) {
    const absolutePath = join(directory, entry.name)
    const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...await normalizedFiles(absolutePath, relativePath))
    else { await utimes(absolutePath, archiveTimestamp, archiveTimestamp); files.push(relativePath) }
  }
  await utimes(directory, archiveTimestamp, archiveTimestamp)
  return files
}

async function removeDevelopmentArtifacts(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) await removeDevelopmentArtifacts(path)
    else if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.js.map')) await rm(path)
  }
}

try {
  await mkdir(stagingProject, { recursive: true })
  for (const item of included) { const source = join(projectRoot, item); await stat(source); await cp(source, join(stagingProject, basename(item)), { recursive: true }) }
  await removeDevelopmentArtifacts(join(stagingProject, 'dist-server'))
  await mkdir(join(stagingProject, 'scripts'), { recursive: true })
  await cp(join(projectRoot, 'scripts/start-production.mjs'), join(stagingProject, 'scripts/start-production.mjs'))
  await cp(join(projectRoot, 'scripts/backup-production.mjs'), join(stagingProject, 'scripts/backup-production.mjs'))
  await cp(join(projectRoot, 'scripts/verify-backup.mjs'), join(stagingProject, 'scripts/verify-backup.mjs'))
  await writeFile(join(stagingProject, 'DEPLOY.txt'), '澄域 DNS 最小生产运行包\n\n1. npm ci --omit=dev\n2. npm start\n3. 打开 /admin.html，使用启动日志中的安装码完成 MySQL 网页安装。\n\n不需要 .env。本包不含 TypeScript 源码、测试和开发工具；请保留服务器原有 .data/installation.json。\n', 'utf8')
  await mkdir(archiveDir, { recursive: true }); await rm(archivePath, { force: true })
  const zipped = spawnSync('zip', ['-q', '-X', archivePath, ...await normalizedFiles(stagingProject)], { cwd: stagingProject, encoding: 'utf8' })
  if (zipped.error) throw zipped.error
  if (zipped.status !== 0) throw new Error(zipped.stderr || `zip exited with status ${zipped.status}`)
  console.log(`Created ${resolve(archivePath)}`)
} finally { await rm(stagingRoot, { recursive: true, force: true }) }
