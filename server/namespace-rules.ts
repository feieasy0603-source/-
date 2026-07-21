export interface NamespaceReservation { domainId: string; prefix: string; customerId: number; status: 'reserved' | 'active' | 'released'; reservedUntil: Date }
export type NamespaceState = Map<string, NamespaceReservation>
export interface RootGrant { id: string; domainId: string; customerId: number; useCase: string; contact: string; status: 'requested' | 'approved' | 'active' | 'rejected' | 'suspended' | 'revoked'; reviewedBy?: number }
export type RootGrantState = Map<string, RootGrant>

export class NamespaceRuleError extends Error {
  constructor(public readonly code: string, message: string) { super(message) }
}

function validLabels(value: string): boolean {
  return value.length <= 253 && value.split('.').every(label => label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
}

function validOwnerLabels(value: string): boolean {
  const labels = value.split('.')
  return value.length <= 253 && labels.every((label, index) => {
    if (label === '*') return index === 0
    if (label.startsWith('_')) return /^_[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?$/.test(label)
    return label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  })
}

export function normalizeNamespace(prefix: string): string {
  const normalized = domainToASCII(prefix.trim().toLowerCase())
  if (!normalized || normalized.includes('.') || !validLabels(normalized)) throw new NamespaceRuleError('INVALID_NAMESPACE', '二级域名前缀格式无效')
  return normalized
}

export function reserveNamespace(state: NamespaceState, domainId: string, prefixInput: string, customerId: number, now = new Date()): NamespaceReservation | { status: 'occupied' } {
  const prefix = normalizeNamespace(prefixInput)
  const key = `${domainId}:${prefix}`
  const existing = state.get(key)
  if (existing && existing.status !== 'released' && existing.reservedUntil.getTime() > now.getTime()) return { status: 'occupied' }
  const reservation: NamespaceReservation = { domainId, prefix, customerId, status: 'reserved', reservedUntil: new Date(now.getTime() + 30 * 60_000) }
  state.set(key, reservation)
  return reservation
}

export function releaseExpiredReservations(state: NamespaceState, now = new Date()): string[] {
  const released: string[] = []
  for (const item of state.values()) {
    if (item.status === 'reserved' && item.reservedUntil.getTime() <= now.getTime()) { item.status = 'released'; released.push(item.prefix) }
  }
  return released
}

export function mapNamespaceHost(prefixInput: string, hostInput: string, rootDomain?: string): string {
  const prefix = normalizeNamespace(prefixInput)
  const rawHost = hostInput.trim().toLowerCase().replace(/\.$/, '')
  if (rawHost === '@') return prefix
  let host = domainToASCII(rawHost)
  if (!host || !validOwnerLabels(host)) throw new NamespaceRuleError('INVALID_HOST', '主机记录格式无效')
  let wasAbsolute = false
  if (rootDomain) {
    const root = domainToASCII(rootDomain.trim().toLowerCase())
    if (host === root) throw new NamespaceRuleError('HOST_OUTSIDE_NAMESPACE', '记录不在已购命名空间内')
    if (host.endsWith(`.${root}`)) { host = host.slice(0, -(root.length + 1)); wasAbsolute = true }
  }
  if (host === prefix || host.endsWith(`.${prefix}`)) return host
  if (wasAbsolute) throw new NamespaceRuleError('HOST_OUTSIDE_NAMESPACE', '记录不在已购命名空间内')
  return `${host}.${prefix}`
}

export function requestRootGrant(state: RootGrantState, domainId: string, customerId: number, useCase: string, contact: string): RootGrant {
  const occupied = [...state.values()].find(grant => grant.domainId === domainId && ['requested', 'approved', 'active', 'suspended'].includes(grant.status))
  if (occupied) throw new NamespaceRuleError('ROOT_DOMAIN_OCCUPIED', '该主域名已有授权或正在审批')
  if (!useCase.trim() || !contact.trim()) throw new NamespaceRuleError('INVALID_GRANT_REQUEST', '请填写用途和联系人')
  const grant: RootGrant = { id: `grant-${randomUUID()}`, domainId, customerId, useCase: useCase.trim(), contact: contact.trim(), status: 'requested' }
  state.set(grant.id, grant)
  return grant
}

export function approveRootGrant(state: RootGrantState, grantId: string, adminId: number): RootGrant {
  const grant = state.get(grantId)
  if (!grant || grant.status !== 'requested') throw new NamespaceRuleError('GRANT_NOT_REVIEWABLE', '授权申请不存在或不可审批')
  const occupied = [...state.values()].find(item => item.id !== grant.id && item.domainId === grant.domainId && item.status === 'active')
  if (occupied) throw new NamespaceRuleError('ROOT_DOMAIN_OCCUPIED', '该主域名已授权')
  grant.status = 'approved'
  grant.reviewedBy = adminId
  return grant
}

export function activateRootGrantAfterPayment(state: RootGrantState, grantId: string): RootGrant {
  const grant = state.get(grantId)
  if (!grant || grant.status !== 'approved') throw new NamespaceRuleError('GRANT_NOT_PAYABLE', '主域名授权尚未批准或已生效')
  grant.status = 'active'
  return grant
}
import { randomUUID } from 'node:crypto'
import { domainToASCII } from 'node:url'
