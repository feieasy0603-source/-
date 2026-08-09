import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const packageJson = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8'))
const archiveDir = join(projectRoot, 'artifacts')
const archivePath = join(archiveDir, `chengyu-dns-deploy-${packageJson.version}.zip`)
const stagingRoot = await mkdtemp(join(tmpdir(), 'chengyu-dns-deploy-'))
const stagingProject = join(stagingRoot, 'chengyu-dns')
const included = [
  '.gitignore', 'README.deploy.md', 'DESIGN.md', 'PRODUCT.md', 'eslint.config.js',
  'package.json', 'package-lock.json', 'admin.html', 'index.html', 'portal.html',
  'tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json', 'tsconfig.server.json', 'vite.config.ts',
  'public', 'src', 'server', 'scripts', 'dist', 'dist-server',
]
const archiveTimestamp = new Date('2000-01-01T00:00:00.000Z')

async function normalizedFiles(directory, relativeDirectory = '') {
  const files = []
  const entries = await readdir(directory, { withFileTypes: true })
  entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))
  for (const entry of entries) {
    const absolutePath = join(directory, entry.name)
    const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...await normalizedFiles(absolutePath, relativePath))
    else {
      await utimes(absolutePath, archiveTimestamp, archiveTimestamp)
      files.push(relativePath)
    }
  }
  await utimes(directory, archiveTimestamp, archiveTimestamp)
  return files
}

try {
  await mkdir(stagingProject, { recursive: true })
  for (const item of included) {
    const source = join(projectRoot, item)
    await stat(source)
    await cp(source, join(stagingProject, basename(item)), { recursive: true })
  }
  await writeFile(join(stagingProject, 'DEPLOY.txt'), `澄域 DNS 压缩部署包\n\n1. 安装运行依赖：npm ci --omit=dev\n2. 启动服务：npm start\n3. 打开 /admin.html，查看启动日志中的 One-time database setup code。\n4. 在网页填写 MySQL 主机、端口、数据库名、用户名和密码。\n5. 系统自动测试连接、迁移、初始化，再使用同一安装码创建首个管理员。\n6. 就绪检查：GET /api/ready\n\n不需要创建 .env。数据库连接以 600 权限保存在 .data/installation.json；应用密钥原子生成并保存在 MySQL。容器或云平台默认监听 0.0.0.0:4173。SMTP、阿里云、站点外观和支付可在首次登录后继续配置。\n真实数据库配置、node_modules、Git 数据和旧压缩包不会包含在本部署包中。\n`, 'utf8')
  await mkdir(archiveDir, { recursive: true })
  await rm(archivePath, { force: true })
  const zipped = spawnSync('zip', ['-q', '-X', archivePath, ...await normalizedFiles(stagingProject)], { cwd: stagingProject, encoding: 'utf8' })
  if (zipped.error) throw zipped.error
  if (zipped.status !== 0) throw new Error(zipped.stderr || `zip exited with status ${zipped.status}`)
  console.log(`Created ${resolve(archivePath)}`)
} finally {
  await rm(stagingRoot, { recursive: true, force: true })
}
