import { describe, expect, it } from 'vitest'
import { defaultSiteSettings, parseSiteSettings } from './site-settings.js'

describe('site settings validation', () => {
  it('accepts Light/Dark modes and safe favicon locations', () => {
    expect(parseSiteSettings({ ...defaultSiteSettings, faviconUrl: 'https://cdn.example.com/site.ico', themeMode: 'dark' })).toMatchObject({ faviconUrl: 'https://cdn.example.com/site.ico', themeMode: 'dark' })
    expect(parseSiteSettings({ ...defaultSiteSettings, faviconUrl: '/assets/site.ico' }).faviconUrl).toBe('/assets/site.ico')
  })

  it('rejects script URLs and unsupported theme modes', () => {
    expect(() => parseSiteSettings({ ...defaultSiteSettings, faviconUrl: 'javascript:alert(1)' })).toThrowError(/HTTP\(S\)/)
    expect(() => parseSiteSettings({ ...defaultSiteSettings, themeMode: 'system' })).toThrowError(/Light 或 Dark/)
  })
})
