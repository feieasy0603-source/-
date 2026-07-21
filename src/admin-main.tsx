import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { AdminApp } from './apps/AdminApp'
import './styles.css'

createRoot(document.getElementById('root')!).render(<StrictMode><AdminApp /></StrictMode>)
