import type { DnsOperation } from './dns-idempotency.js'
import { ApiError } from './errors.js'
import type { DnsProvider, RecordPayload, RemoteRecord, RemoteZone } from './provider.js'

interface SnapshotContext {
  sourceId: number
  zone: RemoteZone
}

interface MutationSnapshot extends SnapshotContext {
  remoteId: string
  previous: RecordPayload
  localRecordUpdatedAt: Date | string
}

function normalizedName(value: string): string {
  return value.trim().replace(/\.$/, '').toLowerCase()
}

function normalizedValue(type: string, value: string): string {
  const trimmed = value.trim()
  return ['CNAME', 'MX', 'NS'].includes(type.toUpperCase()) ? normalizedName(trimmed) : trimmed
}

export function dnsPayloadEqual(left: RecordPayload | RemoteRecord, right: RecordPayload | RemoteRecord): boolean {
  const leftType = left.type.toUpperCase()
  const rightType = right.type.toUpperCase()
  return leftType === rightType
    && normalizedName(left.host) === normalizedName(right.host)
    && normalizedValue(leftType, left.value) === normalizedValue(rightType, right.value)
    && Number(left.ttl) === Number(right.ttl)
    && (left.priority === undefined || left.priority === null ? null : Number(left.priority)) === (right.priority === undefined || right.priority === null ? null : Number(right.priority))
}

export async function prepareDnsCreate(operation: DnsOperation, provider: DnsProvider, input: RecordPayload, context: SnapshotContext): Promise<void> {
  const records = await provider.listRecords(context.zone)
  await operation.prepare({
    sourceId: context.sourceId,
    zoneRemoteId: context.zone.remoteId,
    zoneName: context.zone.name,
    baselineRemoteIds: records.filter(record => dnsPayloadEqual(record, input)).map(record => record.remoteId),
  })
}

export async function prepareDnsMutation(operation: DnsOperation, provider: DnsProvider, context: MutationSnapshot): Promise<void> {
  const records = await provider.listRecords(context.zone)
  const remote = records.find(record => record.remoteId === context.remoteId)
  if (!remote || !dnsPayloadEqual(remote, context.previous)) {
    await operation.manualReview('Remote DNS record changed before provider dispatch')
    throw new ApiError(409, 'DNS_REMOTE_RECORD_CHANGED', '远端解析记录与本地快照不一致，请先完成 DNS 对账')
  }
  await operation.prepare({
    sourceId: context.sourceId,
    zoneRemoteId: context.zone.remoteId,
    zoneName: context.zone.name,
    targetRemoteRecordId: context.remoteId,
    previousPayload: context.previous,
    localRecordUpdatedAt: context.localRecordUpdatedAt,
  })
}
