import { Mail, Phone, Search, UserRoundPlus } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { PlatformState } from '../../domain/types'
import { Badge, Button } from '../../components/Ui'

export function AdminCustomers({ state }: { state: PlatformState }) {
  const [query, setQuery] = useState('')
  const rows = useMemo(() => state.customers.filter(item => `${item.name}${item.company}${item.email}`.toLowerCase().includes(query.toLowerCase())), [state.customers, query])
  return <section className="panel table-panel"><div className="table-toolbar"><div className="search-box"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索客户、公司或邮箱" aria-label="搜索客户" /></div><Button icon={<UserRoundPlus size={16} />} disabled>新建客户</Button></div><div className="table-scroll"><table><thead><tr><th>客户</th><th>联系方式</th><th>域名</th><th>订单</th><th>状态</th><th>创建时间</th></tr></thead><tbody>{rows.map(customer => <tr key={customer.id}><td data-label="客户"><div className="customer-cell"><span className="avatar avatar--light">{customer.name[0]}</span><div><strong>{customer.name}</strong><span>{customer.company}</span></div></div></td><td data-label="联系方式"><div className="contact-cell"><span><Mail size={13} />{customer.email}</span><span><Phone size={13} />{customer.phone}</span></div></td><td data-label="域名">{state.domains.filter(item => item.customerId === customer.id).length} 个</td><td data-label="订单">{state.orders.filter(item => item.customerId === customer.id).length} 笔</td><td data-label="状态"><Badge value={customer.status}>{customer.status === 'active' ? '正常' : '已暂停'}</Badge></td><td data-label="创建时间">{customer.createdAt}</td></tr>)}</tbody></table></div></section>
}
