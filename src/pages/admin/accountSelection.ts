import type { AliyunZoneChoice, ImportDomainsResult } from '../../domain/types'

export function acceptsZoneResponse(requestToken: number, currentToken: number) {
  return requestToken === currentToken
}

export function formatImportIssues(result: ImportDomainsResult, zones: AliyunZoneChoice[]) {
  const names = new Map(zones.map(zone => [zone.remoteId, zone.name]))
  return [
    ...result.alreadyImported.map(remoteId => `${names.get(remoteId) ?? remoteId}：已导入`),
    ...result.conflicts.map(conflict => `${conflict.name}：已由${conflict.sourceName}导入`),
  ]
}

export function remainingSelectedZoneIds(selected: Set<string>, result: ImportDomainsResult, zones: AliyunZoneChoice[]) {
  const completedNames = new Set([...result.imported, ...result.reconnected, ...result.restored])
  const completedRemoteIds = new Set(zones.filter(zone => completedNames.has(zone.name)).map(zone => zone.remoteId))
  return new Set([...selected].filter(remoteId => !completedRemoteIds.has(remoteId)))
}

export async function mutateThenRefresh<Result>(mutation: () => Promise<Result>, refresh: () => Promise<void>) {
  const result = await mutation()
  try {
    await refresh()
    return { result }
  } catch (error) {
    return { result, refreshError: error instanceof Error ? error : new Error('列表刷新失败') }
  }
}
