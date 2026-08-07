import { Database, PlugZap, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { useSiteSettings } from '../site-branding'
import { Button, Field } from './Ui'

export interface DatabaseSetupInput {
  setupToken: string
  host: string
  port: number
  database: string
  user: string
  password: string
}

export function DatabaseSetupScreen({ onInstall }: { onInstall: (input: DatabaseSetupInput) => Promise<void> }) {
  const branding = useSiteSettings()
  const [setupToken, setSetupToken] = useState('')
  const [host, setHost] = useState('127.0.0.1')
  const [port, setPort] = useState('3306')
  const [database, setDatabase] = useState('chengyu_dns')
  const [user, setUser] = useState('chengyu_dns')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    setLoading(true)
    try { await onInstall({ setupToken: setupToken.trim(), host: host.trim(), port: Number(port), database: database.trim(), user: user.trim(), password }) }
    catch (installError) { setError(installError instanceof Error ? installError.message : '数据库安装失败，请重试') }
    finally { setLoading(false) }
  }

  return <main className="login-screen setup-screen">
    <section className="login-panel setup-panel database-setup-panel">
      <div className="login-brand"><span className="brand__mark">{branding.brandMark}</span><div><strong>{branding.brandName}</strong><span>首次安装 · 数据库连接</span></div></div>
      <header className="login-heading setup-heading"><span><Database size={20} /></span><div><h1>连接 MySQL</h1><p>无需创建 .env。连接成功后系统会保存配置并自动完成迁移。</p></div></header>
      <div className="setup-assurance"><ShieldCheck size={17} /><span><strong>数据库安装码</strong>请查看启动日志中的 One-time database setup code；连接密码只保存在服务器本机安装目录。</span></div>
      <form onSubmit={submit} className="login-form">
        <Field label="数据库安装码"><input type="password" autoComplete="one-time-code" required value={setupToken} onChange={event => setSetupToken(event.target.value)} placeholder="粘贴启动日志中的安装码" /></Field>
        <div className="database-fields database-fields--address">
          <Field label="MySQL 主机"><input required value={host} onChange={event => setHost(event.target.value)} placeholder="127.0.0.1" /></Field>
          <Field label="端口"><input type="number" min={1} max={65535} required value={port} onChange={event => setPort(event.target.value)} /></Field>
        </div>
        <Field label="数据库名"><input required value={database} onChange={event => setDatabase(event.target.value)} placeholder="chengyu_dns" /></Field>
        <div className="database-fields">
          <Field label="用户名"><input autoComplete="username" required value={user} onChange={event => setUser(event.target.value)} placeholder="chengyu_dns" /></Field>
          <Field label="密码" hint="数据库允许空密码时可留空"><input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} placeholder="MySQL 密码" /></Field>
        </div>
        {error && <div className="login-error" role="alert">{error}</div>}
        <Button type="submit" variant="primary" loading={loading} icon={<PlugZap size={16} />}>{loading ? '正在连接并初始化' : '测试连接并开始安装'}</Button>
      </form>
    </section>
  </main>
}
