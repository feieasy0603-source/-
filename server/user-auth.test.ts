import { describe, expect, it, vi } from 'vitest'
import {
  authenticateUser,
  issueVerificationCode,
  registerUser,
  resetPassword,
  verifyEmailCode,
  MySqlUserAuthRepository,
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
  async replaceCode(userId: number, purpose: VerificationPurpose, codeHash: string, expiresAt: Date) {
    this.codes = this.codes.filter(code => code.userId !== userId || code.purpose !== purpose || code.consumedAt)
    const code: VerificationCode = { id: this.codes.length + 1, userId, purpose, codeHash, expiresAt, attempts: 0, consumedAt: null }
    this.codes.push(code)
    return code
  }
  async findLatestCode(userId: number, purpose: VerificationPurpose) {
    return [...this.codes].reverse().find(code => code.userId === userId && code.purpose === purpose) ?? null
  }
  async incrementCodeAttempts(codeId: number) {
    const code = this.codes.find(item => item.id === codeId)
    if (code && !code.consumedAt && code.attempts < 5) code.attempts += 1
  }
  async consumeCode(codeId: number, consumedAt: Date) {
    const code = this.codes.find(item => item.id === codeId)
    if (!code || code.consumedAt || code.attempts >= 5 || code.expiresAt <= consumedAt) return false
    code.consumedAt = consumedAt
    return true
  }
  async consumeCodeAndActivateUser(codeId: number, userId: number, consumedAt: Date) {
    if (!(await this.consumeCode(codeId, consumedAt))) return false
    await this.activateUser(userId, consumedAt)
    return true
  }
  async consumeCodeAndResetPassword(codeId: number, userId: number, passwordHash: string, consumedAt: Date) {
    if (!(await this.consumeCode(codeId, consumedAt))) return false
    this.users.find(item => item.id === userId)!.passwordHash = passwordHash
    this.revokedUserIds.push(userId)
    return true
  }
}

describe('customer authentication', () => {
  it('accepts eight-character passwords and rejects shorter values', async () => {
    const repository = new MemoryUserRepository()
    await expect(registerUser(repository, 'customer@example.com', 'passw0rd')).resolves.toMatchObject({ email: 'customer@example.com' })
    await expect(registerUser(new MemoryUserRepository(), 'short@example.com', 'short7!')).rejects.toMatchObject({ code: 'WEAK_PASSWORD', message: '密码至少需要 8 个字符' })
  })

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

  it('allows only one concurrent password reset to consume a code', async () => {
    const repository = new MemoryUserRepository()
    const user = await registerUser(repository, 'customer@example.com', 'correct horse battery staple')
    await repository.activateUser(user.id, new Date())
    const code = await issueVerificationCode(repository, user.email, 'reset_password', 'secret', new Date('2026-07-21T10:00:00Z'), () => '123456')

    const results = await Promise.allSettled([
      resetPassword(repository, user.email, code, 'first replacement password', 'secret', new Date('2026-07-21T10:05:00Z')),
      resetPassword(repository, user.email, code, 'second replacement password', 'secret', new Date('2026-07-21T10:05:00Z')),
    ])

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected').map(result => (result as PromiseRejectedResult).reason.code)).toEqual(['CODE_ALREADY_USED'])
    expect(repository.revokedUserIds).toEqual([user.id])
  })

  it('reports a lost conditional update as an already consumed code', async () => {
    const db = { query: async () => [{ affectedRows: 0 }, []] } as never
    const repository = new MySqlUserAuthRepository(db)

    await expect(repository.consumeCode(7, new Date())).resolves.toBe(false)
  })

  it('rolls back code consumption when account activation cannot commit', async () => {
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      query: vi.fn()
        .mockResolvedValueOnce([{ affectedRows: 1 }, []])
        .mockResolvedValueOnce([{ affectedRows: 0 }, []]),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
    }
    const repository = new MySqlUserAuthRepository({ getConnection: async () => connection } as never)

    await expect(repository.consumeCodeAndActivateUser(7, 9, new Date('2026-07-21T10:00:00Z'))).resolves.toBe(false)
    expect(connection.rollback).toHaveBeenCalledOnce()
    expect(connection.commit).not.toHaveBeenCalled()
  })

  it('synchronizes a linked administrator password and revokes both session types', async () => {
    const statements: string[] = []
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string) => {
        statements.push(sql)
        if (sql.startsWith('UPDATE verification_codes')) return [{ affectedRows: 1 }, []]
        if (sql.startsWith('SELECT admin_id')) return [[{ admin_id: 4 }], []]
        return [{ affectedRows: 1 }, []]
      }),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
    }
    const repository = new MySqlUserAuthRepository({ getConnection: async () => connection } as never)

    await expect(repository.consumeCodeAndResetPassword(7, 9, 'replacement-hash', new Date('2026-07-21T10:00:00Z'))).resolves.toBe(true)

    expect(statements).toEqual(expect.arrayContaining([
      expect.stringContaining('UPDATE users SET password_hash'),
      expect.stringContaining('UPDATE user_sessions SET revoked_at'),
      expect.stringContaining('UPDATE admins SET password_hash'),
      expect.stringContaining('UPDATE sessions SET revoked_at'),
    ]))
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it('rejects oversized credential input before password hashing', async () => {
    const repository = new MemoryUserRepository()
    await expect(registerUser(repository, `${'a'.repeat(250)}@example.com`, 'correct horse battery staple')).rejects.toMatchObject({ code: 'INVALID_EMAIL' })
    await expect(registerUser(repository, 'customer@example.com', 'x'.repeat(1025))).rejects.toMatchObject({ code: 'WEAK_PASSWORD' })
  })
})
