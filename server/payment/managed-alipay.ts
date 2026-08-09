import { createPrivateKey, createPublicKey } from 'node:crypto'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { ServerConfig } from '../config.js'
import { CredentialVault, type CredentialEnvelope } from '../credential-vault.js'
import { ApiError } from '../errors.js'
import { AlipayProvider } from './alipay.js'

const defaultGateway = 'https://openapi.alipay.com/gateway.do'
const officialGatewayHosts = new Set(['openapi.alipay.com', 'openapi-sandbox.dl.alipaydev.com'])

interface PaymentSettingsRow extends RowDataPacket {
  enabled: number
  app_id: string
  seller_id: string
  gateway: string
  public_base_url: string
  credentials_key_id: string | null
  credentials_ciphertext: string | null
  credentials_iv: string | null
  credentials_auth_tag: string | null
  updated_by: number | null
}

export interface AlipaySettingsSummary {
  enabled: boolean
  appId: string
  sellerId: string
  gateway: string
  publicBaseUrl: string
  credentialsConfigured: boolean
  available: boolean
  source: 'database' | 'environment'
  notifyUrl: string
  returnUrl: string
  messageUrl: string
}

export interface AlipaySettingsInput {
  enabled: unknown
  appId: unknown
  sellerId?: unknown
  gateway: unknown
  publicBaseUrl: unknown
  privateKey?: unknown
  alipayPublicKey?: unknown
  clearCredentials?: unknown
}

function clean(value: unknown, max: number, field: string): string {
  const result = String(value ?? '').trim()
  if (result.length > max) throw new ApiError(400, 'INVALID_ALIPAY_SETTINGS', `${field}格式无效`)
  return result
}

function gatewayUrl(value: unknown, allowLegacyOfficialHttp = false): string {
  const gateway = clean(value, 255, '网关地址') || defaultGateway
  let url: URL
  try { url = new URL(gateway) } catch { throw new ApiError(400, 'INVALID_ALIPAY_SETTINGS', '网关地址无效') }
  if (allowLegacyOfficialHttp && url.protocol === 'http:' && officialGatewayHosts.has(url.hostname)) url.protocol = 'https:'
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new ApiError(400, 'INVALID_ALIPAY_SETTINGS', '网关必须是无查询参数的 HTTPS 地址')
  if (url.pathname.endsWith('/gateway.do/')) url.pathname = url.pathname.slice(0, -1)
  return url.toString()
}

function key(value: unknown, field: string, kind: 'private' | 'public'): string {
  const result = String(value ?? '').replace(/\\n/g, '\n').trim()
  if (result.length > 20_000) throw new ApiError(400, 'INVALID_ALIPAY_SETTINGS', `${field}格式无效`)
  if (!result || result.includes('-----BEGIN ')) return result
  const body = result.replace(/\s+/g, '').match(/.{1,64}/g)?.join('\n') ?? ''
  return kind === 'private' ? `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----` : `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----`
}

export function alipaySettingsInput(value: AlipaySettingsInput) {
  if (typeof value.enabled !== 'boolean') throw new ApiError(400, 'INVALID_ALIPAY_SETTINGS', '请选择支付宝启用状态')
  const appId = clean(value.appId, 64, '应用 ID')
  const sellerId = clean(value.sellerId, 32, '商户 PID')
  if (sellerId && !/^\d{16,32}$/.test(sellerId)) throw new ApiError(400, 'INVALID_ALIPAY_SETTINGS', '商户 PID 应为 16 至 32 位数字')
  const gateway = gatewayUrl(value.gateway)
  const publicBaseUrl = clean(value.publicBaseUrl, 255, '公网地址')
  let publicUrl: URL
  try { publicUrl = new URL(publicBaseUrl) } catch { throw new ApiError(400, 'INVALID_ALIPAY_SETTINGS', '请填写完整的站点公网地址') }
  const localDevelopment = ['localhost', '127.0.0.1', '::1'].includes(publicUrl.hostname)
  if ((!localDevelopment && publicUrl.protocol !== 'https:') || publicUrl.username || publicUrl.password || publicUrl.search || publicUrl.hash) throw new ApiError(400, 'INVALID_ALIPAY_SETTINGS', '站点公网地址必须使用 HTTPS，且不能包含查询参数')
  publicUrl.pathname = publicUrl.pathname.replace(/\/$/, '') || '/'
  const privateKey = value.privateKey === undefined ? undefined : key(value.privateKey, '应用私钥', 'private')
  const alipayPublicKey = value.alipayPublicKey === undefined ? undefined : key(value.alipayPublicKey, '支付宝公钥', 'public')
  if ((privateKey === undefined) !== (alipayPublicKey === undefined)) throw new ApiError(400, 'INVALID_ALIPAY_SETTINGS', '应用私钥和支付宝公钥必须同时填写')
  if (value.clearCredentials === true && privateKey) throw new ApiError(400, 'INVALID_ALIPAY_SETTINGS', '清除密钥后不能同时提交新密钥')
  if (privateKey && alipayPublicKey) {
    try { createPrivateKey(privateKey); createPublicKey(alipayPublicKey) } catch { throw new ApiError(400, 'INVALID_ALIPAY_SETTINGS', 'RSA2 密钥格式无效，请使用 PKCS#8 应用私钥和支付宝公钥') }
  }
  return { enabled: value.enabled, appId, sellerId, gateway, publicBaseUrl: publicUrl.toString().replace(/\/$/, ''), privateKey, alipayPublicKey, clearCredentials: value.clearCredentials === true }
}

function urls(baseUrl: string) {
  const normalized = baseUrl.replace(/\/$/, '')
  return { notifyUrl: `${normalized}/api/payments/alipay/callback`, returnUrl: `${normalized}/portal.html?payment=alipay`, messageUrl: `${normalized}/api/payments/alipay/message` }
}

function environmentSettings(fallback: ServerConfig, baseUrl: string): AlipaySettingsSummary {
  let gateway = fallback.alipayGateway || defaultGateway
  let gatewayValid = true
  try { gateway = gatewayUrl(gateway, true) } catch { gatewayValid = false }
  const configured = Boolean(fallback.alipayAppId && fallback.alipaySellerId && fallback.alipayPrivateKey && fallback.alipayPublicKey)
  return { enabled: configured, appId: fallback.alipayAppId ?? '', sellerId: fallback.alipaySellerId ?? '', gateway, publicBaseUrl: baseUrl, credentialsConfigured: configured, available: configured && gatewayValid, source: 'environment', ...urls(baseUrl) }
}

export class ManagedAlipayProvider {
  constructor(private readonly db: Pool | null, private readonly vault: CredentialVault, private readonly fallback: ServerConfig, private readonly baseUrl: string) {}

  async settings(): Promise<AlipaySettingsSummary> {
    if (!this.db) return environmentSettings(this.fallback, this.baseUrl)
    const [rows] = await this.db.query<PaymentSettingsRow[]>('SELECT enabled, app_id, seller_id, gateway, public_base_url, credentials_key_id, credentials_ciphertext, credentials_iv, credentials_auth_tag, updated_by FROM payment_settings WHERE id=1')
    const row = rows[0]
    if (!row || (!row.updated_by && !row.app_id)) return environmentSettings(this.fallback, this.baseUrl)
    const credentialsConfigured = Boolean(row.credentials_key_id && row.credentials_ciphertext && row.credentials_iv && row.credentials_auth_tag)
    const enabled = Boolean(row.enabled)
    const publicBaseUrl = row.public_base_url || this.baseUrl
    let gateway = row.gateway || defaultGateway
    let gatewayValid = true
    try { gateway = gatewayUrl(gateway, true) } catch { gatewayValid = false }
    return { enabled, appId: row.app_id, sellerId: row.seller_id, gateway, publicBaseUrl, credentialsConfigured, available: enabled && Boolean(row.seller_id) && credentialsConfigured && gatewayValid, source: 'database', ...urls(publicBaseUrl) }
  }

  async provider(): Promise<AlipayProvider | null> {
    const settings = await this.settings()
    if (!settings.available) return null
    let privateKey = this.fallback.alipayPrivateKey ?? ''
    let alipayPublicKey = this.fallback.alipayPublicKey ?? ''
    if (settings.source === 'database') {
      const [rows] = await this.db!.query<PaymentSettingsRow[]>('SELECT credentials_key_id, credentials_ciphertext, credentials_iv, credentials_auth_tag FROM payment_settings WHERE id=1')
      const row = rows[0]
      if (!row?.credentials_key_id || !row.credentials_ciphertext || !row.credentials_iv || !row.credentials_auth_tag) return null
      const credentials = this.vault.decryptAlipayCredentials({ keyId: row.credentials_key_id, ciphertext: row.credentials_ciphertext, iv: row.credentials_iv, authTag: row.credentials_auth_tag } satisfies CredentialEnvelope)
      privateKey = credentials.privateKey
      alipayPublicKey = credentials.alipayPublicKey
    }
    privateKey = key(privateKey, '应用私钥', 'private')
    alipayPublicKey = key(alipayPublicKey, '支付宝公钥', 'public')
    return new AlipayProvider({ appId: settings.appId, sellerId: settings.sellerId, privateKey, alipayPublicKey, gateway: settings.gateway, notifyUrl: settings.notifyUrl, returnUrl: settings.returnUrl })
  }
}
