import type { AdminRole } from './domain/types'

export interface AdminCapabilities {
  manageOrders: boolean
  manageCustomers: boolean
  manageDns: boolean
  manageDomains: boolean
  manageGrants: boolean
  manageSettings: boolean
  runOperations: boolean
  viewCustomerSensitive: boolean
  viewPaymentSensitive: boolean
}

const roles: Record<AdminRole, AdminCapabilities> = {
  super_admin: { manageOrders: true, manageCustomers: true, manageDns: true, manageDomains: true, manageGrants: true, manageSettings: true, runOperations: true, viewCustomerSensitive: true, viewPaymentSensitive: true },
  finance: { manageOrders: true, manageCustomers: false, manageDns: false, manageDomains: false, manageGrants: false, manageSettings: false, runOperations: false, viewCustomerSensitive: true, viewPaymentSensitive: true },
  support: { manageOrders: false, manageCustomers: true, manageDns: false, manageDomains: false, manageGrants: true, manageSettings: false, runOperations: false, viewCustomerSensitive: true, viewPaymentSensitive: false },
  dns_operator: { manageOrders: false, manageCustomers: false, manageDns: true, manageDomains: true, manageGrants: true, manageSettings: false, runOperations: false, viewCustomerSensitive: false, viewPaymentSensitive: false },
  readonly: { manageOrders: false, manageCustomers: false, manageDns: false, manageDomains: false, manageGrants: false, manageSettings: false, runOperations: false, viewCustomerSensitive: false, viewPaymentSensitive: false },
}

export function adminCapabilities(role: AdminRole): AdminCapabilities {
  return roles[role]
}

export function adminPageVisible(role: AdminRole, page: string): boolean {
  const capabilities = adminCapabilities(role)
  if (page === 'operations') return capabilities.runOperations
  if (['plans', 'site-settings', 'notifications-security'].includes(page)) return capabilities.manageSettings
  return true
}
