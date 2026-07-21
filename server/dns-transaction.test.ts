import type { Pool } from 'mysql2/promise'
import { describe, expect, it, vi } from 'vitest'
import { dnsTransaction } from './dns-transaction.js'

describe('DNS database transaction', () => {
  it('destroys a connection when rollback fails', async () => {
    const localError = new Error('local write failed')
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => { throw new Error('rollback failed') }),
      destroy: vi.fn(),
      release: vi.fn(),
    }
    const db = { getConnection: async () => connection } as unknown as Pool

    await expect(dnsTransaction(db, async () => { throw localError })).rejects.toBe(localError)

    expect(connection.destroy).toHaveBeenCalledOnce()
    expect(connection.release).not.toHaveBeenCalled()
  })
})
