import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import express from 'express'
import { createApp } from './app.js'
import { assertDatabaseConfig, loadConfig } from './config.js'
import { createDbPool } from './db.js'

const config = loadConfig()
assertDatabaseConfig(config)
const db = createDbPool(config.mysqlUrl)
const app = createApp({ db, config })
const staticDir = resolve('dist')
if (existsSync(staticDir)) {
  app.use(express.static(staticDir))
  app.get(/^(?!\/api).*/, (_request, response) => response.sendFile(resolve(staticDir, 'index.html')))
}
const server = app.listen(config.port, () => console.log(`Chengyu DNS listening on http://127.0.0.1:${config.port}`))

async function shutdown() {
  server.close()
  await db.end()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
