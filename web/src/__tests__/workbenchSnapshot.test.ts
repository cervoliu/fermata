import { describe, expect, it } from 'vitest'
import type { AppUIState, MovementBundle, RecordingSlot, RenderFrame } from '../core/types'
import { buildWorkbenchSnapshot } from '../layout/workbenchSnapshot'

const bundle = { work: { workId: 'brahms-sym4' }, movementId: 'm2' } as MovementBundle

const kleiber: RecordingSlot = {
  id: 'work:kleiber',
  label: 'Kleiber 1981',
  workAudioRef: { workId: 'brahms-sym4', movementId: 'm2', fileName: 'kleiber-1981.flac' },
  hasOverride: true,
  durationSec: 700,
  alignment: [],
  globalDelayMs: 0,
  isDemoClock: false,
}

const demo: RecordingSlot = {
  id: 'demo:x',
  label: 'Demo',
  durationSec: 700,
  alignment: [],
  globalDelayMs: 0,
  isDemoClock: true,
}

const frame = {
  timeSec: 123.4567,
  m: 45,
  beat: 2.5,
  passIndex: 2,
  perfTick: 98760.4,
} as RenderFrame

function concertUi(overrides: Partial<AppUIState> = {}): AppUIState {
  return {
    mode: 'workbench',
    scrollMode: 'scroll',
    scrollFraming: 'directed',
    overviewStaffPx: null,
    scoreEditionByMode: { scroll: 'full', paged: 'full' },
    commentaryLevel: 'beginner',
    commentaryAutoHide: true,
    commentaryAutoHideSec: null,
    activeMotifId: null,
    showMotifOverlay: true,
    sidebarOpen: true,
    sidebarWidth: 360,
    beatmapOpen: false,
    beatmapHeight: 40,
    beatmapColorBy: 'family',
    commentaryFontScale: 1,
    calibratorOpen: false,
    lyricsOpen: false,
    activeRecordingId: kleiber.id,
    recordings: [kleiber],
    globalDelayMs: 0,
    ...overrides,
  }
}

const base = { bundle, frame, locale: 'zh-CN', viewport: { width: 1512, height: 860 }, scoreArea: { width: 1100, height: 760 }, origin: 'http://localhost:5173' }

describe('buildWorkbenchSnapshot', () => {
  it('locates the frame and reproduces a concert-score view exactly', () => {
    const text = buildWorkbenchSnapshot({ ...base, ui: concertUi(), recording: kleiber })
    expect(text).toBe(
      [
        'fermata snapshot',
        'work brahms-sym4 · movement m2 · recording kleiber-1981 (alignment: override)',
        't 123.457 s · m.45 beat 2.50 · pass 2 · perfTick 98760',
        'view workbench 1512x860, score area 1100x760 (not the export stage) · scroll · full · directed · locale zh-CN',
        'preset concert-score',
        'repro  node web/dist-cli/fermata-export.mjs render --work brahms-sym4 --movement m2 --recording kleiber-1981 --preset concert-score --locale zh-CN --scope preview:118.5',
        'open   http://localhost:5173/?work=brahms-sym4&mvt=m2&rec=kleiber-1981&t=123.457',
      ].join('\n')
    )
  })

  it('picks the nearest preset, adds override flags and lists what the CLI cannot reproduce', () => {
    const ui = concertUi({
      mode: 'broadcast',
      scrollMode: 'paged',
      scoreEditionByMode: { scroll: 'full', paged: 'full' },
      sidebarOpen: false,
      showMotifOverlay: false,
      beatmapOpen: true,
      scrollFraming: 'overview',
    })
    const text = buildWorkbenchSnapshot({ ...base, ui, recording: demo })
    expect(text).toContain('recording none (silent demo clock)')
    expect(text).toContain('view broadcast (export stage 1920x1080, score area 1100x760) · paged · full · overview')
    expect(text).toContain('preset clean-paged (differs: beatmapOpen true)')
    expect(text).toContain('--silent --preset clean-paged --edition full --locale zh-CN')
    expect(text).not.toContain('rec=')
  })
})
