import { BadgeDollarSign, Check, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import type { PlanKind, PlatformState } from '../../domain/types'
import { Button, Field } from '../../components/Ui'

export function AdminPlans({ state, onSave }: { state: PlatformState; onSave: (plan: PlanKind, monthlyPrice: number, yearlyPrice: number) => void }) {
  return <div className="plans-admin-grid">{state.plans.map(plan => <PlanEditor key={plan.id} plan={plan} onSave={onSave} />)}<section className="panel billing-note"><span className="billing-note__icon"><ShieldCheck size={22} /></span><div><h2>线下收款规则</h2><p>所有订单必须经管理员确认收款后才激活服务。系统不会自动扣款，也不会把 AccessKey 暴露给客户。</p><ul><li><Check size={15} />到期前自动生成续费提醒</li><li><Check size={15} />订单创建时允许调整成交价</li><li><Check size={15} />到期不自动删除线上 DNS 记录</li></ul></div></section></div>
}

function PlanEditor({ plan, onSave }: { plan: PlatformState['plans'][number]; onSave: (plan: PlanKind, monthlyPrice: number, yearlyPrice: number) => void }) {
  const [month, setMonth] = useState(String(plan.monthlyPrice))
  const [year, setYear] = useState(String(plan.yearlyPrice))
  return <section className="panel plan-editor"><div className="plan-editor__heading"><span><BadgeDollarSign size={20} /></span><div><h2>{plan.name}</h2><p>{plan.description}</p></div></div><div className="form-grid"><Field label="月付价格"><div className="money-input"><span>¥</span><input type="number" min="0" value={month} onChange={event => setMonth(event.target.value)} /></div></Field><Field label="年付价格"><div className="money-input"><span>¥</span><input type="number" min="0" value={year} onChange={event => setYear(event.target.value)} /></div></Field></div><div className="plan-editor__limit"><span>解析记录额度</span><strong>{plan.recordLimit} 条</strong></div><Button variant="primary" onClick={() => onSave(plan.id, Number(month), Number(year))}>保存价格</Button></section>
}

