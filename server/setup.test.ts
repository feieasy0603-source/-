import express from 'express'
import type { Pool } from 'mysql2/promise'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { setupRoutes } from './routes/setup.js'

function setupDatabase(initialAdmins = 0) {
  let admins = initialAdmins
  const statements: string[] = []
  const connection = {
    query: async (sql: string) => {
      statements.push(sql)
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }], []]
      if (sql.includes('COUNT(*)')) return [[{ total: admins }], []]
      if (sql.startsWith('INSERT INTO admins')) { admins += 1; return [{ insertId: admins }, []] }
      return [[], []]
    },
    beginTransaction: async () => undefined,
    commit: async () => undefined,
    rollback: async () => undefined,
    release: () => undefined,
  }
  const pool = {
    query: async () => [admins ? [{ ready: 1 }] : [], []],
    getConnection: async () => connection,
  } as unknown as Pool
  return { pool, statements, get adminCount() { return admins } }
}

function app(pool: Pool, setupToken = 'valid-setup-token-1234') {
  return express().use(express.json()).use('/api/setup', setupRoutes({ db: pool, setupToken }))
}

describe('first administrator setup', () => {
  it('reports whether a clean database needs setup', async () => {
    const database = setupDatabase()
    await request(app(database.pool)).get('/api/setup/status').expect(200, { required: true }).expect('cache-control', 'no-store')
  })

  it('rejects an invalid setup code before opening a database connection', async () => {
    const database = setupDatabase()
    await request(app(database.pool)).post('/api/setup/admin').send({ setupToken: 'wrong', email: 'admin@example.com', password: 'password123' }).expect(401)
    expect(database.statements).toEqual([])
  })

  it('creates exactly the first administrator and closes setup afterwards', async () => {
    const database = setupDatabase()
    const payload = { setupToken: 'valid-setup-token-1234', email: 'Admin@Example.com', password: 'password12345' }
    await request(app(database.pool)).post('/api/setup/admin').send(payload).expect(201).expect(({ body }) => expect(body.admin.email).toBe('admin@example.com'))
    expect(database.adminCount).toBe(1)
    await request(app(database.pool)).post('/api/setup/admin').send(payload).expect(409)
    expect(database.adminCount).toBe(1)
  })
})
