import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { ApiError } from './errors.js'

export type AdminRole = 'super_admin' | 'finance' | 'support' | 'dns_operator' | 'readonly'
export type AdminRequest = Request & { adminId?: number; adminRole?: AdminRole; requestId?: string }

const mutationRoles: Array<{ pattern: RegExp; roles: AdminRole[] }> = [
  { pattern: /^\/(?:orders|payment-settings)(?:\/|$)/, roles: ['super_admin', 'finance'] },
  { pattern: /^\/customers(?:\/|$)/, roles: ['super_admin', 'support'] },
  { pattern: /^\/(?:dns-operations|domains|domain-sources)(?:\/|$)/, roles: ['super_admin', 'dns_operator'] },
  { pattern: /^\/root-grants(?:\/|$)/, roles: ['super_admin', 'dns_operator', 'support'] },
  { pattern: /^\/(?:plans|site-settings|notification-settings|notification-templates|notification-test|admin|admins|operations)(?:\/|$)/, roles: ['super_admin'] },
]

export function authorizeAdminMutation(): RequestHandler {
  return (request: AdminRequest, _response: Response, next: NextFunction) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return next()
    const role = request.adminRole ?? 'super_admin'
    if (role === 'readonly') return next(new ApiError(403, 'ADMIN_PERMISSION_DENIED', '当前角色为只读管理员，不能执行修改操作'))
    const rule = mutationRoles.find(item => item.pattern.test(request.path))
    if (rule && !rule.roles.includes(role)) return next(new ApiError(403, 'ADMIN_PERMISSION_DENIED', '当前管理员角色无权执行此操作'))
    next()
  }
}

export function requireAdminRoles(...roles: AdminRole[]): RequestHandler {
  return (request: AdminRequest, _response: Response, next: NextFunction) => {
    const role = request.adminRole ?? 'super_admin'
    if (!roles.includes(role)) return next(new ApiError(403, 'ADMIN_PERMISSION_DENIED', '当前管理员角色无权查看该信息'))
    next()
  }
}

export function canViewCustomerSensitive(role: AdminRole | undefined): boolean {
  return ['super_admin', 'finance', 'support'].includes(role ?? 'super_admin')
}

export function canViewPaymentSensitive(role: AdminRole | undefined): boolean {
  return ['super_admin', 'finance'].includes(role ?? 'super_admin')
}

export function maskEmail(value: unknown): string {
  const email = String(value ?? '')
  const [name = '', domain = ''] = email.split('@')
  if (!domain) return '***'
  return `${name.slice(0, 2)}${name.length > 2 ? '***' : '*'}@${domain}`
}

export function maskPhone(value: unknown): string {
  const phone = String(value ?? '')
  if (phone.length < 7) return phone ? '***' : ''
  return `${phone.slice(0, 3)}****${phone.slice(-4)}`
}

export function maskProof(value: unknown): string | undefined {
  return value ? '已提交（需财务权限查看）' : undefined
}
