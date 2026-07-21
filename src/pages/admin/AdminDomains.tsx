import { CirclePlus, CloudDownload, ExternalLink, MoreHorizontal, RefreshCw, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { PlatformState } from '../../domain/types'
import { parseDomainList } from '../../domain/rules'
import { Badge, Button, EmptyState, Field, Modal } from '../../components/Ui'

export function AdminDomains({ state, syncing, onSync, onAddManual, onOpenDns }: { state: PlatformState; syncing: boolean; onSync: () => void; onAddManual: (domains: string[]) => Promise<void>; onOpenDns: (domainId: string) => void }) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [adding, setAdding] = useState(false)
  const [manualInput, setManualInput] = useState('')
  const [manualError, setManualError] = useState('')
  const rows = useMemo(() => state.domains.filter(domain => (filter === 'all' || domain.status === filter) && domain.name.includes(query.trim())), [state.domains, query, filter])
  const customer = (id?: string) => state.customers.find(item => item.id === id)
  return <section className="panel table-panel">
    <div className="provider-banner"><div className="provider-banner__mark"><CloudDownload size={24} /></div><div><strong>域名来源</strong><p>统一阿里云账号自动同步，也可以手动批量添加域名。</p></div><div className="provider-banner__meta"><span>上次同步</span><strong>{state.lastSyncAt}</strong></div><div className="provider-banner__actions"><Button icon={<CirclePlus size={16} />} onClick={() => setAdding(true)}>添加域名</Button><Button variant="primary" loading={syncing} icon={<RefreshCw size={16} />} onClick={onSync}>{syncing ? '正在同步' : '同步阿里云'}</Button></div></div>
    <div className="table-toolbar"><div className="search-box"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索域名" aria-label="搜索域名" /></div><div className="filter-tabs">{[['all', '全部'], ['available', '可分配'], ['assigned', '已分配'], ['error', '异常']].map(([id, label]) => <button key={id} onClick={() => setFilter(id)} className={filter === id ? 'is-active' : ''}>{label}<span>{id === 'all' ? state.domains.length : state.domains.filter(item => item.status === id).length}</span></button>)}</div></div>
    {rows.length ? <div className="table-scroll"><table><thead><tr><th>域名</th><th>远端 ID</th><th>分配客户</th><th>解析记录</th><th>状态</th><th>最近同步</th><th aria-label="操作" /></tr></thead><tbody>{rows.map(domain => <tr key={domain.id}><td data-label="域名"><button className="domain-link" onClick={() => onOpenDns(domain.id)}>{domain.name}<ExternalLink size={13} /></button></td><td data-label="远端 ID"><code>{domain.remoteId}</code></td><td data-label="分配客户">{customer(domain.customerId)?.company ?? '未分配'}</td><td data-label="解析记录">{domain.recordCount} 条</td><td data-label="状态"><Badge value={domain.status} /></td><td data-label="最近同步">{domain.syncedAt}</td><td className="table-action"><button className="icon-button" title="更多操作" aria-label={`管理 ${domain.name}`}><MoreHorizontal size={17} /></button></td></tr>)}</tbody></table></div> : <EmptyState title="没有匹配的域名" description="调整搜索词或状态筛选后重试。" />}
    {adding && <Modal title="手动添加域名" description="每行一个域名，或使用逗号分隔；每次最多添加 100 个。" onClose={() => setAdding(false)} footer={<><Button onClick={() => setAdding(false)}>取消</Button><Button variant="primary" onClick={async () => { const parsed = parseDomainList(manualInput); if (parsed.invalid.length || !parsed.domains.length) { setManualError(parsed.invalid.length ? `无效域名：${parsed.invalid.join('、')}` : '请输入至少一个有效域名'); return } await onAddManual(parsed.domains); setAdding(false); setManualInput(''); setManualError('') }}>确认添加</Button></>}><Field label="域名列表" error={manualError}><textarea rows={6} value={manualInput} onChange={event => { setManualInput(event.target.value); setManualError('') }} placeholder={'example.cn\napi.example.com'} /></Field></Modal>}
  </section>
}
