import { describe, expect, it, vi } from 'vitest'
import { authorizeAdminMutation, maskEmail, maskPhone, maskProof } from './admin-access.js'

describe('administrator access control', () => {
  it('masks customer and payment data by default', () => {
    expect(maskEmail('customer@example.com')).toBe('cu***@example.com')
    expect(maskPhone('13800138000')).toBe('138****8000')
    expect(maskProof('bank transfer reference')).toBe('已提交（需财务权限查看）')
  })

  it('prevents a readonly administrator from mutating resources', () => {
    const next = vi.fn()
    authorizeAdminMutation()({ method: 'PATCH', path: '/customers/customer-1', adminRole: 'readonly' } as never, {} as never, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'ADMIN_PERMISSION_DENIED', status: 403 }))
  })

  it('separates finance and DNS mutation permissions', () => {
    const denied = vi.fn(); const allowed = vi.fn()
    authorizeAdminMutation()({ method: 'POST', path: '/domains/domain-1/records', adminRole: 'finance' } as never, {} as never, denied)
    authorizeAdminMutation()({ method: 'POST', path: '/domains/domain-1/records', adminRole: 'dns_operator' } as never, {} as never, allowed)
    expect(denied).toHaveBeenCalledWith(expect.objectContaining({ code: 'ADMIN_PERMISSION_DENIED' }))
    expect(allowed).toHaveBeenCalledWith()
  })
})
