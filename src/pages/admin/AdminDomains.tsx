import { CirclePlus, CloudDownload, ExternalLink, Eye, EyeOff, FileCheck2, Pencil, Power, PowerOff, RefreshCw, Search, ShieldCheck, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { AliyunAccount, AliyunZoneChoice, DomainAsset, DomainRemovalDnsAction, ImportDomainsResult, PlatformState } from '../../domain/types'
import { Badge, Button, EmptyState, Field, Modal, Pagination } from '../../components/Ui'
import { acceptsZoneResponse, formatImportIssues, remainingSelectedZoneIds } from './accountSelection'
import { dnsEligibilityReason } from './dnsEligibility'
import { api } from '../../api/client'

export const IMPORT_PAGE_SIZE = 25

export interface AccountDraft {
  name: string
  accessKeyId: string
  accessKeySecret: string
}

const emptyDraft: AccountDraft = { name: '', accessKeyId: '', accessKeySecret: '' }

export function isSelectableZone(zone: AliyunZoneChoice) {
  return zone.state === 'eligible' || zone.state === 'legacy' || zone.state === 'removed'
}

export function pagedZoneChoices(zones: AliyunZoneChoice[], query: string, page: number) {
  const normalized = query.trim().toLowerCase()
  const filtered = normalized ? zones.filter(zone => `${zone.name} ${zone.remoteId}`.toLowerCase().includes(normalized)) : zones
  const totalPages = Math.max(1, Math.ceil(filtered.length / IMPORT_PAGE_SIZE))
  const currentPage = Math.min(Math.max(page, 1), totalPages)
  return { rows: filtered.slice((currentPage - 1) * IMPORT_PAGE_SIZE, currentPage * IMPORT_PAGE_SIZE), total: filtered.length, totalPages, currentPage }
}

export function toggleSelectablePage(selected: Set<string>, rows: AliyunZoneChoice[], checked: boolean) {
  const next = new Set(selected)
  for (const zone of rows) if (isSelectableZone(zone)) checked ? next.add(zone.remoteId) : next.delete(zone.remoteId)
  return next
}

export function domainRemovalDnsCapability(domain: DomainAsset, accounts: AliyunAccount[]) {
  if (domain.sourceProvider !== 'aliyun') return { available: false, reason: '该域名来源不受阿里云账号管理' }
  const account = accounts.find(item => item.id === domain.sourceId)
  if (!account) return { available: false, reason: '未找到所属阿里云账号' }
  if (account.dnsManagementAvailable) return { available: true, reason: '' }
  if (account.maskedAccessKeyId === '凭据不可用') return { available: false, reason: `阿里云账号“${account.name}”凭据不可用` }
  if (account.status === 'disabled') return { available: false, reason: `阿里云账号“${account.name}”已停用` }
  return { available: false, reason: `阿里云账号“${account.name}”连接异常` }
}

export function domainRemovalCloseHandler(busy: boolean, onClose: () => void) {
  return () => { if (!busy) onClose() }
}

export function domainRemovalSubmitDisabled(action: DomainRemovalDnsAction, acknowledged: boolean, deleteDnsAvailable: boolean, busy: boolean) {
  return busy || (action === 'delete' && (!deleteDnsAvailable || !acknowledged))
}

interface AdminDomainsProps {
  state: PlatformState
  accounts: AliyunAccount[]
  editable?: boolean
  onOpenDns: (domainId: string) => void
  onSaveAccount: (account: AliyunAccount | null, draft: AccountDraft) => Promise<void>
  onTestAccount: (account: AliyunAccount) => Promise<void>
  onSetAccountStatus: (account: AliyunAccount, status: 'connected' | 'disabled') => Promise<void>
  onDeleteAccount: (account: AliyunAccount) => Promise<void>
  onSyncAccount: (account: AliyunAccount) => Promise<void>
  onLoadZones: (account: AliyunAccount) => Promise<AliyunZoneChoice[]>
  onImportDomains: (account: AliyunAccount, remoteIds: string[]) => Promise<ImportDomainsResult>
  onRemoveDomain: (domain: DomainAsset, dnsAction: DomainRemovalDnsAction) => Promise<void>
  pagination?: { page: number; totalPages: number; total: number }
  onPageChange?: (page: number, query: string, status: string) => void
  onSearch?: (query: string, status: string) => void
}

export function AdminDomains(props: AdminDomainsProps) {
  const { state, accounts, onOpenDns } = props
  const editable = props.editable ?? true
  const [tab, setTab] = useState<'pool' | 'accounts'>('pool')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [editorAccount, setEditorAccount] = useState<AliyunAccount | null | undefined>()
  const [importAccount, setImportAccount] = useState<AliyunAccount | null>(null)
  const [zones, setZones] = useState<AliyunZoneChoice[]>([])
  const [zonesLoading, setZonesLoading] = useState(false)
  const [zonesError, setZonesError] = useState('')
  const zoneRequestToken = useRef(0)
  const [busyAction, setBusyAction] = useState('')
  const [actionError, setActionError] = useState('')
  const [removalDomain, setRemovalDomain] = useState<DomainAsset>()
  const [removalError, setRemovalError] = useState('')
  const [profileDomain, setProfileDomain] = useState<DomainAsset>()
  const onSearchRef = useRef(props.onSearch); onSearchRef.current = props.onSearch
  const rows = useMemo(() => props.onSearch ? state.domains : state.domains.filter(domain => (filter === 'all' || domain.status === filter) && domain.name.toLowerCase().includes(query.trim().toLowerCase())), [state.domains, query, filter, props.onSearch])
  useEffect(() => { const search = onSearchRef.current; if (!search) return; const timer = window.setTimeout(() => search(query, filter), 300); return () => window.clearTimeout(timer) }, [query, filter])
  const customer = (id?: string) => state.customers.find(item => item.id === id)

  async function run(key: string, work: () => Promise<void>) {
    setBusyAction(key)
    setActionError('')
    try { await work() }
    catch (error) { setActionError(error instanceof Error ? error.message : '账号操作失败') }
    finally { setBusyAction('') }
  }

  async function openImport(account: AliyunAccount) {
    const requestToken = ++zoneRequestToken.current
    setImportAccount(account)
    setZones([])
    setZonesError('')
    setZonesLoading(true)
    try {
      const nextZones = await props.onLoadZones(account)
      if (acceptsZoneResponse(requestToken, zoneRequestToken.current)) setZones(nextZones)
    } catch (error) {
      if (acceptsZoneResponse(requestToken, zoneRequestToken.current)) setZonesError(error instanceof Error ? error.message : '域名列表加载失败')
    } finally {
      if (acceptsZoneResponse(requestToken, zoneRequestToken.current)) setZonesLoading(false)
    }
  }

  function closeImport() {
    zoneRequestToken.current += 1
    setImportAccount(null)
    setZonesLoading(false)
  }

  async function confirmRemoval(dnsAction: DomainRemovalDnsAction) {
    if (!removalDomain) return
    setBusyAction(`remove:${removalDomain.id}`)
    setRemovalError('')
    try {
      await props.onRemoveDomain(removalDomain, dnsAction)
      setRemovalDomain(undefined)
    } catch (error) {
      setRemovalError(error instanceof Error ? error.message : '域名移除失败')
    } finally {
      setBusyAction('')
    }
  }

  return <div className="domain-assets">
    <div className="asset-tabs" role="tablist" aria-label="域名资产视图">
      <button role="tab" aria-selected={tab === 'pool'} className={tab === 'pool' ? 'is-active' : ''} onClick={() => setTab('pool')}>域名池 <span>{props.pagination?.total ?? state.domains.length}</span></button>
      {editable && <button role="tab" aria-selected={tab === 'accounts'} className={tab === 'accounts' ? 'is-active' : ''} onClick={() => setTab('accounts')}>阿里云账号 <span>{accounts.length}</span></button>}
    </div>

    {tab === 'pool' || !editable ? <section className={`panel table-panel${editable ? '' : ' admin-readonly-table'}`} role="tabpanel">
      <div className="provider-banner"><div className="provider-banner__mark"><CloudDownload size={24} /></div><div><strong>多账号域名来源</strong><p>仅已勾选导入的阿里云域名进入可销售域名池。</p></div><div className="provider-banner__meta"><span>已配置账号</span><strong>{accounts.length} 个</strong></div>{editable && <div className="provider-banner__actions"><Button icon={<ShieldCheck size={16} />} onClick={() => setTab('accounts')}>管理账号与导入</Button></div>}</div>
      <div className="table-toolbar"><div className="search-box"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索域名" aria-label="搜索域名" /></div><div className="filter-tabs">{[['all', '全部'], ['available', '可分配'], ['assigned', '已分配'], ['error', '异常']].map(([id, label]) => <button key={id} onClick={() => setFilter(id)} className={filter === id ? 'is-active' : ''}>{label}{filter === id && <span>{props.pagination?.total ?? rows.length}</span>}</button>)}</div></div>
      {rows.length > 0 && <div className="domain-profile-strip">{rows.map(domain => <article key={domain.id}><div><strong>{domain.name}</strong><span>{domain.registrationStatus === 'filed' ? domain.icpNumber || '已备案' : domain.registrationStatus === 'unfiled' ? '未备案' : '备案待核验'}</span></div><div className="domain-profile-strip__state"><Badge value={domain.registrationStatus === 'filed' ? 'active' : domain.registrationStatus === 'unfiled' ? 'warning' : 'neutral'}>{domain.registrationStatus === 'filed' ? '已备案' : domain.registrationStatus === 'unfiled' ? '未备案' : '待核验'}</Badge><span>{domain.portalVisible ? <><Eye size={13} />门户展示</> : <><EyeOff size={13} />已隐藏</>}</span>{editable && <button className="icon-button" title="编辑备案与展示" aria-label={`编辑 ${domain.name} 的备案与展示信息`} onClick={() => setProfileDomain(domain)}><FileCheck2 size={16} /></button>}</div></article>)}</div>}
      {rows.length ? <div className="table-scroll"><table><thead><tr><th>域名</th><th>来源账号</th><th>远端 ID</th><th>分配客户</th><th>记录</th><th>状态</th><th>最近同步</th><th aria-label="操作" /></tr></thead><tbody>{rows.map(domain => { const dnsReason = dnsEligibilityReason(domain); const disabledDnsName = `无法打开 ${domain.name} 的 DNS 解析：${dnsReason}`; const domainLink = <button className="domain-link" disabled={Boolean(dnsReason)} aria-label={dnsReason ? disabledDnsName : undefined} onClick={() => onOpenDns(domain.id)}>{domain.name}<ExternalLink size={13} /></button>; const dnsButton = <button className="icon-button" title={dnsReason ? undefined : '打开 DNS 解析'} aria-label={dnsReason ? disabledDnsName : `打开 ${domain.name} 的 DNS 解析`} disabled={Boolean(dnsReason)} onClick={() => onOpenDns(domain.id)}><ExternalLink size={16} /></button>; const removeButton = <button className="icon-button icon-button--danger" title="移出域名池" aria-label={`移出 ${domain.name}`} disabled={Boolean(busyAction)} onClick={() => { setRemovalDomain(domain); setRemovalError('') }}><Trash2 size={16} /></button>; return <tr key={domain.id}><td data-label="域名">{dnsReason ? <span title={dnsReason}>{domainLink}</span> : domainLink}</td><td data-label="来源账号"><div className="source-cell"><strong>{domain.sourceName ?? '-'}</strong><span>{domain.sourceStatus === 'connected' ? '已连接' : domain.sourceStatus === 'disabled' ? '已停用' : '异常'}</span></div></td><td data-label="远端 ID"><code>{domain.remoteId}</code></td><td data-label="分配客户">{customer(domain.customerId)?.company ?? domain.customerCompany ?? '未分配'}</td><td data-label="记录">{domain.recordCount} 条</td><td data-label="状态">{domain.removalStatus ? <span title={domain.removalLastError}><Badge value={domain.removalStatus}>后台删除中</Badge></span> : <Badge value={domain.status} />}</td><td data-label="最近同步">{domain.syncedAt}</td><td data-label="操作" className="table-action"><div className="row-actions">{dnsReason ? <span title={dnsReason}>{dnsButton}</span> : dnsButton}{removeButton}</div></td></tr> })}</tbody></table></div> : <EmptyState title="没有匹配的域名" description="调整搜索词或状态筛选后重试。" />}{props.pagination && props.onPageChange && <Pagination {...props.pagination} onPageChange={next => props.onPageChange?.(next, query, filter)} />}
    </section> : <section className="panel table-panel" role="tabpanel">
      <div className="table-toolbar"><div className="account-heading"><strong>账号与凭据</strong><span>AccessKey 加密保存，仅显示脱敏标识。</span></div><Button variant="primary" icon={<CirclePlus size={16} />} onClick={() => setEditorAccount(null)}>添加账号</Button></div>
      {actionError && <div className="inline-error account-error" role="alert">{actionError}</div>}
      {accounts.length ? <div className="table-scroll"><table><thead><tr><th>账号</th><th>AccessKey</th><th>域名</th><th>状态</th><th>上次同步</th><th>操作</th></tr></thead><tbody>{accounts.map(account => <tr key={account.id}><td data-label="账号"><div className="account-name"><strong>{account.name}</strong>{account.lastError && <span>{account.lastError}</span>}</div></td><td data-label="AccessKey"><code>{account.maskedAccessKeyId}</code></td><td data-label="域名">{account.domainCount} 个</td><td data-label="状态"><Badge value={account.status} /></td><td data-label="上次同步">{account.lastSyncAt ?? '-'}</td><td data-label="操作"><div className="row-actions account-actions">
        <button className="icon-button" title="选择导入域名" aria-label={`从 ${account.name} 选择域名`} disabled={account.status === 'disabled' || Boolean(busyAction)} onClick={() => openImport(account)}><CloudDownload size={16} /></button>
        <button className="icon-button" title="同步已导入域名" aria-label={`同步 ${account.name}`} aria-busy={busyAction === `sync:${account.id}`} disabled={account.status === 'disabled' || Boolean(busyAction)} onClick={() => run(`sync:${account.id}`, () => props.onSyncAccount(account))}>{busyAction === `sync:${account.id}` ? <RefreshCw className="spin" size={16} /> : <RefreshCw size={16} />}</button>
        <button className="icon-button" title="测试连接" aria-label={`测试 ${account.name}`} aria-busy={busyAction === `test:${account.id}`} disabled={Boolean(busyAction)} onClick={() => run(`test:${account.id}`, () => props.onTestAccount(account))}>{busyAction === `test:${account.id}` ? <RefreshCw className="spin" size={16} /> : <ShieldCheck size={16} />}</button>
        <button className="icon-button" title="编辑账号" aria-label={`编辑 ${account.name}`} disabled={Boolean(busyAction)} onClick={() => setEditorAccount(account)}><Pencil size={16} /></button>
        <button className="icon-button" title={account.status === 'disabled' ? '启用账号' : '停用账号'} aria-label={`${account.status === 'disabled' ? '启用' : '停用'} ${account.name}`} aria-busy={busyAction === `status:${account.id}`} disabled={Boolean(busyAction)} onClick={() => run(`status:${account.id}`, () => props.onSetAccountStatus(account, account.status === 'disabled' ? 'connected' : 'disabled'))}>{busyAction === `status:${account.id}` ? <RefreshCw className="spin" size={16} /> : account.status === 'disabled' ? <Power size={16} /> : <PowerOff size={16} />}</button>
        <button className="icon-button icon-button--danger" title={account.domainCount ? '有关联域名，无法删除' : '删除账号'} aria-label={`删除 ${account.name}`} aria-busy={busyAction === `delete:${account.id}`} disabled={account.domainCount > 0 || Boolean(busyAction)} onClick={() => { if (window.confirm(`确定删除未关联域名的阿里云账号“${account.name}”吗？`)) run(`delete:${account.id}`, () => props.onDeleteAccount(account)) }}>{busyAction === `delete:${account.id}` ? <RefreshCw className="spin" size={16} /> : <Trash2 size={16} />}</button>
      </div></td></tr>)}</tbody></table></div> : <EmptyState title="还没有阿里云账号" description="添加账号并验证凭据后，即可勾选需要进入域名池的域名。" action={<Button variant="primary" icon={<CirclePlus size={16} />} onClick={() => setEditorAccount(null)}>添加账号</Button>} />}
    </section>}

    {editorAccount !== undefined && <AccountEditorModal account={editorAccount} onClose={() => setEditorAccount(undefined)} onSave={draft => props.onSaveAccount(editorAccount, draft)} />}
    {importAccount && <ImportDomainsModal account={importAccount} zones={zones} loading={zonesLoading} error={zonesError} onClose={closeImport} onImport={remoteIds => props.onImportDomains(importAccount, remoteIds)} />}
    {removalDomain && <DomainRemovalModal domain={removalDomain} orderCount={removalDomain.orderCount ?? state.orders.filter(order => order.domainId === removalDomain.id).length} subscriptionCount={removalDomain.subscriptionCount ?? state.subscriptions.filter(subscription => subscription.domainId === removalDomain.id).length} deleteDnsAvailable={domainRemovalDnsCapability(removalDomain, accounts).available} deleteDnsReason={domainRemovalDnsCapability(removalDomain, accounts).reason} busy={busyAction === `remove:${removalDomain.id}`} error={removalError} onClose={() => setRemovalDomain(undefined)} onConfirm={confirmRemoval} />}
    {profileDomain && <DomainProfileModal domain={profileDomain} onClose={() => setProfileDomain(undefined)} onSaved={() => { setProfileDomain(undefined); props.onSearch?.(query, filter) }} />}
  </div>
}

export function DomainProfileModal({ domain, onClose, onSaved }: { domain: DomainAsset; onClose: () => void; onSaved: () => void }) {
  const [registrationStatus, setRegistrationStatus] = useState(domain.registrationStatus)
  const [icpNumber, setIcpNumber] = useState(domain.icpNumber ?? '')
  const [registrationNote, setRegistrationNote] = useState(domain.registrationNote ?? '')
  const [portalVisible, setPortalVisible] = useState(domain.portalVisible)
  const [saving, setSaving] = useState(false); const [error, setError] = useState('')
  async function submit() { setSaving(true); setError(''); try { await api.updateDomainProfile(domain.id, { registrationStatus, icpNumber: icpNumber.trim() || undefined, registrationNote: registrationNote.trim() || undefined, portalVisible }); onSaved() } catch (caught) { setError(caught instanceof Error ? caught.message : '保存失败') } finally { setSaving(false) } }
  return <Modal title={`配置 ${domain.name}`} description="维护客户门户展示范围和工信部备案信息。" onClose={onClose} closeDisabled={saving} footer={<><Button disabled={saving} onClick={onClose}>取消</Button><Button variant="primary" loading={saving} onClick={submit}>保存域名信息</Button></>}><div className="domain-profile-form"><Field label="备案状态" hint="备案号为可选展示信息，不填写也会显示当前备案状态。"><select value={registrationStatus} onChange={event => setRegistrationStatus(event.target.value as DomainAsset['registrationStatus'])}><option value="unknown">待核验</option><option value="unfiled">未备案</option><option value="filed">已备案</option></select></Field>{registrationStatus === 'filed' && <Field label="备案号" hint="可选，例如：粤ICP备12345678号"><input maxLength={120} value={icpNumber} onChange={event => setIcpNumber(event.target.value)} /></Field>}<Field label="备案说明" hint="可填写备案主体、接入限制或提示信息"><textarea rows={3} maxLength={255} value={registrationNote} onChange={event => setRegistrationNote(event.target.value)} /></Field><button type="button" className={`domain-visibility-option ${portalVisible ? 'is-visible' : ''}`} onClick={() => setPortalVisible(value => !value)}><span>{portalVisible ? <Eye size={18} /> : <EyeOff size={18} />}</span><div><strong>{portalVisible ? '客户门户正在展示' : '已从客户门户隐藏'}</strong><small>隐藏后不能新购，但不会影响已有订单和解析服务。</small></div></button>{error && <div className="inline-error" role="alert">{error}</div>}</div></Modal>
}

export function DomainRemovalModal({ domain, orderCount, subscriptionCount, deleteDnsAvailable, deleteDnsReason, busy, error, onClose, onConfirm }: { domain: DomainAsset; orderCount: number; subscriptionCount: number; deleteDnsAvailable: boolean; deleteDnsReason: string; busy: boolean; error: string; onClose: () => void; onConfirm: (dnsAction: DomainRemovalDnsAction) => Promise<void> }) {
  const [action, setAction] = useState<DomainRemovalDnsAction>('preserve')
  const [acknowledged, setAcknowledged] = useState(false)
  const close = domainRemovalCloseHandler(busy, onClose)
  const submitDisabled = domainRemovalSubmitDisabled(action, acknowledged, deleteDnsAvailable, busy)
  const submitLabel = action === 'delete' ? '删除解析并移出' : '移出并保留解析'
  return <Modal title={`移出 ${domain.name}`} description="域名将从平台域名池移出；现有订单、订阅和操作历史会保留。" onClose={close} closeDisabled={busy} footer={<><Button disabled={busy} onClick={close}>取消</Button><Button variant="danger" loading={busy} disabled={submitDisabled} onClick={() => onConfirm(action)}>{submitLabel}</Button></>}>
    <div className="removal-summary" aria-label="关联关系摘要"><span><strong>{orderCount}</strong> 订单</span><span><strong>{subscriptionCount}</strong> 订阅</span><span><strong>{domain.recordCount}</strong> 记录</span></div>
    <fieldset className="removal-options">
      <legend>线上解析处理</legend>
      <label className="removal-option">
        <input type="radio" name="dns-action" value="preserve" checked={action === 'preserve'} onChange={() => setAction('preserve')} />
        <span><strong>保留线上解析</strong><small>域名移出后，阿里云 DNS 继续运行。</small></span>
      </label>
      <label className="removal-option">
        <input type="radio" name="dns-action" value="delete" checked={action === 'delete'} disabled={!deleteDnsAvailable} onChange={() => setAction('delete')} />
        <span><strong>删除线上解析</strong><small>{deleteDnsAvailable ? '删除阿里云当前全部 DNS 记录。' : deleteDnsReason}</small></span>
      </label>
    </fieldset>
    {action === 'delete' && <label className="removal-acknowledgement"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} /><span>我了解该域名解析将立即停止</span></label>}
    {error && <div className="inline-error" role="alert">{error}</div>}
  </Modal>
}

export function AccountEditorModal({ account, onClose, onSave }: { account: AliyunAccount | null; onClose: () => void; onSave: (draft: AccountDraft) => Promise<void> }) {
  const [draft, setDraft] = useState<AccountDraft>(account ? { ...emptyDraft, name: account.name } : emptyDraft)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  async function submit() {
    const replacingCredentials = Boolean(draft.accessKeyId || draft.accessKeySecret)
    if (!draft.name.trim() || (!account && !replacingCredentials) || (replacingCredentials && (!draft.accessKeyId.trim() || !draft.accessKeySecret))) {
      setError(account ? '更换凭据时必须同时填写 AccessKey ID 和 Secret' : '请完整填写账号名称和 AccessKey 凭据')
      return
    }
    setSaving(true)
    setError('')
    try { await onSave({ ...draft, name: draft.name.trim(), accessKeyId: draft.accessKeyId.trim() }); onClose() }
    catch (caught) { setError(caught instanceof Error ? caught.message : '账号保存失败') }
    finally { setSaving(false) }
  }

  return <Modal title={account ? '编辑阿里云账号' : '添加阿里云账号'} description={account ? '凭据留空时仅修改账号名称。' : '保存前会验证账号凭据和云解析权限。'} onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" loading={saving} onClick={submit}>保存账号</Button></>}>
    <div className="account-form"><Field label="账号名称"><input value={draft.name} onChange={event => setDraft(current => ({ ...current, name: event.target.value }))} autoComplete="off" /></Field><Field label="AccessKey ID"><input type="password" value={draft.accessKeyId} onChange={event => setDraft(current => ({ ...current, accessKeyId: event.target.value }))} autoComplete="new-password" /></Field><Field label="AccessKey Secret"><input type="password" value={draft.accessKeySecret} onChange={event => setDraft(current => ({ ...current, accessKeySecret: event.target.value }))} autoComplete="new-password" /></Field>{error && <div className="inline-error" role="alert">{error}</div>}</div>
  </Modal>
}

export function ImportDomainsModal({ account, zones, loading, error, onClose, onImport }: { account: AliyunAccount; zones: AliyunZoneChoice[]; loading: boolean; error: string; onClose: () => void; onImport: (remoteIds: string[]) => Promise<ImportDomainsResult> }) {
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState('')
  const [importIssues, setImportIssues] = useState<string[]>([])
  const headerCheckbox = useRef<HTMLInputElement>(null)
  const result = pagedZoneChoices(zones, query, page)
  const selectableIds = result.rows.filter(isSelectableZone).map(zone => zone.remoteId)
  const selectedOnPage = selectableIds.filter(id => selected.has(id)).length
  const allSelected = selectableIds.length > 0 && selectedOnPage === selectableIds.length
  useEffect(() => { if (headerCheckbox.current) headerCheckbox.current.indeterminate = selectedOnPage > 0 && !allSelected }, [selectedOnPage, allSelected])

  async function submit() {
    setImporting(true)
    setImportError('')
    setImportIssues([])
    try {
      const importResult = await onImport([...selected])
      const issues = formatImportIssues(importResult, zones)
      if (issues.length) {
        setSelected(current => remainingSelectedZoneIds(current, importResult, zones))
        setImportIssues(issues)
        return
      }
      onClose()
    }
    catch (caught) { setImportError(caught instanceof Error ? caught.message : '域名导入失败') }
    finally { setImporting(false) }
  }

  const toggleCurrentPage = (checked: boolean) => setSelected(current => toggleSelectablePage(current, result.rows, checked))
  const footer = <><span className="selected-count">已选择 <strong>{selected.size}</strong> 个域名</span><div className="modal-footer-actions"><Button onClick={onClose}>取消</Button><Button variant="primary" loading={importing} disabled={!selected.size} onClick={submit}>确认导入</Button></div></>
  return <Modal title={`从 ${account.name} 导入域名`} description="勾选需要加入平台域名池的域名；已导入和冲突项不可选择。" size="large" onClose={onClose} footer={footer}>
    <div className="import-toolbar"><div className="search-box"><Search size={16} /><input value={query} onChange={event => { setQuery(event.target.value); setPage(1) }} placeholder="搜索域名或远端 ID" aria-label="搜索可导入域名" /></div><span>{result.total} 个结果</span></div>
    {error && <div className="inline-error" role="alert">{error}</div>}{importError && <div className="inline-error" role="alert">{importError}</div>}{importIssues.length > 0 && <div className="inline-error import-issues" role="alert"><strong>以下域名未导入：</strong><ul>{importIssues.map(issue => <li key={issue}>{issue}</li>)}</ul></div>}
    {loading ? <div className="import-loading" role="status"><RefreshCw className="spin" size={18} />正在获取阿里云域名...</div> : result.rows.length ? <><label className="mobile-page-select"><input type="checkbox" aria-label="选择本页可导入域名" checked={allSelected} disabled={!selectableIds.length} onChange={event => toggleCurrentPage(event.target.checked)} />选择本页可导入域名 <span>已选择 {selected.size} 个域名</span></label><div className="table-scroll import-table"><table><thead><tr><th className="checkbox-column"><input ref={headerCheckbox} type="checkbox" aria-label="选择当前页可导入域名" checked={allSelected} disabled={!selectableIds.length} onChange={event => toggleCurrentPage(event.target.checked)} /></th><th>域名</th><th>远端 ID</th><th>状态</th></tr></thead><tbody>{result.rows.map(zone => { const selectable = isSelectableZone(zone); return <tr key={zone.remoteId}><td data-label="选择" className="checkbox-column"><input type="checkbox" aria-label={`选择 ${zone.name}`} checked={selected.has(zone.remoteId)} disabled={!selectable} onChange={event => setSelected(current => { const next = new Set(current); event.target.checked ? next.add(zone.remoteId) : next.delete(zone.remoteId); return next })} /></td><td data-label="域名"><strong>{zone.name}</strong>{zone.sourceName && <small>当前来源：{zone.sourceName}</small>}</td><td data-label="远端 ID"><code>{zone.remoteId}</code></td><td data-label="状态"><Badge value={zone.state}>{zone.state === 'eligible' ? '可导入' : zone.state === 'legacy' ? '可重连' : zone.state === 'removed' ? '可恢复' : zone.state === 'imported' ? '已导入' : '来源冲突'}</Badge></td></tr> })}</tbody></table></div></> : <EmptyState title="没有匹配的域名" description="调整搜索词后重试。" />}
    {!loading && result.totalPages > 1 && <div className="import-pagination"><Button disabled={result.currentPage <= 1} onClick={() => setPage(current => current - 1)}>上一页</Button><span>第 {result.currentPage} / {result.totalPages} 页</span><Button disabled={result.currentPage >= result.totalPages} onClick={() => setPage(current => current + 1)}>下一页</Button></div>}
  </Modal>
}
