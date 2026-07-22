export const CHECKOUT_HOLD_MINUTES = 30
export const REVIEW_HOLD_MINUTES = 24 * 60

export type ManagedPaymentMethod = 'alipay' | 'offline'
export type ManagedPlan = 'root' | 'subdomain'
export type ManagedSource = 'customer' | 'admin' | 'renewal'

export function paymentMethods(alipayAvailable: boolean): ManagedPaymentMethod[] {
  return alipayAvailable ? ['alipay', 'offline'] : ['offline']
}

export function isReservationOrder(input: { source: ManagedSource; plan: ManagedPlan; renewalOf: number | null }): boolean {
  return input.source !== 'renewal' && input.renewalOf === null
}

export function reviewReservationSql(): string {
  return 'DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1440 MINUTE)'
}
