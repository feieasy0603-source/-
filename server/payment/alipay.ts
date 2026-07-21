export interface AlipayConfig { appId: string; privateKey: string; alipayPublicKey: string; gateway: string; notifyUrl: string; returnUrl: string }
export interface AlipayOrder { number: string; subject: string; amount: number }
export interface PaymentApplyResult { applied: boolean; reason?: string; orderNumber?: string; amount?: number }
export interface PaymentRepository { applySuccessfulPayment(orderNumber: string, tradeNumber: string, amount: number, payload?: Record<string, string>): Promise<PaymentApplyResult> }

function key(value: string): string { return value.replace(/\\n/g, '\n').trim() }
function canonical(fields: Record<string, string>): string { return Object.entries(fields).filter(([name, value]) => name !== 'sign' && name !== 'sign_type' && value !== '').sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => `${name}=${value}`).join('&') }
export function signAlipayFields(fields: Record<string, string>, privateKey: string): string { const signer = createSign('RSA-SHA256'); signer.update(canonical(fields), 'utf8'); signer.end(); return signer.sign(key(privateKey), 'base64') }
export class AlipayProvider {
  constructor(private readonly config: AlipayConfig) {}
  verifyCallback(fields: Record<string, string>): boolean {
    if (!fields.sign || fields.app_id !== this.config.appId) return false
    try { const verifier = createVerify('RSA-SHA256'); verifier.update(canonical(fields), 'utf8'); verifier.end(); return verifier.verify(key(this.config.alipayPublicKey), fields.sign, 'base64') } catch { return false }
  }
  createOrder(order: AlipayOrder): string {
    if (!Number.isFinite(order.amount) || order.amount <= 0) throw new Error('Invalid Alipay order amount')
    const fields: Record<string, string> = {
      app_id: this.config.appId, method: 'alipay.trade.page.pay', format: 'JSON', charset: 'utf-8', sign_type: 'RSA2', timestamp: new Date().toISOString().replace('T', ' ').slice(0, 19), version: '1.0', notify_url: this.config.notifyUrl, return_url: this.config.returnUrl,
      biz_content: JSON.stringify({ out_trade_no: order.number, product_code: 'FAST_INSTANT_TRADE_PAY', total_amount: order.amount.toFixed(2), subject: order.subject.slice(0, 256) }),
    }
    fields.sign = signAlipayFields(fields, this.config.privateKey)
    const url = new URL(this.config.gateway)
    for (const [name, value] of Object.entries(fields)) url.searchParams.set(name, value)
    return url.toString()
  }
}
export async function verifyAndApplyAlipayCallback(provider: AlipayProvider, repository: PaymentRepository, fields: Record<string, string>): Promise<PaymentApplyResult> {
  if (!provider.verifyCallback(fields)) return { applied: false, reason: 'invalid_signature' }
  if (!['TRADE_SUCCESS', 'TRADE_FINISHED'].includes(fields.trade_status)) return { applied: false, reason: 'ignored_status' }
  const amount = Number(fields.total_amount)
  if (!fields.out_trade_no || !fields.trade_no || !Number.isFinite(amount)) return { applied: false, reason: 'invalid_payload' }
  return repository.applySuccessfulPayment(fields.out_trade_no, fields.trade_no, amount, fields)
}
import { createSign, createVerify } from 'node:crypto'
