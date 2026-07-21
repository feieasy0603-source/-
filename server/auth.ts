import { createHmac, randomBytes, scrypt as nodeScrypt, timingSafeEqual } from 'node:crypto'
function scrypt(password: string, salt: Buffer, length: number, options: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => nodeScrypt(password, salt, length, options, (error, derived) => error ? reject(error) : resolve(derived as Buffer)))
}
const keyLength = 64
const cost = 16384
const blockSize = 8
const parallelization = 1

export class LoginAttemptLimiter {
  private readonly attempts = new Map<string, { count: number; resetAt: number }>()
  constructor(private readonly maxAttempts = 10, private readonly windowMs = 15 * 60_000, private readonly maxKeys = 10_000) {}
  allow(key: string, now = Date.now()): boolean {
    let current = this.attempts.get(key)
    if (current && current.resetAt <= now) {
      this.attempts.delete(key)
      current = undefined
    }
    if (!current) {
      for (const [storedKey, attempt] of this.attempts) if (attempt.resetAt <= now) this.attempts.delete(storedKey)
      if (this.attempts.size >= this.maxKeys) return false
      this.attempts.set(key, { count: 1, resetAt: now + this.windowMs })
      return true
    }
    if (current.count >= this.maxAttempts) return false
    current.count += 1
    return true
  }
  clear(key: string): void { this.attempts.delete(key) }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const derived = (await scrypt(password, salt, keyLength, { N: cost, r: blockSize, p: parallelization })) as Buffer
  return `scrypt$${cost}$${blockSize}$${parallelization}$${salt.toString('hex')}$${derived.toString('hex')}`
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  try {
    const [algorithm, costText, blockText, parallelText, saltHex, hashHex] = encoded.split('$')
    if (algorithm !== 'scrypt' || !costText || !blockText || !parallelText || !saltHex || !hashHex) return false
    const salt = Buffer.from(saltHex, 'hex')
    const expected = Buffer.from(hashHex, 'hex')
    const derived = (await scrypt(password, salt, expected.length, { N: Number(costText), r: Number(blockText), p: Number(parallelText) })) as Buffer
    return derived.length === expected.length && timingSafeEqual(derived, expected)
  } catch {
    return false
  }
}

export function createSessionToken(): string {
  return randomBytes(32).toString('hex')
}

export function hashSessionToken(token: string, secret = 'development-session-secret'): string {
  return createHmac('sha256', secret).update(token).digest('hex')
}
