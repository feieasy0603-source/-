export interface RemoteZone { remoteId: string; name: string }
export interface RemoteRecord { remoteId: string; host: string; type: string; value: string; ttl: number; priority?: number }
export interface RecordPayload { host: string; type: string; value: string; ttl: number; priority?: number }

export interface DnsProvider {
  listZones(): Promise<RemoteZone[]>
  listRecords(zone: RemoteZone): Promise<RemoteRecord[]>
  createRecord(zone: RemoteZone, record: RecordPayload): Promise<RemoteRecord>
  updateRecord(zone: RemoteZone, remoteId: string, record: RecordPayload): Promise<RemoteRecord>
  deleteRecord(zone: RemoteZone, remoteId: string): Promise<void>
}

export interface DnsProviderResolver {
  withDomainProvider<T>(domainId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T>
  withSourceProvider<T>(sourceId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T>
}

export type AliyunProviderFactory = (accessKeyId: string, accessKeySecret: string) => DnsProvider
