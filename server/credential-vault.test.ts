import { createCipheriv } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CredentialVault, maskAccessKeyId } from './credential-vault.js'

const keys = { v1: Buffer.alloc(32, 1).toString('base64'), v2: Buffer.alloc(32, 2).toString('base64') }

function expectUnavailable(vault: CredentialVault, envelope: { keyId: string; ciphertext: string; iv: string; authTag: string }) {
  let caught: unknown
  try {
    vault.decrypt(envelope)
  } catch (error) {
    caught = error
  }
  expect(caught).toMatchObject({ code: 'CREDENTIALS_UNAVAILABLE', status: 503, message: '阿里云账号凭据暂不可用' })
  expect(String(caught)).not.toContain(envelope.ciphertext)
  expect(String(caught)).not.toContain(envelope.iv)
  expect(String(caught)).not.toContain(envelope.authTag)
}

function encryptWithLengths(ivLength: number, authTagLength: number) {
  const iv = Buffer.alloc(ivLength, 3)
  const cipher = createCipheriv('aes-256-gcm', Buffer.alloc(32, 1), iv, { authTagLength })
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ accessKeyId: 'LTAI-test-id', accessKeySecret: 'secret-value' })), cipher.final()])
  return { keyId: 'v1', ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'), authTag: cipher.getAuthTag().toString('base64') }
}

describe('Aliyun credential vault', () => {
  it('encrypts credentials with the active key and decrypts them', () => {
    const vault = new CredentialVault(keys, 'v2')
    const first = vault.encrypt({ accessKeyId: 'LTAI-test-id', accessKeySecret: 'secret-value' })
    const second = vault.encrypt({ accessKeyId: 'LTAI-test-id', accessKeySecret: 'secret-value' })
    expect(first.keyId).toBe('v2')
    expect(first.ciphertext).not.toContain('LTAI-test-id')
    expect(first.iv).not.toBe(second.iv)
    expect(vault.decrypt(first)).toEqual({ accessKeyId: 'LTAI-test-id', accessKeySecret: 'secret-value' })
  })

  it('encrypts SMTP passwords without exposing them in the envelope', () => {
    const vault = new CredentialVault(keys, 'v1')
    const envelope = vault.encryptSmtpPassword('smtp-secret-value')
    expect(envelope.ciphertext).not.toContain('smtp-secret-value')
    expect(vault.decryptSmtpPassword(envelope)).toBe('smtp-secret-value')
  })

  it('rejects tampered ciphertext without leaking credential detail', () => {
    const vault = new CredentialVault(keys, 'v1')
    const envelope = vault.encrypt({ accessKeyId: 'LTAI-test-id', accessKeySecret: 'secret-value' })
    envelope.ciphertext = `${envelope.ciphertext.slice(0, -2)}AA`
    expect(() => vault.decrypt(envelope)).toThrow(expect.objectContaining({ code: 'CREDENTIALS_UNAVAILABLE', status: 503 }))
  })

  it.each([
    ['ciphertext whitespace', (envelope: { ciphertext: string }) => { envelope.ciphertext += ' ' }],
    ['iv whitespace', (envelope: { iv: string }) => { envelope.iv += '\n' }],
    ['unpadded auth tag', (envelope: { authTag: string }) => { envelope.authTag = envelope.authTag.replace(/=+$/, '') }],
  ])('rejects non-canonical base64 in %s', (_label, mutate) => {
    const vault = new CredentialVault(keys, 'v1')
    const envelope = vault.encrypt({ accessKeyId: 'LTAI-test-id', accessKeySecret: 'secret-value' })
    mutate(envelope)
    expectUnavailable(vault, envelope)
  })

  it.each([
    ['11-byte IV', 11, 16],
    ['12-byte authentication tag', 12, 12],
  ])('rejects an envelope with a %s', (_label, ivLength, authTagLength) => {
    const vault = new CredentialVault(keys, 'v1')
    const envelope = encryptWithLengths(ivLength, authTagLength)
    expectUnavailable(vault, envelope)
  })

  it('rejects malformed key rings without leaking key material', () => {
    const malformedKey = 'not-a-base64-key'
    expect(() => new CredentialVault({ v1: malformedKey }, 'v1')).toThrow('CREDENTIAL_ENCRYPTION_KEYS contains an invalid key')
    try {
      new CredentialVault({ v1: malformedKey }, 'v1')
    } catch (error) {
      expect(String(error)).not.toContain(malformedKey)
    }
  })

  it('masks access key ids', () => {
    expect(maskAccessKeyId('LTAI1234567890')).toBe('LTAI******7890')
    expect(maskAccessKeyId('short')).toBe('********')
  })

  it('reports key availability without returning key material', () => {
    const vault = new CredentialVault(keys, 'v1')
    expect(vault.hasKey('v1')).toBe(true)
    expect(vault.hasKey('missing')).toBe(false)
  })
})
