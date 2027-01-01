import { createRoot } from 'react-dom/client'
import { App } from './App'
import { lazy, Suspense, useEffect, useState } from 'react'
import './styles.css'
import './requests.css'
import './context.css'
import './discussion.css'
import './quick-session.css'

const QuickSession = lazy(() => import('./QuickSession').then(m => ({ default: m.QuickSession })))

function PredictionToast() {
  const [running, setRunning] = useState(false)
  useEffect(() => window.munni.quick?.onPredicting?.(setRunning), [])
  return running ? <div className="prediction-toast" role="status">예측 동작 중</div> : null
}

createRoot(document.getElementById('root')!).render(<>
  {window.munni.quick?.isWindow ? <Suspense><QuickSession /></Suspense> : <App />}
  <PredictionToast />
</>)
