import type { ReactNode } from 'react'
import { ChevronDown, LogOut, Menu, ServerCog, X } from 'lucide-react'
import type { ViewMode } from '../domain/types'

export interface NavItem {
  id: string
  label: string
  icon: ReactNode
}

export function AppShell({ view, onViewChange, items, activePage, onPageChange, title, subtitle, actions, children, mobileOpen, onMobileOpenChange, onLogout }: {
  view: ViewMode
  onViewChange: (view: ViewMode) => void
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
}) {
  const nav = (
    <>
      <div className="brand"><span className="brand__mark">澄</span><div><strong>澄域 DNS</strong><span>商用解析平台</span></div></div>
      <div className="provider-status"><span className="provider-status__icon"><ServerCog size={17} /></span><div><strong>阿里云云解析</strong><span><i />统一账号已连接</span></div><ChevronDown size={15} /></div>
      <nav className="sidebar__nav" aria-label="主要导航">
        <span className="nav-group-label">{view === 'admin' ? '运营工作台' : '客户中心'}</span>
        {items.map(item => <button key={item.id} className={activePage === item.id ? 'is-active' : ''} onClick={() => { onPageChange(item.id); onMobileOpenChange(false) }}>{item.icon}<span>{item.label}</span></button>)}
      </nav>
      <div className="sidebar__footer"><span className="avatar">{view === 'admin' ? '管' : '陈'}</span><div><strong>{view === 'admin' ? '平台管理员' : '陈屿'}</strong><span>{view === 'admin' ? '单管理员模式' : '杭州澄行科技'}</span></div></div>
    </>
  )

  return <div className={`app-shell app-shell--${view}`}>
    <aside className="sidebar">{nav}</aside>
    {mobileOpen && <div className="mobile-nav-backdrop" onMouseDown={event => event.target === event.currentTarget && onMobileOpenChange(false)}><aside className="mobile-nav"><button className="icon-button mobile-nav__close" onClick={() => onMobileOpenChange(false)} aria-label="关闭导航"><X size={18} /></button>{nav}</aside></div>}
    <main className="workspace">
      <header className="topbar">
        <button className="icon-button mobile-menu" onClick={() => onMobileOpenChange(true)} aria-label="打开导航"><Menu size={19} /></button>
        <div className="view-switch" aria-label="切换使用视角"><button className={view === 'admin' ? 'is-active' : ''} onClick={() => onViewChange('admin')}>管理端</button><button className={view === 'customer' ? 'is-active' : ''} onClick={() => onViewChange('customer')}>客户端</button></div>
        <span className="topbar__hint">{onLogout ? '内部部署 · MySQL 数据库' : '演示环境 · 数据保存在当前浏览器'}</span>
        {onLogout && <button className="icon-button" onClick={onLogout} aria-label="退出登录" title="退出登录"><LogOut size={17} /></button>}
      </header>
      <div className="page-heading"><div><h1>{title}</h1><p>{subtitle}</p></div>{actions && <div className="page-heading__actions">{actions}</div>}</div>
      <div className="page-content">{children}</div>
    </main>
  </div>
}
