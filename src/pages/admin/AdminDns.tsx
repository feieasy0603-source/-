import { CirclePlus, Cloud, Pencil, Search, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { allowedTtls, validateDnsRecord } from '../../domain/rules'
import type { DnsRecord, DnsRecordType, PlatformState } from '../../domain/types'
import { Badge, Button, EmptyState, Field, Modal, Pagination } from '../../components/Ui'
import { dnsEligibleDomains } from './dnsEligibility'

const recordTypes: DnsRecordType[] = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'CAA']

export function AdminDns({ state, initialDomainId, allowedDomainIds, pagination, onLoad, onSave, onDelete }: { state: PlatformState; initialDomainId?: string; allowedDomainIds?: string[]; pagination?: { page: number; totalPages: number; total: number }; onLoad?: (domainId: string, page: number, query: string) => void; onSave: (record: DnsRecord) => void; onDelete: (recordId: string) => void }) {
  const eligibleDomains = useMemo(() => dnsEligibleDomains(state.domains, allowedDomainIds), [state.domains, allowedDomainIds])
  const [domainId, setDomainId] = useState(initialDomainId && eligibleDomains.some(domain => domain.id === initialDomainId) ? initialDomainId : eligibleDomains[0]?.id ?? '')
  const selectedDomainId = eligibleDomains.some(domain => domain.id === domainId) ? domainId : initialDomainId && eligibleDomains.some(domain => domain.id === initialDomainId) ? initialDomainId : eligibleDomains[0]?.id ?? ''
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<DnsRecord | 'new' | null>(null)
  const [deleting, setDeleting] = useState<DnsRecord | null>(null)
  const domain = eligibleDomains.find(item => item.id === selectedDomainId)
  useEffect(() => { if (!onLoad || !selectedDomainId) return; const timer = window.setTimeout(() => onLoad(selectedDomainId, 1, query), 300); return () => window.clearTimeout(timer) }, [selectedDomainId, query, onLoad])
  const records = useMemo(() => onLoad ? state.records.filter(item => item.domainId === selectedDomainId) : state.records.filter(item => item.domainId === selectedDomainId && `${item.host}${item.type}${item.value}`.toLowerCase().includes(query.toLowerCase())), [state.records, selectedDomainId, query, onLoad])
  if (!eligibleDomains.length) return <section className="dns-workspace panel"><EmptyState title="没有可管理的阿里云域名" description="从已连接的阿里云账号勾选导入域名后，即可管理 DNS 解析。" /></section>
  return <>
    <section className="dns-workspace panel"><div className="dns-toolbar"><div className="domain-selector"><span><Cloud size={17} /></span><select value={selectedDomainId} onChange={event => { setDomainId(event.target.value); setQuery('') }} aria-label="选择解析域名">{eligibleDomains.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select><Badge value="active">已同步</Badge></div><div className="toolbar-actions"><div className="search-box"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索记录" aria-label="搜索解析记录" /></div><Button variant="primary" icon={<CirclePlus size={16} />} onClick={() => setEditing('new')}>添加记录</Button></div></div>
      <div className="dns-summary"><div><span>当前域名</span><strong>{domain?.name}</strong></div><div><span>记录数</span><strong>{pagination?.total ?? records.length}</strong></div><div><span>最近同步</span><strong>{domain?.syncedAt}</strong></div><div><span>服务商</span><strong>阿里云云解析</strong></div></div>
      {records.length ? <div className="table-scroll"><table><thead><tr><th>类型</th><th>主机记录</th><th>记录值</th><th>TTL</th><th>状态</th><th>来源</th><th>更新时间</th><th>操作</th></tr></thead><tbody>{records.map(record => <tr key={record.id}><td data-label="类型"><span className="record-type">{record.type}</span></td><td data-label="主机记录"><code>{record.host}</code></td><td data-label="记录值"><code className="record-value">{record.value}</code>{record.priority !== undefined && <small>优先级 {record.priority}</small>}</td><td data-label="TTL">{record.ttl}s</td><td data-label="状态"><Badge value={record.enabled ? 'active' : 'paused'}>{record.enabled ? '启用' : '暂停'}</Badge></td><td data-label="来源">{record.source === 'aliyun' ? '阿里云同步' : '平台修改'}</td><td data-label="更新时间">{record.updatedAt}</td><td data-label="操作"><div className="row-actions"><button className="icon-button" title="编辑记录" onClick={() => setEditing(record)}><Pencil size={15} /></button><button className="icon-button icon-button--danger" title="删除记录" onClick={() => setDeleting(record)}><Trash2 size={15} /></button></div></td></tr>)}</tbody></table></div> : <EmptyState title="暂无解析记录" description="为当前域名添加第一条解析记录。" action={<Button variant="primary" onClick={() => setEditing('new')}>添加记录</Button>} />}{pagination && onLoad && <Pagination {...pagination} onPageChange={page => onLoad(selectedDomainId, page, query)} />}
    </section>
    {editing && <RecordEditor domainId={selectedDomainId} record={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} onSave={record => { onSave(record); setEditing(null) }} />}
    {deleting && <Modal size="small" title="删除解析记录" description="删除后将模拟同步到阿里云，此操作不可撤销。" onClose={() => setDeleting(null)} footer={<><Button onClick={() => setDeleting(null)}>取消</Button><Button variant="danger" onClick={() => { onDelete(deleting.id); setDeleting(null) }}>确认删除</Button></>}><div className="danger-summary"><Trash2 size={20} /><div><strong>{deleting.host} · {deleting.type}</strong><code>{deleting.value}</code></div></div></Modal>}
  </>
}

function RecordEditor({ domainId, record, onClose, onSave }: { domainId: string; record?: DnsRecord; onClose: () => void; onSave: (record: DnsRecord) => void }) {
  const [type, setType] = useState<DnsRecordType>(record?.type ?? 'A')
  const [host, setHost] = useState(record?.host ?? '@')
  const [value, setValue] = useState(record?.value ?? '')
  const [ttl, setTtl] = useState(record?.ttl ?? 600)
  const [priority, setPriority] = useState(record?.priority ?? 10)
  const [errors, setErrors] = useState<Record<string, string>>({})
  function submit() {
    const nextErrors = validateDnsRecord({ type, host, value, ttl, priority: type === 'MX' ? priority : undefined })
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length) return
    onSave({ id: record?.id ?? `rec-${Date.now()}`, domainId, remoteId: record?.remoteId ?? `mock-${Date.now()}`, type, host: host.trim(), value: value.trim(), ttl, priority: type === 'MX' ? priority : undefined, enabled: record?.enabled ?? true, updatedAt: new Date().toLocaleString('zh-CN', { hour12: false }), source: 'platform' })
  }
  return <Modal title={record ? '编辑解析记录' : '添加解析记录'} description="保存后将模拟写入阿里云云解析。" onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" onClick={submit}>保存记录</Button></>}><div className="form-grid"><Field label="记录类型"><select value={type} onChange={event => setType(event.target.value as DnsRecordType)}>{recordTypes.map(item => <option key={item}>{item}</option>)}</select></Field><Field label="主机记录" error={errors.host} hint="根记录使用 @"><input value={host} onChange={event => setHost(event.target.value)} placeholder="@ 或 www" /></Field><Field label="记录值" error={errors.value}><input value={value} onChange={event => setValue(event.target.value)} placeholder={type === 'A' ? '1.1.1.1' : type === 'CAA' ? '0 issue letsencrypt.org' : '目标地址'} /></Field><Field label="TTL" error={errors.ttl}><select value={ttl} onChange={event => setTtl(Number(event.target.value))}>{allowedTtls.map(item => <option key={item} value={item}>{item < 3600 ? `${item} 秒` : `${item / 3600} 小时`}</option>)}</select></Field>{type === 'MX' && <Field label="MX 优先级" error={errors.priority}><input type="number" min="0" max="65535" value={priority} onChange={event => setPriority(Number(event.target.value))} /></Field>}</div></Modal>
}
