import { useLayoutEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import type { CoverCardSpec } from '../export/contracts'
import { TitleCard } from './EditorialOverlays'

export function CoverApp() {
  const [card, setCard] = useState<CoverCardSpec>()
  useLayoutEffect(() => {
    window.__fermataCover = {
      async renderCover(next) {
        flushSync(() => setCard(next))
        const text = document.body.textContent || 'fermata'
        await Promise.all([
          document.fonts.load('400 48px Newsreader', text),
          document.fonts.load('500 56px Newsreader', text),
        ])
        await document.fonts.ready
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        return { ready: true }
      },
    }
    return () => { delete window.__fermataCover }
  }, [])

  return (
    <div className="fm-capture-surface relative h-[1080px] w-[1920px] overflow-hidden">
      {card && <TitleCard variant="cover" card={card} />}
    </div>
  )
}
