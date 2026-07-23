import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { createApp } from './app.js'
import type { DnsProvider } from './provider.js'
import { parseRecordPayload } from './routes/dns.js'

describe('API boundary', () => {
  it('requires administrator authentication to remove a domain asset', async () => {
    const response = await request(createApp({ db: null })).delete('/api/domains/domain-1')
    expect(response.status).toBe(401)
    expect(response.body.error.code).toBe('UNAUTHORIZED')
  })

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
      credentialEncryptionKeys: {},
      credentialEncryptionActiveKeyId: '',
      isProduction: false,
    } })

    const portal = await request(app).get('/api/portal/me').set('Cookie', 'chengyu_portal_session=portal-token')
    expect(portal.status).toBe(200)
    expect(portal.body.user).toMatchObject({ id: 9, customerId: 12 })

    expect((await request(app).get('/api/portal/me').set('Cookie', 'chengyu_session=admin-token')).status).toBe(401)
    expect((await request(app).get('/api/me').set('Cookie', 'chengyu_portal_session=portal-token')).status).toBe(401)
  })

  it('reports only configured portal payment methods', async () => {
    const db = {
      query: async (sql: string) => sql.includes('FROM user_sessions') ? [[{ user_id: 9, customer_id: 12, email: 'customer@example.com' }], []] : [[], []],
    } as unknown as Pool
    const app = createApp({ db, config: { port: 4173, host: '127.0.0.1', trustProxy: 'loopback', mysqlUrl: 'unused', sessionSecret: 'test-session-secret', adminEmail: 'admin@example.com', adminPassword: 'unused', credentialEncryptionKeys: {}, credentialEncryptionActiveKeyId: '', isProduction: false } })

    const response = await request(app).get('/api/portal/capabilities').set('Cookie', 'chengyu_portal_session=portal-token')

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ paymentMethods: ['offline'] })
  })

  it('lets a customer update auto-renewal only through the portal session', async () => {
    const queries: string[] = []
    const db = { query: async (sql: string) => { queries.push(sql); if (sql.includes('FROM user_sessions')) return [[{ user_id: 9, customer_id: 12, email: 'customer@example.com' }], []]; if (sql.startsWith('UPDATE subscriptions')) return [{ affectedRows: 1 }, []]; return [[], []] } } as unknown as Pool
    const response = await request(createApp({ db, config: { port: 4173, host: '127.0.0.1', trustProxy: 'loopback', mysqlUrl: 'unused', sessionSecret: 'test-session-secret', adminEmail: 'admin@example.com', adminPassword: 'unused', credentialEncryptionKeys: {}, credentialEncryptionActiveKeyId: '', isProduction: false } }))
      .patch('/api/portal/domains/namespaces/namespace-1/renewal').set('Cookie', 'chengyu_portal_session=portal-token').send({ enabled: false })
    expect(response.status).toBe(200)
    expect(queries.some(sql => sql.startsWith('UPDATE subscriptions'))).toBe(true)
  })

  it.each(['/api/domains/sync', '/api/domains/manual'])('removes the legacy mutation endpoint %s', async path => {
    const provider = { listZones: vi.fn(async () => []) } as unknown as DnsProvider
    const writes: string[] = []
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
        writes.push(sql)
        return [[], []]
      },
    } as unknown as Pool

    const response = await request(createApp({ db, dnsProvider: provider })).post(path).set('Cookie', 'chengyu_session=admin-token').send({ domains: ['example.com'] })

    expect(response.status).toBe(404)
    expect(provider.listZones).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it('derives an administrator subdomain order inside one locked reservation transaction', async () => {
    const queries: string[] = []
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
      query: vi.fn(async (sql: string) => {
        queries.push(sql)
        if (sql.includes('FROM customers')) return [[{ id: 4, status: 'active' }], []]
        if (sql.includes('FROM domains d')) return [[{ id: 7, name: 'example.com', status: 'available', provider: 'aliyun', source_status: 'connected' }], []]
        if (sql.includes('FROM plans')) return [[{ monthly_price: '6', yearly_price: '60' }], []]
        if (sql.includes('FROM root_domain_grants') || sql.includes('FROM domain_namespaces')) return [[], []]
        if (sql.startsWith('INSERT INTO domain_namespaces')) return [{ insertId: 8 }, []]
        if (sql.startsWith('INSERT INTO orders')) return [{ insertId: 9 }, []]
        return [{ affectedRows: 1 }, []]
      }),
    }
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
        return [[], []]
      }),
      getConnection: vi.fn(async () => connection),
    } as unknown as Pool

    const response = await request(createApp({ db, dnsProvider: {} as DnsProvider }))
      .post('/api/orders')
      .set('Cookie', 'chengyu_session=admin-token')
      .send({ customerId: 'customer-1', domainId: 'domain-1', plan: 'subdomain', prefix: 'ops', cycle: 'yearly', amount: 299, serviceName: 'ignored.invalid', source: 'customer', status: 'active' })

    expect(response.status).toBe(201)
    expect(connection.beginTransaction).toHaveBeenCalledOnce()
    expect(queries.find(sql => sql.includes('FROM domains d'))).toContain('FOR UPDATE')
    expect(queries.findIndex(sql => sql.includes('FROM domains d'))).toBeLessThan(queries.findIndex(sql => sql.includes('FROM customers')))
    expect(queries.findIndex(sql => sql.startsWith('INSERT INTO domain_namespaces'))).toBeLessThan(queries.findIndex(sql => sql.startsWith('INSERT INTO orders')))
    const orderInsert = connection.query.mock.calls.find(([sql]) => String(sql).startsWith('INSERT INTO orders'))
    expect(orderInsert?.[1]).toEqual(expect.arrayContaining(['ops.example.com', 'admin', 'review', 'offline']))
    expect(connection.commit).toHaveBeenCalledOnce()
    expect(connection.rollback).not.toHaveBeenCalled()
    expect(connection.release).toHaveBeenCalledOnce()
  })

  it('locks root-grant approval in domain, customer, then grant order', async () => {
    const queries: string[] = []
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
      query: vi.fn(async (sql: string) => {
        queries.push(sql)
        if (sql.includes('FROM root_domain_grants') && sql.includes('WHERE g.public_id')) return [[{ id: 9, status: 'requested', customer_id: 4, domain_id: 7, domain_name: 'example.com' }], []]
        if (sql.includes('FROM root_domain_grants') && sql.includes('WHERE id=?') && !sql.includes('FOR UPDATE')) return [[{ domain_id: 7, customer_id: 4 }], []]
        if (sql.includes('FROM customers')) return [[{ id: 4, email: 'customer@example.com', status: 'active' }], []]
        if (sql.includes('FROM domains d')) return [[{ id: 7, name: 'example.com', status: 'available', provider: 'aliyun', source_status: 'connected' }], []]
        if (sql.includes('FROM root_domain_grants') && sql.includes('FOR UPDATE')) return [[{ id: 9, customer_id: 4, status: 'requested', domain_id: 7, cycle: 'monthly', payment_method: 'offline', domain_name: 'example.com' }], []]
        if (sql.includes('FROM domain_namespaces') || sql.includes('FROM users')) return [[], []]
        if (sql.includes('FROM plans')) return [[{ monthly_price: '6', yearly_price: '60' }], []]
        if (sql.startsWith('INSERT INTO orders')) return [{ insertId: 10 }, []]
        return [{ affectedRows: 1 }, []]
      }),
    }
    const db = {
      query: vi.fn(async (sql: string) => sql.includes('FROM sessions') ? [[{ admin_id: 1 }], []] : [[], []]),
      getConnection: vi.fn(async () => connection),
    } as unknown as Pool

    const response = await request(createApp({ db, dnsProvider: {} as DnsProvider }))
      .patch('/api/root-grants/grant-1')
      .set('Cookie', 'chengyu_session=admin-token')
      .send({ action: 'approve' })

    expect(response.status).toBe(200)
    const customerLock = queries.findIndex(sql => sql.includes('FROM customers') && sql.includes('FOR UPDATE'))
    const domainLock = queries.findIndex(sql => sql.includes('FROM domains d') && sql.includes('FOR UPDATE'))
    const grantLock = queries.findIndex(sql => sql.includes('FROM root_domain_grants') && sql.includes('FOR UPDATE'))
    expect(domainLock).toBeLessThan(customerLock)
    expect(customerLock).toBeLessThan(grantLock)
  })

  it('rolls back all local writes before compensating a failed admin DNS create', async () => {
    const rollback = vi.fn(async () => undefined)
    const commit = vi.fn(async () => undefined)
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      commit,
      rollback,
      release: vi.fn(),
      query: vi.fn(async (sql: string) => {
        if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }], []]
        if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }], []]
        if (sql.includes('FROM domains WHERE public_id')) return [[{ id: 7, public_id: 'domain-1', remote_id: 'zone-1', name: 'example.com' }], []]
        if (sql.startsWith('UPDATE domains SET record_count')) throw new Error('count failed')
        return [[], []]
      }),
    }
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
        if (sql.includes('FROM domains WHERE public_id')) return [[{ id: 7, public_id: 'domain-1', remote_id: 'zone-1', name: 'example.com' }], []]
        return [[], []]
      },
      getConnection: async () => connection,
    } as unknown as Pool
    const dnsProvider = {
      createRecord: vi.fn(async (_zone, record) => ({ remoteId: 'rr-new', ...record })),
      deleteRecord: vi.fn(async () => undefined),
    } as unknown as DnsProvider

    const response = await request(createApp({ db, dnsProvider })).post('/api/domains/domain-1/records').set('Cookie', 'chengyu_session=admin-token').send({ type: 'A', host: '@', value: '192.0.2.1', ttl: 600 })

    expect(response.status).toBe(500)
    expect(rollback).toHaveBeenCalledOnce()
    expect(commit).not.toHaveBeenCalled()
    expect(dnsProvider.deleteRecord).toHaveBeenCalledWith({ remoteId: 'zone-1', name: 'example.com' }, 'rr-new')
  })

  it('does not compensate a committed DNS create when response loading fails', async () => {
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
      query: vi.fn(async (sql: string) => {
        if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }], []]
        if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }], []]
        if (sql.includes('FROM domains WHERE public_id')) return [[{ id: 7, public_id: 'domain-1', remote_id: 'zone-1', name: 'example.com' }], []]
        return [[], []]
      }),
    }
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
        if (sql.includes('FROM domains WHERE public_id')) return [[{ id: 7, public_id: 'domain-1', remote_id: 'zone-1', name: 'example.com' }], []]
        throw new Error('state loading failed')
      },
      getConnection: async () => connection,
    } as unknown as Pool
    const dnsProvider = {
      createRecord: vi.fn(async (_zone, record) => ({ remoteId: 'rr-new', ...record })),
      deleteRecord: vi.fn(async () => undefined),
    } as unknown as DnsProvider

    const response = await request(createApp({ db, dnsProvider })).post('/api/domains/domain-1/records').set('Cookie', 'chengyu_session=admin-token').send({ type: 'A', host: '@', value: '192.0.2.1', ttl: 600 })

    expect(response.status).toBe(500)
    expect(connection.commit).toHaveBeenCalledOnce()
    expect(dnsProvider.deleteRecord).not.toHaveBeenCalled()
  })

  it('marks a DNS error without remote compensation when commit outcome is uncertain', async () => {
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => { throw new Error('connection lost during commit') }),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
      destroy: vi.fn(),
      query: vi.fn(async (sql: string) => {
        if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }], []]
        if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }], []]
        if (sql.includes('FROM domains WHERE public_id')) return [[{ id: 7, public_id: 'domain-1', remote_id: 'zone-1', name: 'example.com' }], []]
        return [[], []]
      }),
    }
    const writes: string[] = []
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
        if (sql.includes('FROM domains WHERE public_id')) return [[{ id: 7, public_id: 'domain-1', remote_id: 'zone-1', name: 'example.com' }], []]
        writes.push(sql)
        return [[], []]
      },
      getConnection: async () => connection,
    } as unknown as Pool
    const dnsProvider = {
      createRecord: vi.fn(async (_zone, record) => ({ remoteId: 'rr-new', ...record })),
      deleteRecord: vi.fn(async () => undefined),
    } as unknown as DnsProvider

    const response = await request(createApp({ db, dnsProvider })).post('/api/domains/domain-1/records').set('Cookie', 'chengyu_session=admin-token').send({ type: 'A', host: '@', value: '192.0.2.1', ttl: 600 })

    expect(response.status).toBe(500)
    expect(dnsProvider.deleteRecord).not.toHaveBeenCalled()
    expect(writes).toContain("UPDATE domains SET status='error', error_source='dns' WHERE id=?")
    expect(connection.rollback).not.toHaveBeenCalled()
    expect(connection.destroy).toHaveBeenCalledOnce()
  })

  it('limits verification emails by proxy-resolved client IP and email', async () => {
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM users WHERE email')) return [[{ id: 4, public_id: 'user-4', customer_id: 8, email: 'customer@example.com', password_hash: 'unused', status: 'active', email_verified_at: new Date() }], []]
        if (sql.startsWith('INSERT INTO verification_codes')) return [{ insertId: 10 }, []]
        return [[], []]
      },
    } as unknown as Pool
    const app = createApp({ db, sendVerificationCode: async () => undefined, config: { port: 4173, host: '127.0.0.1', trustProxy: 'loopback', mysqlUrl: 'unused', sessionSecret: 'test-session-secret', adminEmail: 'admin@example.com', adminPassword: 'unused', credentialEncryptionKeys: {}, credentialEncryptionActiveKeyId: '', isProduction: false } })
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

  it.each(['*', '*.www', '_acme-challenge', '_sip._tcp'])('accepts legal DNS owner name %s', host => {
    expect(() => parseRecordPayload({ type: 'TXT', host, value: 'verification', ttl: 600 })).not.toThrow()
  })

  it.each(['www.*', 'foo*', '_*'])('rejects invalid DNS owner name %s', host => {
    expect(() => parseRecordPayload({ type: 'TXT', host, value: 'verification', ttl: 600 })).toThrow(expect.objectContaining({ code: 'INVALID_DNS_RECORD' }))
  })

  it('limits verification emails per IP even when addresses vary', async () => {
    const db = { query: async () => [[], []] } as unknown as Pool
    const app = createApp({ db, sendVerificationCode: async () => undefined, config: { port: 4173, host: '127.0.0.1', trustProxy: 'loopback', mysqlUrl: 'unused', sessionSecret: 'test-session-secret', adminEmail: 'admin@example.com', adminPassword: 'unused', credentialEncryptionKeys: {}, credentialEncryptionActiveKeyId: '', isProduction: false } })

    for (let index = 0; index < 30; index += 1) {
      expect((await request(app).post('/api/portal/auth/forgot-password').set('X-Forwarded-For', '198.51.100.20').send({ email: `user-${index}@example.com` })).status).toBe(202)
    }
    expect((await request(app).post('/api/portal/auth/forgot-password').set('X-Forwarded-For', '198.51.100.20').send({ email: 'user-30@example.com' })).status).toBe(429)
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
