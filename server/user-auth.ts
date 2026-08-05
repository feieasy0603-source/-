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
  replaceCode(userId: number, purpose: VerificationPurpose, codeHash: string, expiresAt: Date): Promise<VerificationCode>
  findLatestCode(userId: number, purpose: VerificationPurpose): Promise<VerificationCode | null>
  incrementCodeAttempts(codeId: number): Promise<void>
  consumeCode(codeId: number, consumedAt: Date): Promise<boolean>
  consumeCodeAndActivateUser(codeId: number, userId: number, consumedAt: Date): Promise<boolean>
  consumeCodeAndResetPassword(codeId: number, userId: number, passwordHash: string, consumedAt: Date): Promise<boolean>
}

export class UserAuthError extends Error {
  constructor(public readonly code: string, message: string) { super(message) }
}

function normalizeEmail(email: string): string { return email.trim().toLowerCase() }
function lookupEmail(email: string): string | null {
  const normalized = normalizeEmail(email)
  return normalized && normalized.length <= 254 ? normalized : null
}
function validateCredentials(email: string, password: string): void {
  if (email.length > 254) throw new UserAuthError('INVALID_EMAIL', '邮箱格式无效')
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserAuthError('INVALID_EMAIL', '邮箱格式无效')
  if (password.length < 8) throw new UserAuthError('WEAK_PASSWORD', '密码至少需要 8 个字符')
  if (password.length > 1024) throw new UserAuthError('WEAK_PASSWORD', '密码不能超过 1024 个字符')
}
function codeHash(code: string, secret: string): Buffer { return createHmac('sha256', secret).update(code).digest() }
function assertCode(code: string): void { if (!/^\d{6}$/.test(code)) throw new UserAuthError('INVALID_CODE', '验证码无效') }

interface PendingRegistrationRow extends RowDataPacket { email: string; password_hash: string; code_hash: string; expires_at: Date; attempts: number }

export async function beginRegistration(db: Pool, emailInput: string, password: string, secret: string, now = new Date(), generate = () => String(randomInt(0, 1_000_000)).padStart(6, '0')): Promise<{ email: string; code: string }> {
  const email = normalizeEmail(emailInput)
  validateCredentials(email, password)
  const [users] = await db.query<RowDataPacket[]>('SELECT id FROM users WHERE email=? LIMIT 1', [email])
  if (users[0]) throw new UserAuthError('EMAIL_TAKEN', '该邮箱已注册')
  const code = generate(); assertCode(code)
  const passwordHash = await hashPassword(password)
  await db.query('INSERT INTO pending_registrations (email, password_hash, code_hash, expires_at, attempts) VALUES (?, ?, ?, ?, 0) ON DUPLICATE KEY UPDATE password_hash=VALUES(password_hash), code_hash=VALUES(code_hash), expires_at=VALUES(expires_at), attempts=0', [email, passwordHash, codeHash(code, secret).toString('hex'), new Date(now.getTime() + 10 * 60_000)])
  return { email, code }
}

export async function resendRegistrationCode(db: Pool, emailInput: string, secret: string, now = new Date(), generate = () => String(randomInt(0, 1_000_000)).padStart(6, '0')): Promise<string | null> {
  const email = lookupEmail(emailInput)
  if (!email) return null
  const [users] = await db.query<RowDataPacket[]>('SELECT id FROM users WHERE email=? LIMIT 1', [email])
  if (users[0]) return null
  const code = generate(); assertCode(code)
  const [updated] = await db.query<ResultSetHeader>('UPDATE pending_registrations SET code_hash=?, expires_at=?, attempts=0 WHERE email=?', [codeHash(code, secret).toString('hex'), new Date(now.getTime() + 10 * 60_000), email])
  return updated.affectedRows === 1 ? code : null
}

export async function completeRegistration(db: Pool, emailInput: string, code: string, secret: string, now = new Date()): Promise<StoredUser> {
  assertCode(code)
  const email = lookupEmail(emailInput)
  if (!email) throw new UserAuthError('INVALID_CODE', '验证码无效')
  const connection = await db.getConnection()
  try {
    await connection.beginTransaction()
    const [rows] = await connection.query<PendingRegistrationRow[]>('SELECT email, password_hash, code_hash, expires_at, attempts FROM pending_registrations WHERE email=? LIMIT 1 FOR UPDATE', [email])
    const pending = rows[0]
    if (!pending) { await connection.rollback(); throw new UserAuthError('INVALID_CODE', '验证码无效') }
    if (pending.expires_at.getTime() <= now.getTime()) { await connection.rollback(); throw new UserAuthError('CODE_EXPIRED', '验证码已过期') }
    if (pending.attempts >= 5) { await connection.rollback(); throw new UserAuthError('CODE_ATTEMPTS_EXCEEDED', '验证码尝试次数过多') }
    const actual = codeHash(code, secret); const expected = Buffer.from(pending.code_hash, 'hex')
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      await connection.query('UPDATE pending_registrations SET attempts=LEAST(attempts+1,5) WHERE email=?', [email])
      await connection.commit()
      throw new UserAuthError('INVALID_CODE', '验证码无效')
    }
    const customerPublicId = `customer-${randomUUID()}`
    const [customer] = await connection.query<ResultSetHeader>('INSERT INTO customers (public_id, name, company, email, phone, status) VALUES (?, ?, ?, ?, ?, ?)', [customerPublicId, email.split('@')[0], '', email, '', 'active'])
    const publicId = `user-${randomUUID()}`
    const [created] = await connection.query<ResultSetHeader>("INSERT INTO users (public_id, customer_id, email, password_hash, status, email_verified_at) VALUES (?, ?, ?, ?, 'active', ?)", [publicId, customer.insertId, email, pending.password_hash, now])
    await connection.query('DELETE FROM pending_registrations WHERE email=?', [email])
    await connection.commit()
    return { id: created.insertId, publicId, customerId: customer.insertId, email, passwordHash: pending.password_hash, status: 'active', emailVerifiedAt: now }
  } catch (error) {
    try { await connection.rollback() } catch { /* transaction may already be closed */ }
    if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw new UserAuthError('EMAIL_TAKEN', '该邮箱已注册')
    throw error
  } finally { connection.release() }
}

export async function registerUser(repository: UserAuthRepository, emailInput: string, password: string): Promise<StoredUser> {
  const email = normalizeEmail(emailInput)
  validateCredentials(email, password)
  if (await repository.findUserByEmail(email)) throw new UserAuthError('EMAIL_TAKEN', '该邮箱已注册')
  return repository.createUser(email, await hashPassword(password))
}

export async function authenticateUser(repository: UserAuthRepository, emailInput: string, password: string): Promise<StoredUser> {
  const email = lookupEmail(emailInput)
  if (!email || password.length > 1024) throw new UserAuthError('INVALID_CREDENTIALS', '邮箱或密码错误')
  const user = await repository.findUserByEmail(email)
  if (!user || !(await verifyPassword(password, user.passwordHash))) throw new UserAuthError('INVALID_CREDENTIALS', '邮箱或密码错误')
  if (user.status === 'pending') throw new UserAuthError('EMAIL_NOT_VERIFIED', '请先完成邮箱验证')
  if (user.status !== 'active') throw new UserAuthError('ACCOUNT_DISABLED', '账号已停用')
  return user
}

export async function issueVerificationCode(repository: UserAuthRepository, emailInput: string, purpose: VerificationPurpose, secret: string, now = new Date(), generate = () => String(randomInt(0, 1_000_000)).padStart(6, '0')): Promise<string> {
  const email = lookupEmail(emailInput)
  const user = email ? await repository.findUserByEmail(email) : null
  if (!user) throw new UserAuthError('USER_NOT_FOUND', '账号不存在')
  const code = generate()
  assertCode(code)
  await repository.replaceCode(user.id, purpose, codeHash(code, secret).toString('hex'), new Date(now.getTime() + 10 * 60_000))
  return code
}

export async function verifyEmailCode(repository: UserAuthRepository, emailInput: string, code: string, purpose: VerificationPurpose, secret: string, now = new Date()): Promise<StoredUser> {
  assertCode(code)
  const email = lookupEmail(emailInput)
  const user = email ? await repository.findUserByEmail(email) : null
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
  const consumed = purpose === 'verify_email' && user.status === 'pending'
    ? await repository.consumeCodeAndActivateUser(stored.id, user.id, now)
    : await repository.consumeCode(stored.id, now)
  if (!consumed) throw new UserAuthError('CODE_ALREADY_USED', '验证码已使用')
  if (purpose === 'verify_email' && user.status === 'pending') {
    user.status = 'active'
    user.emailVerifiedAt = now
  }
  return user
}

export async function resetPassword(repository: UserAuthRepository, email: string, code: string, password: string, secret: string, now = new Date()): Promise<void> {
  const normalized = normalizeEmail(email)
  validateCredentials(normalized, password)
  assertCode(code)
  const user = await repository.findUserByEmail(normalized)
  if (!user) throw new UserAuthError('INVALID_CODE', '验证码无效')
  const stored = await repository.findLatestCode(user.id, 'reset_password')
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
  const passwordHash = await hashPassword(password)
  if (!(await repository.consumeCodeAndResetPassword(stored.id, user.id, passwordHash, now))) throw new UserAuthError('CODE_ALREADY_USED', '验证码已使用')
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
  async consumeCodeAndActivateUser(codeId: number, userId: number, consumedAt: Date): Promise<boolean> {
    const connection = await this.db.getConnection()
    try {
      await connection.beginTransaction()
      const [consumed] = await connection.query<ResultSetHeader>("UPDATE verification_codes SET consumed_at=? WHERE id=? AND user_id=? AND purpose='verify_email' AND consumed_at IS NULL AND attempts<5 AND expires_at>?", [consumedAt, codeId, userId, consumedAt])
      if (consumed.affectedRows !== 1) { await connection.rollback(); return false }
      const [activated] = await connection.query<ResultSetHeader>("UPDATE users SET status='active', email_verified_at=? WHERE id=? AND status='pending'", [consumedAt, userId])
      if (activated.affectedRows !== 1) { await connection.rollback(); return false }
      await connection.commit()
      return true
    } catch (error) {
      await connection.rollback()
      throw error
    } finally { connection.release() }
  }
  async consumeCodeAndResetPassword(codeId: number, userId: number, passwordHash: string, consumedAt: Date): Promise<boolean> {
    const connection = await this.db.getConnection()
    try {
      await connection.beginTransaction()
      const [consumed] = await connection.query<ResultSetHeader>("UPDATE verification_codes SET consumed_at=? WHERE id=? AND user_id=? AND purpose='reset_password' AND consumed_at IS NULL AND attempts<5 AND expires_at>?", [consumedAt, codeId, userId, consumedAt])
      if (consumed.affectedRows !== 1) {
        await connection.rollback()
        return false
      }
      const [users] = await connection.query<(RowDataPacket & { admin_id: number | null })[]>('SELECT admin_id FROM users WHERE id=? FOR UPDATE', [userId])
      await connection.query('UPDATE users SET password_hash=? WHERE id=?', [passwordHash, userId])
      await connection.query('UPDATE user_sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE user_id=? AND revoked_at IS NULL', [userId])
      if (users[0]?.admin_id) {
        await connection.query('UPDATE admins SET password_hash=? WHERE id=?', [passwordHash, users[0].admin_id])
        await connection.query('UPDATE sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE admin_id=? AND revoked_at IS NULL', [users[0].admin_id])
      }
      await connection.commit()
      return true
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
  async incrementCodeAttempts(codeId: number): Promise<void> { await this.db.query('UPDATE verification_codes SET attempts=attempts+1 WHERE id=? AND consumed_at IS NULL AND attempts<5', [codeId]) }
  async consumeCode(codeId: number, consumedAt: Date): Promise<boolean> {
    const [result] = await this.db.query<ResultSetHeader>('UPDATE verification_codes SET consumed_at=? WHERE id=? AND consumed_at IS NULL AND attempts<5 AND expires_at>?', [consumedAt, codeId, consumedAt])
    return result.affectedRows === 1
  }
  private user(row: UserRow): StoredUser { return { id: row.id, publicId: row.public_id, customerId: row.customer_id, email: row.email, passwordHash: row.password_hash, status: row.status, emailVerifiedAt: row.email_verified_at ? new Date(row.email_verified_at) : null } }
}
