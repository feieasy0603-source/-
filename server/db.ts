import mysql, { type Pool } from 'mysql2/promise'

export function createDbPool(connectionString: string): Pool {
  if (!connectionString) throw new Error('MYSQL_URL is required')
  return mysql.createPool({ uri: connectionString, waitForConnections: true, connectionLimit: 10, timezone: 'Z' })
}
