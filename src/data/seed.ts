import type { DomainAsset, PlatformState } from '../domain/types'

export function createDemoState(): PlatformState {
  return {
    plans: [
      { id: 'plan-subdomain', kind: 'subdomain', name: '二级域名解析', description: '适合单一业务入口或活动站点', monthlyPrice: 6, yearlyPrice: 60, recordLimit: 10, maxHostDepth: null, status: 'active', sortOrder: 10 },
      { id: 'plan-root', kind: 'root', name: '主域名解析', description: '完整管理主域名与全部子域名', monthlyPrice: 29, yearlyPrice: 299, recordLimit: 100, maxHostDepth: null, status: 'active', sortOrder: 20 },
    ],
    customers: [
      { id: 'customer-1', name: '陈屿', company: '杭州澄行科技', email: 'chenyu@example.com', phone: '138 0000 1628', status: 'active', createdAt: '2026-02-18' },
      { id: 'customer-2', name: '林序', company: '原点设计工作室', email: 'linxu@example.com', phone: '136 0000 3381', status: 'active', createdAt: '2026-03-09' },
      { id: 'customer-3', name: '周岚', company: '上海青禾贸易', email: 'zhoulan@example.com', phone: '139 0000 5209', status: 'active', createdAt: '2026-04-26' },
      { id: 'customer-4', name: '杜恒', company: '北辰数据服务', email: 'duheng@example.com', phone: '135 0000 7114', status: 'active', createdAt: '2026-05-12' },
      { id: 'customer-5', name: '罗然', company: '自由开发者', email: 'luoran@example.com', phone: '137 0000 9420', status: 'paused', createdAt: '2026-06-03' },
    ],
    domains: [
      { id: 'domain-1', remoteId: 'ali-1', name: 'nimbus.cn', status: 'assigned', customerId: 'customer-1', subscriptionId: 'sub-1', recordCount: 7, syncedAt: '2026-07-20 09:42', sourceId: 'source-demo', sourceName: '平台账号', sourceProvider: 'aliyun', sourceStatus: 'connected' },
      { id: 'domain-2', remoteId: 'ali-2', name: 'mintdesk.cn', status: 'assigned', customerId: 'customer-2', subscriptionId: 'sub-2', recordCount: 3, syncedAt: '2026-07-20 09:42', sourceId: 'source-demo', sourceName: '平台账号', sourceProvider: 'aliyun', sourceStatus: 'connected' },
      { id: 'domain-3', remoteId: 'ali-3', name: 'orbitbox.cn', status: 'available', recordCount: 1, syncedAt: '2026-07-20 09:42', sourceId: 'source-demo', sourceName: '平台账号', sourceProvider: 'aliyun', sourceStatus: 'connected' },
      { id: 'domain-4', remoteId: 'ali-4', name: 'inkbyte.cn', status: 'assigned', customerId: 'customer-3', subscriptionId: 'sub-3', recordCount: 5, syncedAt: '2026-07-20 09:42', sourceId: 'source-demo', sourceName: '平台账号', sourceProvider: 'aliyun', sourceStatus: 'connected' },
      { id: 'domain-5', remoteId: 'ali-5', name: 'tealops.cn', status: 'available', recordCount: 0, syncedAt: '2026-07-20 09:42', sourceId: 'source-demo', sourceName: '平台账号', sourceProvider: 'aliyun', sourceStatus: 'connected' },
      { id: 'domain-6', remoteId: 'ali-6', name: 'northdns.cn', status: 'assigned', customerId: 'customer-4', subscriptionId: 'sub-4', recordCount: 4, syncedAt: '2026-07-20 09:42', sourceId: 'source-demo', sourceName: '平台账号', sourceProvider: 'aliyun', sourceStatus: 'connected' },
      { id: 'domain-7', remoteId: 'ali-7', name: 'framehub.cn', status: 'available', recordCount: 0, syncedAt: '2026-07-20 09:42', sourceId: 'source-demo', sourceName: '平台账号', sourceProvider: 'aliyun', sourceStatus: 'connected' },
      { id: 'domain-8', remoteId: 'ali-8', name: 'cloudnote.cn', status: 'error', recordCount: 2, syncedAt: '2026-07-19 23:18', sourceId: 'source-demo', sourceName: '平台账号', sourceProvider: 'aliyun', sourceStatus: 'connected' },
    ].map((domain, index) => ({ registrationStatus: index % 3 === 0 ? 'filed' as const : index % 3 === 1 ? 'unfiled' as const : 'unknown' as const, ...(index % 3 === 0 ? { icpNumber: `浙ICP备2026000${index + 1}号` } : {}), portalVisible: true, ...domain }) as DomainAsset),
    orders: [
      { id: 'ord-review-1', number: 'DNS20260720018', customerId: 'customer-3', domainId: 'domain-3', serviceName: 'orbitbox.cn', plan: 'root', cycle: 'yearly', amount: 279, source: 'customer', status: 'review', createdAt: '2026-07-20 10:28', paymentProof: '招商银行转账尾号 6631' },
      { id: 'ord-pending-1', number: 'DNS20260720017', customerId: 'customer-1', domainId: 'domain-5', serviceName: 'docs.tealops.cn', plan: 'subdomain', cycle: 'monthly', amount: 6, source: 'customer', status: 'pending', createdAt: '2026-07-20 09:55' },
      { id: 'ord-review-2', number: 'DNS20260719016', customerId: 'customer-4', domainId: 'domain-7', serviceName: 'framehub.cn', plan: 'root', cycle: 'monthly', amount: 29, source: 'admin', status: 'review', createdAt: '2026-07-19 17:36', paymentProof: '对公转账 202607191704' },
      { id: 'ord-active-1', number: 'DNS20260714011', customerId: 'customer-1', domainId: 'domain-1', serviceName: 'nimbus.cn', plan: 'root', cycle: 'yearly', amount: 299, source: 'customer', status: 'active', createdAt: '2026-07-14 11:20', paymentProof: '支付宝转账 20260714' },
      { id: 'ord-active-2', number: 'DNS20260628092', customerId: 'customer-2', domainId: 'domain-2', serviceName: 'docs.mintdesk.cn', plan: 'subdomain', cycle: 'yearly', amount: 60, source: 'admin', status: 'active', createdAt: '2026-06-28 15:02', paymentProof: '线下现金收款' },
      { id: 'ord-active-3', number: 'DNS20260519061', customerId: 'customer-3', domainId: 'domain-4', serviceName: 'inkbyte.cn', plan: 'root', cycle: 'monthly', amount: 29, source: 'customer', status: 'active', createdAt: '2026-05-19 08:45', paymentProof: '微信转账 0519' },
      { id: 'ord-active-4', number: 'DNS20260203012', customerId: 'customer-4', domainId: 'domain-6', serviceName: 'northdns.cn', plan: 'root', cycle: 'yearly', amount: 289, source: 'admin', status: 'active', createdAt: '2026-02-03 14:30', paymentProof: '对公转账 20260203' },
    ],
    subscriptions: [
      { id: 'sub-1', orderId: 'ord-active-1', customerId: 'customer-1', domainId: 'domain-1', serviceName: 'nimbus.cn', plan: 'root', cycle: 'yearly', status: 'active', startedAt: '2026-07-14', expiresAt: '2027-07-14', autoRenew: true },
      { id: 'sub-2', orderId: 'ord-active-2', customerId: 'customer-2', domainId: 'domain-2', serviceName: 'docs.mintdesk.cn', plan: 'subdomain', cycle: 'yearly', status: 'active', startedAt: '2026-06-28', expiresAt: '2027-06-28', autoRenew: true },
      { id: 'sub-3', orderId: 'ord-active-3', customerId: 'customer-3', domainId: 'domain-4', serviceName: 'inkbyte.cn', plan: 'root', cycle: 'monthly', status: 'expiring', startedAt: '2026-06-19', expiresAt: '2026-07-19', autoRenew: true },
      { id: 'sub-4', orderId: 'ord-active-4', customerId: 'customer-4', domainId: 'domain-6', serviceName: 'northdns.cn', plan: 'root', cycle: 'yearly', status: 'active', startedAt: '2026-02-03', expiresAt: '2027-02-03', autoRenew: false },
    ],
    records: [
      { id: 'rec-1', domainId: 'domain-1', remoteId: 'rr-1001', type: 'A', host: '@', value: '47.98.120.16', ttl: 600, enabled: true, updatedAt: '2026-07-20 08:31', source: 'platform' },
      { id: 'rec-2', domainId: 'domain-1', remoteId: 'rr-1002', type: 'AAAA', host: 'www', value: '2408:4004:10a:21::16', ttl: 600, enabled: true, updatedAt: '2026-07-19 19:26', source: 'aliyun' },
      { id: 'rec-3', domainId: 'domain-1', remoteId: 'rr-1003', type: 'CNAME', host: 'app', value: 'edge.nimbus.cn', ttl: 600, enabled: true, updatedAt: '2026-07-19 16:08', source: 'platform' },
      { id: 'rec-4', domainId: 'domain-1', remoteId: 'rr-1004', type: 'MX', host: '@', value: 'mx1.qiye.aliyun.com', ttl: 3600, priority: 10, enabled: true, updatedAt: '2026-07-18 11:42', source: 'aliyun' },
      { id: 'rec-5', domainId: 'domain-1', remoteId: 'rr-1005', type: 'TXT', host: '@', value: 'v=spf1 include:spf.mxhichina.com -all', ttl: 600, enabled: true, updatedAt: '2026-07-18 11:42', source: 'aliyun' },
      { id: 'rec-6', domainId: 'domain-1', remoteId: 'rr-1006', type: 'NS', host: 'dev', value: 'ns1.alidns.com', ttl: 86400, enabled: true, updatedAt: '2026-07-17 09:15', source: 'platform' },
      { id: 'rec-7', domainId: 'domain-1', remoteId: 'rr-1007', type: 'CAA', host: '@', value: '0 issue letsencrypt.org', ttl: 3600, enabled: true, updatedAt: '2026-07-16 14:02', source: 'platform' },
      { id: 'rec-8', domainId: 'domain-2', remoteId: 'rr-2001', type: 'CNAME', host: 'docs', value: 'pages.example.net', ttl: 600, enabled: true, updatedAt: '2026-07-19 10:21', source: 'platform' },
      { id: 'rec-9', domainId: 'domain-4', remoteId: 'rr-4001', type: 'A', host: '@', value: '121.40.18.91', ttl: 600, enabled: true, updatedAt: '2026-07-18 13:51', source: 'aliyun' },
    ],
    activities: [
      { id: 'act-1', type: 'order', title: '客户提交解析订单', detail: '周岚 · orbitbox.cn · 主域名年付', createdAt: '10:28' },
      { id: 'act-2', type: 'sync', title: '阿里云域名池同步完成', detail: '同步 8 个域名，1 个需要处理', createdAt: '09:42' },
      { id: 'act-3', type: 'dns', title: 'DNS 记录已更新', detail: 'nimbus.cn · app CNAME', createdAt: '08:31' },
      { id: 'act-4', type: 'payment', title: '线下收款已确认', detail: '北辰数据服务 · ¥289.00', createdAt: '昨天' },
      { id: 'act-5', type: 'customer', title: '新客户完成开户', detail: '罗然 · 自由开发者', createdAt: '7月18日' },
    ],
    lastSyncAt: '2026-07-20 09:42',
    dashboard: {
      reviewOrderCount: 2,
      activeSubscriptionCount: 3,
      activeDomainCount: 3,
      expiringSubscriptionCount: 1,
      expiredSubscriptionCount: 0,
      confirmedRevenue: 677,
      errorDomainCount: 1,
      errorDomains: ['cloudnote.cn'],
    },
  }
}
