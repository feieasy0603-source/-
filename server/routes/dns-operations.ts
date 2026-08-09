import { Router as createRouter } from 'express'
import type { Pool } from 'mysql2/promise'
import { getDnsOperation, listDnsOperations, reconcileDnsOperation } from '../dns-reconciliation.js'
import { ApiError } from '../errors.js'
import type { DnsProviderResolver } from '../provider.js'
import { requestedPage } from './pagination.js'
import { listDnsDifferences, resolveDnsDifference } from '../dns-differences.js'
import type { AdminRequest } from '../admin-access.js'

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

  router.get('/domains/:domainId/differences', async (request, response, next) => {
    try { response.json(await listDnsDifferences(requireDb(), providers, String(request.params.domainId))) } catch (error) { next(error) }
  })

  router.post('/domains/:domainId/differences/:key', async (request: AdminRequest, response, next) => {
    try {
      const strategy = String(request.body?.strategy ?? '')
      if (!['use_local', 'use_remote', 'ignore'].includes(strategy)) throw new ApiError(400, 'INVALID_DNS_DIFFERENCE_STRATEGY', '请选择有效的差异处理方式')
      response.json(await resolveDnsDifference(requireDb(), providers, { domainPublicId: String(request.params.domainId), key: String(request.params.key), strategy: strategy as 'use_local' | 'use_remote' | 'ignore', note: String(request.body?.note ?? ''), adminId: request.adminId, requestId: request.requestId }))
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
