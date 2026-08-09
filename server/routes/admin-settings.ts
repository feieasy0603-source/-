import { Router as createRouter, type Request } from 'express'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { ServerConfig } from '../config.js'
import { CredentialVault } from '../credential-vault.js'
import { ApiError } from '../errors.js'
import { hashPassword, verifyPassword } from '../auth.js'
import { defaultNotificationTemplates, ManagedSmtpNotificationSender } from '../notifications/mailer.js'
import { alipaySettingsInput, ManagedAlipayProvider } from '../payment/managed-alipay.js'

type AdminRequest = Request & { adminId?: number; body: Record<string, unknown> }
interface SettingsRow extends RowDataPacket { smtp_host: string; smtp_port: number; smtp_secure: number; smtp_user: string; smtp_from: string; password_ciphertext: string | null }
interface PaymentSettingsRow extends RowDataPacket { enabled: number; app_id: string; seller_id: string; gateway: string; public_base_url: string; credentials_key_id: string | null; credentials_ciphertext: string | null; credentials_iv: string | null; credentials_auth_tag: string | null }

function text(value: unknown, max: number): string {
  const result = String(value ?? '').trim()
  if (result.length > max || /[\r\n]/.test(result)) throw new ApiError(400, 'INVALID_NOTIFICATION_SETTINGS', '邮件配置格式无效')
  return result
}

function port(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) throw new ApiError(400, 'INVALID_NOTIFICATION_SETTINGS', 'SMTP 端口无效')
  return parsed
}

async function settings(db: Pool, fallback: ServerConfig) {
  const [rows] = await db.query<SettingsRow[]>('SELECT smtp_host, smtp_port, smtp_secure, smtp_user, smtp_from, password_ciphertext FROM notification_settings WHERE id=1')
  const row = rows[0]
  const managed = Boolean(row?.smtp_host)
  return {
    host: managed ? row.smtp_host : fallback.smtpHost ?? '',
    port: managed ? Number(row.smtp_port) : fallback.smtpPort ?? 465,
    secure: managed ? Boolean(row.smtp_secure) : (fallback.smtpPort ?? 465) === 465,
    user: managed ? row.smtp_user : fallback.smtpUser ?? '',
    from: managed ? row.smtp_from : fallback.smtpFrom ?? '',
    passwordConfigured: managed ? Boolean(row.password_ciphertext) : Boolean(fallback.smtpPassword),
    source: managed ? 'database' : 'environment',
  }
}

async function templates(db: Pool) {
  const [rows] = await db.query<(RowDataPacket & { key: string; name: string; subject: string; body: string; enabled: number; updatedAt: Date })[]>('SELECT template_key AS `key`, name, subject, body, enabled, updated_at AS updatedAt FROM notification_templates ORDER BY FIELD(template_key, \'verify_email\',\'reset_password\',\'order_created\',\'payment_success\',\'offline_payment_confirmed\',\'grant_updated\',\'expiry_reminder\')')
  return rows.map(row => ({ ...row, enabled: Boolean(row.enabled), variables: defaultNotificationTemplates[row.key]?.variables ?? [] }))
}

export function adminSettingsRoutes(db: Pool | null, vault: CredentialVault, config: ServerConfig) {
  const router = createRouter()
  const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }
  const alipay = new ManagedAlipayProvider(db, vault, config, (config.publicBaseUrl ?? `http://127.0.0.1:${config.port}`).replace(/\/$/, ''))

  router.get('/notification-settings', async (_request, response, next) => { try { const database = requireDb(); response.json({ settings: await settings(database, config), templates: await templates(database) }) } catch (error) { next(error) } })

  router.patch('/notification-settings', async (request: AdminRequest, response, next) => {
    try {
      const database = requireDb(); const body = request.body ?? {}; const host = text(body.host, 255); const smtpPort = port(body.port); const secure = body.secure === true; const user = text(body.user, 255); const from = text(body.from, 320); const password = body.password === undefined ? undefined : String(body.password); const clearPassword = body.clearPassword === true
      if (!host || !from || !from.includes('@') || (password !== undefined && password.length > 1024)) throw new ApiError(400, 'INVALID_NOTIFICATION_SETTINGS', '请填写有效的 SMTP 主机和发件人')
      const connection = await database.getConnection()
      try {
        await connection.beginTransaction(); await connection.query('SELECT id FROM notification_settings WHERE id=1 FOR UPDATE')
        if (password) { const encrypted = vault.encryptSmtpPassword(password); await connection.query('UPDATE notification_settings SET smtp_host=?, smtp_port=?, smtp_secure=?, smtp_user=?, smtp_from=?, password_key_id=?, password_ciphertext=?, password_iv=?, password_auth_tag=?, updated_by=? WHERE id=1', [host, smtpPort, secure, user, from, encrypted.keyId, encrypted.ciphertext, encrypted.iv, encrypted.authTag, request.adminId ?? null]) }
        else if (clearPassword) await connection.query('UPDATE notification_settings SET smtp_host=?, smtp_port=?, smtp_secure=?, smtp_user=?, smtp_from=?, password_key_id=NULL, password_ciphertext=NULL, password_iv=NULL, password_auth_tag=NULL, updated_by=? WHERE id=1', [host, smtpPort, secure, user, from, request.adminId ?? null])
        else await connection.query('UPDATE notification_settings SET smtp_host=?, smtp_port=?, smtp_secure=?, smtp_user=?, smtp_from=?, updated_by=? WHERE id=1', [host, smtpPort, secure, user, from, request.adminId ?? null])
        await connection.query("UPDATE notifications SET status='pending', attempts=0, next_attempt_at=CURRENT_TIMESTAMP(6), last_error=NULL WHERE status='failed'")
        await connection.commit()
      } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
      response.json(await settings(database, config))
    } catch (error) { next(error) }
  })

  router.get('/payment-settings', async (_request, response, next) => { try { response.json({ settings: await alipay.settings() }) } catch (error) { next(error) } })

  router.patch('/payment-settings', async (request: AdminRequest, response, next) => {
    try {
      const database = requireDb(); const input = alipaySettingsInput(request.body ?? {}); const connection = await database.getConnection()
      try {
        await connection.beginTransaction()
        const [rows] = await connection.query<PaymentSettingsRow[]>('SELECT enabled, app_id, seller_id, gateway, public_base_url, credentials_key_id, credentials_ciphertext, credentials_iv, credentials_auth_tag FROM payment_settings WHERE id=1 FOR UPDATE')
        const current = rows[0]
        const hasNewCredentials = Boolean(input.privateKey && input.alipayPublicKey)
        const hasCurrentCredentials = Boolean(current?.credentials_key_id && current.credentials_ciphertext && current.credentials_iv && current.credentials_auth_tag)
        const hasEffectiveCredentials = input.clearCredentials ? false : hasNewCredentials || hasCurrentCredentials
        if (input.enabled && (!input.appId || !input.sellerId || !hasEffectiveCredentials)) throw new ApiError(400, 'INVALID_ALIPAY_SETTINGS', '启用支付宝前必须填写应用 ID、商户 PID 和完整 RSA2 密钥')
        let envelope = current && hasCurrentCredentials ? { keyId: current.credentials_key_id!, ciphertext: current.credentials_ciphertext!, iv: current.credentials_iv!, authTag: current.credentials_auth_tag! } : null
        if (hasNewCredentials) envelope = vault.encryptAlipayCredentials({ privateKey: input.privateKey!, alipayPublicKey: input.alipayPublicKey! })
        if (input.clearCredentials) envelope = null
        await connection.query('UPDATE payment_settings SET enabled=?, app_id=?, seller_id=?, gateway=?, public_base_url=?, credentials_key_id=?, credentials_ciphertext=?, credentials_iv=?, credentials_auth_tag=?, updated_by=? WHERE id=1', [input.enabled, input.appId, input.sellerId, input.gateway, input.publicBaseUrl, envelope?.keyId ?? null, envelope?.ciphertext ?? null, envelope?.iv ?? null, envelope?.authTag ?? null, request.adminId ?? null])
        await connection.commit()
      } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
      response.json({ settings: await alipay.settings() })
    } catch (error) { next(error) }
  })

  router.patch('/notification-templates/:key', async (request: AdminRequest, response, next) => {
    try {
      const database = requireDb(); const key = String(request.params.key); const defaults = defaultNotificationTemplates[key]; if (!defaults) throw new ApiError(404, 'TEMPLATE_NOT_FOUND', '通知模板不存在')
      const subject = text(request.body?.subject, 200); const body = String(request.body?.body ?? '').trim(); const enabled = request.body?.enabled !== false
      if (!subject || !body || body.length > 10_000) throw new ApiError(400, 'INVALID_TEMPLATE', '请填写有效的通知主题和正文')
      const placeholders = [...body.matchAll(/\{\{([^}]+)\}\}/g)].map(match => match[1]); if (placeholders.some(item => !defaults.variables.includes(item))) throw new ApiError(400, 'INVALID_TEMPLATE_VARIABLE', '模板包含不支持的变量')
      const [updated] = await database.query<ResultSetHeader>('UPDATE notification_templates SET subject=?, body=?, enabled=?, updated_by=? WHERE template_key=?', [subject, body, enabled, request.adminId ?? null, key]); if (updated.affectedRows !== 1) throw new ApiError(404, 'TEMPLATE_NOT_FOUND', '通知模板不存在')
      response.json((await templates(database)).find(item => item.key === key))
    } catch (error) { next(error) }
  })

  router.post('/notification-test', async (request: AdminRequest, response, next) => {
    try {
      const database = requireDb(); const email = text(request.body?.email, 255); const key = String(request.body?.templateKey ?? 'verify_email'); const defaults = defaultNotificationTemplates[key]
      if (!email.includes('@') || !defaults) throw new ApiError(400, 'INVALID_TEST_EMAIL', '测试邮箱或通知模板无效')
      const payload = Object.fromEntries(defaults.variables.map(variable => [variable, variable === 'code' ? '123456' : `测试${variable}`]))
      const sender = new ManagedSmtpNotificationSender(database, vault, config); if (!await sender.isConfigured()) throw new ApiError(409, 'SMTP_NOT_CONFIGURED', '请先保存 SMTP 配置')
      await sender.send({ id: 0, email, template: key, payload, attempts: 0 }); response.json({ message: '测试邮件已发送' })
    } catch (error) { next(error) }
  })

  router.post('/admin/password', async (request: AdminRequest, response, next) => {
    const database = requireDb(); const currentPassword = String(request.body?.currentPassword ?? ''); const newPassword = String(request.body?.newPassword ?? '')
    if (!currentPassword || newPassword.length < 12 || newPassword.length > 1024 || currentPassword === newPassword) return next(new ApiError(400, 'INVALID_PASSWORD', '新密码至少 12 个字符，且不能与当前密码相同'))
    const connection = await database.getConnection()
    try {
      await connection.beginTransaction(); const [rows] = await connection.query<(RowDataPacket & { id: number; password_hash: string })[]>('SELECT id, password_hash FROM admins WHERE id=? AND status=\'active\' LIMIT 1 FOR UPDATE', [request.adminId]); const admin = rows[0]
      if (!admin || !await verifyPassword(currentPassword, admin.password_hash)) throw new ApiError(403, 'CURRENT_PASSWORD_INVALID', '当前密码错误')
      const passwordHash = await hashPassword(newPassword); await connection.query('UPDATE admins SET password_hash=? WHERE id=?', [passwordHash, admin.id]); await connection.query('UPDATE users SET password_hash=? WHERE admin_id=?', [passwordHash, admin.id]); await connection.query('UPDATE sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE admin_id=? AND revoked_at IS NULL', [admin.id]); await connection.query('UPDATE user_sessions s JOIN users u ON u.id=s.user_id SET s.revoked_at=UTC_TIMESTAMP(6) WHERE u.admin_id=? AND s.revoked_at IS NULL', [admin.id]); await connection.commit(); response.json({ message: '密码已修改，请重新登录' })
    } catch (error) { await connection.rollback(); next(error) } finally { connection.release() }
  })

  return router
}
