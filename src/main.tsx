import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { PortalApp } from './apps/PortalApp'
import './styles.css'
import { loadAndApplySiteSettings } from './site-branding'

void loadAndApplySiteSettings('portal').finally(() => createRoot(document.getElementById('root')!).render(<StrictMode><PortalApp /></StrictMode>))
