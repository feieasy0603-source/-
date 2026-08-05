import { KeyRound, LoaderCircle, LockKeyhole } from 'lucide-react'
import { useState } from 'react'
import { Button, Field } from './Ui'
import { useSiteSettings } from '../site-branding'

export function LoginScreen({ checking = false, error, onLogin }: { checking?: boolean; error?: string; onLogin: (email: string, password: string) => Promise<void> }) {
  const branding = useSiteSettings()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!email.trim() || !password) return
    setLoading(true)
    try { await onLogin(email.trim(), password) } finally { setLoading(false) }
  }
  return <main className="login-screen">
    <section className="login-panel">
      <div className="login-brand"><span className="brand__mark">{branding.brandMark}</span><div><strong>{branding.brandName}</strong><span>内部运营平台</span></div></div>
      {checking ? <div className="login-checking"><LoaderCircle className="spin" size={24} /><strong>正在检查登录状态</strong><span>正在连接内部 API 服务</span></div> : <>
        <header className="login-heading"><span><LockKeyhole size={20} /></span><div><h1>管理员登录</h1><p>仅限内部授权人员访问</p></div></header>
        <form onSubmit={submit} className="login-form">
          <Field label="管理员邮箱"><input type="email" autoComplete="username" value={email} onChange={event => setEmail(event.target.value)} placeholder="admin@example.com" /></Field>
          <Field label="密码"><input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} placeholder="请输入管理员密码" /></Field>
          {error && <div className="login-error" role="alert">{error}</div>}
          <Button type="submit" variant="primary" loading={loading} icon={<KeyRound size={16} />}>登录内部平台</Button>
        </form>
      </>}
    </section>
  </main>
}
