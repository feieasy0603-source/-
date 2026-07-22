import { describe, expect, it } from 'vitest'
import { CredentialVault, maskAccessKeyId } from './credential-vault.js'

const keys = { v1: Buffer.alloc(32, 1).toString('base64'), v2: Buffer.alloc(32, 2).toString('base64') }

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

  it('rejects tampered ciphertext without leaking credential detail', () => {
    const vault = new CredentialVault(keys, 'v1')
    const envelope = vault.encrypt({ accessKeyId: 'LTAI-test-id', accessKeySecret: 'secret-value' })
    envelope.ciphertext = `${envelope.ciphertext.slice(0, -2)}AA`
    expect(() => vault.decrypt(envelope)).toThrow(expect.objectContaining({ code: 'CREDENTIALS_UNAVAILABLE', status: 503 }))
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
})
