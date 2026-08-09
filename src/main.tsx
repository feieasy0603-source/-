import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { LandingApp } from './apps/LandingApp'
import './styles.css'
import { loadAndApplySiteSettings } from './site-branding'

void loadAndApplySiteSettings('portal').finally(() => createRoot(document.getElementById('root')!).render(<StrictMode><LandingApp /></StrictMode>))
