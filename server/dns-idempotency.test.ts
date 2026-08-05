import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { beginDnsOperation, markDnsOperationsForReconciliation } from './dns-idempotency.js'

describe('DNS operation idempotency', () => {
  it('requires a key for every DNS mutation', async () => {
    const db = { query: vi.fn() } as unknown as Pool
    await expect(beginDnsOperation(db, { key: undefined, actorScope: 'admin:1', domainId: 2, action: 'delete', recordPublicId: 'record-1' })).rejects.toMatchObject({ status: 428, code: 'IDEMPOTENCY_KEY_REQUIRED' })
    expect(db.query).not.toHaveBeenCalled()
  })

  it('replays a completed response for the same actor, key, and request', async () => {
    const db = {
      query: vi.fn()
        .mockResolvedValueOnce([[], []])
        .mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' }))
        .mockResolvedValueOnce([[{ id: 8, public_id: 'operation-8', request_hash: 'placeholder', status: 'succeeded', remote_record_id: 'rr-1', http_status: 201, response_body: JSON.stringify({ record: { id: 'record-1' } }) }], []]),
    } as unknown as Pool
    const input = { key: 'request-key-1234', actorScope: 'user:7', domainId: 2, operationScope: 'root_grant' as const, resourceId: 4, responseMode: 'portal' as const, action: 'create' as const, recordPublicId: 'record-1', payload: { type: 'TXT', host: '@', value: 'ok', ttl: 600 } }
    const firstHashDb = { query: vi.fn().mockResolvedValueOnce([[], []]).mockResolvedValueOnce([{ insertId: 1 }, []]) } as unknown as Pool
    await beginDnsOperation(firstHashDb, input)
    const insertCall = (firstHashDb.query as ReturnType<typeof vi.fn>).mock.calls.find(([sql]) => String(sql).startsWith('INSERT INTO dns_operations'))
    expect(insertCall).toBeDefined()
    const insertArgs = insertCall?.[1] as unknown[]
    const existing = { id: 8, public_id: 'operation-8', request_hash: insertArgs[3], status: 'succeeded', remote_record_id: 'rr-1', http_status: 201, response_body: JSON.stringify({ record: { id: 'record-1' } }), record_public_id: 'record-1' }
    ;(db.query as ReturnType<typeof vi.fn>).mockReset().mockResolvedValueOnce([[], []]).mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' })).mockResolvedValueOnce([[existing], []])

    await expect(beginDnsOperation(db, input)).resolves.toEqual({ kind: 'replay', httpStatus: 201, responseBody: { record: { id: 'record-1' } } })
  })

  it('rejects reusing a key with a different payload', async () => {
    const db = {
      query: vi.fn()
        .mockResolvedValueOnce([[], []])
        .mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' }))
        .mockResolvedValueOnce([[{ id: 8, public_id: 'operation-8', request_hash: 'different', status: 'succeeded', remote_record_id: 'rr-1', http_status: 201, response_body: null }], []]),
    } as unknown as Pool

    await expect(beginDnsOperation(db, { key: 'request-key-1234', actorScope: 'admin:1', domainId: 2, action: 'delete', recordPublicId: 'record-1' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' })
  })

  it('blocks DNS writes while a durable domain removal is pending', async () => {
    const db = { query: vi.fn(async () => [[{ status: 'pending', kind: 'domain_removal' }], []]) } as unknown as Pool

    await expect(beginDnsOperation(db, { key: 'request-key-1234', actorScope: 'admin:1', domainId: 2, action: 'delete', recordPublicId: 'record-1' }))
      .rejects.toMatchObject({ status: 409, code: 'DOMAIN_REMOVAL_PENDING' })
    expect(db.query).toHaveBeenCalledTimes(1)
    expect(db.query).toHaveBeenNthCalledWith(1, expect.stringContaining('domain_removal_jobs'), [2, 2])
  })

  it('marks abandoned operations and their domains for reconciliation', async () => {
    const db = { query: vi.fn(async () => [{ affectedRows: 1 }, []]) } as unknown as Pool

    await expect(markDnsOperationsForReconciliation(db)).resolves.toBe(3)
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("o.status IN ('dispatching','remote_applied')"))
  })
})
