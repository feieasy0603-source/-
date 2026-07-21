import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createDemoState } from './data/seed'
import { App } from './App'

describe('application views', () => {
  it('renders the operations dashboard', () => {
    const html = renderToStaticMarkup(<App initialState={createDemoState()} />)
    expect(html).toContain('经营总览')
    expect(html).toContain('待确认收款')
    expect(html).toContain('阿里云云解析')
  })

  it('does not expose a customer view switch', () => { expect(renderToStaticMarkup(<App initialState={createDemoState()} />)).not.toContain('客户端') })
})
