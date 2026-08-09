import { Banknote, FileUp } from 'lucide-react'
import { useState } from 'react'
import type { Order, PlatformState } from '../../domain/types'
import { Badge, Button, EmptyState, Field, Modal } from '../../components/Ui'

export function MyOrders({ state, customerId, onSubmitProof }: { state: PlatformState; customerId: string; onSubmitProof: (orderId: string, proof: string) => void }) {
  const orders = state.orders.filter(item => item.customerId === customerId)
  const [paying, setPaying] = useState<Order | null>(null)
  const [proof, setProof] = useState('')
  return <>
    <section className="panel table-panel"><div className="customer-payment-note"><Banknote size={20} /><div><strong>线下付款说明</strong><p>完成银行、支付宝或微信转账后，提交可核对的转账信息。管理员确认后服务自动生效。</p></div></div>{orders.length ? <div className="table-scroll"><table><thead><tr><th>订单</th><th>解析服务</th><th>周期</th><th>金额</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead><tbody>{orders.map(order => <tr key={order.id}><td data-label="订单"><strong className="order-number">{order.number}</strong></td><td data-label="解析服务"><div className="stacked-cell"><strong>{order.serviceName}</strong><span>{order.plan === 'root' ? '主域名解析' : '二级域名解析'}</span></div></td><td data-label="周期">{order.cycle === 'yearly' ? '按年' : '按月'}</td><td data-label="金额"><strong className="money">¥{order.amount}</strong></td><td data-label="状态"><Badge value={order.status} /></td><td data-label="创建时间">{order.createdAt}</td><td data-label="操作">{order.status === 'pending' ? <Button variant="primary" icon={<FileUp size={15} />} onClick={() => { setPaying(order); setProof('') }}>提交付款</Button> : order.status === 'review' ? <span className="review-copy">等待管理员核对</span> : <Button variant="ghost">查看详情</Button>}</td></tr>)}</tbody></table></div> : <EmptyState title="还没有订单" description="选购解析套餐后，订单会显示在这里。" />}</section>
    {paying && <Modal title="提交线下付款凭证" description={`订单 ${paying.number} · 应付 ¥${paying.amount}`} onClose={() => setPaying(null)} footer={<><Button onClick={() => setPaying(null)}>取消</Button><Button variant="primary" disabled={!proof.trim()} onClick={() => { onSubmitProof(paying.id, proof.trim()); setPaying(null) }}>提交管理员确认</Button></>}><Field label="付款信息" hint="请填写支付渠道、转账时间或交易尾号，无需上传敏感账户信息。"><textarea rows={4} value={proof} onChange={event => setProof(event.target.value)} placeholder="例如：招商银行转账，7 月 20 日 15:30，交易尾号 8206" /></Field></Modal>}
  </>
}
