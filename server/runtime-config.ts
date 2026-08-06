import { randomBytes } from 'node:crypto'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { applyAppSecret, type ServerConfig } from './config.js'

interface SecretRow extends RowDataPacket { secret_value: string }

const applicationSecretName = 'application_secret_v1'

export async function resolveRuntimeConfig(db: Pool, config: ServerConfig): Promise<ServerConfig> {
  const hasSessionSecret = config.sessionSecret.length >= 32
  const hasCredentialKey = Object.hasOwn(config.credentialEncryptionKeys, config.credentialEncryptionActiveKeyId)
  if (hasSessionSecret && hasCredentialKey) return config

  const candidate = randomBytes(32).toString('hex')
  await db.query('INSERT IGNORE INTO app_runtime_secrets (name, secret_value) VALUES (?, ?)', [applicationSecretName, candidate])
  const [rows] = await db.query<SecretRow[]>('SELECT secret_value FROM app_runtime_secrets WHERE name=? LIMIT 1', [applicationSecretName])
  const secret = rows[0]?.secret_value
  if (!secret || secret.length < 32) throw new Error('Unable to initialize the database-backed application secret')
  return applyAppSecret(config, secret)
}
