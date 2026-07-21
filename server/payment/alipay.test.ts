import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { AlipayProvider, signAlipayFields, verifyAndApplyAlipayCallback, type PaymentApplyResult, type PaymentRepository } from './alipay.js'

class MemoryPaymentRepository implements PaymentRepository {
  trades = new Set<string>()
  async applySuccessfulPayment(orderNumber: string, tradeNumber: string, amount: number): Promise<PaymentApplyResult> {
    if (this.trades.has(tradeNumber)) return { applied: false, reason: 'duplicate' }
    this.trades.add(tradeNumber)
    return { applied: true, orderNumber, amount }
  }
}

describe('Alipay RSA2 adapter', () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  const provider = new AlipayProvider({ appId: '2026000000000000', privateKey: keys.privateKey, alipayPublicKey: keys.publicKey, gateway: 'https://openapi.alipay.test/gateway.do', notifyUrl: 'https://dns.example.com/api/payments/alipay/callback', returnUrl: 'https://dns.example.com/portal.html' })

  it('verifies signed callback fields and rejects tampering', () => {
    const fields = { app_id: '2026000000000000', out_trade_no: 'DNS202607210001', trade_no: '2026072122000001', trade_status: 'TRADE_SUCCESS', total_amount: '6.00' }
    const sign = signAlipayFields(fields, keys.privateKey)
    expect(provider.verifyCallback({ ...fields, sign, sign_type: 'RSA2' })).toBe(true)
    expect(provider.verifyCallback({ ...fields, total_amount: '60.00', sign, sign_type: 'RSA2' })).toBe(false)
  })

  it('applies a valid successful callback only once', async () => {
    const repository = new MemoryPaymentRepository()
    const fields = { app_id: '2026000000000000', out_trade_no: 'DNS202607210001', trade_no: '2026072122000001', trade_status: 'TRADE_SUCCESS', total_amount: '6.00' }
    const callback = { ...fields, sign: signAlipayFields(fields, keys.privateKey), sign_type: 'RSA2' }
    expect(await verifyAndApplyAlipayCallback(provider, repository, callback)).toMatchObject({ applied: true })
    expect(await verifyAndApplyAlipayCallback(provider, repository, callback)).toEqual({ applied: false, reason: 'duplicate' })
  })

  it('creates a signed page-pay URL for the exact order', () => {
    const url = new URL(provider.createOrder({ number: 'DNS202607210001', subject: 'shop.example.com 二级域名解析', amount: 6 }))
    expect(url.origin + url.pathname).toBe('https://openapi.alipay.test/gateway.do')
    expect(url.searchParams.get('method')).toBe('alipay.trade.page.pay')
    expect(url.searchParams.get('sign')).toBeTruthy()
    expect(url.searchParams.get('biz_content')).toContain('DNS202607210001')
  })
})
