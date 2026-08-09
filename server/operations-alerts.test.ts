import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { CredentialVault } from './credential-vault.js'
import { OperationsAlertService } from './operations-alerts.js'

const vault = new CredentialVault({ v1: randomBytes(32).toString('base64') }, 'v1')
const baseRow = { enabled: 0, failure_threshold: 3, backlog_threshold: 100, cooldown_minutes: 30, webhook_key_id: null, webhook_ciphertext: null, webhook_iv: null, webhook_auth_tag: null, last_alert_at: null, last_alert_key: null, last_delivery_error: null, updated_at: '2026-08-09 00:00:00' }

describe('operations alerts', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('encrypts webhook URLs without retaining plaintext', () => {
    const encrypted = vault.encryptWebhookUrl('https://alerts.example.com/hook/secret')
    expect(JSON.stringify(encrypted)).not.toContain('alerts.example.com')
    expect(vault.decryptWebhookUrl(encrypted)).toBe('https://alerts.example.com/hook/secret')
  })

  it('rejects non-HTTPS webhook destinations', async () => {
    const db = { query: vi.fn(async () => [[baseRow], []]) } as unknown as Pool
    await expect(new OperationsAlertService(db, vault).update({ webhookUrl: 'http://alerts.example.com/hook' }, 1)).rejects.toMatchObject({ code: 'INVALID_WEBHOOK_URL' })
  })

  it('sends a redacted test payload to the encrypted destination', async () => {
    const secret = vault.encryptWebhookUrl('https://alerts.example.com/hook')
    const row = { ...baseRow, webhook_key_id: secret.keyId, webhook_ciphertext: secret.ciphertext, webhook_iv: secret.iv, webhook_auth_tag: secret.authTag }
    const db = { query: vi.fn(async () => [[row], []]) } as unknown as Pool
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    await new OperationsAlertService(db, vault).test()
    expect(fetchMock).toHaveBeenCalledWith('https://alerts.example.com/hook', expect.objectContaining({ method: 'POST', body: expect.stringContaining('operations.alert.test') }))
  })
})
