import { randomUUID } from 'node:crypto'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createSessionToken, hashSessionToken } from './auth.js'

export interface AdminIdentity {
  id: number
  email: string
  passwordHash: string
  status: 'active' | 'disabled'
}

export interface PortalIdentity {
  id: number
  publicId: string
  customerId: number
  email: string
}

interface AdminRow extends RowDataPacket { id: number; email: string; password_hash: string; status: 'active' | 'disabled' }
interface UserRow extends RowDataPacket { id: number; public_id: string; customer_id: number; admin_id: number | null; email: string }

export async function findAdminByEmail(db: Pool, email: string): Promise<AdminIdentity | null> {
  const [rows] = await db.query<AdminRow[]>('SELECT id, email, password_hash, status FROM admins WHERE email=? LIMIT 1', [email])
  const row = rows[0]
  return row ? { id: row.id, email: row.email, passwordHash: row.password_hash, status: row.status } : null
}

export async function provisionAdminPortalIdentity(db: Pool, adminId: number): Promise<PortalIdentity> {
  const connection = await db.getConnection()
  try {
    await connection.beginTransaction()
    const [admins] = await connection.query<AdminRow[]>('SELECT id, email, password_hash, status FROM admins WHERE id=? FOR UPDATE', [adminId])
    const admin = admins[0]
    if (!admin || admin.status !== 'active') throw new Error('Active administrator identity is required')

    const [users] = await connection.query<UserRow[]>('SELECT id, public_id, customer_id, admin_id, email FROM users WHERE admin_id=? OR email=? ORDER BY admin_id IS NOT NULL DESC LIMIT 1 FOR UPDATE', [admin.id, admin.email])
    const existing = users[0]
    let identity: PortalIdentity
    if (existing) {
      if (existing.admin_id !== null && existing.admin_id !== admin.id) throw new Error('Portal identity is linked to another administrator')
      await connection.query("UPDATE users SET admin_id=?, email=?, password_hash=?, status='active', email_verified_at=COALESCE(email_verified_at, UTC_TIMESTAMP(6)) WHERE id=?", [admin.id, admin.email, admin.password_hash, existing.id])
      await connection.query('UPDATE customers SET email=? WHERE id=?', [admin.email, existing.customer_id])
      identity = { id: existing.id, publicId: existing.public_id, customerId: existing.customer_id, email: admin.email }
    } else {
      const [customer] = await connection.query<ResultSetHeader>("INSERT INTO customers (public_id, name, company, email, phone, status) VALUES (?, ?, '', ?, '', 'active')", [`customer-${randomUUID()}`, admin.email.split('@')[0], admin.email])
      const publicId = `user-${randomUUID()}`
      const [created] = await connection.query<ResultSetHeader>("INSERT INTO users (public_id, customer_id, admin_id, email, password_hash, status, email_verified_at) VALUES (?, ?, ?, ?, ?, 'active', UTC_TIMESTAMP(6))", [publicId, customer.insertId, admin.id, admin.email, admin.password_hash])
      identity = { id: created.insertId, publicId, customerId: customer.insertId, email: admin.email }
    }
    await connection.commit()
    return identity
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}

export async function createLoginSessions(db: Pool, input: { userId: number; adminId?: number; sessionSecret: string }): Promise<{ portalToken: string; adminToken?: string }> {
  const portalToken = createSessionToken()
  const adminToken = input.adminId ? createSessionToken() : undefined
  const connection = await db.getConnection()
  try {
    await connection.beginTransaction()
    await connection.query('INSERT INTO user_sessions (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 DAY))', [input.userId, hashSessionToken(portalToken, input.sessionSecret)])
    if (input.adminId && adminToken) await connection.query('INSERT INTO sessions (admin_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 DAY))', [input.adminId, hashSessionToken(adminToken, input.sessionSecret)])
    await connection.commit()
    return { portalToken, ...(adminToken ? { adminToken } : {}) }
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}
