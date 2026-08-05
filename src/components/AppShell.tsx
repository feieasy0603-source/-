import { useEffect, useRef, type ReactNode } from 'react'
import { LogOut, Menu, Moon, ServerCog, ShieldCheck, Sun, X } from 'lucide-react'
import { setThemeMode, useSiteSettings, useThemeMode } from '../site-branding'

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
  const branding = useSiteSettings()
  const themeMode = useThemeMode()
  const mobileDialogRef = useRef<HTMLDialogElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const dialog = mobileDialogRef.current
    if (mobileOpen && dialog && !dialog.open) {
      returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      dialog.showModal()
    }
    if (!mobileOpen && dialog?.open) {
      dialog.close()
      returnFocusRef.current?.focus()
      returnFocusRef.current = null
    }
  }, [mobileOpen])
  useEffect(() => () => { if (mobileDialogRef.current?.open) mobileDialogRef.current.close() }, [])
  const nextThemeMode = themeMode === 'light' ? 'dark' : 'light'
  const themeLabel = nextThemeMode === 'dark' ? '切换到暗黑模式' : '切换到 Light 模式'
  const nav = <>
    <div className="brand"><span className="brand__mark">{branding.brandMark}</span><div className="brand__copy"><strong>{branding.brandName}</strong><span>{kind === 'admin' ? '运营管理端' : '客户门户'}</span></div><button type="button" className="icon-button sidebar-theme-toggle" onClick={() => setThemeMode(nextThemeMode)} aria-label={themeLabel} title={themeLabel}>{themeMode === 'light' ? <Moon size={16} /> : <Sun size={16} />}</button></div>
    <div className="provider-status"><span className="provider-status__icon">{kind === 'admin' ? <ServerCog size={17} /> : <ShieldCheck size={17} />}</span><div><strong>{kind === 'admin' ? '阿里云云解析' : '解析服务在线'}</strong><span><i />{kind === 'admin' ? '多账号域名来源' : '由平台统一托管'}</span></div></div>
    <nav className="sidebar__nav" aria-label="主要导航"><span className="nav-group-label">{kind === 'admin' ? '运营工作台' : '客户中心'}</span>{items.map(item => <button key={item.id} className={activePage === item.id ? 'is-active' : ''} aria-current={activePage === item.id ? 'page' : undefined} onClick={() => { onPageChange(item.id); onMobileOpenChange(false) }}>{item.icon}<span>{item.label}</span></button>)}</nav>
    <div className="sidebar__footer"><span className="avatar">{identity.avatar}</span><div><strong>{identity.name}</strong><span>{identity.detail}</span></div></div>
  </>

  return <div className={`app-shell app-shell--${kind}`}>
    <aside className="sidebar">{nav}</aside>
    <dialog ref={mobileDialogRef} className="mobile-nav-backdrop" aria-label="移动导航" onCancel={event => { event.preventDefault(); onMobileOpenChange(false) }} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); onMobileOpenChange(false) } }} onPointerDown={event => { if (event.target === event.currentTarget) onMobileOpenChange(false) }}><aside className="mobile-nav"><button className="icon-button mobile-nav__close" onClick={() => onMobileOpenChange(false)} aria-label="关闭导航" title="关闭导航"><X size={18} /></button>{nav}</aside></dialog>
    <main className="workspace">
      <header className="topbar"><button className="icon-button mobile-menu" onClick={() => onMobileOpenChange(true)} aria-label="打开导航" title="打开导航"><Menu size={19} /></button><strong className="topbar__product">{kind === 'admin' ? '运营管理端' : '客户门户'}</strong><span className="topbar__hint">{kind === 'admin' ? '内部部署 · MySQL 数据库' : '账户与解析资源已隔离'}</span>{onLogout && <button className="icon-button" onClick={onLogout} aria-label="退出登录" title="退出登录"><LogOut size={17} /></button>}</header>
      <div className="page-heading"><div><h1>{title}</h1><p>{subtitle}</p></div>{actions && <div className="page-heading__actions">{actions}</div>}</div>
      <div className="page-content">{children}</div>
    </main>
  </div>
}
