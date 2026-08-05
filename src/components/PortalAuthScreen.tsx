import { KeyRound, LoaderCircle, LockKeyhole, MailCheck, RotateCcw, UserPlus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../api/client'
import { Button, Field } from './Ui'
import { useSiteSettings } from '../site-branding'

type Mode = 'login' | 'register' | 'verify' | 'forgot' | 'reset'

export function PortalAuthScreen({ checking = false, initialMode = 'login', onAuthenticated }: { checking?: boolean; initialMode?: Mode; onAuthenticated: () => Promise<void> }) {
  const branding = useSiteSettings()
  const [mode, setMode] = useState<Mode>(initialMode); const [email, setEmail] = useState(''); const [password, setPassword] = useState(''); const [code, setCode] = useState(''); const [error, setError] = useState(''); const [message, setMessage] = useState(''); const [loading, setLoading] = useState(false); const [resendCooldown, setResendCooldown] = useState(0); const [resending, setResending] = useState(false)
  useEffect(() => { if (!resendCooldown) return; const timer = window.setInterval(() => setResendCooldown(value => Math.max(0, value - 1)), 1000); return () => window.clearInterval(timer) }, [resendCooldown])
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setError(''); setMessage(''); setLoading(true)
    try {
      if (mode === 'login') { await api.portalLogin(email.trim(), password); await onAuthenticated() }
      else if (mode === 'register') { const result = await api.portalRegister(email.trim(), password); setMode('verify'); setResendCooldown(60); setMessage(result.message) }
      else if (mode === 'verify') { await api.portalVerifyEmail(email.trim(), code); setMode('login'); setPassword(''); setCode(''); setMessage('邮箱验证完成，请登录') }
      else if (mode === 'forgot') { await api.portalForgotPassword(email.trim()); setMode('reset'); setMessage('验证码已发送，请查收邮件') }
      else { await api.portalResetPassword(email.trim(), code, password); setMode('login'); setPassword(''); setCode(''); setMessage('密码已重置，请登录') }
    } catch (caught) { setError(caught instanceof Error ? caught.message : '操作失败，请重试') } finally { setLoading(false) }
  }
  async function resend() { setResending(true); setError(''); setMessage(''); try { const result = await api.portalResendVerification(email.trim()); setResendCooldown(60); setMessage(result.message) } catch (caught) { setError(caught instanceof Error ? caught.message : '验证码重发失败') } finally { setResending(false) } }
  function switchMode(next: Mode) { setMode(next); setError(''); setMessage(''); if (!['verify', 'reset'].includes(next)) setCode('') }
  const heading = mode === 'login' ? '登录客户门户' : mode === 'register' ? '注册客户账号' : mode === 'verify' ? '验证注册邮箱' : mode === 'forgot' ? '找回密码' : '设置新密码'
  return <main className="login-screen">
    <section className="login-panel portal-login-panel">
      <div className="login-brand"><span className="brand__mark">{branding.brandMark}</span><div><strong>{branding.brandName}</strong><span>客户门户</span></div></div>
      {checking ? <div className="login-checking"><LoaderCircle className="spin" size={24} /><strong>正在检查登录状态</strong><span>正在连接客户服务</span></div> : <>
        <header className="login-heading"><span>{mode === 'register' ? <UserPlus size={20} /> : mode === 'verify' ? <MailCheck size={20} /> : mode === 'reset' || mode === 'forgot' ? <RotateCcw size={20} /> : <LockKeyhole size={20} />}</span><div><h1>{heading}</h1><p>{mode === 'reset' ? email : mode === 'verify' ? '输入注册邮箱和邮件中的 6 位验证码' : '使用已验证邮箱访问解析服务'}</p></div></header>
        {['login', 'register'].includes(mode) && <div className="auth-tabs" role="tablist"><button type="button" className={mode === 'login' ? 'is-active' : ''} onClick={() => switchMode('login')}>登录</button><button type="button" className={mode === 'register' ? 'is-active' : ''} onClick={() => switchMode('register')}>注册</button></div>}
        <form onSubmit={submit} className="login-form">
          <Field label="邮箱"><input type="email" autoComplete="username" required value={email} onChange={event => setEmail(event.target.value)} disabled={mode === 'reset'} placeholder="name@example.com" /></Field>
          {['login', 'register', 'reset'].includes(mode) && <Field label={mode === 'reset' ? '新密码' : '密码'} hint={mode === 'register' || mode === 'reset' ? '至少 8 个字符' : undefined}><input type="password" minLength={8} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required value={password} onChange={event => setPassword(event.target.value)} placeholder="请输入密码" /></Field>}
          {['verify', 'reset'].includes(mode) && <Field label="6 位邮箱验证码"><input inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={event => setCode(event.target.value.replace(/\D/g, ''))} placeholder="000000" /></Field>}
          {error && <div className="login-error" role="alert">{error}</div>}
          {message && <div className="login-message" role="status">{message}</div>}
          <Button type="submit" variant="primary" loading={loading} icon={<KeyRound size={16} />}>{mode === 'login' ? '登录' : mode === 'register' ? '注册并发送验证码' : mode === 'verify' ? '完成验证' : mode === 'forgot' ? '发送验证码' : '重置密码'}</Button>
          <div className="auth-links">
            {mode === 'verify' && <button type="button" disabled={resending || resendCooldown > 0 || !email.trim()} onClick={resend}>{resending ? '正在发送' : resendCooldown > 0 ? `${resendCooldown} 秒后可重发` : '重新发送验证码'}</button>}
            {mode === 'login' && <button type="button" onClick={() => switchMode('verify')}>继续邮箱验证</button>}
            {mode === 'login' && <button type="button" onClick={() => switchMode('forgot')}>忘记密码</button>}
            {['verify', 'forgot', 'reset'].includes(mode) && <button type="button" onClick={() => switchMode('login')}>返回登录</button>}
          </div>
        </form>
      </>}
    </section>
  </main>
}
