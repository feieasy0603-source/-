import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import express from 'express'
import { createApp } from './app.js'
import { assertDatabaseConfig, assertRuntimeConfig, loadConfig } from './config.js'
import { createDbPool } from './db.js'
import { ManagedSmtpNotificationSender } from './notifications/mailer.js'
import { CredentialVault } from './credential-vault.js'
import { runDnsReconciliationJobs, runDomainRemovalJobs, runMaintenanceJobs, runNotificationJobs } from './jobs.js'
import type { DnsProviderResolver } from './provider.js'
import { resolveRuntimeConfig } from './runtime-config.js'
import type { OperationsAlertService } from './operations-alerts.js'

const loadedConfig = loadConfig()
assertDatabaseConfig(loadedConfig)
const db = createDbPool(loadedConfig.mysqlUrl)
const runtimeConfig = await resolveRuntimeConfig(db, loadedConfig)
assertRuntimeConfig(runtimeConfig)
const generatedSetupToken = runtimeConfig.setupToken ? undefined : randomBytes(24).toString('base64url')
const config = { ...runtimeConfig, setupToken: runtimeConfig.setupToken ?? generatedSetupToken }
const app = createApp({ db, config })
const providers = app.locals.providerResolver as DnsProviderResolver
const operationsAlerts = app.locals.operationsAlerts as OperationsAlertService
const staticDir = resolve('dist')
if (existsSync(staticDir)) {
  app.use(express.static(staticDir))
  app.get(/^(?!\/api).*/, (_request, response) => response.sendFile(resolve(staticDir, 'index.html')))
}
const server = app.listen(config.port, config.host, async () => {
  console.log(`Chengyu DNS listening on http://${config.host}:${config.port}`)
  try {
    const [admins] = await db.query('SELECT 1 FROM admins LIMIT 1')
    if (Array.isArray(admins) && admins.length === 0) {
      console.log('No administrator account was found. Open /admin.html to complete first-time setup.')
      if (generatedSetupToken) console.log(`One-time setup code: ${generatedSetupToken}`)
      else console.log('Use the setup code configured through SETUP_TOKEN.')
    }
  } catch (error) { console.error('Unable to check first-time setup status', error) }
})
const sender = new ManagedSmtpNotificationSender(db, new CredentialVault(config.credentialEncryptionKeys, config.credentialEncryptionActiveKeyId), config)
let maintenancePromise: Promise<unknown> | null = null
let notificationPromise: Promise<unknown> | null = null
let reconciliationPromise: Promise<unknown> | null = null
let domainRemovalPromise: Promise<unknown> | null = null
let stopping = false
const maintenance = () => {
  if (maintenancePromise || stopping) return
  maintenancePromise = runMaintenanceJobs(db, null, operationsAlerts).catch(error => console.error('Maintenance job failed', error)).finally(() => { maintenancePromise = null })
}
const notifications = () => {
  if (notificationPromise || stopping) return
  notificationPromise = sender.isConfigured().then(configured => configured ? runNotificationJobs(db, sender, operationsAlerts) : undefined).catch(error => console.error('Notification job failed', error)).finally(() => { notificationPromise = null })
}
const reconciliation = () => {
  if (reconciliationPromise || stopping) return
  reconciliationPromise = runDnsReconciliationJobs(db, providers, 10, operationsAlerts).catch(error => console.error('DNS reconciliation job failed', error)).finally(() => { reconciliationPromise = null })
}
const domainRemoval = () => {
  if (domainRemovalPromise || stopping) return
  domainRemovalPromise = runDomainRemovalJobs(db, providers, 5, operationsAlerts).catch(error => console.error('Domain removal job failed', error)).finally(() => { domainRemovalPromise = null })
}
maintenance()
notifications()
reconciliation()
domainRemoval()
const maintenanceTimer = setInterval(maintenance, 60_000)
const notificationTimer = setInterval(notifications, 5_000)
const reconciliationTimer = setInterval(reconciliation, 60_000)
const domainRemovalTimer = setInterval(domainRemoval, 60_000)
maintenanceTimer.unref()
notificationTimer.unref()
reconciliationTimer.unref()
domainRemovalTimer.unref()

async function shutdown() {
  if (stopping) return
  stopping = true
  clearInterval(maintenanceTimer)
  clearInterval(notificationTimer)
  clearInterval(reconciliationTimer)
  clearInterval(domainRemovalTimer)
  const drained = Promise.all([
    new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())),
    maintenancePromise,
    notificationPromise,
    reconciliationPromise,
    domainRemovalPromise,
  ])
  let timeout: NodeJS.Timeout | undefined
  const completed = await Promise.race([drained.then(() => true), new Promise<false>(resolveTimeout => { timeout = setTimeout(() => resolveTimeout(false), 30_000); timeout.unref() })])
  if (timeout) clearTimeout(timeout)
  if (!completed) server.closeAllConnections()
  await db.end()
}
const handleSignal = () => { void shutdown().catch(error => { console.error('Graceful shutdown failed', error); process.exitCode = 1 }) }
process.once('SIGTERM', handleSignal)
process.once('SIGINT', handleSignal)
