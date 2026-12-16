import React, { useLayoutEffect } from 'react'
import { PluginProps } from '../../core/types'
import { usePlaybackSelector } from '../../core/context'
import { useCaptureCoordinator } from '../../render/CaptureProvider'

/**
 * Composable Vocal/Choral Lyrics Plugin (Audio + Score + Lyrics three-way sync).
 * Enabled declaratively in work.json for vocal movements (e.g. Mahler 2 Mvt. 4/5, Beethoven 9 Mvt. 4).
 */
export const VocalLyricsPlugin: React.FC<PluginProps> = React.memo(({ bundle }) => {
  const captureCoordinator = useCaptureCoordinator()
  const activeIdx = usePlaybackSelector((f) => {
    if (bundle.lyrics.length === 0) return -1
    return bundle.lyrics.findIndex((l) => f.m >= l.mStart && f.m <= l.mEnd)
  })

  useLayoutEffect(() => {
    captureCoordinator?.notifyLayoutInvalidated()
  }, [captureCoordinator, activeIdx])

  const activeLine = activeIdx >= 0 ? bundle.lyrics[activeIdx] : null

  if (!activeLine) return null

  return (
    <div className="border-t border-[var(--fm-hairline)] bg-[var(--fm-paper-elevated)] px-6 py-2.5 text-center">
      <div className="mb-0.5 text-[10px] tracking-widest text-[var(--fm-accent)] uppercase">
        {activeLine.voice}
      </div>
      <div className="font-serif-editorial text-[16px] text-[var(--fm-ink)]">
        {activeLine.original}
      </div>
      <div className="mt-0.5 text-[12px] text-[var(--fm-ink-secondary)]">
        {activeLine.translation}
      </div>
    </div>
  )
})
