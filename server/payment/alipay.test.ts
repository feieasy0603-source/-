import { createVerify, generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AlipayProvider, signAlipayFields, verifyAndApplyAlipayCallback, verifyAndRecordRefundDepositback, type PaymentApplyResult, type PaymentMessageRepository, type PaymentRepository } from './alipay.js'

class MemoryPaymentRepository implements PaymentRepository {
  trades = new Set<string>()
  async applySuccessfulPayment(orderNumber: string, tradeNumber: string, amount: number): Promise<PaymentApplyResult> {
    if (this.trades.has(tradeNumber)) return { applied: false, reason: 'duplicate' }
    this.trades.add(tradeNumber)
    return { applied: true, orderNumber, amount }
  }
}

class MemoryMessageRepository implements PaymentMessageRepository {
  notifications = new Set<string>()
  async recordRefundDepositback(input: Parameters<PaymentMessageRepository['recordRefundDepositback']>[0]): Promise<{ recorded: boolean }> {
    if (this.notifications.has(input.notifyId)) return { recorded: false }
    this.notifications.add(input.notifyId)
    return { recorded: true }
  }
}

describe('Alipay RSA2 adapter', () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  const provider = new AlipayProvider({ appId: '2026000000000000', sellerId: '2088000000000000', privateKey: keys.privateKey, alipayPublicKey: keys.publicKey, gateway: 'https://openapi.alipay.test/gateway.do', notifyUrl: 'https://dns.example.com/api/payments/alipay/callback', returnUrl: 'https://dns.example.com/portal.html?payment=alipay' })
  afterEach(() => vi.useRealTimers())

  it('verifies signed callback fields and rejects tampering', () => {
    const fields = { app_id: '2026000000000000', auth_app_id: '2026000000000000', seller_id: '2088000000000000', out_trade_no: 'DNS202607210001', trade_no: '2026072122000001', trade_status: 'TRADE_SUCCESS', total_amount: '6.00', sign_type: 'RSA2' }
    const sign = signAlipayFields(fields, keys.privateKey)
    expect(provider.verifyCallback({ ...fields, sign })).toBe(true)
    expect(provider.verifyCallback({ ...fields, total_amount: '60.00', sign })).toBe(false)
    expect(provider.verifyCallback({ ...fields, seller_id: '2088000000000001', sign })).toBe(false)

    const { sign_type: _ignored, ...legacyFields } = fields
    expect(provider.verifyCallback({ ...fields, sign: signAlipayFields(legacyFields, keys.privateKey) })).toBe(true)
  })

  it('applies a valid successful callback only once', async () => {
    const repository = new MemoryPaymentRepository()
    const fields = { app_id: '2026000000000000', auth_app_id: '2026000000000000', seller_id: '2088000000000000', out_trade_no: 'DNS202607210001', trade_no: '2026072122000001', trade_status: 'TRADE_SUCCESS', total_amount: '6.00', sign_type: 'RSA2' }
    const callback = { ...fields, sign: signAlipayFields(fields, keys.privateKey) }
    expect(await verifyAndApplyAlipayCallback(provider, repository, callback)).toMatchObject({ applied: true })
    expect(await verifyAndApplyAlipayCallback(provider, repository, callback)).toEqual({ applied: false, reason: 'duplicate' })
  })

  it('creates a signed page-pay URL for the exact order', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-08-08T04:30:51.000Z'))
    const url = new URL(provider.createOrder({ number: 'DNS202607210001', subject: 'shop/example.com = 二级域名&解析', amount: 6 }))
    expect(url.origin + url.pathname).toBe('https://openapi.alipay.test/gateway.do')
    expect(url.searchParams.get('method')).toBe('alipay.trade.page.pay')
    expect(url.searchParams.get('sign')).toBeTruthy()
    expect(url.searchParams.get('charset')).toBe('utf-8')
    expect(url.searchParams.get('timestamp')).toBe('2026-08-08 12:30:51')
    expect(url.searchParams.get('biz_content')).toContain('DNS202607210001')
    expect(provider.formActionSources()).toContain('https://*.alipay.com')
    expect(JSON.parse(url.searchParams.get('biz_content') ?? '{}')).toMatchObject({ product_code: 'FAST_INSTANT_TRADE_PAY', integration_type: 'PCWEB', timeout_express: '30m', subject: 'shop example.com 二级域名 解析' })
    const form = provider.createOrderForm({ number: 'DNS202607210001', subject: 'shop.example.com 解析服务', amount: 6 }, 'test-nonce')
    expect(form).toContain('method="post"')
    expect(form).toContain('accept-charset="utf-8"')
    expect(form).toContain('action="https://openapi.alipay.test/gateway.do?app_id=2026000000000000&amp;method=alipay.trade.page.pay')
    expect(form).toContain('&amp;charset=utf-8')
    expect(form).toContain('&amp;sign=')
    expect(form).toContain('&amp;notify_url=https%3A%2F%2Fdns.example.com%2Fapi%2Fpayments%2Falipay%2Fcallback')
    expect(form).toContain('nonce="test-nonce"')
    expect(form).toContain('name="biz_content"')
    expect(form).not.toContain('name="app_id"')
    expect(form).not.toContain('name="charset"')
    expect(form).not.toContain('name="sign"')
  })

  it('includes sign_type in the page-pay signature content required by Alipay', () => {
    const fields = {
      app_id: '2021006160641861',
      biz_content: '{"out_trade_no":"DNS17861662378423971","product_code":"FAST_INSTANT_TRADE_PAY","total_amount":"6.00","subject":"kkkkk.qieasy.cn 解析服务","integration_type":"PCWEB","timeout_express":"30m"}',
      charset: 'utf-8',
      format: 'JSON',
      method: 'alipay.trade.page.pay',
      notify_url: 'https://dns.qixuea.com/api/payments/alipay/callback',
      return_url: 'https://dns.qixuea.com/portal.html?payment=alipay',
      sign_type: 'RSA2',
      timestamp: '2026-08-08 13:17:22',
      version: '1.0',
    }
    const expected = 'app_id=2021006160641861&biz_content={"out_trade_no":"DNS17861662378423971","product_code":"FAST_INSTANT_TRADE_PAY","total_amount":"6.00","subject":"kkkkk.qieasy.cn 解析服务","integration_type":"PCWEB","timeout_express":"30m"}&charset=utf-8&format=JSON&method=alipay.trade.page.pay&notify_url=https://dns.qixuea.com/api/payments/alipay/callback&return_url=https://dns.qixuea.com/portal.html?payment=alipay&sign_type=RSA2&timestamp=2026-08-08 13:17:22&version=1.0'
    const signature = signAlipayFields(fields, keys.privateKey)
    const verifier = createVerify('RSA-SHA256'); verifier.update(expected, 'utf8'); verifier.end()
    expect(verifier.verify(keys.publicKey, signature, 'base64')).toBe(true)
  })

  it('verifies and deduplicates refund deposit-back messages', async () => {
    const repository = new MemoryMessageRepository()
    const fields = { app_id: '2026000000000000', notify_id: 'notify-refund-1', msg_method: 'alipay.trade.refund.depositback.completed', version: '1.1', charset: 'UTF-8', biz_content: JSON.stringify({ trade_no: '2026072122000001', out_trade_no: 'DNS202607210001', out_request_no: 'REFUND001', dback_status: 'S', dback_amount: '6.00' }), sign_type: 'RSA2' }
    const message = { ...fields, sign: signAlipayFields(fields, keys.privateKey) }
    expect(await verifyAndRecordRefundDepositback(provider, repository, message)).toEqual({ recorded: true })
    expect(await verifyAndRecordRefundDepositback(provider, repository, message)).toEqual({ recorded: false, reason: 'duplicate' })
  })
})
