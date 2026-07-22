import { createHash } from 'node:crypto'
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import { DnsCommitUncertainError } from './dns-change.js'
import { ApiError } from './errors.js'

const discarded = new WeakSet<PoolConnection>()

function discard(connection: PoolConnection): void {
  discarded.add(connection)
  connection.destroy()
}

export async function dnsTransactionOnConnection<T>(connection: PoolConnection, work: (connection: PoolConnection) => Promise<T>): Promise<T> {
  let commitStarted = false
  try {
    await connection.beginTransaction()
    const result = await work(connection)
    commitStarted = true
    await connection.commit()
    return result
  } catch (error) {
    if (commitStarted) {
      discard(connection)
      throw new DnsCommitUncertainError(error)
    }
    try { await connection.rollback() }
    catch { discard(connection) }
    throw error
  }
}

export async function dnsTransaction<T>(db: Pool, work: (connection: PoolConnection) => Promise<T>): Promise<T> {
  const connection = await db.getConnection()
  try { return await dnsTransactionOnConnection(connection, work) }
  finally { if (!discarded.has(connection)) connection.release() }
}

export function dnsCreateLockId(domainId: number, type: string, host: string): string {
  return `create:${domainId}:${type.toUpperCase()}:${host.trim().replace(/\.$/, '').toLowerCase()}`
}

export async function withDnsRecordLock<T>(db: Pool, recordId: string, work: (connection: PoolConnection) => Promise<T>): Promise<T> {
  const connection = await db.getConnection()
  const lockName = `dns:${createHash('sha256').update(recordId).digest('hex').slice(0, 60)}`
  let acquired = false
  try {
    const [rows] = await connection.query<(RowDataPacket & { acquired: number })[]>('SELECT GET_LOCK(?, 10) AS acquired', [lockName])
    acquired = rows[0]?.acquired === 1
    if (!acquired) throw new ApiError(409, 'DNS_RECORD_BUSY', '解析记录正在被修改，请稍后重试')
    return await work(connection)
  } finally {
    if (acquired && !discarded.has(connection)) {
      try { await connection.query('SELECT RELEASE_LOCK(?)', [lockName]) }
      catch { discard(connection) }
    }
    if (!discarded.has(connection)) connection.release()
  }
}
