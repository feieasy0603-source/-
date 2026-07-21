import { KeyRound, LoaderCircle, LockKeyhole, MailCheck, RotateCcw, UserPlus } from 'lucide-react'
import { useState } from 'react'
import { api } from '../api/client'
import { Button, Field } from './Ui'

type Mode = 'login' | 'register' | 'verify' | 'forgot' | 'reset'

export function PortalAuthScreen({ checking = false, onAuthenticated }: { checking?: boolean; onAuthenticated: () => Promise<void> }) {
  const [mode, setMode] = useState<Mode>('login'); const [email, setEmail] = useState(''); const [password, setPassword] = useState(''); const [code, setCode] = useState(''); const [error, setError] = useState(''); const [message, setMessage] = useState(''); const [loading, setLoading] = useState(false)
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setError(''); setMessage(''); setLoading(true)
    try {
      if (mode === 'login') { await api.portalLogin(email.trim(), password); await onAuthenticated() }
      else if (mode === 'register') { await api.portalRegister(email.trim(), password); setMode('verify'); setMessage('验证码已发送到注册邮箱') }
      else if (mode === 'verify') { await api.portalVerifyEmail(email.trim(), code); setMode('login'); setPassword(''); setCode(''); setMessage('邮箱验证完成，请登录') }
      else if (mode === 'forgot') { await api.portalForgotPassword(email.trim()); setMode('reset'); setMessage('验证码已发送，请查收邮件') }
      else { await api.portalResetPassword(email.trim(), code, password); setMode('login'); setPassword(''); setCode(''); setMessage('密码已重置，请登录') }
    } catch (caught) { setError(caught instanceof Error ? caught.message : '操作失败，请重试') } finally { setLoading(false) }
  }
  function switchMode(next: Mode) { setMode(next); setError(''); setMessage(''); if (!['verify', 'reset'].includes(next)) setCode('') }
  const heading = mode === 'login' ? '登录客户门户' : mode === 'register' ? '注册客户账号' : mode === 'verify' ? '验证注册邮箱' : mode === 'forgot' ? '找回密码' : '设置新密码'
  return <main className="login-screen"><section className="login-panel portal-login-panel"><div className="login-brand"><span className="brand__mark">澄</span><div><strong>澄域 DNS</strong><span>客户门户</span></div></div>{checking ? <div className="login-checking"><LoaderCircle className="spin" size={24} /><strong>正在检查登录状态</strong><span>正在连接客户服务</span></div> : <><header className="login-heading"><span>{mode === 'register' ? <UserPlus size={20} /> : mode === 'verify' ? <MailCheck size={20} /> : mode === 'reset' || mode === 'forgot' ? <RotateCcw size={20} /> : <LockKeyhole size={20} />}</span><div><h1>{heading}</h1><p>{mode === 'verify' || mode === 'reset' ? email : '使用已验证邮箱访问解析服务'}</p></div></header>{['login', 'register'].includes(mode) && <div className="auth-tabs" role="tablist"><button type="button" className={mode === 'login' ? 'is-active' : ''} onClick={() => switchMode('login')}>登录</button><button type="button" className={mode === 'register' ? 'is-active' : ''} onClick={() => switchMode('register')}>注册</button></div>}<form onSubmit={submit} className="login-form"><Field label="邮箱"><input type="email" autoComplete="username" required value={email} onChange={event => setEmail(event.target.value)} disabled={mode === 'verify' || mode === 'reset'} placeholder="name@example.com" /></Field>{['login', 'register', 'reset'].includes(mode) && <Field label={mode === 'reset' ? '新密码' : '密码'} hint={mode === 'register' || mode === 'reset' ? '至少 12 个字符' : undefined}><input type="password" minLength={12} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required value={password} onChange={event => setPassword(event.target.value)} placeholder="请输入密码" /></Field>}{['verify', 'reset'].includes(mode) && <Field label="6 位邮箱验证码"><input inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={event => setCode(event.target.value.replace(/\D/g, ''))} placeholder="000000" /></Field>}{error && <div className="login-error" role="alert">{error}</div>}{message && <div className="login-message" role="status">{message}</div>}<Button type="submit" variant="primary" loading={loading} icon={<KeyRound size={16} />}>{mode === 'login' ? '登录' : mode === 'register' ? '注册并发送验证码' : mode === 'verify' ? '完成验证' : mode === 'forgot' ? '发送验证码' : '重置密码'}</Button><div className="auth-links">{mode === 'login' && <button type="button" onClick={() => switchMode('forgot')}>忘记密码</button>}{['verify', 'forgot', 'reset'].includes(mode) && <button type="button" onClick={() => switchMode('login')}>返回登录</button>}</div></form></>}</section></main>
}
