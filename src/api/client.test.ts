import { describe, expect, it, vi } from 'vitest'
import { ApiError, createApiClient } from './client'

describe('frontend API client', () => {
  it('normalizes API errors and sends cookies', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: '请先登录' } }), { status: 401 }))
    const client = createApiClient(fetcher)
    await expect(client.getSession()).rejects.toBeInstanceOf(ApiError)
    expect(fetcher).toHaveBeenCalledWith('/api/me', expect.objectContaining({ credentials: 'include' }))
  })
})
