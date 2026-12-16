import React from 'react'
import ReactDOM from 'react-dom/client'
import '@fontsource/cormorant-garamond/400.css'
import '@fontsource/cormorant-garamond/500.css'
import '@fontsource/cormorant-garamond/600.css'
import '@fontsource/cormorant-garamond/400-italic.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import { LocaleProvider } from './i18n/context'
import { App } from './App'
import { RenderSessionApp } from './render/RenderSessionApp'
import './index.css'

const renderSessionId = new URLSearchParams(window.location.search).get('renderSession')?.trim()

ReactDOM.createRoot(document.getElementById('root')!).render(
  renderSessionId ? (
    <RenderSessionApp sessionId={renderSessionId} />
  ) : (
    <React.StrictMode>
      <LocaleProvider>
        <App />
      </LocaleProvider>
    </React.StrictMode>
  )
)
