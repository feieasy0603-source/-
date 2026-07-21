import request from 'supertest'
import { describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { createApp } from './app.js'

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

  it('keeps administrator and customer sessions isolated', async () => {
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM user_sessions')) return [[{ user_id: 9, customer_id: 12, email: 'customer@example.com' }], []]
        return [[], []]
      },
    } as unknown as Pool
    const app = createApp({ db, config: {
      port: 4173,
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
})
