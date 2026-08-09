import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { ApiError } from './errors.js'

export interface AliyunCredentials { accessKeyId: string; accessKeySecret: string }
export interface AlipayCredentials { privateKey: string; alipayPublicKey: string }
export interface CredentialEnvelope { keyId: string; ciphertext: string; iv: string; authTag: string }
interface SmtpSecret { password: string }
interface WebhookSecret { url: string }

function unavailable(message = '阿里云账号凭据暂不可用'): ApiError {
  return new ApiError(503, 'CREDENTIALS_UNAVAILABLE', message)
}

function decodeBase64(value: unknown, expectedLength?: number): Buffer | null {
  if (typeof value !== 'string') return null
  const decoded = Buffer.from(value, 'base64')
  return decoded.toString('base64') === value && (expectedLength === undefined || decoded.length === expectedLength) ? decoded : null
}

function credentials(value: unknown): value is AliyunCredentials {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.accessKeyId === 'string' && typeof candidate.accessKeySecret === 'string'
}

function alipayCredentials(value: unknown): value is AlipayCredentials {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.privateKey === 'string' && typeof candidate.alipayPublicKey === 'string'
}

export class CredentialVault {
  private readonly keys: Map<string, Buffer>

  constructor(encodedKeys: Record<string, string>, private readonly activeKeyId: string) {
    this.keys = new Map()
    for (const [keyId, encodedKey] of Object.entries(encodedKeys)) {
      const key = decodeBase64(encodedKey, 32)
      if (!key) throw new Error('CREDENTIAL_ENCRYPTION_KEYS contains an invalid key')
      this.keys.set(keyId, key)
    }
  }

  encrypt(credentials: AliyunCredentials): CredentialEnvelope {
    return this.encryptValue(credentials)
  }

  private encryptValue(value: object): CredentialEnvelope {
    const key = this.keys.get(this.activeKeyId)
    if (!key) throw unavailable()
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
    return { keyId: this.activeKeyId, ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'), authTag: cipher.getAuthTag().toString('base64') }
  }

  decrypt(envelope: CredentialEnvelope): AliyunCredentials {
    const value = this.decryptValue(envelope)
    if (!credentials(value)) throw unavailable('阿里云账号凭据暂不可用')
    return value
  }

  encryptAlipayCredentials(value: AlipayCredentials): CredentialEnvelope {
    return this.encryptValue(value)
  }

  decryptAlipayCredentials(envelope: CredentialEnvelope): AlipayCredentials {
    const value = this.decryptValue(envelope)
    if (!alipayCredentials(value)) throw unavailable('支付宝密钥暂不可用')
    return value
  }

  encryptSmtpPassword(password: string): CredentialEnvelope {
    return this.encryptValue({ password } satisfies SmtpSecret)
  }

  decryptSmtpPassword(envelope: CredentialEnvelope): string {
    const value = this.decryptValue(envelope)
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof (value as Record<string, unknown>).password !== 'string') throw unavailable('SMTP 密码暂不可用')
    return (value as SmtpSecret).password
  }

  encryptWebhookUrl(url: string): CredentialEnvelope {
    return this.encryptValue({ url } satisfies WebhookSecret)
  }

  decryptWebhookUrl(envelope: CredentialEnvelope): string {
    const value = this.decryptValue(envelope)
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof (value as Record<string, unknown>).url !== 'string') throw unavailable('告警 Webhook 暂不可用')
    return (value as WebhookSecret).url
  }

  private decryptValue(envelope: CredentialEnvelope): unknown {
    try {
      if (!envelope || typeof envelope !== 'object') throw new Error('invalid envelope')
      const key = this.keys.get(envelope.keyId)
      const ciphertext = decodeBase64(envelope.ciphertext)
      const iv = decodeBase64(envelope.iv, 12)
      const authTag = decodeBase64(envelope.authTag, 16)
      if (!key || !ciphertext || !iv || !authTag) throw new Error('invalid envelope')
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(authTag)
      return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'))
    } catch {
      throw unavailable()
    }
  }

  hasKey(keyId: string): boolean {
    return this.keys.has(keyId)
  }
}

export function maskAccessKeyId(value: string): string {
  return value.length <= 8 ? '********' : `${value.slice(0, 4)}${'*'.repeat(Math.max(4, value.length - 8))}${value.slice(-4)}`
}
