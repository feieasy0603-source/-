import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import { ApiError } from './errors.js'

export interface SiteSettings {
  brandName: string
  brandMark: string
  adminTitle: string
  portalTitle: string
  faviconUrl: string
  themeMode: 'light' | 'dark'
}

export const defaultSiteSettings: SiteSettings = {
  brandName: '澄域 DNS',
  brandMark: '澄',
  adminTitle: '澄域 DNS · 运营管理端',
  portalTitle: '澄域 DNS · 客户门户',
  faviconUrl: '/favicon.svg',
  themeMode: 'light',
}

type Queryable = Pick<Pool | PoolConnection, 'query'>

function settingsRow(row: RowDataPacket | undefined): SiteSettings {
  if (!row) return defaultSiteSettings
  return {
    brandName: String(row.brand_name), brandMark: String(row.brand_mark), adminTitle: String(row.admin_title), portalTitle: String(row.portal_title), faviconUrl: String(row.favicon_url),
    themeMode: row.theme_mode === 'dark' ? 'dark' : 'light',
  }
}

export async function loadSiteSettings(db: Queryable): Promise<SiteSettings> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT brand_name, brand_mark, admin_title, portal_title, favicon_url, theme_mode FROM site_settings WHERE id=1 LIMIT 1')
  return settingsRow(rows[0])
}

function text(value: unknown, label: string, max: number): string {
  const result = String(value ?? '').trim()
  if (!result || result.length > max) throw new ApiError(400, 'INVALID_SITE_SETTINGS', `${label}长度无效`)
  return result
}

function favicon(value: unknown): string {
  const result = text(value, 'Favicon 地址', 1000)
  if (result.startsWith('/') && !result.startsWith('//')) return result
  try {
    const url = new URL(result)
    if (url.protocol === 'http:' || url.protocol === 'https:') return result
  } catch { /* handled below */ }
  throw new ApiError(400, 'INVALID_SITE_SETTINGS', 'Favicon 请使用站内路径或 HTTP(S) 地址')
}

export function parseSiteSettings(input: Record<string, unknown>): SiteSettings {
  const themeMode = String(input.themeMode ?? '')
  if (themeMode !== 'light' && themeMode !== 'dark') throw new ApiError(400, 'INVALID_SITE_SETTINGS', '主题模式仅支持 Light 或 Dark')
  return {
    brandName: text(input.brandName, '品牌名称', 50),
    brandMark: text(input.brandMark, '品牌简称', 4),
    adminTitle: text(input.adminTitle, '管理端网页标题', 100),
    portalTitle: text(input.portalTitle, '客户门户网页标题', 100),
    faviconUrl: favicon(input.faviconUrl),
    themeMode,
  }
}

export async function saveSiteSettings(connection: PoolConnection, settings: SiteSettings, adminId: number | null): Promise<void> {
  await connection.query('UPDATE site_settings SET brand_name=?, brand_mark=?, admin_title=?, portal_title=?, favicon_url=?, theme_mode=?, updated_by=? WHERE id=1', [settings.brandName, settings.brandMark, settings.adminTitle, settings.portalTitle, settings.faviconUrl, settings.themeMode, adminId])
}
