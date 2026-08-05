import type { DnsProvider, RecordPayload, RemoteRecord, RemoteZone } from './provider.js'

type MarkError = () => Promise<void>
type Logger = (error: AggregateError) => void

interface CommonOptions {
  provider: DnsProvider
  zone: RemoteZone
  markError: MarkError
  logger?: Logger
  beforeRemote?: () => Promise<void>
  remoteApplied?: (remote: RemoteRecord) => Promise<void>
  compensated?: () => Promise<void>
}

export class DnsCommitUncertainError extends Error {
  constructor(cause: unknown) {
    super('Database commit outcome is uncertain', { cause })
    this.name = 'DnsCommitUncertainError'
  }
}

async function handleLocalFailure(error: unknown, rollback: () => Promise<void>, markError: MarkError, logger: Logger, compensated?: () => Promise<void>): Promise<never> {
  if (!(error instanceof DnsCommitUncertainError)) return compensate(error, rollback, markError, logger, compensated)
  try {
    await markError()
  } catch (markErrorFailure) {
    logger(new AggregateError([error, markErrorFailure], 'DNS database commit outcome is uncertain and marking the domain failed'))
  }
  throw error
}

async function compensate(localError: unknown, rollback: () => Promise<void>, markError: MarkError, logger: Logger, compensated?: () => Promise<void>): Promise<never> {
  try {
    await rollback()
    await compensated?.()
  } catch (rollbackError) {
    let markErrorFailure: unknown
    try { await markError() } catch (error) { markErrorFailure = error }
    logger(new AggregateError([localError, rollbackError, ...(markErrorFailure ? [markErrorFailure] : [])], 'DNS change and compensation both failed'))
  }
  throw localError
}

export async function compensateCreate<T>(options: CommonOptions & { input: RecordPayload; persist: (remote: RemoteRecord) => Promise<T> }): Promise<T> {
  await options.beforeRemote?.()
  const remote = await options.provider.createRecord(options.zone, options.input)
  try { await options.remoteApplied?.(remote); return await options.persist(remote) }
  catch (error) { return handleLocalFailure(error, () => options.provider.deleteRecord(options.zone, remote.remoteId), options.markError, options.logger ?? console.error, options.compensated) }
}

export async function compensateUpdate<T>(options: CommonOptions & { remoteId: string; input: RecordPayload; previous: RecordPayload; persist: (remote: RemoteRecord) => Promise<T> }): Promise<T> {
  await options.beforeRemote?.()
  const remote = await options.provider.updateRecord(options.zone, options.remoteId, options.input)
  try { await options.remoteApplied?.(remote); return await options.persist(remote) }
  catch (error) { return handleLocalFailure(error, async () => { await options.provider.updateRecord(options.zone, options.remoteId, options.previous) }, options.markError, options.logger ?? console.error, options.compensated) }
}

export async function compensateDelete<T>(options: CommonOptions & { remoteId: string; previous: RecordPayload; remove: () => Promise<T>; restoreRemoteId: (remoteId: string) => Promise<void> }): Promise<T> {
  await options.beforeRemote?.()
  await options.provider.deleteRecord(options.zone, options.remoteId)
  try { await options.remoteApplied?.({ remoteId: options.remoteId, ...options.previous }); return await options.remove() }
  catch (error) {
    return handleLocalFailure(error, async () => {
      const replacement = await options.provider.createRecord(options.zone, options.previous)
      await options.restoreRemoteId(replacement.remoteId)
    }, options.markError, options.logger ?? console.error, options.compensated)
  }
}
