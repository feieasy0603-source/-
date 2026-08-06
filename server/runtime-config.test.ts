import type { Pool } from 'mysql2/promise'
import { describe, expect, it, vi } from 'vitest'
import { assertRuntimeConfig, loadConfig } from './config.js'
import { resolveRuntimeConfig } from './runtime-config.js'

function secretDatabase() {
  let stored = ''
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    if (sql.startsWith('INSERT IGNORE')) { stored ||= String(values?.[1] ?? ''); return [{ affectedRows: 1 }, []] }
    if (sql.startsWith('SELECT secret_value')) return [[{ secret_value: stored }], []]
    throw new Error(`Unexpected SQL: ${sql}`)
  })
  return { db: { query } as unknown as Pool, query, get stored() { return stored } }
}

describe('database-backed runtime configuration', () => {
  it('creates and reuses one application secret when only MYSQL_URL is configured', async () => {
    const database = secretDatabase()
    const initial = loadConfig({ NODE_ENV: 'production', MYSQL_URL: 'mysql://example' })
    const first = await resolveRuntimeConfig(database.db, initial)
    const second = await resolveRuntimeConfig(database.db, initial)

    expect(database.stored).toHaveLength(64)
    expect(second.sessionSecret).toBe(first.sessionSecret)
    expect(second.credentialEncryptionKeys).toEqual(first.credentialEncryptionKeys)
    expect(first.credentialEncryptionActiveKeyId).toBe('app')
    expect(() => assertRuntimeConfig(first)).not.toThrow()
  })

  it('does not access the database when complete legacy keys are configured', async () => {
    const database = secretDatabase()
    const key = Buffer.alloc(32, 3).toString('base64')
    const legacy = loadConfig({ NODE_ENV: 'production', MYSQL_URL: 'mysql://example', SESSION_SECRET: 'a-session-secret-that-is-long-enough', CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ v1: key }), CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID: 'v1' })
    expect(await resolveRuntimeConfig(database.db, legacy)).toBe(legacy)
    expect(database.query).not.toHaveBeenCalled()
  })
})
