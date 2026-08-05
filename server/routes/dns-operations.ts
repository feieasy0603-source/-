import { Router as createRouter } from 'express'
import type { Pool } from 'mysql2/promise'
import { getDnsOperation, listDnsOperations, reconcileDnsOperation } from '../dns-reconciliation.js'
import { ApiError } from '../errors.js'
import type { DnsProviderResolver } from '../provider.js'
import { requestedPage } from './pagination.js'

export function dnsOperationRoutes(db: Pool | null, providers: DnsProviderResolver) {
  const router = createRouter()
  const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }

  router.get('/', async (request, response, next) => {
    try {
      const paging = requestedPage(request.query)
      response.json(await listDnsOperations(requireDb(), {
        page: paging.page,
        pageSize: paging.pageSize,
        status: String(request.query.status ?? 'pending'),
        query: String(request.query.query ?? ''),
      }))
    } catch (error) { next(error) }
  })

  router.get('/:operationId', async (request, response, next) => {
    try {
      const operation = await getDnsOperation(requireDb(), String(request.params.operationId))
      if (!operation) throw new ApiError(404, 'DNS_OPERATION_NOT_FOUND', 'DNS 对账操作不存在')
      response.json({ operation })
    } catch (error) { next(error) }
  })

  router.post('/:operationId/reconcile', async (request, response, next) => {
    try {
      const operation = await reconcileDnsOperation(requireDb(), providers, String(request.params.operationId))
      if (!operation) throw new ApiError(404, 'DNS_OPERATION_NOT_FOUND', 'DNS 对账操作不存在')
      response.json({ operation })
    } catch (error) { next(error) }
  })

  return router
}
