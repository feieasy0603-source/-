import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { hashPassword, verifyPassword } from './auth.js'

export type UserStatus = 'pending' | 'active' | 'disabled'
export type VerificationPurpose = 'verify_email' | 'reset_password'

export interface StoredUser {
  id: number
  publicId: string
  customerId: number
  email: string
  passwordHash: string
  status: UserStatus
  emailVerifiedAt: Date | null
}

export interface VerificationCode {
  id: number
  userId: number
  purpose: VerificationPurpose
  codeHash: string
  expiresAt: Date
  attempts: number
  consumedAt: Date | null
}

export interface UserAuthRepository {
  findUserByEmail(email: string): Promise<StoredUser | null>
  createUser(email: string, passwordHash: string): Promise<StoredUser>
  activateUser(userId: number, verifiedAt: Date): Promise<void>
  updatePasswordAndRevokeSessions(userId: number, passwordHash: string): Promise<void>
  replaceCode(userId: number, purpose: VerificationPurpose, codeHash: string, expiresAt: Date): Promise<VerificationCode>
  findLatestCode(userId: number, purpose: VerificationPurpose): Promise<VerificationCode | null>
  incrementCodeAttempts(codeId: number): Promise<void>
  consumeCode(codeId: number, consumedAt: Date): Promise<void>
}

export class UserAuthError extends Error {
  constructor(public readonly code: string, message: string) { super(message) }
}

function normalizeEmail(email: string): string { return email.trim().toLowerCase() }
function validateCredentials(email: string, password: string): void {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserAuthError('INVALID_EMAIL', '邮箱格式无效')
  if (password.length < 12) throw new UserAuthError('WEAK_PASSWORD', '密码至少需要 12 个字符')
}
function codeHash(code: string, secret: string): Buffer { return createHmac('sha256', secret).update(code).digest() }
function assertCode(code: string): void { if (!/^\d{6}$/.test(code)) throw new UserAuthError('INVALID_CODE', '验证码无效') }

export async function registerUser(repository: UserAuthRepository, emailInput: string, password: string): Promise<StoredUser> {
  const email = normalizeEmail(emailInput)
  validateCredentials(email, password)
  if (await repository.findUserByEmail(email)) throw new UserAuthError('EMAIL_TAKEN', '该邮箱已注册')
  return repository.createUser(email, await hashPassword(password))
}

export async function authenticateUser(repository: UserAuthRepository, emailInput: string, password: string): Promise<StoredUser> {
  const user = await repository.findUserByEmail(normalizeEmail(emailInput))
  if (!user || !(await verifyPassword(password, user.passwordHash))) throw new UserAuthError('INVALID_CREDENTIALS', '邮箱或密码错误')
  if (user.status === 'pending') throw new UserAuthError('EMAIL_NOT_VERIFIED', '请先完成邮箱验证')
  if (user.status !== 'active') throw new UserAuthError('ACCOUNT_DISABLED', '账号已停用')
  return user
}

export async function issueVerificationCode(repository: UserAuthRepository, emailInput: string, purpose: VerificationPurpose, secret: string, now = new Date(), generate = () => String(randomInt(0, 1_000_000)).padStart(6, '0')): Promise<string> {
  const user = await repository.findUserByEmail(normalizeEmail(emailInput))
  if (!user) throw new UserAuthError('USER_NOT_FOUND', '账号不存在')
  const code = generate()
  assertCode(code)
  await repository.replaceCode(user.id, purpose, codeHash(code, secret).toString('hex'), new Date(now.getTime() + 10 * 60_000))
  return code
}

export async function verifyEmailCode(repository: UserAuthRepository, emailInput: string, code: string, purpose: VerificationPurpose, secret: string, now = new Date()): Promise<StoredUser> {
  assertCode(code)
  const user = await repository.findUserByEmail(normalizeEmail(emailInput))
  if (!user) throw new UserAuthError('INVALID_CODE', '验证码无效')
  const stored = await repository.findLatestCode(user.id, purpose)
  if (!stored) throw new UserAuthError('INVALID_CODE', '验证码无效')
  if (stored.consumedAt) throw new UserAuthError('CODE_ALREADY_USED', '验证码已使用')
  if (stored.expiresAt.getTime() <= now.getTime()) throw new UserAuthError('CODE_EXPIRED', '验证码已过期')
  if (stored.attempts >= 5) throw new UserAuthError('CODE_ATTEMPTS_EXCEEDED', '验证码尝试次数过多')
  const actual = codeHash(code, secret)
  const expected = Buffer.from(stored.codeHash, 'hex')
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    await repository.incrementCodeAttempts(stored.id)
    throw new UserAuthError('INVALID_CODE', '验证码无效')
  }
  await repository.consumeCode(stored.id, now)
  if (purpose === 'verify_email' && user.status === 'pending') {
    await repository.activateUser(user.id, now)
    user.status = 'active'
    user.emailVerifiedAt = now
  }
  return user
}

export async function resetPassword(repository: UserAuthRepository, email: string, code: string, password: string, secret: string, now = new Date()): Promise<void> {
  const normalized = normalizeEmail(email)
  validateCredentials(normalized, password)
  const user = await verifyEmailCode(repository, normalized, code, 'reset_password', secret, now)
  await repository.updatePasswordAndRevokeSessions(user.id, await hashPassword(password))
}

interface UserRow extends RowDataPacket { id: number; public_id: string; customer_id: number; email: string; password_hash: string; status: UserStatus; email_verified_at: Date | null }
interface CodeRow extends RowDataPacket { id: number; user_id: number; purpose: VerificationPurpose; code_hash: string; expires_at: Date; attempts: number; consumed_at: Date | null }

export class MySqlUserAuthRepository implements UserAuthRepository {
  constructor(private readonly db: Pool) {}
  async findUserByEmail(email: string): Promise<StoredUser | null> {
    const [rows] = await this.db.query<UserRow[]>('SELECT id, public_id, customer_id, email, password_hash, status, email_verified_at FROM users WHERE email = ? LIMIT 1', [email])
    return rows[0] ? this.user(rows[0]) : null
  }
  async createUser(email: string, passwordHash: string): Promise<StoredUser> {
    const connection = await this.db.getConnection()
    try {
      await connection.beginTransaction()
      const customerPublicId = `customer-${randomUUID()}`
      const [customer] = await connection.query<ResultSetHeader>('INSERT INTO customers (public_id, name, company, email, phone, status) VALUES (?, ?, ?, ?, ?, ?)', [customerPublicId, email.split('@')[0], '', email, '', 'active'])
      const publicId = `user-${randomUUID()}`
      const [result] = await connection.query<ResultSetHeader>("INSERT INTO users (public_id, customer_id, email, password_hash, status) VALUES (?, ?, ?, ?, 'pending')", [publicId, customer.insertId, email, passwordHash])
      await connection.commit()
      return { id: result.insertId, publicId, customerId: customer.insertId, email, passwordHash, status: 'pending', emailVerifiedAt: null }
    } catch (error) {
      await connection.rollback()
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw new UserAuthError('EMAIL_TAKEN', '该邮箱已注册')
      throw error
    } finally { connection.release() }
  }
  async activateUser(userId: number, verifiedAt: Date): Promise<void> { await this.db.query("UPDATE users SET status='active', email_verified_at=? WHERE id=?", [verifiedAt, userId]) }
  async updatePasswordAndRevokeSessions(userId: number, passwordHash: string): Promise<void> {
    const connection = await this.db.getConnection()
    try {
      await connection.beginTransaction()
      await connection.query('UPDATE users SET password_hash=? WHERE id=?', [passwordHash, userId])
      await connection.query('UPDATE user_sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE user_id=? AND revoked_at IS NULL', [userId])
      await connection.commit()
    } catch (error) {
      await connection.rollback()
      throw error
    } finally { connection.release() }
  }
  async replaceCode(userId: number, purpose: VerificationPurpose, hash: string, expiresAt: Date): Promise<VerificationCode> {
    await this.db.query('UPDATE verification_codes SET consumed_at=UTC_TIMESTAMP(6) WHERE user_id=? AND purpose=? AND consumed_at IS NULL', [userId, purpose])
    const [result] = await this.db.query<ResultSetHeader>('INSERT INTO verification_codes (user_id, purpose, code_hash, expires_at) VALUES (?, ?, ?, ?)', [userId, purpose, hash, expiresAt])
    return { id: result.insertId, userId, purpose, codeHash: hash, expiresAt, attempts: 0, consumedAt: null }
  }
  async findLatestCode(userId: number, purpose: VerificationPurpose): Promise<VerificationCode | null> {
    const [rows] = await this.db.query<CodeRow[]>('SELECT id, user_id, purpose, code_hash, expires_at, attempts, consumed_at FROM verification_codes WHERE user_id=? AND purpose=? ORDER BY id DESC LIMIT 1', [userId, purpose])
    const row = rows[0]
    return row ? { id: row.id, userId: row.user_id, purpose: row.purpose, codeHash: row.code_hash, expiresAt: new Date(row.expires_at), attempts: row.attempts, consumedAt: row.consumed_at ? new Date(row.consumed_at) : null } : null
  }
  async incrementCodeAttempts(codeId: number): Promise<void> { await this.db.query('UPDATE verification_codes SET attempts=attempts+1 WHERE id=?', [codeId]) }
  async consumeCode(codeId: number, consumedAt: Date): Promise<void> { await this.db.query('UPDATE verification_codes SET consumed_at=? WHERE id=? AND consumed_at IS NULL', [consumedAt, codeId]) }
  private user(row: UserRow): StoredUser { return { id: row.id, publicId: row.public_id, customerId: row.customer_id, email: row.email, passwordHash: row.password_hash, status: row.status, emailVerifiedAt: row.email_verified_at ? new Date(row.email_verified_at) : null } }
}
