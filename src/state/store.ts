import { createDemoState } from '../data/seed'
import { nextExpiry } from '../domain/rules'
import type { Activity, DnsRecord, PlatformAction, PlatformState, Subscription } from '../domain/types'

const storageKey = 'chengyu-dns-platform-v1'

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

function nowLabel(): string {
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date())
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

function activity(type: Activity['type'], title: string, detail: string): Activity {
  return { id: `act-${Date.now()}-${Math.random().toString(16).slice(2)}`, type, title, detail, createdAt: nowLabel() }
}

export function reduceState(state: PlatformState, action: PlatformAction): PlatformState {
  if (action.type === 'reset') return action.state

  if (action.type === 'create-order') {
    return { ...state, orders: [action.order, ...state.orders], activities: [activity('order', '新订单已创建', action.order.number), ...state.activities] }
  }

  if (action.type === 'submit-proof') {
    return {
      ...state,
      orders: state.orders.map(order => order.id === action.orderId ? { ...order, status: 'review', paymentProof: action.proof } : order),
      activities: [activity('payment', '付款凭证已提交', action.proof), ...state.activities],
    }
  }

  if (action.type === 'confirm-payment') {
    const order = state.orders.find(item => item.id === action.orderId)
    if (!order || order.status !== 'review') return state
    const existing = state.subscriptions.find(item => item.domainId === order.domainId)
    const start = existing?.expiresAt ?? today()
    const subscription: Subscription = existing
      ? { ...existing, orderId: order.id, serviceName: order.serviceName, cycle: order.cycle, expiresAt: nextExpiry(start, order.cycle), status: 'active' }
      : { id: `sub-${Date.now()}`, orderId: order.id, customerId: order.customerId, domainId: order.domainId, serviceName: order.serviceName, plan: order.plan, cycle: order.cycle, status: 'active', startedAt: today(), expiresAt: nextExpiry(today(), order.cycle), autoRenew: true }
    const subscriptions = existing ? state.subscriptions.map(item => item.id === existing.id ? subscription : item) : [subscription, ...state.subscriptions]
    return {
      ...state,
      orders: state.orders.map(item => item.id === order.id ? { ...item, status: 'active' } : item),
      subscriptions,
      domains: state.domains.map(domain => domain.id === order.domainId && order.plan === 'root' ? { ...domain, status: 'assigned', customerId: order.customerId, subscriptionId: subscription.id } : domain),
      activities: [activity('payment', '线下收款已确认', `${order.number} · ¥${order.amount}`), ...state.activities],
    }
  }

  if (action.type === 'toggle-renewal') {
    return { ...state, subscriptions: state.subscriptions.map(item => item.id === action.subscriptionId ? { ...item, autoRenew: !item.autoRenew } : item) }
  }

  if (action.type === 'save-record') {
    const exists = state.records.some(item => item.id === action.record.id)
    const records: DnsRecord[] = exists ? state.records.map(item => item.id === action.record.id ? action.record : item) : [action.record, ...state.records]
    const domains = state.domains.map(domain => domain.id === action.record.domainId ? { ...domain, recordCount: action.recordCount ?? (exists ? domain.recordCount : domain.recordCount + 1) } : domain)
    return { ...state, records, domains, activities: [activity('dns', 'DNS 记录已保存', `${action.record.host} ${action.record.type}`), ...state.activities] }
  }

  if (action.type === 'delete-record') {
    const target = state.records.find(item => item.id === action.recordId)
    const domainId = action.domainId ?? target?.domainId
    const domains = domainId ? state.domains.map(domain => domain.id === domainId ? { ...domain, recordCount: action.recordCount ?? Math.max(0, domain.recordCount - (target ? 1 : 0)) } : domain) : state.domains
    return { ...state, records: state.records.filter(item => item.id !== action.recordId), domains, activities: target ? [activity('dns', 'DNS 记录已删除', `${target.host} ${target.type}`), ...state.activities] : state.activities }
  }

  if (action.type === 'update-plan') {
    return { ...state, plans: state.plans.map(plan => plan.id === action.plan ? { ...plan, monthlyPrice: action.monthlyPrice, yearlyPrice: action.yearlyPrice } : plan) }
  }

  return state
}

export function loadState(storage: StorageLike = window.localStorage): PlatformState {
  try {
    const raw = storage.getItem(storageKey)
    if (!raw) return createDemoState()
    const parsed = JSON.parse(raw) as PlatformState
    const dashboard = parsed.dashboard
    if (
      !Array.isArray(parsed.domains)
      || !Array.isArray(parsed.orders)
      || !dashboard
      || !Array.isArray(dashboard.errorDomains)
      || !Number.isFinite(dashboard.reviewOrderCount)
      || !Number.isFinite(dashboard.activeSubscriptionCount)
      || !Number.isFinite(dashboard.activeDomainCount)
      || !Number.isFinite(dashboard.expiringSubscriptionCount)
      || !Number.isFinite(dashboard.expiredSubscriptionCount)
      || !Number.isFinite(dashboard.confirmedRevenue)
    ) throw new Error('invalid state')
    const errorDomainCount = Number.isFinite(dashboard.errorDomainCount) ? dashboard.errorDomainCount : dashboard.errorDomains.length
    return { ...parsed, dashboard: { ...dashboard, errorDomainCount } }
  } catch {
    return createDemoState()
  }
}

export function saveState(state: PlatformState, storage: StorageLike = window.localStorage): void {
  storage.setItem(storageKey, JSON.stringify(state))
}
