import type { ReactNode } from 'react'
import { LogOut, Menu, ServerCog, ShieldCheck, X } from 'lucide-react'

export interface NavItem { id: string; label: string; icon: ReactNode }

export function AppShell({ kind, items, activePage, onPageChange, title, subtitle, actions, children, mobileOpen, onMobileOpenChange, onLogout, identity }: {
  kind: 'admin' | 'portal'
  items: NavItem[]
  activePage: string
  onPageChange: (page: string) => void
  title: string
  subtitle: string
  actions?: ReactNode
  children: ReactNode
  mobileOpen: boolean
  onMobileOpenChange: (open: boolean) => void
  onLogout?: () => void
  identity: { name: string; detail: string; avatar: string }
}) {
  const nav = <>
    <div className="brand"><span className="brand__mark">澄</span><div><strong>澄域 DNS</strong><span>{kind === 'admin' ? '运营管理端' : '客户门户'}</span></div></div>
    <div className="provider-status"><span className="provider-status__icon">{kind === 'admin' ? <ServerCog size={17} /> : <ShieldCheck size={17} />}</span><div><strong>{kind === 'admin' ? '阿里云云解析' : '解析服务在线'}</strong><span><i />{kind === 'admin' ? '统一账号已连接' : '由平台统一托管'}</span></div></div>
    <nav className="sidebar__nav" aria-label="主要导航"><span className="nav-group-label">{kind === 'admin' ? '运营工作台' : '客户中心'}</span>{items.map(item => <button key={item.id} className={activePage === item.id ? 'is-active' : ''} onClick={() => { onPageChange(item.id); onMobileOpenChange(false) }}>{item.icon}<span>{item.label}</span></button>)}</nav>
    <div className="sidebar__footer"><span className="avatar">{identity.avatar}</span><div><strong>{identity.name}</strong><span>{identity.detail}</span></div></div>
  </>

  return <div className={`app-shell app-shell--${kind}`}>
    <aside className="sidebar">{nav}</aside>
    {mobileOpen && <div className="mobile-nav-backdrop" onMouseDown={event => event.target === event.currentTarget && onMobileOpenChange(false)}><aside className="mobile-nav"><button className="icon-button mobile-nav__close" onClick={() => onMobileOpenChange(false)} aria-label="关闭导航" title="关闭导航"><X size={18} /></button>{nav}</aside></div>}
    <main className="workspace">
      <header className="topbar"><button className="icon-button mobile-menu" onClick={() => onMobileOpenChange(true)} aria-label="打开导航" title="打开导航"><Menu size={19} /></button><strong className="topbar__product">{kind === 'admin' ? '运营管理端' : '客户门户'}</strong><span className="topbar__hint">{kind === 'admin' ? '内部部署 · MySQL 数据库' : '账户与解析资源已隔离'}</span>{onLogout && <button className="icon-button" onClick={onLogout} aria-label="退出登录" title="退出登录"><LogOut size={17} /></button>}</header>
      <div className="page-heading"><div><h1>{title}</h1><p>{subtitle}</p></div>{actions && <div className="page-heading__actions">{actions}</div>}</div>
      <div className="page-content">{children}</div>
    </main>
  </div>
}
