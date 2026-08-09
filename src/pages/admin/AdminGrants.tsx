import { Check, Pause, Search, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { RootGrant } from '../../domain/types'
import { Badge, Button, EmptyState, Pagination } from '../../components/Ui'

type GrantAction = 'approve' | 'reject' | 'suspend' | 'resume' | 'revoke'

export function AdminGrants({ grants, editable = true, pagination, onPageChange, onSearch, onAction }: { grants: RootGrant[]; editable?: boolean; pagination?: { page: number; totalPages: number; total: number }; onPageChange?: (page: number, query: string) => void; onSearch?: (query: string) => void; onAction: (id: string, action: GrantAction) => Promise<void> }) {
  const [query, setQuery] = useState('')
  const onSearchRef = useRef(onSearch)
  onSearchRef.current = onSearch
  useEffect(() => { const search = onSearchRef.current; if (!search) return; const timer = window.setTimeout(() => search(query), 300); return () => window.clearTimeout(timer) }, [query])
  const rows = useMemo(() => onSearch ? grants : grants.filter(item => `${item.domainName}${item.customerName ?? ''}${item.contact}`.toLowerCase().includes(query.toLowerCase())), [grants, query, onSearch])
  return <section className="panel table-panel">
    <div className="table-toolbar"><div className="search-box"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索域名、客户或联系人" aria-label="搜索授权申请" /></div><span className="toolbar-note">同一主域名仅允许一个有效授权</span></div>
    {rows.length ? <div className="table-scroll"><table><thead><tr><th>主域名</th><th>客户</th><th>用途</th><th>订阅 / 付款</th><th>联系人</th><th>状态</th><th>提交时间</th>{editable && <th>操作</th>}</tr></thead><tbody>{rows.map(grant => <tr key={grant.id}><td data-label="主域名"><strong>{grant.domainName}</strong></td><td data-label="客户">{grant.customerName ?? grant.customerId}</td><td data-label="用途"><span className="record-value">{grant.useCase}</span></td><td data-label="订阅 / 付款">{grant.cycle === 'monthly' ? '月付' : '年付'} · {grant.paymentMethod === 'alipay' ? '支付宝' : '线下'}</td><td data-label="联系人">{grant.contact}</td><td data-label="状态"><Badge value={grant.status} /></td><td data-label="提交时间">{String(grant.createdAt ?? '')}</td>{editable && <td data-label="操作"><GrantActions grant={grant} onAction={onAction} /></td>}</tr>)}</tbody></table></div> : <EmptyState title="没有授权申请" description="客户提交主域名用途与联系人后会显示在这里。" />}
    {pagination && onPageChange && <Pagination {...pagination} onPageChange={next => onPageChange(next, query)} />}
  </section>
}

function GrantActions({ grant, onAction }: { grant: RootGrant; onAction: (id: string, action: GrantAction) => Promise<void> }) {
  return <div className="row-actions">{grant.status === 'requested' && <><Button variant="primary" icon={<Check size={15} />} onClick={() => void onAction(grant.id, 'approve')}>批准</Button><Button icon={<X size={15} />} onClick={() => void onAction(grant.id, 'reject')}>拒绝</Button></>}{grant.status === 'active' && <Button icon={<Pause size={15} />} onClick={() => void onAction(grant.id, 'suspend')}>暂停</Button>}{grant.status === 'suspended' && <Button icon={<Check size={15} />} onClick={() => void onAction(grant.id, 'resume')}>恢复</Button>}{['approved', 'active', 'suspended'].includes(grant.status) && <Button variant="danger" onClick={() => void onAction(grant.id, 'revoke')}>回收</Button>}</div>
}
