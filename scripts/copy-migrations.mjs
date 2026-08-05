import { cp, mkdir, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

const source = resolve('server/migrations')
const target = resolve('dist-server/server/migrations')

await rm(target, { recursive: true, force: true })
await mkdir(dirname(target), { recursive: true })
await cp(source, target, { recursive: true })

console.log('Copied SQL migrations into dist-server')
