import { describe, expect, it } from 'vitest'
import { createSessionToken, hashPassword, hashSessionToken, LoginAttemptLimiter, verifyPassword } from './auth.js'

describe('server authentication primitives', () => {
  it('verifies a scrypt password and rejects a different password', async () => {
    const encoded = await hashPassword('correct horse battery staple')
    expect(await verifyPassword('correct horse battery staple', encoded)).toBe(true)
    expect(await verifyPassword('wrong password', encoded)).toBe(false)
  })

  it('creates non-reversible session token hashes', () => {
    const token = createSessionToken()
    expect(token).toHaveLength(64)
    expect(hashSessionToken(token)).not.toBe(token)
    expect(hashSessionToken(token)).toBe(hashSessionToken(token))
  })

  it('limits repeated login attempts within a window', () => {
    const limiter = new LoginAttemptLimiter(2, 60_000)
    expect(limiter.allow('127.0.0.1', 1000)).toBe(true)
    expect(limiter.allow('127.0.0.1', 1001)).toBe(true)
    expect(limiter.allow('127.0.0.1', 1002)).toBe(false)
    expect(limiter.allow('127.0.0.1', 61_001)).toBe(true)
  })

  it('bounds stored keys and frees capacity after entries expire', () => {
    const limiter = new LoginAttemptLimiter(1, 100, 2)
    expect(limiter.allow('first', 0)).toBe(true)
    expect(limiter.allow('second', 0)).toBe(true)
    expect(limiter.allow('third', 0)).toBe(false)
    expect(limiter.allow('third', 101)).toBe(true)
  })
})
