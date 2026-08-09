import express, { type Request } from 'express'
import type { Pool, PoolConnection } from 'mysql2/promise'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import type { DnsProviderResolver } from './provider.js'
import { portalGrantRoutes } from './routes/grants.js'
import { portalDomainRoutes } from './routes/portal-domains.js'

const providers = {
  withDomainProvider: vi.fn(),
  withSourceProvider: vi.fn(),
} as unknown as DnsProviderResolver

function portalApp(path: string, router: express.Router) {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { (req as Request & { customerId: number }).customerId = 7; next() })
  app.use(path, router)
  app.use((error: { status?: number; code?: string; message?: string }, _req: Request, response: express.Response, _next: express.NextFunction) => response.status(error.status ?? 500).json({ error: { code: error.code, message: error.message } }))
  return app
}

describe('portal domain catalog boundaries', () => {
  it('hides non-public domains from direct availability requests', async () => {
    const statements: string[] = []
    const db = { query: vi.fn(async (sql: string) => { statements.push(sql); return [[], []] }) } as unknown as Pool
    const response = await request(portalApp('/domains', portalDomainRoutes(db, providers))).get('/domains/domain-hidden/availability?prefix=www')

    expect(response.status).toBe(404)
    expect(response.body.error.code).toBe('DOMAIN_NOT_FOUND')
    expect(statements[0]).toContain('d.portal_visible=TRUE')
  })

  it('hides non-public domains from direct whole-domain requests', async () => {
    const statements: string[] = []
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      release: vi.fn(),
      query: vi.fn(async (sql: string) => {
        statements.push(sql)
        if (sql.includes('FROM plans')) return [[{ id: 2 }], []]
        if (sql.includes('FROM domains d')) return [[], []]
        throw new Error(`unexpected query: ${sql}`)
      }),
    } as unknown as PoolConnection
    const db = { getConnection: vi.fn(async () => connection) } as unknown as Pool
    const response = await request(portalApp('/grants', portalGrantRoutes(db, providers))).post('/grants').send({ domainId: 'domain-hidden', useCase: '正式网站', contact: 'owner@example.com', cycle: 'monthly', paymentMethod: 'offline' })

    expect(response.status).toBe(404)
    expect(response.body.error.code).toBe('DOMAIN_NOT_FOUND')
    expect(statements.find(sql => sql.includes('FROM domains d'))).toContain('d.portal_visible=TRUE')
    expect(connection.rollback).toHaveBeenCalledOnce()
  })
})
