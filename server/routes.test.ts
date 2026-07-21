import request from 'supertest'
import { describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { createApp } from './app.js'
import type { DnsProvider } from './provider.js'
import { parseRecordPayload } from './routes/dns.js'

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

  it.each([
    ['invalid IPv4', { type: 'A', host: '@', value: '999.0.2.1', ttl: 600 }],
    ['invalid IPv6', { type: 'AAAA', host: '@', value: '2001:db8::xyz', ttl: 600 }],
    ['invalid CNAME', { type: 'CNAME', host: 'www', value: 'bad..example.com', ttl: 600 }],
    ['invalid NS', { type: 'NS', host: '@', value: '-ns.example.com', ttl: 600 }],
    ['invalid MX name', { type: 'MX', host: '@', value: 'mx-.example.com', ttl: 600, priority: 10 }],
    ['missing MX priority', { type: 'MX', host: '@', value: 'mx.example.com', ttl: 600 }],
    ['out-of-range MX priority', { type: 'MX', host: '@', value: 'mx.example.com', ttl: 600, priority: 65536 }],
    ['invalid CAA flags', { type: 'CAA', host: '@', value: '256 issue letsencrypt.org', ttl: 600 }],
    ['invalid CAA value', { type: 'CAA', host: '@', value: '0 issue', ttl: 600 }],
    ['invalid host', { type: 'TXT', host: 'bad..host', value: 'text', ttl: 600 }],
    ['oversized host', { type: 'TXT', host: `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(62)}`, value: 'text', ttl: 600 }],
    ['oversized value', { type: 'TXT', host: '@', value: 'x'.repeat(2001), ttl: 600 }],
  ])('rejects %s DNS input', (_label, body) => {
    expect(() => parseRecordPayload(body)).toThrow(expect.objectContaining({ status: 400, code: 'INVALID_DNS_RECORD' }))
  })

  it.each([
    { type: 'A', host: '@', value: '192.0.2.1', ttl: 600 },
    { type: 'AAAA', host: '@', value: '2001:db8::1', ttl: 600 },
    { type: 'CNAME', host: 'www', value: 'cdn.example.com', ttl: 600 },
    { type: 'MX', host: '@', value: 'mx.example.com', ttl: 600, priority: 10 },
    { type: 'TXT', host: '@', value: 'v=spf1 -all', ttl: 600 },
    { type: 'NS', host: '@', value: 'ns1.example.com', ttl: 600 },
    { type: 'CAA', host: '@', value: '0 issue letsencrypt.org', ttl: 600 },
  ])('accepts valid $type DNS input', body => {
    expect(() => parseRecordPayload(body)).not.toThrow()
  })

  it('drops priority from non-MX records', () => {
    expect(parseRecordPayload({ type: 'A', host: '@', value: '192.0.2.1', ttl: 600, priority: 10 })).toEqual({ type: 'A', host: '@', value: '192.0.2.1', ttl: 600, priority: undefined })
  })

  it.each([
    ['NaN plan price', 'patch', '/api/plans/root', { monthlyPrice: 'NaN', yearlyPrice: 299 }],
    ['infinite plan price', 'patch', '/api/plans/root', { monthlyPrice: 29, yearlyPrice: 'Infinity' }],
    ['infinite order amount', 'post', '/api/orders', { customerId: 'customer-1', domainId: 'domain-1', serviceName: 'example.com', plan: 'root', cycle: 'yearly', amount: 'Infinity' }],
  ])('rejects %s before writing', async (_label, method, path, body) => {
    const writes: string[] = []
    const db = { query: async (sql: string) => { if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]; writes.push(sql); return [[], []] } } as unknown as Pool
    const app = createApp({ db })

    const response = await (method === 'patch' ? request(app).patch(path) : request(app).post(path)).set('Cookie', 'chengyu_session=admin-token').send(body)

    expect(response.status).toBe(400)
    expect(writes).toEqual([])
  })
})
