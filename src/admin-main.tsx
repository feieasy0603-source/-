import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { AdminApp } from './apps/AdminApp'
import { createDemoState } from './data/seed'
import './styles.css'
import { loadAndApplySiteSettings } from './site-branding'

const demoState = import.meta.env.VITE_DEMO_MODE === 'true' ? createDemoState() : undefined
void loadAndApplySiteSettings('admin').finally(() => createRoot(document.getElementById('root')!).render(<StrictMode><AdminApp initialState={demoState} /></StrictMode>))
