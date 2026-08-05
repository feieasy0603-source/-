import { BadgeDollarSign, Check, CirclePlus, Globe2, Layers3, Pencil, ShieldCheck, Trash2 } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { Plan, PlanKind, PlatformState } from '../../domain/types'
import { Badge, Button, Field, Modal } from '../../components/Ui'

export type PlanDraft = Omit<Plan, 'id'>

const emptyPlan: PlanDraft = { kind: 'subdomain', name: '', description: '', monthlyPrice: 0, yearlyPrice: 0, recordLimit: 10, maxHostDepth: null, status: 'active', sortOrder: 100 }

export function AdminPlans({ state, onSave, onCreate, onDelete }: { state: PlatformState; onSave: (plan: Plan) => Promise<void>; onCreate: (plan: PlanDraft) => Promise<void>; onDelete: (plan: Plan) => Promise<void> }) {
  const [editor, setEditor] = useState<Plan | 'new' | null>(null)
  const [deleting, setDeleting] = useState<Plan | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const activeCount = state.plans.filter(plan => plan.status === 'active').length
  const plansByKind = (kind: PlanKind) => state.plans.filter(plan => plan.kind === kind).sort((left, right) => left.sortOrder - right.sortOrder)

  async function remove() {
    if (!deleting) return
    setDeleteBusy(true); setDeleteError('')
    try { await onDelete(deleting); setDeleting(null) } catch (caught) { setDeleteError(caught instanceof Error ? caught.message : '删除失败') } finally { setDeleteBusy(false) }
  }

  return <>
    <div className="plans-admin">
      <section className="panel plans-admin__toolbar">
        <div className="plans-admin__intro"><span><BadgeDollarSign size={21} /></span><div><strong>自定义解析套餐</strong><p>统一管理售价、解析额度和可用主机层级。</p></div></div>
        <div className="plans-admin__summary" aria-label="套餐统计"><div><strong>{state.plans.length}</strong><span>套餐总数</span></div><div><strong>{activeCount}</strong><span>当前可售</span></div></div>
        <Button variant="primary" icon={<CirclePlus size={16} />} onClick={() => setEditor('new')}>新增套餐</Button>
      </section>

      <PlanSection kind="subdomain" title="二级域名套餐" description="用于客户独占一个二级域名命名空间" icon={<Layers3 size={18} />} plans={plansByKind('subdomain')} onEdit={setEditor} onDelete={plan => { setDeleting(plan); setDeleteError('') }} />
      <PlanSection kind="root" title="整域管理套餐" description="用于客户独占整个主域名及其解析" icon={<Globe2 size={18} />} plans={plansByKind('root')} onEdit={setEditor} onDelete={plan => { setDeleting(plan); setDeleteError('') }} />

      <section className="panel billing-note"><span className="billing-note__icon"><ShieldCheck size={20} /></span><div><h2>套餐生效规则</h2><p>订单会快照下单金额，续费使用套餐当前价格；额度调整会实时作用于已绑定服务。</p><ul><li><Check size={15} />无限条数不阻断新记录</li><li><Check size={15} />可限制下级主机层级</li><li><Check size={15} />停用不影响已生效服务</li></ul></div></section>
    </div>

    {editor && <PlanEditorModal key={editor === 'new' ? 'new' : editor.id} plan={editor === 'new' ? null : editor} onClose={() => setEditor(null)} onSubmit={async draft => {
      if (editor === 'new') await onCreate(draft)
      else await onSave({ ...draft, id: editor.id })
      setEditor(null)
    }} />}

    {deleting && <Modal title="删除套餐" description="只有从未被订单、订阅或整域授权使用的套餐才能永久删除。" onClose={() => { if (!deleteBusy) setDeleting(null) }} closeDisabled={deleteBusy} footer={<><Button disabled={deleteBusy} onClick={() => setDeleting(null)}>取消</Button><Button variant="danger" icon={<Trash2 size={15} />} loading={deleteBusy} onClick={remove}>永久删除</Button></>}><div className="confirm-summary"><div><span>套餐</span><strong>{deleting.name}</strong></div><div><span>适用范围</span><strong>{deleting.kind === 'root' ? '整域管理' : '二级域名'}</strong></div></div>{deleteError && <div className="inline-error" role="alert">{deleteError}</div>}</Modal>}
  </>
}

function PlanSection({ kind, title, description, icon, plans, onEdit, onDelete }: { kind: PlanKind; title: string; description: string; icon: ReactNode; plans: Plan[]; onEdit: (plan: Plan) => void; onDelete: (plan: Plan) => void }) {
  return <section className="panel plans-section">
    <header className="plans-section__header"><div className={`plans-section__icon plans-section__icon--${kind}`}>{icon}</div><div><h2>{title}</h2><p>{description}</p></div><span className="plans-section__count">{plans.length} 个</span></header>
    {plans.length ? <div className="plan-list">{plans.map(plan => <PlanRow key={plan.id} plan={plan} onEdit={() => onEdit(plan)} onDelete={() => onDelete(plan)} />)}</div> : <div className="plans-section__empty">暂无{title}，可通过“新增套餐”创建。</div>}
  </section>
}

function PlanRow({ plan, onEdit, onDelete }: { plan: Plan; onEdit: () => void; onDelete: () => void }) {
  return <article className="plan-row">
    <div className="plan-row__identity"><div><strong>{plan.name}</strong><Badge value={plan.status}>{plan.status === 'active' ? '可售' : '已停用'}</Badge></div><p>{plan.description || '暂未填写套餐说明'}</p><small>排序 {plan.sortOrder}</small></div>
    <div className="plan-row__prices"><span><small>月付</small><strong>¥{formatPrice(plan.monthlyPrice)}</strong></span><span><small>年付</small><strong>¥{formatPrice(plan.yearlyPrice)}</strong></span></div>
    <PlanFact label="解析额度" value={plan.recordLimit === null ? '无限条' : `${plan.recordLimit} 条`} />
    <PlanFact label="主机层级" value={plan.maxHostDepth === null ? '无限层级' : `${plan.maxHostDepth} 级`} />
    <div className="plan-row__actions"><Button variant="ghost" icon={<Pencil size={15} />} onClick={onEdit}>编辑</Button><button className="icon-button icon-button--danger" aria-label={`删除 ${plan.name}`} title="删除套餐" onClick={onDelete}><Trash2 size={16} /></button></div>
  </article>
}

function PlanFact({ label, value }: { label: string; value: string }) {
  return <div className="plan-row__fact"><span>{label}</span><strong>{value}</strong></div>
}

function formatPrice(price: number) {
  return Number.isInteger(price) ? String(price) : price.toFixed(2)
}

function PlanEditorModal({ plan, onSubmit, onClose }: { plan: Plan | null; onSubmit: (plan: PlanDraft) => Promise<void>; onClose: () => void }) {
  const existing = Boolean(plan)
  const [draft, setDraft] = useState<PlanDraft>(() => ({ ...(plan ?? emptyPlan) }))
  const [unlimitedRecords, setUnlimitedRecords] = useState(plan?.recordLimit === null)
  const [unlimitedDepth, setUnlimitedDepth] = useState((plan ?? emptyPlan).maxHostDepth === null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { const value = plan ?? emptyPlan; setDraft({ ...value }); setUnlimitedRecords(value.recordLimit === null); setUnlimitedDepth(value.maxHostDepth === null) }, [plan])
  const set = <K extends keyof PlanDraft>(key: K, value: PlanDraft[K]) => setDraft(current => ({ ...current, [key]: value }))

  async function save() {
    const value = { ...draft, recordLimit: unlimitedRecords ? null : draft.recordLimit, maxHostDepth: unlimitedDepth ? null : draft.maxHostDepth }
    if (!value.name.trim() || value.monthlyPrice < 0 || value.yearlyPrice < 0 || (!unlimitedRecords && (!value.recordLimit || value.recordLimit < 1)) || (!unlimitedDepth && (value.maxHostDepth === null || value.maxHostDepth < 0))) { setError('请完整填写套餐配置'); return }
    setSaving(true); setError('')
    try { await onSubmit({ ...value, name: value.name.trim(), description: value.description.trim() }) } catch (caught) { setError(caught instanceof Error ? caught.message : '保存失败'); setSaving(false) }
  }

  return <Modal size="large" title={existing ? '编辑套餐' : '新增套餐'} description={existing ? `调整“${plan?.name}”的售价、额度和销售状态。` : '创建新的二级域名或整域管理套餐。'} onClose={() => { if (!saving) onClose() }} closeDisabled={saving} footer={<><Button onClick={onClose} disabled={saving}>取消</Button><Button variant="primary" loading={saving} onClick={save}>保存套餐</Button></>}>
    <div className="plan-editor__heading"><span><BadgeDollarSign size={20} /></span><div><h3>{draft.kind === 'subdomain' ? '二级域名套餐' : '整域管理套餐'}</h3><p>{draft.kind === 'subdomain' ? '客户独占一个二级域名命名空间' : '客户独占整个主域名'}</p></div></div>
    <div className="form-grid"><Field label="套餐名称"><input maxLength={120} value={draft.name} onChange={event => set('name', event.target.value)} /></Field><Field label="适用范围" hint={existing ? '已创建套餐的适用范围不可修改' : undefined}><select value={draft.kind} disabled={existing} onChange={event => set('kind', event.target.value as PlanKind)}><option value="subdomain">二级域名</option><option value="root">整域管理</option></select></Field><Field label="月付价格"><div className="money-input"><span>¥</span><input type="number" min="0" max="99999999.99" step="0.01" value={draft.monthlyPrice} onChange={event => set('monthlyPrice', Number(event.target.value))} /></div></Field><Field label="年付价格"><div className="money-input"><span>¥</span><input type="number" min="0" max="99999999.99" step="0.01" value={draft.yearlyPrice} onChange={event => set('yearlyPrice', Number(event.target.value))} /></div></Field><Field label="解析条数"><span className="plan-limit-toggle"><input type="checkbox" checked={unlimitedRecords} onChange={event => setUnlimitedRecords(event.target.checked)} />无限条数</span>{!unlimitedRecords && <input type="number" min="1" max="1000000" value={draft.recordLimit ?? 10} onChange={event => set('recordLimit', Number(event.target.value))} />}</Field><Field label="下级主机层级"><span className="plan-limit-toggle"><input type="checkbox" checked={unlimitedDepth} onChange={event => setUnlimitedDepth(event.target.checked)} />无限层级</span>{!unlimitedDepth && <input type="number" min="0" max="20" value={draft.maxHostDepth ?? 1} onChange={event => set('maxHostDepth', Number(event.target.value))} />}</Field><Field label="状态"><select value={draft.status} onChange={event => set('status', event.target.value as Plan['status'])}><option value="active">可售</option><option value="disabled">停用</option></select></Field><Field label="排序"><input type="number" min="0" max="10000" value={draft.sortOrder} onChange={event => set('sortOrder', Number(event.target.value))} /></Field></div>
    <Field label="套餐说明"><textarea rows={2} maxLength={255} value={draft.description} onChange={event => set('description', event.target.value)} /></Field>
    <div className="plan-editor__limit"><span>额度预览</span><strong>{unlimitedRecords ? '无限条' : `${draft.recordLimit ?? 0} 条`} · {unlimitedDepth ? '无限层级' : `${draft.maxHostDepth ?? 0} 级下级主机`}</strong></div>{error && <div className="inline-error" role="alert">{error}</div>}
  </Modal>
}
