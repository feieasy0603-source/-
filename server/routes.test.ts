import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { createApp } from './app.js'
import type { DnsProvider } from './provider.js'
import { parseRecordPayload } from './routes/dns.js'

const isAdminHttpAuditSql = (sql: string) => sql.includes("'admin.http.mutation'") || sql.startsWith('UPDATE audit_logs SET detail=')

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
    const live = await request(createApp({ db: null })).get('/api/health/live')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ ok: true })
    expect(live.status).toBe(200)
    expect(live.body).toEqual({ ok: true })
    expect(JSON.stringify(response.body)).not.toContain('AccessKey')
  })

  it('reports readiness only when the database responds', async () => {
    const readyDb = { query: vi.fn(async () => [[{ ready: 1 }], []]) } as unknown as Pool
    const ready = await request(createApp({ db: readyDb })).get('/api/ready')
    const readyAlias = await request(createApp({ db: readyDb })).get('/api/health/ready')
    const missing = await request(createApp({ db: null })).get('/api/ready')
    const outdatedDb = { query: vi.fn(async () => [[], []]) } as unknown as Pool
    const outdated = await request(createApp({ db: outdatedDb })).get('/api/ready')
    const unavailableDb = { query: vi.fn(async () => { throw new Error('connection refused') }) } as unknown as Pool
    const unavailable = await request(createApp({ db: unavailableDb })).get('/api/ready')

    expect(ready.status).toBe(200)
    expect(readyAlias.status).toBe(200)
    expect(ready.body).toEqual({ ok: true })
    expect(ready.headers['cache-control']).toBe('no-store')
    expect([missing.status, outdated.status, unavailable.status]).toEqual([503, 503, 503])
    expect(missing.body).toEqual({ ok: false, reason: 'database_unavailable' })
    expect(outdated.body).toEqual({ ok: false, reason: 'database_migration_required' })
    expect(unavailable.body).toEqual({ ok: false, reason: 'database_unavailable' })
    expect(readyDb.query).toHaveBeenCalledWith(expect.stringContaining('schema_migrations'), ['033_operations_hardening.sql'])
  })

  it('serves public site branding without requiring a session', async () => {
    const db = { query: vi.fn(async () => [[{ brand_name: '测试 DNS', brand_mark: '测', admin_title: '测试管理端', portal_title: '测试门户', favicon_url: '/test.ico', theme_mode: 'dark' }], []]) } as unknown as Pool
    const response = await request(createApp({ db })).get('/api/site-settings')

    expect(response.status).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.body).toMatchObject({ brandName: '测试 DNS', brandMark: '测', faviconUrl: '/test.ico', themeMode: 'dark' })
  })

  it('issues CSRF tokens and rejects untrusted or tokenless session writes in production', async () => {
    const config = { port: 4173, host: '127.0.0.1', trustProxy: 'loopback', mysqlUrl: 'unused', sessionSecret: 'test-session-secret', adminEmail: 'admin@example.com', adminPassword: 'unused', credentialEncryptionKeys: {}, credentialEncryptionActiveKeyId: '', isProduction: true, allowedOrigins: ['https://admin.example.net'] }
    const db = { query: vi.fn(async () => [{ affectedRows: 1 }, []]) } as unknown as Pool
    const app = createApp({ db, config })
    const issued = await request(app).get('/api/csrf')
    const token = issued.body.token as string

    expect(token).toHaveLength(43)
    expect(issued.headers['set-cookie']?.[0]).toContain('chengyu_csrf=')
    const reused = await request(app).get('/api/csrf').set('Cookie', `chengyu_csrf=${token}`)
    expect(reused.body.token).toBe(token)
    expect(reused.headers['set-cookie']).toBeUndefined()
    expect((await request(app).post('/api/auth/logout').set('Origin', 'https://evil.example').set('Cookie', 'chengyu_session=session')).status).toBe(403)
    expect((await request(app).post('/api/auth/logout').set('Origin', 'https://admin.example.net').set('Cookie', 'chengyu_session=session')).body.error.code).toBe('CSRF_TOKEN_INVALID')
    expect((await request(app).post('/api/auth/login').set('Origin', 'https://admin.example.net').send({ email: 'admin@example.com', password: 'unused' })).body.error.code).toBe('CSRF_TOKEN_INVALID')
    expect((await request(app).post('/api/auth/logout').set('Origin', 'https://admin.example.net').set('Cookie', `chengyu_session=session; chengyu_csrf=${token}`).set('x-csrf-token', token)).status).toBe(204)
  })

  it('does not trust a forwarded public host when the direct peer is not trusted', async () => {
    const config = { port: 4173, host: '127.0.0.1', trustProxy: false, mysqlUrl: 'unused', sessionSecret: 'test-session-secret', adminEmail: 'admin@example.com', adminPassword: 'unused', credentialEncryptionKeys: {}, credentialEncryptionActiveKeyId: '', isProduction: true, allowedOrigins: [] }
    const app = createApp({ db: null, config })

    const response = await request(app)
      .post('/api/auth/logout')
      .set('Host', '127.0.0.1:4173')
      .set('X-Forwarded-Host', 'dns.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://dns.example.com')

    expect(response.status).toBe(403)
    expect(response.body.error.code).toBe('ORIGIN_NOT_ALLOWED')
  })

  it('returns bounded customer pages with totals', async () => {
    const db = { query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
      if (sql.startsWith('SELECT COUNT(*)')) return [[{ total: 26 }], []]
      return [[{ public_id: 'customer-26', name: '末页客户', company: '示例公司', email: 'last@example.com', phone: '', status: 'active', created_at: new Date('2026-01-01Z'), domain_count: 2, order_count: 3 }], []]
    }) } as unknown as Pool

    const response = await request(createApp({ db })).get('/api/customers?page=2&pageSize=25').set('Cookie', 'chengyu_session=admin-token')

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ page: 2, pageSize: 25, total: 26, totalPages: 2, items: [{ id: 'customer-26', domainCount: 2, orderCount: 3 }] })
    expect((db.query as ReturnType<typeof vi.fn>).mock.calls.some(([, values]) => Array.isArray(values) && values.includes(25))).toBe(true)
  })

  it('returns bounded, searchable DNS reconciliation pages', async () => {
    const db = { query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
      if (sql.startsWith('SELECT COUNT(*)')) return [[{ total: 26 }], []]
      return [[{ id: 'dns-operation-26', domainId: 'domain-1', domainName: 'example.com', action: 'update', recordId: 'record-1', scope: 'admin', status: 'manual_review', attempts: 2, reconcileAttempts: 1, lastError: 'remote drift', createdAt: '2026-08-04 10:00:00', updatedAt: '2026-08-04 11:00:00', nextReconcileAt: null }], []]
    }) } as unknown as Pool

    const response = await request(createApp({ db })).get('/api/dns-operations?page=2&pageSize=25&query=example&status=manual_review').set('Cookie', 'chengyu_session=admin-token')

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ page: 2, pageSize: 25, total: 26, totalPages: 2, items: [{ id: 'dns-operation-26', status: 'manual_review', lastError: 'remote drift' }] })
    expect((db.query as ReturnType<typeof vi.fn>).mock.calls).toContainEqual([expect.stringContaining('LIMIT ? OFFSET ?'), ['manual_review', 'example', '%example%', '%example%', '%example%', 25, 25]])
  })

  it('returns a settled DNS operation when manual reconciliation is repeated', async () => {
    const db = { query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
      if (sql.includes("'admin.http.mutation'")) return [{ insertId: 1 }, []]
      if (sql.startsWith('UPDATE audit_logs SET detail=')) return [{ affectedRows: 1 }, []]
      if (sql.startsWith('SELECT id FROM dns_operations')) return [[], []]
      if (sql.includes('FROM dns_operations o JOIN domains d')) return [[{ id: 'dns-operation-done', domainId: 'domain-1', domainName: 'example.com', action: 'create', recordId: 'record-1', scope: 'admin', status: 'succeeded', attempts: 1, reconcileAttempts: 1, lastError: null, createdAt: '2026-08-04 10:00:00', updatedAt: '2026-08-04 11:00:00', nextReconcileAt: null }], []]
      throw new Error(`unexpected query: ${sql}`)
    }) } as unknown as Pool

    const response = await request(createApp({ db })).post('/api/dns-operations/dns-operation-done/reconcile').set('Cookie', 'chengyu_session=admin-token')

    expect(response.status).toBe(200)
    expect(response.body.operation).toMatchObject({ id: 'dns-operation-done', status: 'succeeded' })
  })

  it('bounds and scopes administrator order option searches', async () => {
    const db = { query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
      if (sql.includes('FROM customers')) return [[{ id: 'customer-1', name: '测试客户', company: 'Acme', email: 'test@example.com', phone: '', status: 'active', createdAt: '2026-08-03' }], []]
      throw new Error(`unexpected query: ${sql}`)
    }) } as unknown as Pool

    const response = await request(createApp({ db })).get('/api/order-options?query=Acme&kind=customers&limit=999').set('Cookie', 'chengyu_session=admin-token')

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ customers: [expect.objectContaining({ id: 'customer-1' })], domains: [] })
    expect((db.query as ReturnType<typeof vi.fn>).mock.calls).toContainEqual([expect.stringContaining('LIMIT ?'), ['Acme%', 'Acme%', 'Acme%', 'Acme%', 50]])
  })

  it('uses the compact bootstrap mode without preloading paginated collections or DNS records', async () => {
    const queries: string[] = []
    const db = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql)
        if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
        if (sql.includes('error_domain_count')) return [[{ review_order_count: 0, active_subscription_count: 0, active_domain_count: 0, expiring_subscription_count: 0, expired_subscription_count: 0, confirmed_revenue: 0, error_domain_count: 0, latest_sync_at: null }], []]
        if (sql.includes("WHERE status='error'")) return [[], []]
        if (sql.includes('FROM plans')) return [[{ kind: 'subdomain', name: '二级域名解析', description: '测试', monthly_price: 6, yearly_price: 60, record_limit: 10 }], []]
        if (sql.includes('FROM activities')) return [[], []]
        throw new Error(`unexpected query: ${sql}`)
      }),
    } as unknown as Pool

    const response = await request(createApp({ db })).get('/api/bootstrap?compact=1').set('Cookie', 'chengyu_session=admin-token')

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ customers: [], domains: [], orders: [], subscriptions: [], records: [] })
    expect(queries.some(sql => sql.includes('FROM dns_records'))).toBe(false)
    expect(queries.some(sql => sql.includes('FROM customers'))).toBe(false)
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
    const db = { query: async (sql: string) => { queries.push(sql); if (sql.includes('FROM user_sessions')) return [[{ user_id: 9, customer_id: 12, email: 'customer@example.com' }], []]; if (sql.startsWith('SELECT s.id FROM subscriptions')) return [[{ id: 5 }], []]; if (sql.startsWith('UPDATE subscriptions')) return [{ affectedRows: 1 }, []]; return [[], []] } } as unknown as Pool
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
    expect(writes.filter(sql => !isAdminHttpAuditSql(sql))).toEqual([])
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
        if (sql.startsWith('INSERT INTO dns_operations')) return [{ insertId: 91 }, []]
        if (sql.startsWith('UPDATE dns_operations')) return [{ affectedRows: 1 }, []]
        return [[], []]
      },
      getConnection: async () => connection,
    } as unknown as Pool
    const dnsProvider = {
      listRecords: vi.fn(async () => []),
      createRecord: vi.fn(async (_zone, record) => ({ remoteId: 'rr-new', ...record })),
      deleteRecord: vi.fn(async () => undefined),
    } as unknown as DnsProvider

    const response = await request(createApp({ db, dnsProvider })).post('/api/domains/domain-1/records').set('Cookie', 'chengyu_session=admin-token').set('Idempotency-Key', 'route-create-failure-0001').send({ type: 'A', host: '@', value: '192.0.2.1', ttl: 600 })

    expect(response.status).toBe(500)
    expect(rollback).toHaveBeenCalledOnce()
    expect(commit).not.toHaveBeenCalled()
    expect(dnsProvider.deleteRecord).toHaveBeenCalledWith({ remoteId: 'zone-1', name: 'example.com' }, 'rr-new')
  })

  it('keeps a non-compact DNS response inside the local transaction', async () => {
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
      query: vi.fn(async (sql: string) => {
        if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }], []]
        if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }], []]
        if (sql.includes('FROM domains WHERE public_id')) return [[{ id: 7, public_id: 'domain-1', remote_id: 'zone-1', name: 'example.com' }], []]
        if (sql.startsWith('UPDATE dns_operations')) return [{ affectedRows: 1 }, []]
        if (sql.startsWith('SELECT public_id, kind')) throw new Error('state loading failed')
        return [[], []]
      }),
    }
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
        if (sql.includes("'admin.http.mutation'")) return [{ insertId: 1 }, []]
        if (sql.startsWith('UPDATE audit_logs SET detail=')) return [{ affectedRows: 1 }, []]
        if (sql.includes('FROM domains WHERE public_id')) return [[{ id: 7, public_id: 'domain-1', remote_id: 'zone-1', name: 'example.com' }], []]
        if (sql.includes('WHERE active_domain_id=')) return [[], []]
        if (sql.startsWith('INSERT INTO dns_operations')) return [{ insertId: 92 }, []]
        if (sql.startsWith('UPDATE dns_operations')) return [{ affectedRows: 1 }, []]
        throw new Error('state loading failed')
      },
      getConnection: async () => connection,
    } as unknown as Pool
    const dnsProvider = {
      listRecords: vi.fn(async () => []),
      createRecord: vi.fn(async (_zone, record) => ({ remoteId: 'rr-new', ...record })),
      deleteRecord: vi.fn(async () => undefined),
    } as unknown as DnsProvider

    const response = await request(createApp({ db, dnsProvider })).post('/api/domains/domain-1/records').set('Cookie', 'chengyu_session=admin-token').set('Idempotency-Key', 'route-create-compensate-0001').send({ type: 'A', host: '@', value: '192.0.2.1', ttl: 600 })

    expect(response.status).toBe(500)
    expect(connection.commit).not.toHaveBeenCalled()
    expect(connection.rollback).toHaveBeenCalledOnce()
    expect(dnsProvider.deleteRecord).toHaveBeenCalledOnce()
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
        if (sql.startsWith('UPDATE dns_operations')) return [{ affectedRows: 1 }, []]
        return [[], []]
      }),
    }
    const writes: string[] = []
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM sessions')) return [[{ admin_id: 1 }], []]
        if (sql.includes('FROM domains WHERE public_id')) return [[{ id: 7, public_id: 'domain-1', remote_id: 'zone-1', name: 'example.com' }], []]
        if (sql.startsWith('INSERT INTO dns_operations')) return [{ insertId: 93 }, []]
        if (sql.startsWith('UPDATE dns_operations')) return [{ affectedRows: 1 }, []]
        writes.push(sql)
        return [[], []]
      },
      getConnection: async () => connection,
    } as unknown as Pool
    const dnsProvider = {
      listRecords: vi.fn(async () => []),
      createRecord: vi.fn(async (_zone, record) => ({ remoteId: 'rr-new', ...record })),
      deleteRecord: vi.fn(async () => undefined),
    } as unknown as DnsProvider

    const response = await request(createApp({ db, dnsProvider })).post('/api/domains/domain-1/records').set('Cookie', 'chengyu_session=admin-token').set('Idempotency-Key', 'route-create-commit-0001').send({ type: 'A', host: '@', value: '192.0.2.1', ttl: 600 })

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
    expect(writes.filter(sql => !isAdminHttpAuditSql(sql))).toEqual([])
  })
})
