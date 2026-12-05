import './lib/preview' // first: applies ?preview= flags before any module reads them
import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { TooltipProvider } from '@/components/ui/tooltip'
import { startPush } from './lib/push'
import { startNoZoom } from './lib/nozoom'
import { startUse } from './lib/use'

// /scan is the Scan.app control panel (opened by ⌘, in Scan, or from the phone): a page of its own, not part of the chat app.
const scan = location.pathname === '/scan'
const Page = scan ? lazy(() => import('./components/ScanPanel.tsx')) : App

if (!scan) {
  startPush()
  startNoZoom()
  startUse() // how the user uses the view, for the Usage thread (lib/use.ts)
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TooltipProvider>
      <Suspense fallback={null}>
        <Page />
      </Suspense>
    </TooltipProvider>
  </StrictMode>,
)
