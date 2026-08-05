import { useSyncExternalStore } from 'react'
import type { SiteSettings } from './domain/types'

export const defaultSiteSettings: SiteSettings = {
  brandName: '澄域 DNS', brandMark: '澄', adminTitle: '澄域 DNS · 运营管理端', portalTitle: '澄域 DNS · 客户门户', faviconUrl: '/favicon.svg',
  themeMode: 'light',
}

let current = defaultSiteSettings
let activeSurface: 'admin' | 'portal' = 'portal'
let activeThemeMode: SiteSettings['themeMode'] = defaultSiteSettings.themeMode
const listeners = new Set<() => void>()
const themeListeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) }
const subscribeTheme = (listener: () => void) => { themeListeners.add(listener); return () => themeListeners.delete(listener) }
const themeStorageKey = 'chengyu-theme-mode'

export function useSiteSettings(): SiteSettings {
  return useSyncExternalStore(subscribe, () => current, () => current)
}

export function useThemeMode(): SiteSettings['themeMode'] {
  return useSyncExternalStore(subscribeTheme, () => activeThemeMode, () => activeThemeMode)
}

function storedThemeMode(): SiteSettings['themeMode'] | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const value = localStorage.getItem(themeStorageKey)
    return value === 'light' || value === 'dark' ? value : null
  } catch { return null }
}

function applyThemeMode(mode: SiteSettings['themeMode']): void {
  activeThemeMode = mode
  if (typeof document !== 'undefined') {
    const root = document.documentElement
    root.dataset.theme = mode
    root.style.colorScheme = mode
    document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute('content', mode === 'dark' ? '#212121' : '#ffffff')
  }
  themeListeners.forEach(listener => listener())
}

export function setThemeMode(mode: SiteSettings['themeMode']): void {
  if (typeof localStorage !== 'undefined') {
    try { localStorage.setItem(themeStorageKey, mode) } catch { /* storage can be unavailable */ }
  }
  applyThemeMode(mode)
}

export function applySiteSettings(settings: SiteSettings, surface = activeSurface): void {
  current = settings
  activeSurface = surface
  if (typeof document !== 'undefined') {
    const root = document.documentElement
    for (const property of ['--brand', '--brand-hover', '--brand-deep', '--brand-soft', '--warning', '--warning-ink', '--warning-soft', '--sidebar', '--sidebar-muted', '--surface', '--surface-strong', '--border', '--border-strong']) root.style.removeProperty(property)
    applyThemeMode(storedThemeMode() ?? settings.themeMode)
    document.title = surface === 'admin' ? settings.adminTitle : settings.portalTitle
    let icon = document.querySelector<HTMLLinkElement>('link[rel~="icon"]')
    if (!icon) { icon = document.createElement('link'); icon.rel = 'icon'; document.head.append(icon) }
    icon.href = settings.faviconUrl
  }
  listeners.forEach(listener => listener())
}

export async function loadAndApplySiteSettings(surface: 'admin' | 'portal'): Promise<SiteSettings> {
  try {
    const response = await fetch('/api/site-settings', { credentials: 'include', signal: AbortSignal.timeout(2500) })
    if (!response.ok) throw new Error('site settings unavailable')
    const settings = await response.json() as SiteSettings
    applySiteSettings(settings, surface)
    return settings
  } catch {
    applySiteSettings(defaultSiteSettings, surface)
    return defaultSiteSettings
  }
}
