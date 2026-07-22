import { Router as createRouter, type Request, type Router } from 'express'
import type { Pool } from 'mysql2/promise'
import { MySqlAliyunAccountRepository, withSourceOperationLock } from '../aliyun-accounts.js'
import { CredentialVault } from '../credential-vault.js'
import { ApiError } from '../errors.js'
import type { AliyunProviderFactory, DnsProviderResolver } from '../provider.js'

interface RouteOptions {
  db: Pool | null
  repository: MySqlAliyunAccountRepository
  vault: CredentialVault
  providerFactory: AliyunProviderFactory
  providers: DnsProviderResolver
}

type Patch =
  | { kind: 'rename'; name: string }
  | { kind: 'credentials'; accessKeyId: string; accessKeySecret: string }
  | { kind: 'status'; status: 'connected' | 'disabled' }

function invalid(): ApiError {
  return new ApiError(400, 'INVALID_INPUT', '阿里云账号信息无效')
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort()
  return actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index])
}

function name(value: unknown): string {
  if (typeof value !== 'string') throw invalid()
  const trimmed = value.trim()
  if (trimmed.length < 1 || trimmed.length > 120) throw invalid()
  return trimmed
}

function credentials(accessKeyIdValue: unknown, accessKeySecretValue: unknown) {
  if (typeof accessKeyIdValue !== 'string' || typeof accessKeySecretValue !== 'string') throw invalid()
  const accessKeyId = accessKeyIdValue.trim()
  if (accessKeyId.length < 12 || accessKeyId.length > 128 || accessKeySecretValue.length < 1 || accessKeySecretValue.length > 256) throw invalid()
  return { accessKeyId, accessKeySecret: accessKeySecretValue }
}

function createInput(value: unknown) {
  const input = object(value)
  if (!exactKeys(input, ['name', 'accessKeyId', 'accessKeySecret'])) throw invalid()
  return { name: name(input.name), ...credentials(input.accessKeyId, input.accessKeySecret) }
}

function patchInput(value: unknown): Patch {
  const input = object(value)
  if (exactKeys(input, ['name'])) return { kind: 'rename', name: name(input.name) }
  if (exactKeys(input, ['accessKeyId', 'accessKeySecret'])) return { kind: 'credentials', ...credentials(input.accessKeyId, input.accessKeySecret) }
  if (exactKeys(input, ['status']) && (input.status === 'connected' || input.status === 'disabled')) return { kind: 'status', status: input.status }
  throw invalid()
}

export function normalizeDomainSourceError(error: unknown): ApiError {
  if ((error as { code?: string })?.code === 'ER_DUP_ENTRY') return new ApiError(409, 'SOURCE_NAME_TAKEN', '阿里云账号名称已存在')
  if (error instanceof ApiError) {
    if (error.code === 'PROVIDER_ERROR') return new ApiError(error.status, error.code, '阿里云账号验证失败，请检查凭据和权限')
    return error
  }
  return new ApiError(500, 'DOMAIN_SOURCE_ERROR', '阿里云账号操作失败')
}

function actorId(request: Request): number | null {
  return (request as Request & { adminId?: number }).adminId ?? null
}

export function domainSourceRoutes(options: RouteOptions): Router {
  const router = createRouter()
  const database = () => {
    if (!options.db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用')
    return options.db
  }
  const sourceId = (value: unknown) => options.repository.internalId(String(value))

  router.get('/', async (_request, response, next) => {
    try { response.json({ accounts: await options.repository.list() }) }
    catch (error) { next(normalizeDomainSourceError(error)) }
  })

  router.post('/', async (request, response, next) => {
    try {
      database()
      const input = createInput(request.body)
      await options.providerFactory(input.accessKeyId, input.accessKeySecret).listZones()
      const account = await options.repository.create(input.name, options.vault.encrypt({ accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret }), actorId(request))
      response.status(201).json({ account })
    } catch (error) { next(normalizeDomainSourceError(error)) }
  })

  router.patch('/:sourceId', async (request, response, next) => {
    try {
      const input = patchInput(request.body)
      const id = await sourceId(request.params.sourceId)
      if (input.kind === 'credentials') await options.providerFactory(input.accessKeyId, input.accessKeySecret).listZones()
      const account = await withSourceOperationLock(database(), id, async connection => {
        if (input.kind === 'rename') return options.repository.rename(connection, id, input.name, actorId(request))
        if (input.kind === 'credentials') return options.repository.replaceCredentials(connection, id, options.vault.encrypt({ accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret }), actorId(request))
        if (input.status === 'connected') {
          const stored = await options.repository.loadCredentials(connection, id)
          await options.providerFactory(stored.accessKeyId, stored.accessKeySecret).listZones()
        }
        return options.repository.setStatus(connection, id, input.status, actorId(request))
      })
      response.json({ account })
    } catch (error) { next(normalizeDomainSourceError(error)) }
  })

  router.post('/:sourceId/test', async (request, response, next) => {
    try {
      const id = await sourceId(request.params.sourceId)
      const account = await withSourceOperationLock(database(), id, async connection => {
        const stored = await options.repository.loadCredentials(connection, id)
        await options.providerFactory(stored.accessKeyId, stored.accessKeySecret).listZones()
        return options.repository.recordTest(connection, id, actorId(request))
      })
      response.json({ ok: true, account })
    } catch (error) { next(normalizeDomainSourceError(error)) }
  })

  router.delete('/:sourceId', async (request, response, next) => {
    try {
      const id = await sourceId(request.params.sourceId)
      await withSourceOperationLock(database(), id, connection => options.repository.remove(connection, id, actorId(request)))
      response.status(204).end()
    } catch (error) { next(normalizeDomainSourceError(error)) }
  })

  return router
}
