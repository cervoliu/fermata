import React from 'react'
import ReactDOM from 'react-dom/client'
import '@fontsource/newsreader/400.css'
import '@fontsource/newsreader/500.css'
import '@fontsource/newsreader/600.css'
import '@fontsource/newsreader/400-italic.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import '@fontsource/noto-music/music-400.css'
import { CoverApp } from './render/CoverApp'
import './index.css'

const params = new URLSearchParams(window.location.search)
const renderSessionId = params.get('renderSession')?.trim()
const root = ReactDOM.createRoot(document.getElementById('root')!)

async function mount() {
  if (params.get('cover') === '1') {
    root.render(<CoverApp />)
  } else if (renderSessionId) {
    const { RenderSessionApp } = await import('./render/RenderSessionApp')
    root.render(<RenderSessionApp sessionId={renderSessionId} />)
  } else if (params.get('cliPrep') === '1') {
    const { CliPrepApp } = await import('./render/CliPrepApp')
    root.render(<CliPrepApp />)
  } else {
    const [{ App }, { LocaleProvider }] = await Promise.all([import('./App'), import('./i18n/context')])
    root.render(
      <React.StrictMode>
        <LocaleProvider>
          <App />
        </LocaleProvider>
      </React.StrictMode>
    )
  }
}

void mount()
