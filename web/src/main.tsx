import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './workspace.css'
import App from './App.tsx'
import { PwaStatus } from './PwaStatus.tsx'
import { registerPwa } from './pwa.ts'

registerPwa()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <PwaStatus />
  </StrictMode>,
)
