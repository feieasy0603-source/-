import { Router as createRouter } from 'express'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { hashPassword } from '../auth.js'
import { requireAdminRoles, type AdminRequest, type AdminRole } from '../admin-access.js'
import { ApiError } from '../errors.js'

const roles: AdminRole[] = ['super_admin', 'finance', 'support', 'dns_operator', 'readonly']

async function administrators(db: Pool) {
  const [rows] = await db.query<(RowDataPacket & { id: number; email: string; status: string; role: AdminRole; lastLoginAt: string | null; createdAt: string })[]>("SELECT a.id, a.email, a.status, COALESCE(r.role, 'super_admin') AS role, a.last_login_at AS lastLoginAt, a.created_at AS createdAt FROM admins a LEFT JOIN admin_role_assignments r ON r.admin_id=a.id ORDER BY a.id")
  return rows
}

export function adminManagementRoutes(db: Pool | null) {
  const router = createRouter(); const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }
  router.use('/admins', requireAdminRoles('super_admin'))
  router.get('/admins', async (_request, response, next) => { try { response.json({ admins: await administrators(requireDb()) }) } catch (error) { next(error) } })
  router.post('/admins', async (request: AdminRequest, response, next) => {
    try {
      const database = requireDb(); const email = String(request.body?.email ?? '').trim().toLowerCase(); const password = String(request.body?.password ?? ''); const role = String(request.body?.role ?? 'readonly') as AdminRole
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 12 || password.length > 1024 || !roles.includes(role)) throw new ApiError(400, 'INVALID_ADMIN', '请填写有效邮箱、至少 12 位密码和管理员角色')
      const passwordHash = await hashPassword(password); const connection = await database.getConnection()
      try {
        await connection.beginTransaction()
        const [created] = await connection.query<ResultSetHeader>("INSERT INTO admins (email, password_hash, status) VALUES (?, ?, 'active')", [email, passwordHash])
        await connection.query('INSERT INTO admin_role_assignments (admin_id, role, assigned_by) VALUES (?, ?, ?)', [created.insertId, role, request.adminId ?? null])
        await connection.commit()
      } catch (error) { await connection.rollback(); if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw new ApiError(409, 'ADMIN_EMAIL_TAKEN', '管理员邮箱已经存在'); throw error } finally { connection.release() }
      response.status(201).json({ admins: await administrators(database) })
    } catch (error) { next(error) }
  })
  router.patch('/admins/:id', async (request: AdminRequest, response, next) => {
    const database = requireDb(); const role = request.body?.role === undefined ? undefined : String(request.body.role) as AdminRole; const status = request.body?.status === undefined ? undefined : String(request.body.status)
    if ((role !== undefined && !roles.includes(role)) || (status !== undefined && !['active', 'disabled'].includes(status)) || (role === undefined && status === undefined)) return next(new ApiError(400, 'INVALID_ADMIN', '管理员角色或状态无效'))
    const connection = await database.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<(RowDataPacket & { id: number; status: string; role: AdminRole })[]>("SELECT a.id, a.status, COALESCE(r.role, 'super_admin') AS role FROM admins a LEFT JOIN admin_role_assignments r ON r.admin_id=a.id WHERE a.id=? LIMIT 1 FOR UPDATE", [request.params.id])
      const admin = rows[0]; if (!admin) throw new ApiError(404, 'ADMIN_NOT_FOUND', '管理员不存在')
      const removesSuper = admin.status === 'active' && admin.role === 'super_admin' && (status === 'disabled' || (role && role !== 'super_admin'))
      if (removesSuper) {
        const [counts] = await connection.query<(RowDataPacket & { total: number })[]>("SELECT COUNT(*) AS total FROM admins a LEFT JOIN admin_role_assignments r ON r.admin_id=a.id WHERE a.status='active' AND COALESCE(r.role, 'super_admin')='super_admin'")
        if (Number(counts[0]?.total ?? 0) <= 1) throw new ApiError(409, 'LAST_SUPER_ADMIN', '不能停用或降级最后一个超级管理员')
      }
      if (role) await connection.query('INSERT INTO admin_role_assignments (admin_id, role, assigned_by) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE role=VALUES(role), assigned_by=VALUES(assigned_by)', [admin.id, role, request.adminId ?? null])
      if (status) {
        await connection.query('UPDATE admins SET status=? WHERE id=?', [status, admin.id])
        if (status === 'disabled') { await connection.query('UPDATE sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE admin_id=? AND revoked_at IS NULL', [admin.id]); await connection.query('UPDATE user_sessions s JOIN users u ON u.id=s.user_id SET s.revoked_at=UTC_TIMESTAMP(6) WHERE u.admin_id=? AND s.revoked_at IS NULL', [admin.id]) }
      }
      await connection.commit(); response.json({ admins: await administrators(database) })
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })
  return router
}
