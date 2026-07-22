import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import express from 'express'
import { createApp } from './app.js'
import { assertDatabaseConfig, loadConfig } from './config.js'
import { createDbPool } from './db.js'
import { createSmtpSender } from './notifications/mailer.js'
import { runMaintenanceJobs } from './jobs.js'
import { CredentialVault } from './credential-vault.js'
import { assertStoredCredentialKeysAvailable } from './aliyun-accounts.js'

const config = loadConfig()
assertDatabaseConfig(config)
const db = createDbPool(config.mysqlUrl)
await assertStoredCredentialKeysAvailable(db, new CredentialVault(config.credentialEncryptionKeys, config.credentialEncryptionActiveKeyId))
const app = createApp({ db, config })
const staticDir = resolve('dist')
if (existsSync(staticDir)) {
  app.use(express.static(staticDir))
  app.get(/^(?!\/api).*/, (_request, response) => response.sendFile(resolve(staticDir, 'index.html')))
}
const server = app.listen(config.port, config.host, () => console.log(`Chengyu DNS listening on http://${config.host}:${config.port}`))
const sender = createSmtpSender(config)
const maintenance = () => runMaintenanceJobs(db, sender).catch(error => console.error('Maintenance job failed', error))
void maintenance()
const maintenanceTimer = setInterval(maintenance, 60_000)
maintenanceTimer.unref()

async function shutdown() {
  clearInterval(maintenanceTimer)
  server.close()
  await db.end()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
