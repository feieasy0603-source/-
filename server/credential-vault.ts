import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { ApiError } from './errors.js'

export interface AliyunCredentials { accessKeyId: string; accessKeySecret: string }
export interface CredentialEnvelope { keyId: string; ciphertext: string; iv: string; authTag: string }

function unavailable(): ApiError {
  return new ApiError(503, 'CREDENTIALS_UNAVAILABLE', '阿里云账号凭据暂不可用')
}

function decodeKey(value: unknown): Buffer | null {
  if (typeof value !== 'string') return null
  const key = Buffer.from(value, 'base64')
  return key.length === 32 && key.toString('base64') === value ? key : null
}

function credentials(value: unknown): value is AliyunCredentials {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.accessKeyId === 'string' && typeof candidate.accessKeySecret === 'string'
}

export class CredentialVault {
  private readonly keys: Map<string, Buffer>

  constructor(encodedKeys: Record<string, string>, private readonly activeKeyId: string) {
    this.keys = new Map()
    for (const [keyId, encodedKey] of Object.entries(encodedKeys)) {
      const key = decodeKey(encodedKey)
      if (!key) throw new Error('CREDENTIAL_ENCRYPTION_KEYS contains an invalid key')
      this.keys.set(keyId, key)
    }
  }

  encrypt(credentials: AliyunCredentials): CredentialEnvelope {
    const key = this.keys.get(this.activeKeyId)
    if (!key) throw unavailable()
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()])
    return { keyId: this.activeKeyId, ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'), authTag: cipher.getAuthTag().toString('base64') }
  }

  decrypt(envelope: CredentialEnvelope): AliyunCredentials {
    try {
      if (!envelope || typeof envelope !== 'object') throw new Error('invalid envelope')
      const key = this.keys.get(envelope.keyId)
      if (!key || typeof envelope.ciphertext !== 'string' || typeof envelope.iv !== 'string' || typeof envelope.authTag !== 'string') throw new Error('invalid envelope')
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'))
      decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'))
      const value = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8'))
      if (!credentials(value)) throw new Error('invalid credentials')
      return value
    } catch {
      throw unavailable()
    }
  }
}

export function maskAccessKeyId(value: string): string {
  return value.length <= 8 ? '********' : `${value.slice(0, 4)}${'*'.repeat(Math.max(4, value.length - 8))}${value.slice(-4)}`
}
