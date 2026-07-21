import { describe, expect, it } from 'vitest'
import {
  authenticateUser,
  issueVerificationCode,
  registerUser,
  resetPassword,
  verifyEmailCode,
  type StoredUser,
  type UserAuthRepository,
  type VerificationCode,
  type VerificationPurpose,
} from './user-auth.js'

class MemoryUserRepository implements UserAuthRepository {
  users: StoredUser[] = []
  codes: VerificationCode[] = []
  revokedUserIds: number[] = []

  async findUserByEmail(email: string) { return this.users.find(user => user.email === email) ?? null }
  async createUser(email: string, passwordHash: string) {
    const user: StoredUser = { id: this.users.length + 1, publicId: `user-${this.users.length + 1}`, customerId: this.users.length + 1, email, passwordHash, status: 'pending', emailVerifiedAt: null }
    this.users.push(user)
    return user
  }
  async activateUser(userId: number, verifiedAt: Date) {
    const user = this.users.find(item => item.id === userId)!
    user.status = 'active'
    user.emailVerifiedAt = verifiedAt
  }
  async updatePasswordAndRevokeSessions(userId: number, passwordHash: string) { this.users.find(item => item.id === userId)!.passwordHash = passwordHash; this.revokedUserIds.push(userId) }
  async replaceCode(userId: number, purpose: VerificationPurpose, codeHash: string, expiresAt: Date) {
    this.codes = this.codes.filter(code => code.userId !== userId || code.purpose !== purpose || code.consumedAt)
    const code: VerificationCode = { id: this.codes.length + 1, userId, purpose, codeHash, expiresAt, attempts: 0, consumedAt: null }
    this.codes.push(code)
    return code
  }
  async findLatestCode(userId: number, purpose: VerificationPurpose) {
    return [...this.codes].reverse().find(code => code.userId === userId && code.purpose === purpose) ?? null
  }
  async incrementCodeAttempts(codeId: number) { this.codes.find(code => code.id === codeId)!.attempts += 1 }
  async consumeCode(codeId: number, consumedAt: Date) { this.codes.find(code => code.id === codeId)!.consumedAt = consumedAt }
}

describe('customer authentication', () => {
  it('normalizes a unique email and rejects a duplicate', async () => {
    const repository = new MemoryUserRepository()
    await registerUser(repository, ' Customer@Example.com ', 'correct horse battery staple')

    await expect(registerUser(repository, 'customer@example.com', 'another strong password')).rejects.toMatchObject({ code: 'EMAIL_TAKEN' })
    expect(repository.users[0].email).toBe('customer@example.com')
  })

  it('requires email verification before login', async () => {
    const repository = new MemoryUserRepository()
    await registerUser(repository, 'customer@example.com', 'correct horse battery staple')

    await expect(authenticateUser(repository, 'customer@example.com', 'correct horse battery staple')).rejects.toMatchObject({ code: 'EMAIL_NOT_VERIFIED' })
    const code = await issueVerificationCode(repository, 'customer@example.com', 'verify_email', 'secret', new Date('2026-07-21T10:00:00Z'), () => '123456')
    await verifyEmailCode(repository, 'customer@example.com', code, 'verify_email', 'secret', new Date('2026-07-21T10:05:00Z'))

    await expect(authenticateUser(repository, 'CUSTOMER@example.com', 'correct horse battery staple')).resolves.toMatchObject({ status: 'active' })
  })

  it('expires codes and limits invalid attempts', async () => {
    const repository = new MemoryUserRepository()
    await registerUser(repository, 'customer@example.com', 'correct horse battery staple')
    await issueVerificationCode(repository, 'customer@example.com', 'verify_email', 'secret', new Date('2026-07-21T10:00:00Z'), () => '123456')

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(verifyEmailCode(repository, 'customer@example.com', '000000', 'verify_email', 'secret', new Date('2026-07-21T10:01:00Z'))).rejects.toMatchObject({ code: 'INVALID_CODE' })
    }
    await expect(verifyEmailCode(repository, 'customer@example.com', '123456', 'verify_email', 'secret', new Date('2026-07-21T10:02:00Z'))).rejects.toMatchObject({ code: 'CODE_ATTEMPTS_EXCEEDED' })

    await issueVerificationCode(repository, 'customer@example.com', 'verify_email', 'secret', new Date('2026-07-21T11:00:00Z'), () => '654321')
    await expect(verifyEmailCode(repository, 'customer@example.com', '654321', 'verify_email', 'secret', new Date('2026-07-21T11:10:01Z'))).rejects.toMatchObject({ code: 'CODE_EXPIRED' })
  })

  it('resets a password only with a valid reset code', async () => {
    const repository = new MemoryUserRepository()
    const user = await registerUser(repository, 'customer@example.com', 'correct horse battery staple')
    await repository.activateUser(user.id, new Date())
    const code = await issueVerificationCode(repository, user.email, 'reset_password', 'secret', new Date('2026-07-21T10:00:00Z'), () => '123456')

    await resetPassword(repository, user.email, code, 'new correct horse battery staple', 'secret', new Date('2026-07-21T10:05:00Z'))

    await expect(authenticateUser(repository, user.email, 'new correct horse battery staple')).resolves.toMatchObject({ id: user.id })
    expect(repository.revokedUserIds).toEqual([user.id])
    await expect(resetPassword(repository, user.email, code, 'one more password value', 'secret', new Date('2026-07-21T10:06:00Z'))).rejects.toMatchObject({ code: 'CODE_ALREADY_USED' })
  })
})
