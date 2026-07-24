import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { Button, Modal } from '../components/Ui'
import { createDemoState } from '../data/seed'
import type { AliyunZoneChoice, DomainAsset, PlatformState, PortalOrder } from '../domain/types'
import { AdminOrderModal, AdminOrders, matchingOrders, saleableDomains, selectedSaleableDomainId } from '../pages/admin/AdminOrders'
import { AdminDashboard, dashboardTaskCount } from '../pages/admin/AdminDashboard'
import { AccountEditorModal, AdminDomains, DomainRemovalModal, ImportDomainsModal, domainRemovalCloseHandler, domainRemovalReason, IMPORT_PAGE_SIZE, isSelectableZone, pagedZoneChoices, toggleSelectablePage } from '../pages/admin/AdminDomains'
import { AdminApp, removeDomainFromState } from './AdminApp'
import { mutateThenRefresh, remainingSelectedZoneIds } from '../pages/admin/accountSelection'
import { dnsEligibilityReason } from '../pages/admin/dnsEligibility'
import { hasPendingCountdown, PortalApp, type PortalInitialData } from './PortalApp'

const portalData: PortalInitialData = {
  domains: [{ id: 'domain-1', name: 'example.com', status: 'available', monthlyPrice: 6, yearlyPrice: 60, rootMonthlyPrice: 29, rootYearlyPrice: 299 }],
  orders: [],
  namespaces: [],
  grants: [],
  capabilities: { paymentMethods: ['offline'] },
}

describe('separate application entries', () => {
  it('renders the administration app without a customer-view switch', () => {
    const html = renderToStaticMarkup(<AdminApp initialState={createDemoState()} />)
    expect(html).toContain('运营管理端')
    expect(html).toContain('经营总览')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('<dialog')
    expect(html).not.toContain('客户门户')
  })

  it('renders the portal without an administration-view switch', () => {
    const html = renderToStaticMarkup(<PortalApp initialData={portalData} />)
    expect(html).toContain('客户门户')
    expect(html).toContain('购买二级域名')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('aria-pressed="false"')
    expect(html).toContain('<dialog')
    expect(html).not.toContain('管理端')
    expect(html).not.toContain('支付宝')
  })

  it('renders shared modals with native dialog markup', () => {
    const html = renderToStaticMarkup(<Modal title="测试对话框" onClose={() => undefined}>内容</Modal>)
    expect(html).toContain('<dialog')
    expect(html).toContain('aria-labelledby=')
  })

  it('keeps loading buttons disabled when callers pass disabled false', () => {
    const html = renderToStaticMarkup(<Button loading disabled={false}>保存</Button>)

    expect(html).toContain('disabled=""')
  })

  it('detects only pending orders with an active countdown', () => {
    const order: PortalOrder = { id: 'order-1', number: 'DNS1', serviceName: 'shop.example.com', cycle: 'monthly', amount: 6, status: 'pending', reservationExpiresAt: '2026-07-21T12:00:00Z' }
    expect(hasPendingCountdown([order])).toBe(true)
    expect(hasPendingCountdown([{ ...order, status: 'review' }])).toBe(true)
    expect(hasPendingCountdown([{ ...order, reservationExpiresAt: undefined }])).toBe(false)
  })

  it('offers only connected Aliyun domains for administrator-created orders', () => {
    const state = createDemoState()
    const base = state.domains[0]
    state.domains = [
      { ...base, id: 'saleable', status: 'available', sourceProvider: 'aliyun', sourceStatus: 'connected' },
      { ...base, id: 'manual', status: 'available', sourceProvider: 'manual', sourceStatus: 'connected' },
      { ...base, id: 'disabled', status: 'available', sourceProvider: 'aliyun', sourceStatus: 'disabled' },
      { ...base, id: 'assigned', status: 'assigned', sourceProvider: 'aliyun', sourceStatus: 'connected' },
    ]

    expect(saleableDomains(state.domains).map(domain => domain.id)).toEqual(['saleable'])
    expect(selectedSaleableDomainId(state.domains, 'disabled')).toBe('saleable')
  })

  it('finds an order by its purchased subdomain', () => {
    const state = createDemoState()
    const order = { ...state.orders[0], serviceName: 'new-service.example.com' }

    expect(matchingOrders({ ...state, orders: [order] }, 'new-service', 'all')).toEqual([order])
  })

  it('renders server-owned order actions and dashboard tasks', () => {
    const state = createDemoState()
    const orders = [
      { ...state.orders.find(order => order.status === 'review')!, id: 'review-order' },
      { ...state.orders.find(order => order.status === 'pending')!, id: 'pending-order' },
    ]
    const orderHtml = renderToStaticMarkup(<AdminOrders state={{ ...state, orders }} onCreate={async () => undefined} onConfirm={async () => undefined} onCancel={async () => undefined} />)
    const createHtml = renderToStaticMarkup(<AdminOrderModal state={state} onClose={() => undefined} onCreate={async () => undefined} />)
    const dashboardHtml = renderToStaticMarkup(<AdminDashboard state={{ ...state, dashboard: { ...state.dashboard, reviewOrderCount: 2, activeSubscriptionCount: 5, activeDomainCount: 9, expiringSubscriptionCount: 3, expiredSubscriptionCount: 1, errorDomains: ['sync.example'] } }} onNavigate={() => undefined} />)

    expect(dashboardTaskCount({ reviewOrderCount: 2, expiringSubscriptionCount: 3, expiredSubscriptionCount: 1, errorDomains: ['sync.example'] })).toBe(7)
    expect(orderHtml).toContain('确认收款')
    expect(orderHtml.match(/取消订单/g)).toHaveLength(2)
    expect(createHtml).not.toContain('服务名称')
    expect(dashboardHtml).toContain('sync.example')
    expect(dashboardHtml).toContain('<strong>9</strong>活跃域名')
    expect(dashboardHtml).toContain('<strong>5</strong>活跃服务')
    expect(dashboardHtml).toContain('<strong>1</strong>同步异常')
    expect(dashboardHtml).not.toContain('cloudnote.cn')
    expect(dashboardHtml).not.toContain('演示订单口径')
  })

  it('renders domain-pool and Aliyun-account tabs with password-only credential fields', () => {
    const html = renderToStaticMarkup(<AdminDomains state={createDemoState()} accounts={[]} onOpenDns={() => undefined} onSaveAccount={async () => undefined} onTestAccount={async () => undefined} onSetAccountStatus={async () => undefined} onDeleteAccount={async () => undefined} onSyncAccount={async () => undefined} onLoadZones={async () => []} onImportDomains={async () => ({ imported: [], reconnected: [], restored: [], alreadyImported: [], conflicts: [] })} onRemoveDomain={async () => undefined} />)
    const form = renderToStaticMarkup(<AccountEditorModal account={null} onClose={() => undefined} onSave={async () => undefined} />)

    expect(html).toContain('role="tablist"')
    expect(html).toContain('域名池')
    expect(html).toContain('阿里云账号')
    expect(form.match(/type="password"/g)).toHaveLength(2)
    expect(form).not.toContain('secret-a')
  })

  it('returns removal reasons for every local blocker', () => {
    const state = createDemoState()
    const removable = { ...state.domains[0], id: 'removable', customerId: undefined, subscriptionId: undefined, recordCount: 0 }
    const cases: Array<[string, PlatformState, DomainAsset, string | undefined]> = [
      ['removable', state, removable, undefined],
      ['non-Aliyun provider', state, { ...removable, sourceProvider: 'manual' }, '阿里云'],
      ['stale direct customer', state, { ...removable, customerId: 'customer-1' }, undefined],
      ['stale direct subscription', state, { ...removable, subscriptionId: 'sub-1' }, undefined],
      ['order', { ...state, orders: [{ ...state.orders[0], domainId: removable.id }] }, removable, '订单'],
      ['subscription', { ...state, subscriptions: [{ ...state.subscriptions[0], domainId: removable.id }] }, removable, '订阅'],
      ['domain record count', state, { ...removable, recordCount: 1 }, undefined],
      ['state record', { ...state, records: [{ ...state.records[0], domainId: removable.id }] }, removable, undefined],
    ]

    for (const [, candidateState, candidateDomain, reason] of cases) {
      if (reason) expect(domainRemovalReason(candidateState, candidateDomain)).toContain(reason)
      else expect(domainRemovalReason(candidateState, candidateDomain)).toBeUndefined()
    }
  })

  it('prunes a successfully removed domain and resolves after refresh failure', async () => {
    const state = createDemoState()
    const removable = { ...state.domains[0], id: 'removable', customerId: undefined, subscriptionId: undefined, recordCount: 0 }
    let currentState = { ...state, domains: [...state.domains, removable] }
    const remove = vi.fn(async () => { currentState = removeDomainFromState(currentState, removable.id) })
    const refresh = vi.fn().mockRejectedValue(new Error('列表刷新失败'))

    await expect(mutateThenRefresh(remove, refresh)).resolves.toMatchObject({ refreshError: new Error('列表刷新失败') })
    expect(currentState.domains.some(domain => domain.id === removable.id)).toBe(false)
    expect(remove).toHaveBeenCalledOnce()
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('renders source-neutral local-only domain removal confirmation', () => {
    const removable = { ...createDemoState().domains[0], id: 'removable', customerId: undefined, subscriptionId: undefined, recordCount: 0 }
    const confirmation = renderToStaticMarkup(<DomainRemovalModal domain={removable} busy={false} error="" onClose={() => undefined} onConfirm={async () => undefined} />)

    expect(confirmation).toContain(`移出 ${removable.name}`)
    expect(confirmation).toContain('只会从平台域名池移除；不会删除任何远端域名或线上解析记录。')
    expect(confirmation).toContain('不会删除任何远端域名或线上解析记录')
    expect(confirmation).not.toContain('从所属阿里云账号重新勾选导入')
    expect(confirmation).toContain('取消')
    expect(confirmation).toContain('确认移出')
  })

  it('prevents every modal close path while domain removal is busy', () => {
    const removable = { ...createDemoState().domains[0], id: 'removable', customerId: undefined, subscriptionId: undefined, recordCount: 0 }
    const onClose = vi.fn()
    const confirmation = renderToStaticMarkup(<DomainRemovalModal domain={removable} busy error="" onClose={onClose} onConfirm={async () => undefined} />)

    domainRemovalCloseHandler(true, onClose)()
    expect(onClose).not.toHaveBeenCalled()
    domainRemovalCloseHandler(false, onClose)()
    expect(onClose).toHaveBeenCalledOnce()
    expect(confirmation.match(/disabled=""/g)).toHaveLength(3)
  })

  it('exposes a disabled domain removal reason in the accessible name', () => {
    const html = renderToStaticMarkup(<AdminDomains state={createDemoState()} accounts={[]} onOpenDns={() => undefined} onSaveAccount={async () => undefined} onTestAccount={async () => undefined} onSetAccountStatus={async () => undefined} onDeleteAccount={async () => undefined} onSyncAccount={async () => undefined} onLoadZones={async () => []} onImportDomains={async () => ({ imported: [], reconnected: [], restored: [], alreadyImported: [], conflicts: [] })} onRemoveDomain={async () => undefined} />)

    expect(html).toContain('无法移出 nimbus.cn：域名仍有关联订单')
  })

  it('filters and selects only eligible choices on the current 25-row import page', () => {
    const zones = Array.from({ length: 30 }, (_, index) => ({ remoteId: `zone-${index + 1}`, name: `domain-${index + 1}.example`, state: 'eligible' as const }))
    zones[2] = { ...zones[2], state: 'imported' as never }
    zones[3] = { ...zones[3], state: 'conflict' as never }
    const first = pagedZoneChoices(zones, '', 1)

    expect(IMPORT_PAGE_SIZE).toBe(25)
    expect(first.rows).toHaveLength(25)
    expect(first.totalPages).toBe(2)
    expect([...toggleSelectablePage(new Set(), first.rows, true)]).toHaveLength(23)
    expect(pagedZoneChoices(zones, 'domain-30', 1).rows.map(zone => zone.remoteId)).toEqual(['zone-30'])
  })

  it('renders removed zones as restorable and clears restored selections', () => {
    const zones: AliyunZoneChoice[] = [{ remoteId: 'zone-removed', name: 'removed.example', state: 'removed' }]
    const html = renderToStaticMarkup(<ImportDomainsModal account={{ id: 'source-1', name: 'Production', status: 'connected', maskedAccessKeyId: 'LTAI****1234', domainCount: 0 }} zones={zones} loading={false} error="" onClose={() => undefined} onImport={async () => ({ imported: [], reconnected: [], restored: ['removed.example'], alreadyImported: [], conflicts: [] })} />)

    expect(isSelectableZone(zones[0])).toBe(true)
    expect(html).toContain('可恢复')
    expect([...remainingSelectedZoneIds(new Set(['zone-removed']), { imported: [], reconnected: [], restored: ['removed.example'], alreadyImported: [], conflicts: [] }, zones)]).toEqual([])
  })

  it('offers DNS only for connected Aliyun assets and retains the reason for legacy assets', () => {
    const state = createDemoState()
    const connected = { ...state.domains[0], id: 'connected', sourceProvider: 'aliyun' as const, sourceStatus: 'connected' as const, status: 'available' as const }
    const legacy = { ...state.domains[0], id: 'legacy', sourceProvider: 'manual' as const, sourceStatus: 'disabled' as const }

    expect(dnsEligibilityReason(connected)).toBeUndefined()
    expect(dnsEligibilityReason(legacy)).toContain('阿里云')
  })

  it('allows removal of an unreferenced disabled legacy asset', () => {
    const state = createDemoState()
    const legacy = { ...state.domains[0], id: 'legacy', sourceProvider: 'manual' as const, sourceStatus: 'disabled' as const, customerId: 'customer-1', subscriptionId: 'sub-1', recordCount: 0 }

    expect(domainRemovalReason({ ...state, orders: [], subscriptions: [], records: [] }, legacy)).toBeUndefined()
  })
})
