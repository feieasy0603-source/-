import { AlertTriangle, RefreshCw, Search } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Badge, Button, EmptyState, Pagination } from '../../components/Ui'
import type { DnsOperationSummary } from '../../domain/types'

const actionLabels = { create: '新增', update: '更新', delete: '删除' }
const scopeLabels = { admin: '管理端', namespace: '命名空间', root_grant: '主域名授权' }

interface AdminDnsOperationsProps {
  operations: DnsOperationSummary[]
  pagination: { page: number; totalPages: number; total: number }
  enabled: boolean
  canReconcile?: boolean
  onSearch: (query: string, status: string) => void
  onPageChange: (page: number, query: string, status: string) => void
  onReconcile: (id: string) => Promise<void>
}

export function AdminDnsOperations({ operations, pagination, enabled, canReconcile = true, onSearch, onPageChange, onReconcile }: AdminDnsOperationsProps) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('pending')
  const [running, setRunning] = useState('')
  const searchRef = useRef(onSearch)
  searchRef.current = onSearch
  useEffect(() => { if (!enabled) return; const timer = window.setTimeout(() => searchRef.current(query, status), 300); return () => window.clearTimeout(timer) }, [enabled, query, status])
  async function reconcile(id: string) { if (!canReconcile) return; setRunning(id); try { await onReconcile(id) } finally { setRunning('') } }

  return <section className="panel table-panel">
    <div className="table-toolbar"><div className="search-box"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索域名、记录或错误" aria-label="搜索 DNS 对账" /></div><select value={status} onChange={event => setStatus(event.target.value)} aria-label="筛选 DNS 对账状态"><option value="pending">全部待处理</option><option value="reconcile_required">待自动对账</option><option value="manual_review">需人工检查</option><option value="reconciling">对账中</option></select></div>
    {operations.length ? <div className="table-scroll"><table><thead><tr><th>域名 / 记录</th><th>动作</th><th>来源</th><th>状态</th><th>尝试</th><th>最近错误</th><th>更新时间</th>{canReconcile && <th>操作</th>}</tr></thead><tbody>{operations.map(operation => <tr key={operation.id}><td data-label="域名 / 记录"><strong>{operation.domainName}</strong><small className="record-value">{operation.recordId}</small></td><td data-label="动作">{actionLabels[operation.action]}</td><td data-label="来源">{operation.scope ? scopeLabels[operation.scope] : '旧操作'}</td><td data-label="状态"><Badge value={operation.status} /></td><td data-label="尝试">写入 {operation.attempts} · 对账 {operation.reconcileAttempts}</td><td data-label="最近错误"><span className="operation-error" title={operation.lastError}>{operation.lastError ?? '-'}</span></td><td data-label="更新时间">{operation.updatedAt}</td>{canReconcile && <td data-label="操作"><Button variant="ghost" icon={<RefreshCw size={15} />} loading={running === operation.id} disabled={!enabled || operation.status === 'reconciling'} onClick={() => void reconcile(operation.id)}>立即对账</Button></td>}</tr>)}</tbody></table></div> : <EmptyState title="没有待处理的 DNS 对账" description={enabled ? '所有远端 DNS 写入与本地状态一致。' : '当前无法读取 DNS 对账数据。'} />}
    <Pagination {...pagination} onPageChange={page => { if (enabled) onPageChange(page, query, status) }} />
    <div className="dns-reconciliation-note"><AlertTriangle size={16} /><span>人工检查项不会自动覆盖远端或本地记录；确认来源、Zone 和记录内容后再触发对账。</span></div>
  </section>
}
