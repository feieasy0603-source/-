import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { AlertTriangle, Check, LoaderCircle, X } from 'lucide-react'

export function Button({ variant = 'secondary', loading, icon, children, className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger'; loading?: boolean; icon?: ReactNode }) {
  return (
    <button className={`button button--${variant} ${className}`} disabled={loading || props.disabled} {...props}>
      {loading ? <LoaderCircle className="spin" size={16} /> : icon}
      {children}
    </button>
  )
}

const badgeLabels: Record<string, string> = {
  active: '已生效', pending: '待付款', review: '待确认', cancelled: '已取消',
  available: '可分配', assigned: '已分配', syncing: '同步中', error: '同步异常',
  expiring: '即将到期', expired: '已到期', paused: '已暂停', customer: '客户自助', admin: '后台代客', renewal: '自动续费',
  requested: '待审批', approved: '待付款', rejected: '已拒绝', suspended: '已暂停', revoked: '已回收', reserved: '已锁定', released: '已释放',
}

export function Badge({ value, children }: { value: string; children?: ReactNode }) {
  const tone = ['active', 'assigned'].includes(value) ? 'success' : ['pending', 'review', 'expiring', 'renewal', 'requested', 'approved', 'reserved'].includes(value) ? 'warning' : ['error', 'expired', 'cancelled', 'rejected', 'revoked'].includes(value) ? 'danger' : 'neutral'
  return <span className={`badge badge--${tone}`}>{children ?? badgeLabels[value] ?? value}</span>
}

export function Modal({ title, description, children, onClose, footer, size = 'medium' }: { title: string; description?: string; children: ReactNode; onClose: () => void; footer?: ReactNode; size?: 'small' | 'medium' | 'large' }) {
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={event => event.target === event.currentTarget && onClose()}>
      <section className={`modal modal--${size}`} role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <header className="modal__header">
          <div><h2 id="modal-title">{title}</h2>{description && <p>{description}</p>}</div>
          <button className="icon-button" onClick={onClose} aria-label="关闭对话框" title="关闭"><X size={18} /></button>
        </header>
        <div className="modal__body">{children}</div>
        {footer && <footer className="modal__footer">{footer}</footer>}
      </section>
    </div>
  )
}

export function EmptyState({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return <div className="empty-state"><div className="empty-state__icon"><AlertTriangle size={20} /></div><h3>{title}</h3><p>{description}</p>{action}</div>
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: () => void; label: string }) {
  return <button className={`toggle ${checked ? 'is-on' : ''}`} type="button" role="switch" aria-checked={checked} onClick={onChange}><span className="toggle__track"><span /></span><span>{label}</span></button>
}

export function Toast({ message, onClose }: { message: string; onClose: () => void }) {
  return <div className="toast" role="status"><Check size={17} /><span>{message}</span><button onClick={onClose} aria-label="关闭提示"><X size={15} /></button></div>
}

export function Field({ label, error, children, hint }: { label: string; error?: string; children: ReactNode; hint?: string }) {
  return <label className="field"><span className="field__label">{label}</span>{children}{error ? <span className="field__error">{error}</span> : hint ? <span className="field__hint">{hint}</span> : null}</label>
}
