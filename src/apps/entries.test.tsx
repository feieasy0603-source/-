import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { Button, Modal, Pagination } from '../components/Ui'
import { PortalAuthScreen } from '../components/PortalAuthScreen'
import { createDemoState } from '../data/seed'
import type { AliyunZoneChoice, DnsOperationSummary, DomainAsset, OperationsSnapshot, PlatformState, PortalOrder } from '../domain/types'
import { AdminOrderModal, AdminOrders, matchingOrders, saleableDomains, selectedSaleableDomainId } from '../pages/admin/AdminOrders'
import { AdminDashboard, dashboardTaskCount } from '../pages/admin/AdminDashboard'
import { AdminDnsOperations } from '../pages/admin/AdminDnsOperations'
import { AccountEditorModal, AdminDomains, DomainProfileModal, DomainRemovalModal, ImportDomainsModal, domainRemovalCloseHandler, domainRemovalSubmitDisabled, IMPORT_PAGE_SIZE, isSelectableZone, pagedZoneChoices, toggleSelectablePage } from '../pages/admin/AdminDomains'
import { AdminPlans } from '../pages/admin/AdminPlans'
import { AdminSiteSettings } from '../pages/admin/AdminSiteSettings'
import { AdminNotificationSettings } from '../pages/admin/AdminNotificationSettings'
import { AdminCustomers } from '../pages/admin/AdminCustomers'
import { AdminAuditLogs } from '../pages/admin/AdminAuditLogs'
import { AdminOperations } from '../pages/admin/AdminOperations'
import { AdminApp, removeDomainFromState } from './AdminApp'
import { mutateThenRefresh, remainingSelectedZoneIds } from '../pages/admin/accountSelection'
import { dnsEligibilityReason } from '../pages/admin/dnsEligibility'
import { hasPendingCountdown, isPortalResourceManageable, portalAuthInitialMode, portalExpiryText, PortalApp, PortalMarket, portalRegistrationLabel, removePortalRecord, RootPlanCheckoutModal, type PortalInitialData, upsertPortalRecord } from './PortalApp'
import { LandingApp } from './LandingApp'

const portalData: PortalInitialData = {
  domains: [{ id: 'domain-1', name: 'example.com', status: 'available', registrationStatus: 'filed', icpNumber: '粤ICP备12345678号', monthlyPrice: 6, yearlyPrice: 60, rootMonthlyPrice: 29, rootYearlyPrice: 299 }],
  plans: createDemoState().plans,
  orders: [],
  namespaces: [],
  grants: [],
  capabilities: { paymentMethods: ['offline'] },
}

function domainProps(state = createDemoState()): Parameters<typeof AdminDomains>[0] {
  return {
    state,
    accounts: [],
    onOpenDns: () => undefined,
    onSaveAccount: async () => undefined,
    onTestAccount: async () => undefined,
    onSetAccountStatus: async () => undefined,
    onDeleteAccount: async () => undefined,
    onSyncAccount: async () => undefined,
    onLoadZones: async () => [],
    onImportDomains: async () => ({ imported: [], reconnected: [], restored: [], alreadyImported: [], conflicts: [] }),
    onRemoveDomain: async () => undefined,
  }
}

describe('separate application entries', () => {
  it('renders a public product home page with registration entry points', () => {
    const html = renderToStaticMarkup(<LandingApp />)

    expect(html).toContain('注册并开始接入')
    expect(html).toContain('产品能力')
    expect(html).toContain('三步完成接入')
    expect(html).toContain('href="/portal.html?mode=register"')
    expect(html).toContain('已有账号登录')
  })

  it('opens registration from the home page query and labels domain filing states', () => {
    expect(portalAuthInitialMode('?mode=register')).toBe('register')
    expect(portalAuthInitialMode('?mode=login')).toBe('login')
    expect(portalRegistrationLabel('filed')).toBe('已备案')
    expect(portalRegistrationLabel('unfiled')).toBe('未备案')
    expect(portalRegistrationLabel('unknown')).toBe('待核验')
  })

  it('renders customer controls and customer behavior logs', () => {
    const state = createDemoState()
    const customers = renderToStaticMarkup(<AdminCustomers state={state} onStatusChange={async () => undefined} onDelete={async () => undefined} />)
    const logs = renderToStaticMarkup(<AdminAuditLogs logs={[{ id: 1, actorType: 'user', actorLabel: 'first@example.com', customerId: 'customer-1', customerName: '测试客户', action: 'portal.dns_record.created', resourceType: 'portal_request', resourceId: '/domains/namespaces/ns-1/records', detail: { status: 201 }, createdAt: '2026-08-05T10:00:00Z' }]} pagination={{ page: 1, totalPages: 1, total: 1 }} actorType="user" onSearch={() => undefined} onPageChange={() => undefined} />)

    expect(customers).toContain('停用')
    expect(customers).toContain('删除空客户')
    expect(logs).toContain('创建 DNS 记录')
    expect(logs).toContain('测试客户')
  })

  it('lets pending registrations reopen the email verification form', () => {
    const loginHtml = renderToStaticMarkup(<PortalAuthScreen onAuthenticated={async () => undefined} />)
    const verifyHtml = renderToStaticMarkup(<PortalAuthScreen initialMode="verify" onAuthenticated={async () => undefined} />)

    expect(loginHtml).toContain('继续邮箱验证')
    expect(verifyHtml).toContain('验证注册邮箱')
    expect(verifyHtml).toContain('6 位邮箱验证码')
    expect(verifyHtml).toContain('输入注册邮箱和邮件中的 6 位验证码')
    expect(verifyHtml).toMatch(/type="email"(?![^>]*disabled)/)
  })

  it('renders the administration app without a customer-view switch', () => {
    const html = renderToStaticMarkup(<AdminApp initialState={createDemoState()} />)
    expect(html).toContain('运营管理端')
    expect(html).toContain('经营总览')
    expect(html).toContain('切换到暗黑模式')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('<dialog')
    expect(html).not.toContain('客户门户')
  })

  it('renders compact grouped plan summaries without opening every editor', () => {
    const html = renderToStaticMarkup(<AdminPlans state={createDemoState()} onSave={async () => undefined} onCreate={async () => undefined} onDelete={async () => undefined} />)

    expect(html).toContain('二级域名套餐')
    expect(html).toContain('整域管理套餐')
    expect(html).toContain('月付')
    expect(html).toContain('年付')
    expect(html).toContain('解析额度')
    expect(html).toContain('主机层级')
    expect(html).toContain('新增套餐')
    expect(html).not.toContain('<input')
  })

  it('renders the portal without an administration-view switch', () => {
    const html = renderToStaticMarkup(<PortalApp initialData={portalData} />)
    expect(html).toContain('客户门户')
    expect(html).toContain('服务概览')
    expect(html).toContain('套餐中心')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('我的解析服务')
    expect(html).toContain('待处理事项')
    expect(html).toContain('进入套餐中心')
    expect(html).not.toContain('套餐推荐')
    expect(html).not.toContain('二级域名解析</h3>')
    expect(html).toContain('<dialog')
    expect(html).not.toContain('管理端')
    expect(html).not.toContain('支付宝')
  })

  it('shows subscription deadlines and remaining days instead of permanent validity', () => {
    expect(portalExpiryText('2026-09-04T00:00:00.000Z', new Date('2026-08-05T12:00:00.000Z'))).toBe('到期 2026年9月4日 · 剩余 30 天')
    expect(portalExpiryText('2026-08-05T00:00:00.000Z', new Date('2026-08-05T12:00:00.000Z'))).toBe('到期 2026年8月5日 · 今天到期')
    expect(portalExpiryText('2026-08-03T00:00:00.000Z', new Date('2026-08-05T12:00:00.000Z'))).toBe('已于 2026年8月3日 到期 · 已过期 2 天')
    expect(portalExpiryText()).toBe('到期时间待同步')

    const html = renderToStaticMarkup(<PortalApp initialData={{ ...portalData, namespaces: [{ id: 'namespace-monthly', domainId: 'domain-1', prefix: 'monthly', fqdn: 'monthly.example.com', status: 'active', expiresAt: '2099-09-04T00:00:00.000Z', autoRenew: true }] }} />)
    expect(html).toContain('到期 2099年9月4日 · 剩余')
    expect(html).not.toContain('长期有效')
  })

  it('locks DNS management for suspended resources until renewal', () => {
    const resource = { key: 'namespace:expired', sourceId: 'expired', kind: 'namespace' as const, fqdn: 'expired.example.com', status: 'suspended', expiresAt: '2026-08-03T00:00:00.000Z', autoRenew: false }

    expect(isPortalResourceManageable(resource)).toBe(false)
    expect(isPortalResourceManageable({ ...resource, status: 'active' })).toBe(true)
  })

  it('keeps root-plan checkout inside the plan center flow', () => {
    const plan = portalData.plans.find(item => item.kind === 'root')!
    const html = renderToStaticMarkup(<RootPlanCheckoutModal plan={plan} initialCycle="yearly" domains={portalData.domains} pagination={{ page: 1, total: 1, totalPages: 1 }} onPageChange={async () => undefined} capabilities={portalData.capabilities} onClose={() => undefined} onRequested={async () => undefined} />)
    expect(html).toContain(`选购 ${plan.name}`)
    expect(html).toContain('业务用途')
    expect(html).toContain('联系人')
    expect(html).toContain(`提交申请 · ¥${plan.yearlyPrice}`)
    expect(html).toContain('提交申请')
  })

  it('groups the plan center by service type with one shared billing cycle', () => {
    const html = renderToStaticMarkup(<PortalMarket domains={portalData.domains} plans={portalData.plans} grants={portalData.grants} pagination={{ page: 1, total: 1, totalPages: 1 }} onPageChange={async () => undefined} capabilities={portalData.capabilities} onRootRequested={async () => undefined} onCreated={async () => undefined} />)

    expect(html).toContain('选择解析服务')
    expect(html).toContain('role="tablist"')
    expect(html).toContain('二级域名')
    expect(html).toContain('整域管理')
    expect(html.match(/aria-label="计费周期"/g)).toHaveLength(1)
    expect(html).toContain('已选套餐')
    expect(html).not.toContain('独占管理整个主域名')
  })

  it('shows available domain filing details in the plan center', () => {
    const html = renderToStaticMarkup(<PortalMarket domains={[{ ...portalData.domains[0], registrationNote: '企业主体备案，可用于正式业务' }]} plans={portalData.plans} grants={portalData.grants} pagination={{ page: 1, total: 1, totalPages: 1 }} onPageChange={async () => undefined} capabilities={portalData.capabilities} onRootRequested={async () => undefined} onCreated={async () => undefined} />)

    expect(html).toContain('当前域名资源')
    expect(html).toContain('已备案')
    expect(html).toContain('粤ICP备12345678号')
    expect(html).toContain('企业主体备案')
  })

  it('lets administrators configure filing and portal visibility', () => {
    const domain = { ...createDemoState().domains[0], registrationStatus: 'filed' as const, icpNumber: '粤ICP备12345678号', registrationNote: '企业主体', portalVisible: true }
    const html = renderToStaticMarkup(<DomainProfileModal domain={domain} onClose={() => undefined} onSaved={() => undefined} />)

    expect(html).toContain('备案状态')
    expect(html).toContain('备案号为可选展示信息')
    expect(html).toContain('备案号')
    expect(html).toContain('客户门户正在展示')
    expect(html).toContain('保存域名信息')
  })

  it('renders shared modals with native dialog markup', () => {
    const html = renderToStaticMarkup(<Modal title="测试对话框" onClose={() => undefined}>内容</Modal>)
    expect(html).toContain('<dialog')
    expect(html).toContain('aria-labelledby=')
  })

  it('offers only fixed Light and dark appearance modes', () => {
    const html = renderToStaticMarkup(<AdminSiteSettings onSave={async () => undefined} />)

    expect(html).toContain('显示模式')
    expect(html).toContain('Light')
    expect(html).toContain('暗黑')
    expect(html).not.toContain('type="color"')
    expect(html).not.toContain('主色')
  })

  it('renders administrator-managed Alipay settings without exposing saved keys', () => {
    const html = renderToStaticMarkup(<AdminNotificationSettings initialData={{ settings: { host: '', port: 465, secure: true, user: '', from: '', passwordConfigured: false, source: 'environment' }, templates: [] }} onPasswordChanged={() => undefined} />)

    expect(html).toContain('支付宝电脑网站支付')
    expect(html).toContain('支付宝应用 ID')
    expect(html).toContain('异步通知地址')
    expect(html).toContain('应用私钥')
    expect(html).not.toContain('ALIPAY_PRIVATE_KEY')
  })

  it('keeps loading buttons disabled when callers pass disabled false', () => {
    const html = renderToStaticMarkup(<Button loading disabled={false}>保存</Button>)

    expect(html).toContain('disabled=""')
  })

  it('renders pagination buttons as non-submit controls inside forms', () => {
    const html = renderToStaticMarkup(<form><Pagination page={1} totalPages={2} total={30} onPageChange={() => undefined} /></form>)

    expect(html.match(/type="button"/g)).toHaveLength(2)
  })

  it('detects only pending orders with an active countdown', () => {
    const order: PortalOrder = { id: 'order-1', number: 'DNS1', serviceName: 'shop.example.com', cycle: 'monthly', amount: 6, status: 'pending', reservationExpiresAt: '2026-07-21T12:00:00Z' }
    expect(hasPendingCountdown([order])).toBe(true)
    expect(hasPendingCountdown([{ ...order, status: 'review' }])).toBe(true)
    expect(hasPendingCountdown([{ ...order, reservationExpiresAt: undefined }])).toBe(false)
  })

  it('merges portal DNS changes locally without another record-list request', () => {
    const first = { id: 'record-1', type: 'TXT' as const, host: '@', value: 'old', ttl: 600 }
    const second = { id: 'record-2', type: 'A' as const, host: 'www', value: '192.0.2.1', ttl: 600 }

    expect(upsertPortalRecord([first], { ...first, value: 'updated' })).toEqual([{ ...first, value: 'updated' }])
    expect(upsertPortalRecord([first], second)).toEqual([second, first])
    expect(removePortalRecord([second, first], second.id)).toEqual([first])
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

    expect(saleableDomains(state.domains, 'subdomain').map(domain => domain.id)).toEqual(['saleable', 'assigned'])
    expect(saleableDomains(state.domains, 'root').map(domain => domain.id)).toEqual(['saleable'])
    expect(selectedSaleableDomainId(state.domains, 'assigned', 'root')).toBe('saleable')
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
    const dashboardHtml = renderToStaticMarkup(<AdminDashboard state={{ ...state, dashboard: { ...state.dashboard, reviewOrderCount: 2, activeSubscriptionCount: 5, activeDomainCount: 9, expiringSubscriptionCount: 3, expiredSubscriptionCount: 1, errorDomainCount: 1, errorDomains: ['sync.example'] } }} onNavigate={() => undefined} />)

    expect(dashboardTaskCount({ reviewOrderCount: 2, expiringSubscriptionCount: 3, expiredSubscriptionCount: 1, errorDomainCount: 1 })).toBe(7)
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

  it('renders actionable DNS reconciliation rows and disables an active claim', () => {
    const operations: DnsOperationSummary[] = [
      { id: 'operation-review', domainId: 'domain-1', domainName: 'example.com', action: 'update', recordId: 'record-1', scope: 'admin', status: 'manual_review', attempts: 2, reconcileAttempts: 1, lastError: 'Remote record drifted', createdAt: '2026-08-04 10:00:00', updatedAt: '2026-08-04 11:00:00' },
      { id: 'operation-running', domainId: 'domain-2', domainName: 'example.net', action: 'delete', recordId: 'record-2', scope: 'root_grant', status: 'reconciling', attempts: 1, reconcileAttempts: 2, createdAt: '2026-08-04 10:00:00', updatedAt: '2026-08-04 11:00:00' },
    ]
    const html = renderToStaticMarkup(<AdminDnsOperations operations={operations} pagination={{ page: 1, totalPages: 1, total: 2 }} enabled onSearch={() => undefined} onPageChange={() => undefined} onReconcile={async () => undefined} />)

    expect(html).toContain('example.com')
    expect(html).toContain('Remote record drifted')
    expect(html).toContain('主域名授权')
    expect(html.match(/立即对账/g)).toHaveLength(2)
    expect(html.match(/disabled=""/g)).toHaveLength(1)
  })

  it('renders responsive background-job labels and distinct running states', () => {
    const snapshot: OperationsSnapshot = {
      backlog: { pendingNotifications: 2, dnsReconciliationBacklog: 1, domainRemovalBacklog: 0, unpaidRenewals: 3, expiringSubscriptions: 4, expiredSubscriptions: 1 },
      jobs: [
        { jobName: 'notifications', running: true, stale: false, consecutiveFailures: 0, lastProcessedCount: 2, lastDurationMs: 120, updatedAt: '2026-08-09 10:00:00' },
        { jobName: 'domain_removal', running: false, stale: true, consecutiveFailures: 0, lastProcessedCount: 0, lastDurationMs: 0, updatedAt: '2026-08-09 10:00:00' },
      ],
      alertSettings: { enabled: true, failureThreshold: 3, backlogThreshold: 100, cooldownMinutes: 30, webhookConfigured: true },
    }
    const html = renderToStaticMarkup(<AdminOperations snapshot={snapshot} onRefresh={async () => undefined} onRun={async () => undefined} onSaveAlerts={async () => undefined} onTestAlert={async () => undefined} />)

    expect(html).toContain('class="panel operations-backlog"')
    expect(html).toContain('data-label="最近成功"')
    expect(html).toContain('运行中')
    expect(html).toContain('状态过期')
    expect(html).toContain('badge--warning')
    expect(html).toContain('badge--danger')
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

  it('allows every domain to open removal confirmation', () => {
    const html = renderToStaticMarkup(<AdminDomains {...domainProps(createDemoState())} />)

    expect(html).not.toContain('无法移出 nimbus.cn')
    expect(html).toContain('aria-label="移出 nimbus.cn"')
  })

  it('shows durable remote deletion progress after a page refresh', () => {
    const state = createDemoState()
    state.domains = [{ ...state.domains[0], removalStatus: 'pending', removalLastError: 'provider unavailable' }]

    const html = renderToStaticMarkup(<AdminDomains {...domainProps(state)} />)

    expect(html).toContain('后台删除中')
    expect(html).toContain('title="provider unavailable"')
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

  it('defaults to preserving DNS and explains disabled remote deletion', () => {
    const html = renderToStaticMarkup(
      <DomainRemovalModal
        domain={createDemoState().domains[0]}
        orderCount={1}
        subscriptionCount={1}
        deleteDnsAvailable={false}
        deleteDnsReason="阿里云账号已停用"
        busy={false}
        error=""
        onClose={() => undefined}
        onConfirm={async () => undefined}
      />,
    )

    expect(html).toContain('保留线上解析')
    expect(html).toContain('阿里云账号已停用')
    expect(html).toContain('移出并保留解析')
    expect(html).toContain('订单')
    expect(html).toContain('订阅')
    expect(domainRemovalSubmitDisabled('delete', false, true, false)).toBe(true)
    expect(domainRemovalSubmitDisabled('delete', true, true, false)).toBe(false)
  })

  it('prevents every modal close path while domain removal is busy', () => {
    const removable = { ...createDemoState().domains[0], id: 'removable', customerId: undefined, subscriptionId: undefined, recordCount: 0 }
    const onClose = vi.fn()
    const confirmation = renderToStaticMarkup(<DomainRemovalModal domain={removable} orderCount={0} subscriptionCount={0} deleteDnsAvailable={false} deleteDnsReason="凭据不可用" busy error="" onClose={onClose} onConfirm={async () => undefined} />)

    domainRemovalCloseHandler(true, onClose)()
    expect(onClose).not.toHaveBeenCalled()
    domainRemovalCloseHandler(false, onClose)()
    expect(onClose).toHaveBeenCalledOnce()
    expect(confirmation.match(/disabled=""/g)).toHaveLength(4)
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
    const html = renderToStaticMarkup(<ImportDomainsModal account={{ id: 'source-1', name: 'Production', status: 'connected', maskedAccessKeyId: 'LTAI****1234', dnsManagementAvailable: true, domainCount: 0 }} zones={zones} loading={false} error="" onClose={() => undefined} onImport={async () => ({ imported: [], reconnected: [], restored: ['removed.example'], alreadyImported: [], conflicts: [] })} />)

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

})
