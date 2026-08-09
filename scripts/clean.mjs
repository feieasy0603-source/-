import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'

for (const directory of ['dist', 'dist-server']) {
  await rm(resolve(directory), { recursive: true, force: true })
}
for (const file of ['tsconfig.app.tsbuildinfo', 'tsconfig.node.tsbuildinfo', 'tsconfig.server.tsbuildinfo']) {
  await rm(resolve(file), { force: true })
}
