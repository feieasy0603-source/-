import { createHmac, randomBytes } from 'node:crypto'
import { ApiError } from './errors.js'
import type { DnsProvider, RecordPayload, RemoteRecord, RemoteZone } from './provider.js'

interface AliyunResponse {
  Code?: string
  Message?: string
  Domains?: { Domain: Array<{ DomainId: string; DomainName: string }> }
  DomainRecords?: { Record: Array<{ RecordId: string; RR: string; Type: string; Value: string; TTL: number; Priority?: number }> }
  RecordId?: string
}

function encode(value: string): string {
  return encodeURIComponent(value).replace(/!/g, '%21').replace(/'/g, '%27').replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\*/g, '%2A').replace(/%20/g, '%20')
}

function signature(method: string, params: Record<string, string>, secret: string): string {
  const canonical = Object.keys(params).sort().map(key => `${encode(key)}=${encode(params[key])}`).join('&')
  const stringToSign = `${method}&%2F&${encode(canonical)}`
  return createHmac('sha1', `${secret}&`).update(stringToSign).digest('base64')
}

export class AliyunDnsProvider implements DnsProvider {
  private readonly endpoint = 'https://alidns.aliyuncs.com/'
  constructor(private readonly accessKeyId: string, private readonly accessKeySecret: string, private readonly fetcher: typeof fetch = fetch) {}

  private async request(action: string, actionParams: Record<string, string> = {}): Promise<AliyunResponse> {
    if (!this.accessKeyId || !this.accessKeySecret) throw new ApiError(503, 'PROVIDER_NOT_CONFIGURED', '阿里云域名来源尚未配置')
    const params: Record<string, string> = { Format: 'JSON', Version: '2015-01-09', AccessKeyId: this.accessKeyId, SignatureMethod: 'HMAC-SHA1', SignatureVersion: '1.0', SignatureNonce: randomBytes(16).toString('hex'), Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), Action: action, ...actionParams }
    params.Signature = signature('POST', params, this.accessKeySecret)
    const body = new URLSearchParams(params)
    const response = await this.fetcher(this.endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(10_000) })
    const json = await response.json() as AliyunResponse
    if (!response.ok || json.Code) throw new ApiError(502, 'PROVIDER_ERROR', json.Message || `Aliyun API ${response.status}`)
    return json
  }

  async listZones(): Promise<RemoteZone[]> {
    const zones: RemoteZone[] = []
    for (let page = 1; ; page += 1) {
      const response = await this.request('DescribeDomains', { PageNumber: String(page), PageSize: '100' })
      const batch = response.Domains?.Domain ?? []
      zones.push(...batch.map(zone => ({ remoteId: zone.DomainId, name: zone.DomainName })))
      if (batch.length < 100) return zones
    }
  }

  async listRecords(zone: RemoteZone): Promise<RemoteRecord[]> {
    const records: RemoteRecord[] = []
    for (let page = 1; ; page += 1) {
      const response = await this.request('DescribeDomainRecords', { DomainName: zone.name, PageNumber: String(page), PageSize: '500' })
      const batch = response.DomainRecords?.Record ?? []
      records.push(...batch.map(record => ({ remoteId: record.RecordId, host: record.RR, type: record.Type, value: record.Value, ttl: record.TTL, priority: record.Priority })))
      if (batch.length < 500) return records
    }
  }

  async createRecord(zone: RemoteZone, record: RecordPayload): Promise<RemoteRecord> {
    const response = await this.request('AddDomainRecord', { DomainName: zone.name, RR: record.host === '@' ? '@' : record.host, Type: record.type, Value: record.value, TTL: String(record.ttl), ...(record.priority === undefined ? {} : { Priority: String(record.priority) }) })
    return { remoteId: response.RecordId ?? '', ...record }
  }

  async updateRecord(_zone: RemoteZone, remoteId: string, record: RecordPayload): Promise<RemoteRecord> {
    await this.request('UpdateDomainRecord', { RecordId: remoteId, RR: record.host, Type: record.type, Value: record.value, TTL: String(record.ttl), ...(record.priority === undefined ? {} : { Priority: String(record.priority) }) })
    return { remoteId, ...record }
  }

  async deleteRecord(_zone: RemoteZone, remoteId: string): Promise<void> {
    await this.request('DeleteDomainRecord', { RecordId: remoteId })
  }
}
