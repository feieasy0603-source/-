import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createDemoState } from '../data/seed'
import { AdminApp } from './AdminApp'
import { PortalApp, type PortalInitialData } from './PortalApp'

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
    expect(html).not.toContain('客户门户')
  })

  it('renders the portal without an administration-view switch', () => {
    const html = renderToStaticMarkup(<PortalApp initialData={portalData} />)
    expect(html).toContain('客户门户')
    expect(html).toContain('购买二级域名')
    expect(html).not.toContain('管理端')
  })
})
