import { KeyRound, ShieldCheck, Sparkles } from 'lucide-react'
import { useState } from 'react'
import { useSiteSettings } from '../site-branding'
import { Button, Field } from './Ui'

export function AdminSetupScreen({ onSetup }: { onSetup: (setupToken: string, email: string, password: string) => Promise<void> }) {
  const branding = useSiteSettings()
  const [setupToken, setSetupToken] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    if (password !== confirmation) return setError('两次输入的密码不一致')
    setLoading(true)
    try { await onSetup(setupToken.trim(), email.trim(), password) }
    catch (setupError) { setError(setupError instanceof Error ? setupError.message : '初始化失败，请重试') }
    finally { setLoading(false) }
  }

  return <main className="login-screen setup-screen">
    <section className="login-panel setup-panel">
      <div className="login-brand"><span className="brand__mark">{branding.brandMark}</span><div><strong>{branding.brandName}</strong><span>安全初始化向导</span></div></div>
      <header className="login-heading setup-heading"><span><Sparkles size={20} /></span><div><h1>创建首个管理员</h1><p>检测到这是一次全新安装，完成此步骤即可进入管理端。</p></div></header>
      <div className="setup-assurance"><ShieldCheck size={17} /><span><strong>安装码在哪里？</strong>查看服务启动日志中的 One-time setup code；安装完成后该入口会自动关闭。</span></div>
      <form onSubmit={submit} className="login-form">
        <Field label="安装码" hint="安装码不会通过网页接口返回"><input type="password" autoComplete="one-time-code" required value={setupToken} onChange={event => setSetupToken(event.target.value)} placeholder="粘贴服务启动日志中的安装码" /></Field>
        <Field label="管理员邮箱"><input type="email" autoComplete="username" required value={email} onChange={event => setEmail(event.target.value)} placeholder="admin@example.com" /></Field>
        <Field label="管理员密码" hint="至少 12 个字符"><input type="password" minLength={12} maxLength={1024} autoComplete="new-password" required value={password} onChange={event => setPassword(event.target.value)} placeholder="设置管理员密码" /></Field>
        <Field label="确认密码"><input type="password" minLength={12} maxLength={1024} autoComplete="new-password" required value={confirmation} onChange={event => setConfirmation(event.target.value)} placeholder="再次输入密码" /></Field>
        {error && <div className="login-error" role="alert">{error}</div>}
        <Button type="submit" variant="primary" loading={loading} icon={<KeyRound size={16} />}>创建管理员并完成安装</Button>
      </form>
    </section>
  </main>
}
