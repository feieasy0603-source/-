import type { BillingCycle, DnsRecordInput, PlanKind } from './types'

export const allowedTtls = [60, 600, 1800, 3600, 43200, 86400]

export function priceFor(plan: PlanKind, cycle: BillingCycle): number {
  if (plan === 'subdomain') return cycle === 'monthly' ? 6 : 60
  return cycle === 'monthly' ? 29 : 299
}

export function nextExpiry(start: string, cycle: BillingCycle): string {
  const date = new Date(`${start}T00:00:00Z`)
  if (cycle === 'monthly') date.setUTCMonth(date.getUTCMonth() + 1)
  else date.setUTCFullYear(date.getUTCFullYear() + 1)
  return date.toISOString().slice(0, 10)
}

export function serviceNameFor(plan: PlanKind, prefix: string, domain: string): string {
  return plan === 'root' ? domain : `${prefix.trim()}.${domain}`
}

export function parseDomainList(input: string): { domains: string[]; invalid: string[] } {
  const values = [...new Set(input.split(/[\s,，]+/).map(value => value.trim().toLowerCase()).filter(Boolean))]
  const valid = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i
  return { domains: values.filter(value => valid.test(value)), invalid: values.filter(value => !valid.test(value)) }
}

function isIpv4(value: string): boolean {
  const parts = value.split('.')
  return parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function isIpv6(value: string): boolean {
  return value.includes(':') && /^[0-9a-f:]+$/i.test(value) && value.length <= 39
}

function isHostname(value: string): boolean {
  const hostname = value.replace(/\.$/, '')
  return hostname.length <= 253 && hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

function isDnsOwnerName(value: string): boolean {
  if (value === '@') return true
  const hostname = value.replace(/\.$/, '')
  const labels = hostname.split('.')
  if (!hostname || hostname.length > 253 || labels.some(label => !label || label.length > 63)) return false
  const asciiLabels = labels.map((label, index) => {
    if (label === '*') return index === 0 ? label : ''
    if (label.startsWith('_')) return /^_[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?$/i.test(label) ? label : ''
    try {
      const url = new URL(`http://${label}`)
      if (url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash || url.hostname.includes('.')) return ''
      return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(url.hostname) ? url.hostname : ''
    } catch { return '' }
  })
  return asciiLabels.every(label => label.length > 0 && label.length <= 63) && asciiLabels.join('.').length <= 253
}

export function validateDnsRecord(input: DnsRecordInput): Record<string, string> {
  const errors: Record<string, string> = {}
  const host = input.host.trim()
  const value = input.value.trim()

  if (!host) errors.host = '请输入主机记录'
  else if (!isDnsOwnerName(host)) errors.host = '请输入有效的主机记录'
  if (!allowedTtls.includes(input.ttl)) errors.ttl = '请选择有效的 TTL'

  if (!value) errors.value = '请输入记录值'
  else if (input.type === 'A' && !isIpv4(value)) errors.value = '请输入有效的 IPv4 地址'
  else if (input.type === 'AAAA' && !isIpv6(value)) errors.value = '请输入有效的 IPv6 地址'
  else if (['CNAME', 'MX', 'NS'].includes(input.type) && !isHostname(value)) errors.value = '请输入有效的主机名'
  else if (input.type === 'CAA' && !/^\d{1,3}\s+(issue|issuewild|iodef)\s+\S+$/i.test(value)) errors.value = '格式应为 flag tag value'

  if (input.type === 'MX' && (!Number.isInteger(input.priority) || Number(input.priority) < 0 || Number(input.priority) > 65535)) {
    errors.priority = '优先级必须为 0 至 65535'
  }

  return errors
}
