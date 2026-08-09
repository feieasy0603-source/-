import { randomUUID } from 'node:crypto'
import type { NextFunction, Request, RequestHandler, Response } from 'express'

export type RequestWithContext = Request & { requestId?: string }

export function requestContext(): RequestHandler {
  return (request: RequestWithContext, response: Response, next: NextFunction) => {
    const supplied = String(request.get('x-request-id') ?? '').trim()
    request.requestId = /^[A-Za-z0-9._:-]{8,64}$/.test(supplied) ? supplied : randomUUID()
    response.setHeader('x-request-id', request.requestId)
    const started = Date.now()
    response.once('finish', () => {
      const durationMs = Date.now() - started
      if (response.statusCode >= 400 || durationMs >= 1_000) console.log(JSON.stringify({ level: response.statusCode >= 500 ? 'error' : 'warn', type: 'http_request', requestId: request.requestId, method: request.method, path: request.originalUrl.split('?')[0], status: response.statusCode, durationMs }))
    })
    next()
  }
}
