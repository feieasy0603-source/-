import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Modal } from '../components/Ui'
import { createDemoState } from '../data/seed'
import type { PortalOrder } from '../domain/types'
import { saleableDomains, selectedSaleableDomainId } from '../pages/admin/AdminOrders'
import { AdminApp } from './AdminApp'
import { hasPendingCountdown, PortalApp, type PortalInitialData } from './PortalApp'

const portalData: PortalInitialData = {
  domains: [{ id: 'domain-1', name: 'example.com', status: 'available', monthlyPrice: 6, yearlyPrice: 60, rootMonthlyPrice: 29, rootYearlyPrice: 299 }],
  orders: [],
  namespaces: [],
  grants: [],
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
  })

  it('renders shared modals with native dialog markup', () => {
    const html = renderToStaticMarkup(<Modal title="测试对话框" onClose={() => undefined}>内容</Modal>)
    expect(html).toContain('<dialog')
    expect(html).toContain('aria-labelledby=')
  })

  it('detects only pending orders with an active countdown', () => {
    const order: PortalOrder = { id: 'order-1', number: 'DNS1', serviceName: 'shop.example.com', cycle: 'monthly', amount: 6, status: 'pending', reservationExpiresAt: '2026-07-21T12:00:00Z' }
    expect(hasPendingCountdown([order])).toBe(true)
    expect(hasPendingCountdown([{ ...order, status: 'review' }])).toBe(false)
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
})
