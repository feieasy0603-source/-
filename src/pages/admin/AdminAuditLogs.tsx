import { Search } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Badge, EmptyState, Pagination } from '../../components/Ui'
import type { AuditLog } from '../../domain/types'

type ActorFilter = 'user' | 'admin' | 'system' | 'all'

const actionLabels: Record<string, string> = {
  'portal.login': '登录客户门户',
  'portal.order.created': '创建订单',
  'portal.root_grant.requested': '申请整域管理',
  'portal.payment_proof.submitted': '提交付款凭证',
  'portal.payment.started': '发起支付',
  'portal.renewal.updated': '修改自动续费',
  'portal.dns_record.created': '创建 DNS 记录',
  'portal.dns_record.updated': '修改 DNS 记录',
  'portal.dns_record.deleted': '删除 DNS 记录',
  'customer.status.updated': '修改客户状态',
  'customer.deleted': '删除客户',
}

export function AdminAuditLogs({ logs, pagination, actorType, onSearch, onPageChange }: { logs: AuditLog[]; pagination: { page: number; totalPages: number; total: number }; actorType: ActorFilter; onSearch: (query: string, actorType: ActorFilter) => void; onPageChange: (page: number, query: string, actorType: ActorFilter) => void }) {
  const [query, setQuery] = useState('')
  useEffect(() => { const timer = window.setTimeout(() => onSearch(query, actorType), 300); return () => window.clearTimeout(timer) }, [query, actorType])
  return <section className="panel table-panel"><div className="table-toolbar"><div className="search-box"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索客户、动作或资源" aria-label="搜索日志" /></div><div className="filter-tabs">{([['user', '客户'], ['admin', '管理员'], ['system', '系统'], ['all', '全部']] as const).map(([value, label]) => <button type="button" key={value} className={actorType === value ? 'is-active' : ''} onClick={() => onSearch(query, value)}>{label}</button>)}</div></div>{logs.length ? <div className="table-scroll"><table><thead><tr><th>时间</th><th>操作人</th><th>行为</th><th>资源</th><th>结果</th></tr></thead><tbody>{logs.map(log => { const detail = typeof log.detail === 'string' ? {} : log.detail ?? {}; const status = Number(detail.status ?? 200); return <tr key={log.id}><td data-label="时间">{new Date(log.createdAt).toLocaleString('zh-CN')}</td><td data-label="操作人"><div className="customer-cell"><span className="avatar avatar--light">{log.actorType === 'user' ? '客' : log.actorType === 'admin' ? '管' : '系'}</span><div><strong>{log.customerName || log.actorLabel}</strong>{log.customerName && <span>{log.actorLabel}</span>}</div></div></td><td data-label="行为">{actionLabels[log.action] ?? log.action}</td><td data-label="资源"><code>{log.resourceId || log.resourceType}</code></td><td data-label="结果"><Badge value={status < 400 ? 'succeeded' : 'failed'}>{status < 400 ? '成功' : `失败 ${status}`}</Badge></td></tr> })}</tbody></table></div> : <EmptyState title="没有匹配的审计记录" description={query ? '当前搜索条件下没有日志，请调整搜索词。' : '该操作人类型暂时没有审计记录。'} />}<Pagination {...pagination} onPageChange={page => onPageChange(page, query, actorType)} /></section>
}
