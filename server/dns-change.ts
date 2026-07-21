import type { DnsProvider, RecordPayload, RemoteRecord, RemoteZone } from './provider.js'

type MarkError = () => Promise<void>
type Logger = (error: AggregateError) => void

interface CommonOptions {
  provider: DnsProvider
  zone: RemoteZone
  markError: MarkError
  logger?: Logger
}

async function compensate(localError: unknown, rollback: () => Promise<void>, markError: MarkError, logger: Logger): Promise<never> {
  try {
    await rollback()
  } catch (rollbackError) {
    let markErrorFailure: unknown
    try { await markError() } catch (error) { markErrorFailure = error }
    logger(new AggregateError([localError, rollbackError, ...(markErrorFailure ? [markErrorFailure] : [])], 'DNS change and compensation both failed'))
  }
  throw localError
}

export async function compensateCreate<T>(options: CommonOptions & { input: RecordPayload; persist: (remote: RemoteRecord) => Promise<T> }): Promise<T> {
  const remote = await options.provider.createRecord(options.zone, options.input)
  try { return await options.persist(remote) }
  catch (error) { return compensate(error, () => options.provider.deleteRecord(options.zone, remote.remoteId), options.markError, options.logger ?? console.error) }
}

export async function compensateUpdate<T>(options: CommonOptions & { remoteId: string; input: RecordPayload; previous: RecordPayload; persist: (remote: RemoteRecord) => Promise<T> }): Promise<T> {
  const remote = await options.provider.updateRecord(options.zone, options.remoteId, options.input)
  try { return await options.persist(remote) }
  catch (error) { return compensate(error, async () => { await options.provider.updateRecord(options.zone, options.remoteId, options.previous) }, options.markError, options.logger ?? console.error) }
}

export async function compensateDelete<T>(options: CommonOptions & { remoteId: string; previous: RecordPayload; remove: () => Promise<T>; restoreRemoteId: (remoteId: string) => Promise<void> }): Promise<T> {
  await options.provider.deleteRecord(options.zone, options.remoteId)
  try { return await options.remove() }
  catch (error) {
    return compensate(error, async () => {
      const replacement = await options.provider.createRecord(options.zone, options.previous)
      await options.restoreRemoteId(replacement.remoteId)
    }, options.markError, options.logger ?? console.error)
  }
}
