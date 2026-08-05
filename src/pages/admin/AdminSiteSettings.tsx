import { Image, Moon, Palette, RotateCcw, Save, Sun } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { SiteSettings } from '../../domain/types'
import { defaultSiteSettings, useSiteSettings } from '../../site-branding'
import { Button, Field } from '../../components/Ui'

export function AdminSiteSettings({ onSave }: { onSave: (settings: SiteSettings) => Promise<void> }) {
  const settings = useSiteSettings()
  const [draft, setDraft] = useState(settings)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => setDraft(settings), [settings])
  const set = <K extends keyof SiteSettings>(key: K, value: SiteSettings[K]) => setDraft(current => ({ ...current, [key]: value }))
  async function save() {
    if (!draft.brandName.trim() || !draft.brandMark.trim() || !draft.adminTitle.trim() || !draft.portalTitle.trim() || !draft.faviconUrl.trim()) { setError('请完整填写品牌与网页信息'); return }
    setSaving(true); setError('')
    try { await onSave({ ...draft, brandName: draft.brandName.trim(), brandMark: draft.brandMark.trim(), adminTitle: draft.adminTitle.trim(), portalTitle: draft.portalTitle.trim(), faviconUrl: draft.faviconUrl.trim() }) } catch (caught) { setError(caught instanceof Error ? caught.message : '保存失败') } finally { setSaving(false) }
  }
  return <div className="site-settings-grid">
    <section className="panel site-settings-panel"><header className="panel__header"><div><h2>品牌与网页信息</h2><p>保存后管理端立即生效，客户门户下次打开或刷新时生效。</p></div><Image size={20} /></header><div className="site-settings-form form-grid"><Field label="品牌名称"><input maxLength={50} value={draft.brandName} onChange={event => set('brandName', event.target.value)} /></Field><Field label="品牌简称" hint="用于侧边栏方形标识，建议 1–2 个字"><input maxLength={4} value={draft.brandMark} onChange={event => set('brandMark', event.target.value)} /></Field><Field label="管理端网页标题"><input maxLength={100} value={draft.adminTitle} onChange={event => set('adminTitle', event.target.value)} /></Field><Field label="客户门户网页标题"><input maxLength={100} value={draft.portalTitle} onChange={event => set('portalTitle', event.target.value)} /></Field><Field label="Favicon / ICO 地址" hint="例如 /favicon.svg、/assets/site.ico 或 HTTPS 图标地址"><input maxLength={1000} value={draft.faviconUrl} onChange={event => set('faviconUrl', event.target.value)} placeholder="/favicon.svg" /></Field></div></section>
    <section className="panel site-settings-panel"><header className="panel__header"><div><h2>显示模式</h2><p>固定为 Codex 风格的浅色与暗黑模式，不开放自定义配色。</p></div><Palette size={20} /></header><div className="theme-options" role="group" aria-label="显示模式">{([['light', 'Light', '明亮、克制的黑白灰界面', <Sun size={19} />], ['dark', '暗黑', '适合弱光环境的深色界面', <Moon size={19} />]] as const).map(([mode, label, description, icon]) => <button type="button" key={mode} className={`theme-option theme-option--${mode}${draft.themeMode === mode ? ' is-selected' : ''}`} aria-pressed={draft.themeMode === mode} onClick={() => set('themeMode', mode)}><span className="theme-option__preview"><i /><i /><i /></span><span className="theme-option__copy"><strong>{icon}{label}</strong><small>{description}</small></span><span className="theme-option__radio" aria-hidden="true" /></button>)}</div>
      {error && <div className="inline-error" role="alert">{error}</div>}<div className="row-actions site-settings-actions"><Button icon={<RotateCcw size={15} />} disabled={saving} onClick={() => { setDraft(defaultSiteSettings); setError('') }}>恢复默认值</Button><Button variant="primary" icon={<Save size={15} />} loading={saving} onClick={save}>保存网站设置</Button></div>
    </section>
  </div>
}
