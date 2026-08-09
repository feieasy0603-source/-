import { createSign, createVerify } from 'node:crypto'

export interface AlipayConfig { appId: string; sellerId?: string; privateKey: string; alipayPublicKey: string; gateway: string; notifyUrl: string; returnUrl: string }
export interface AlipayOrder { number: string; subject: string; amount: number }
export interface PaymentApplyResult { applied: boolean; reason?: string; orderNumber?: string; amount?: number }
export interface PaymentRepository { applySuccessfulPayment(orderNumber: string, tradeNumber: string, amount: number, payload?: Record<string, string>): Promise<PaymentApplyResult> }
export interface PaymentMessageRepository { recordRefundDepositback(input: { notifyId: string; orderNumber: string; tradeNumber: string; requestNumber: string; status: 'S' | 'F'; amount?: number; payload: Record<string, string> }): Promise<{ recorded: boolean }> }

const pageQueryFields = new Set([
  'app_id', 'method', 'format', 'charset', 'sign_type', 'sign', 'timestamp', 'version',
  'notify_url', 'return_url', 'auth_token', 'app_auth_token', 'app_cert_sn', 'alipay_root_cert_sn',
])

function key(value: string): string { return value.replace(/\\n/g, '\n').trim() }
function canonical(fields: Record<string, string>, excludeSignType = false): string {
  return Object.entries(fields)
    .filter(([name, value]) => name !== 'sign' && (!excludeSignType || name !== 'sign_type') && value !== '')
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([name, value]) => `${name}=${value}`)
    .join('&')
}
export function signAlipayFields(fields: Record<string, string>, privateKey: string): string { const signer = createSign('RSA-SHA256'); signer.update(canonical(fields), 'utf8'); signer.end(); return signer.sign(key(privateKey), 'base64') }

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character] ?? character))
}

function safeSubject(value: string): string {
  const subject = value.replace(/[\\/=&]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 256)
  return subject || 'DNS 解析服务'
}

function alipayTimestamp(now = new Date()): string {
  return new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19)
}

export class AlipayProvider {
  constructor(private readonly config: AlipayConfig) {}
  private requestFields(order: AlipayOrder): Record<string, string> {
    if (!Number.isFinite(order.amount) || order.amount <= 0 || order.amount > 100_000_000) throw new Error('Invalid Alipay order amount')
    if (!/^[A-Za-z0-9_]{1,64}$/.test(order.number)) throw new Error('Invalid Alipay order number')
    const fields: Record<string, string> = {
      app_id: this.config.appId,
      method: 'alipay.trade.page.pay',
      format: 'JSON',
      charset: 'utf-8',
      sign_type: 'RSA2',
      timestamp: alipayTimestamp(),
      version: '1.0',
      notify_url: this.config.notifyUrl,
      return_url: this.config.returnUrl,
      biz_content: JSON.stringify({ out_trade_no: order.number, product_code: 'FAST_INSTANT_TRADE_PAY', total_amount: order.amount.toFixed(2), subject: safeSubject(order.subject), integration_type: 'PCWEB', timeout_express: '30m' }),
    }
    fields.sign = signAlipayFields(fields, this.config.privateKey)
    return fields
  }
  private verifySignature(fields: Record<string, string>): boolean {
    if (!fields.sign || fields.app_id !== this.config.appId) return false
    const verify = (content: string) => { const verifier = createVerify('RSA-SHA256'); verifier.update(content, 'utf8'); verifier.end(); return verifier.verify(key(this.config.alipayPublicKey), fields.sign, 'base64') }
    try {
      if (verify(canonical(fields))) return true
      return Boolean(fields.sign_type && verify(canonical(fields, true)))
    } catch { return false }
  }
  verifyCallback(fields: Record<string, string>): boolean {
    if (!this.verifySignature(fields)) return false
    if (this.config.sellerId && (fields.seller_id !== this.config.sellerId || (fields.auth_app_id && fields.auth_app_id !== this.config.appId))) return false
    return true
  }
  verifyMessage(fields: Record<string, string>): boolean { return this.verifySignature(fields) }
  gatewayOrigin(): string { return new URL(this.config.gateway).origin }
  formActionSources(): string { return [this.gatewayOrigin(), 'https://*.alipay.com', 'https://*.alipaydev.com'].join(' ') }
  createOrder(order: AlipayOrder): string {
    const fields = this.requestFields(order)
    const url = new URL(this.config.gateway)
    for (const [name, value] of Object.entries(fields)) url.searchParams.set(name, value)
    return url.toString()
  }
  createOrderForm(order: AlipayOrder, nonce: string): string {
    const fields = this.requestFields(order)
    const actionUrl = new URL(this.config.gateway)
    for (const [name, value] of Object.entries(fields)) {
      if (pageQueryFields.has(name)) actionUrl.searchParams.set(name, value)
    }
    const action = escapeHtml(actionUrl.toString())
    const inputs = Object.entries(fields).filter(([name]) => !pageQueryFields.has(name)).map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`).join('')
    return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="referrer" content="no-referrer"><title>正在前往支付宝</title></head><body><form id="alipay-form" method="post" accept-charset="utf-8" action="${action}">${inputs}<noscript><button type="submit">继续前往支付宝</button></noscript></form><script nonce="${escapeHtml(nonce)}">document.getElementById('alipay-form').submit()</script></body></html>`
  }
}

export async function verifyAndApplyAlipayCallback(provider: AlipayProvider, repository: PaymentRepository, fields: Record<string, string>): Promise<PaymentApplyResult> {
  if (!provider.verifyCallback(fields)) return { applied: false, reason: 'invalid_signature' }
  if (!['TRADE_SUCCESS', 'TRADE_FINISHED'].includes(fields.trade_status)) return { applied: false, reason: 'ignored_status' }
  const amount = Number(fields.total_amount)
  if (!fields.out_trade_no || !fields.trade_no || !Number.isFinite(amount)) return { applied: false, reason: 'invalid_payload' }
  return repository.applySuccessfulPayment(fields.out_trade_no, fields.trade_no, amount, fields)
}

export async function verifyAndRecordRefundDepositback(provider: AlipayProvider, repository: PaymentMessageRepository, fields: Record<string, string>): Promise<{ recorded: boolean; reason?: string }> {
  if (!provider.verifyMessage(fields)) return { recorded: false, reason: 'invalid_signature' }
  if (fields.msg_method !== 'alipay.trade.refund.depositback.completed') return { recorded: false, reason: 'ignored_message' }
  let content: Record<string, unknown>
  try { content = JSON.parse(fields.biz_content ?? '{}') as Record<string, unknown> } catch { return { recorded: false, reason: 'invalid_payload' } }
  const status = content.dback_status
  const amount = content.dback_amount === undefined ? undefined : Number(content.dback_amount)
  if (!fields.notify_id || typeof content.trade_no !== 'string' || typeof content.out_trade_no !== 'string' || typeof content.out_request_no !== 'string' || (status !== 'S' && status !== 'F') || (amount !== undefined && (!Number.isFinite(amount) || amount < 0))) return { recorded: false, reason: 'invalid_payload' }
  const result = await repository.recordRefundDepositback({ notifyId: fields.notify_id, orderNumber: content.out_trade_no, tradeNumber: content.trade_no, requestNumber: content.out_request_no, status, amount, payload: fields })
  return result.recorded ? result : { recorded: false, reason: 'duplicate' }
}
