import { createRoot } from 'react-dom/client'
import { App } from './App'
import { lazy, Suspense } from 'react'
import './styles.css'
import './context.css'
import './quick-session.css'

const QuickSession = lazy(() => import('./QuickSession').then(m => ({ default: m.QuickSession })))

createRoot(document.getElementById('root')!).render(window.munni.quick?.isWindow ? <Suspense><QuickSession /></Suspense> : <App />)
