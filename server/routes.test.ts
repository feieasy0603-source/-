import request from 'supertest'
import { describe, expect, it } from 'vitest'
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
})
