import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { adminMutationAudit } from './admin-audit.js'

describe('durable administrator audit', () => {
  it('persists the mutation intent before invoking the handler', async () => {
    const calls: string[] = []
    const db = { query: vi.fn(async (sql: string) => { calls.push(sql); return [{ insertId: 41 }, []] }) } as unknown as Pool
    const response = Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: false })
    const next = vi.fn(() => calls.push('next'))
    await adminMutationAudit(db)({ method: 'PATCH', originalUrl: '/api/customers/customer-1/status', body: { status: 'paused' }, adminId: 7, requestId: 'request-1' } as never, response as never, next)
    expect(calls[0]).toContain('INSERT INTO audit_logs')
    expect(calls[1]).toBe('next')
    response.writableFinished = true
    response.emit('finish')
    await vi.waitFor(() => expect(db.query).toHaveBeenCalledTimes(2))
    expect(String(vi.mocked(db.query).mock.calls[1][0])).toContain('UPDATE audit_logs')
  })
})
