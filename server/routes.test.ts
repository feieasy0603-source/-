import request from 'supertest'
import { describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { createApp } from './app.js'
import type { DnsProvider } from './provider.js'

describe('API boundary', () => {
  it('returns a consistent unauthorized response', async () => {
    const response = await request(createApp({ db: null })).get('/api/me')
    expect(response.status).toBe(401)
    expect(response.body.error.code).toBe('UNAUTHORIZED')
  })

  it('reports health without exposing credentials', async () => {
    const response = await request(createApp({ db: null })).get('/api/health')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ ok: true })
    expect(JSON.stringify(response.body)).not.toContain('AccessKey')
  })

  it('reports a service outage when portal registration has no database', async () => {
    const response = await request(createApp({ db: null })).post('/api/portal/auth/register').send({ email: 'customer@example.com', password: 'correct horse battery staple' })
    expect(response.status).toBe(503)
    expect(response.body.error.code).toBe('DATABASE_UNAVAILABLE')
  })

  it('keeps administrator and customer sessions isolated', async () => {
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM user_sessions')) return [[{ user_id: 9, customer_id: 12, email: 'customer@example.com' }], []]
        return [[], []]
      },
    } as unknown as Pool
    const app = createApp({ db, config: {
      port: 4173,
      host: '127.0.0.1',
      trustProxy: 'loopback',
      mysqlUrl: 'unused',
      sessionSecret: 'test-session-secret',
      adminEmail: 'admin@example.com',
      adminPassword: 'unused-password',
      aliyunAccessKeyId: '',
      aliyunAccessKeySecret: '',
      isProduction: false,
    } })

    const portal = await request(app).get('/api/portal/me').set('Cookie', 'chengyu_portal_session=portal-token')
    expect(portal.status).toBe(200)
    expect(portal.body.user).toMatchObject({ id: 9, customerId: 12 })

    expect((await request(app).get('/api/portal/me').set('Cookie', 'chengyu_session=admin-token')).status).toBe(401)
    expect((await request(app).get('/api/me').set('Cookie', 'chengyu_portal_session=portal-token')).status).toBe(401)
  })

  it('lets a customer update auto-renewal only through the portal session', async () => {
    const queries: string[] = []
    const db = { query: async (sql: string) => { queries.push(sql); if (sql.includes('FROM user_sessions')) return [[{ user_id: 9, customer_id: 12, email: 'customer@example.com' }], []]; if (sql.startsWith('UPDATE subscriptions')) return [{ affectedRows: 1 }, []]; return [[], []] } } as unknown as Pool
    const response = await request(createApp({ db, config: { port: 4173, host: '127.0.0.1', trustProxy: 'loopback', mysqlUrl: 'unused', sessionSecret: 'test-session-secret', adminEmail: 'admin@example.com', adminPassword: 'unused', aliyunAccessKeyId: '', aliyunAccessKeySecret: '', isProduction: false } }))
      .patch('/api/portal/domains/namespaces/namespace-1/renewal').set('Cookie', 'chengyu_portal_session=portal-token').send({ enabled: false })
    expect(response.status).toBe(200)
    expect(queries.some(sql => sql.startsWith('UPDATE subscriptions'))).toBe(true)
  })

  it('marks Aliyun domains missing from a complete sync snapshot as errors', async () => {
    const connectionQueries: Array<{ sql: string; values?: unknown[] }> = []
    const connection = {
      beginTransaction: async () => undefined,
      commit: async () => undefined,
      rollback: async () => undefined,
      release: () => undefined,
      query: async (sql: string, values?: unknown[]) => {
        connectionQueries.push({ sql, values })
        if (sql.includes('SELECT id FROM domain_sources')) return [[{ id: 7 }], []]
        return [[], []]
      },
    }
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
        return [[], []]
      },
      getConnection: async () => connection,
    } as unknown as Pool
    const dnsProvider = { listZones: async () => [{ remoteId: 'zone-current', name: 'current.example' }] } as unknown as DnsProvider
    const app = createApp({ db, dnsProvider, config: { port: 4173, host: '127.0.0.1', trustProxy: 'loopback', mysqlUrl: 'unused', sessionSecret: 'test-session-secret', adminEmail: 'admin@example.com', adminPassword: 'unused', aliyunAccessKeyId: '', aliyunAccessKeySecret: '', isProduction: false } })

    const response = await request(app).post('/api/domains/sync').set('Cookie', 'chengyu_session=admin-token')

    expect(response.status).toBe(200)
    const staleUpdate = connectionQueries.find(item => item.sql.includes("SET status='error'") && item.sql.includes('remote_id NOT IN'))
    expect(staleUpdate?.values).toEqual([7, 'zone-current'])
  })

  it('limits verification emails by proxy-resolved client IP and email', async () => {
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM users WHERE email')) return [[{ id: 4, public_id: 'user-4', customer_id: 8, email: 'customer@example.com', password_hash: 'unused', status: 'active', email_verified_at: new Date() }], []]
        if (sql.startsWith('INSERT INTO verification_codes')) return [{ insertId: 10 }, []]
        return [[], []]
      },
    } as unknown as Pool
    const app = createApp({ db, sendVerificationCode: async () => undefined, config: { port: 4173, host: '127.0.0.1', trustProxy: 'loopback', mysqlUrl: 'unused', sessionSecret: 'test-session-secret', adminEmail: 'admin@example.com', adminPassword: 'unused', aliyunAccessKeyId: '', aliyunAccessKeySecret: '', isProduction: false } })
    const forgot = (ip: string, email: string) => request(app).post('/api/portal/auth/forgot-password').set('X-Forwarded-For', ip).send({ email })

    expect((await forgot('198.51.100.10', 'customer@example.com')).status).toBe(202)
    expect((await forgot('198.51.100.10', 'customer@example.com')).status).toBe(202)
    expect((await forgot('198.51.100.10', 'customer@example.com')).status).toBe(202)
    expect((await forgot('198.51.100.10', 'customer@example.com')).status).toBe(429)
    expect((await forgot('198.51.100.10', 'other@example.com')).status).toBe(202)
    expect((await forgot('198.51.100.11', 'customer@example.com')).status).toBe(202)
  })
})
