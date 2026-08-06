import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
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
  '.env.example', '.gitignore', 'README.deploy.md', 'DESIGN.md', 'PRODUCT.md',
  'package.json', 'package-lock.json', 'admin.html', 'index.html', 'portal.html',
  'tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json', 'tsconfig.server.json', 'vite.config.ts',
  'public', 'src', 'server', 'scripts', 'dist', 'dist-server',
]

try {
  await mkdir(stagingProject, { recursive: true })
  for (const item of included) {
    const source = join(projectRoot, item)
    await stat(source)
    await cp(source, join(stagingProject, basename(item)), { recursive: true })
  }
  await writeFile(join(stagingProject, 'DEPLOY.txt'), `澄域 DNS 压缩部署包\n\n1. 复制 .env.example 为 .env，至少填写 MYSQL_URL、PUBLIC_BASE_URL、APP_SECRET。\n2. 安装运行依赖：npm ci --omit=dev\n3. 首次部署初始化：npm run deploy:init\n4. 启动服务：npm start\n5. 查看启动日志中的 One-time setup code，打开 /admin.html 创建首个管理员。\n6. 就绪检查：GET /api/ready\n\n容器或云平台设置 HOST=0.0.0.0；同机 Nginx 反代可设置 HOST=127.0.0.1。SMTP、阿里云和支付可在首次登录后继续配置。\n真实 .env、node_modules、Git 数据和旧压缩包不会包含在本部署包中。\n`, 'utf8')
  await mkdir(archiveDir, { recursive: true })
  await rm(archivePath, { force: true })
  const zipped = spawnSync('zip', ['-q', '-r', archivePath, '.'], { cwd: stagingProject, encoding: 'utf8' })
  if (zipped.error) throw zipped.error
  if (zipped.status !== 0) throw new Error(zipped.stderr || `zip exited with status ${zipped.status}`)
  console.log(`Created ${resolve(archivePath)}`)
} finally {
  await rm(stagingRoot, { recursive: true, force: true })
}
