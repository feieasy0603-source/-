import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createDemoState } from './data/seed'
import { App } from './App'

describe('application views', () => {
  it('renders the registrar operations dashboard by default', () => {
    const html = renderToStaticMarkup(<App initialState={createDemoState()} />)
    expect(html).toContain('经营总览')
    expect(html).toContain('待确认收款')
    expect(html).toContain('阿里云云解析')
  })

  it('renders the customer marketplace when requested', () => {
    const html = renderToStaticMarkup(<App initialState={createDemoState()} initialView="customer" />)
    expect(html).toContain('解析服务市场')
    expect(html).toContain('二级域名解析')
    expect(html).toContain('主域名解析')
  })
})
