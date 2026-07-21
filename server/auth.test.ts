import { describe, expect, it } from 'vitest'
import { createSessionToken, hashPassword, hashSessionToken, verifyPassword } from './auth.js'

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
})
