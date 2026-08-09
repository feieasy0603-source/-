import { useEffect, useId, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { AlertTriangle, Check, LoaderCircle, X } from 'lucide-react'

export function Button({ variant = 'secondary', loading, icon, children, className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger'; loading?: boolean; icon?: ReactNode }) {
  return (
    <button className={`button button--${variant} ${className}`} {...props} disabled={Boolean(loading || props.disabled)}>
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
  connected: '已连接', disabled: '已停用', eligible: '可导入', imported: '已导入', legacy: '可重连', conflict: '来源冲突',
  reconcile_required: '待自动对账', reconciling: '对账中', manual_review: '需人工检查', dispatching: '远端执行中', remote_applied: '待本地收敛', succeeded: '已收敛', failed: '可重试',
}

export function Badge({ value, children }: { value: string; children?: ReactNode }) {
  const tone = ['active', 'assigned', 'connected', 'eligible', 'succeeded'].includes(value) ? 'success' : ['pending', 'review', 'expiring', 'renewal', 'requested', 'approved', 'reserved', 'legacy', 'syncing', 'reconcile_required', 'reconciling', 'dispatching', 'remote_applied'].includes(value) ? 'warning' : ['error', 'expired', 'cancelled', 'rejected', 'revoked', 'disabled', 'conflict', 'manual_review'].includes(value) ? 'danger' : 'neutral'
  return <span className={`badge badge--${tone}`}>{children ?? badgeLabels[value] ?? value}</span>
}

export function Modal({ title, description, children, onClose, closeDisabled = false, footer, size = 'medium' }: { title: string; description?: string; children: ReactNode; onClose: () => void; closeDisabled?: boolean; footer?: ReactNode; size?: 'small' | 'medium' | 'large' }) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const titleId = useId()
  const descriptionId = useId()
  useEffect(() => {
    const dialog = dialogRef.current
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (dialog && !dialog.open) dialog.showModal()
    return () => {
      if (dialog?.open) dialog.close()
      returnFocusRef.current?.focus()
    }
  }, [])
  return (
    <dialog ref={dialogRef} className="modal-backdrop" aria-labelledby={titleId} aria-describedby={description ? descriptionId : undefined} onCancel={event => { event.preventDefault(); onClose() }} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); onClose() } }} onPointerDown={event => {
      if (event.target !== event.currentTarget) return
      const content = event.currentTarget.firstElementChild as HTMLElement | null
      const bounds = content?.getBoundingClientRect()
      if (!bounds || event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose()
    }}>
      <section className={`modal modal--${size}`}>
        <header className="modal__header">
          <div><h2 id={titleId}>{title}</h2>{description && <p id={descriptionId}>{description}</p>}</div>
          <button className="icon-button" onClick={onClose} aria-label="关闭对话框" title="关闭" disabled={closeDisabled}><X size={18} /></button>
        </header>
        <div className="modal__body">{children}</div>
        {footer && <footer className="modal__footer">{footer}</footer>}
      </section>
    </dialog>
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

export function Pagination({ page, totalPages, total, onPageChange }: { page: number; totalPages: number; total: number; onPageChange: (page: number) => void }) {
  if (totalPages <= 1) return total ? <div className="pagination pagination--single"><span>共 {total} 条</span></div> : null
  return <nav className="pagination" aria-label="分页"><span>共 {total} 条 · 第 {page} / {totalPages} 页</span><div><Button type="button" disabled={page <= 1} onClick={() => onPageChange(page - 1)}>上一页</Button><Button type="button" disabled={page >= totalPages} onClick={() => onPageChange(page + 1)}>下一页</Button></div></nav>
}

export function ResultCount({ total, label = '条结果' }: { total: number; label?: string }) {
  return <span className="result-count" role="status" aria-live="polite">共 <strong>{total}</strong> {label}</span>
}
