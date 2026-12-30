import { act } from 'react'
import { CommentaryPlugin } from '../plugins/multi-level-commentary/CommentaryPlugin'
import { getCommentary } from '../plugins/multi-level-commentary/commentaryData'
import { createRoot } from 'react-dom/client'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { FermataActions, FermataContext } from '../core/context'
import { buildPerformanceTimeline } from '../core/performanceTimeline'
import { PlaybackController } from '../core/playbackController'
import { AppUIState, MovementBundle, RecordingSlot } from '../core/types'
import { LocaleProvider } from '../i18n/context'
import { FermataShell } from '../layout/FermataShell'
import {
  buildCommentarySchedule,
  COMMENTARY_AUTOHIDE_FADE_IN_SEC,
  COMMENTARY_AUTOHIDE_FADE_OUT_SEC,
  estimateCommentaryReadSec,
  sampleCommentaryAtFrame,
} from '../plugins/multi-level-commentary/commentarySchedule'

vi.mock('../plugins/score-verovio/ScoreVerovioPlugin', () => ({
  ScoreVerovioPlugin: () => <div data-testid="mock-score-stage" />,
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeTestBundle(): MovementBundle {
  return {
    work: {
      workId: 'test-sym',
      title: 'Symphony No. 2',
      composer: 'Beethoven',
      locales: ['en', 'zh-CN'],
      movements: [],
    },
    movementId: 'm1',
    title: 'I. Allegro',
    tempoMarking: 'Allegro con brio',
    keySignature: 'D major',
    timeSignature: '4/4',
    meter: { numerator: 4, denominator: 4, totalMeasures: 40 },
    enabledPlugins: ['score-verovio', 'multi-level-commentary', 'form-timeline'],
    musicXml: '<score-partwise/>',
    partLabels: { P1: 'Strings' },
    form: [
      {
        id: 'sec-1',
        label: 'Exposition',
        shortLabel: 'Exposition',
        key: 'D major',
        mStart: 1,
        mEnd: 40,
        tickStart: 0,
        tickEnd: 40 * 1920,
        color: '#2b7a9b',
        subs: [
          {
            id: 'sub-1',
            label: 'First theme',
            mStart: 1,
            mEnd: 40,
            tickStart: 0,
            tickEnd: 40 * 1920,
          },
        ],
      },
    ],
    plugins: {
      motifs: { motifs: [
        {
          id: 'm1',
          code: 'M1',
          name: 'Opening Motif',
          color: '#2b7a9b',
          description: 'Rising figure in strings.',
          occurrences: [],
        },
      ] },
      'multi-level-commentary': [
        {
          id: 'c1',
          mStart: 1,
          mEnd: 20,
          tickStart: 0,
          tickEnd: 20 * 1920,
          sectionId: 'Exposition',
          focus: { families: ['strings_high'] },
          motifIds: ['m1'],
          beginner: {
            title: 'Opening Theme',
            body: 'The violins introduce the energetic opening theme over crisp accompaniment.',
          },
          advanced: {
            title: 'Exposition — Primary Theme',
            body: 'Tonic statement in D major with syncopated string articulation.',
          },
        },
        {
          id: 'c2',
          mStart: 21,
          mEnd: 40,
          tickStart: 20 * 1920,
          tickEnd: 40 * 1920,
          sectionId: 'Exposition',
          focus: { families: ['woodwinds'] },
          motifIds: [],
          beginner: {
            title: 'Woodwind Answer',
            body: 'Flutes and oboes reply gently above sustained string chords.',
          },
          advanced: {
            title: 'Transition to Dominant',
            body: 'Woodwind choir modulates smoothly toward A major.',
          },
        },
      ],
    },
    defaultAlignment: {
      recordingId: 'demo',
      label: 'Demo Clock',
      durationSec: 80,
      points: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 40 * 1920, m: 40, beat: 4, timeSec: 80 },
      ],
    },
  }
}

function makeTestUi(overrides: Partial<AppUIState> = {}): AppUIState {
  const slot: RecordingSlot = {
    id: 'demo',
    label: 'Demo Clock',
    durationSec: 80,
    alignment: [
      { tick: 0, m: 1, beat: 1, timeSec: 0 },
      { tick: 40 * 1920, m: 40, beat: 4, timeSec: 80 },
    ],
    globalDelayMs: 0,
    isDemoClock: true,
    syncState: 'bundled',
  }
  return {
    mode: 'workbench',
    scrollMode: 'scroll',
    scrollFraming: 'directed',
    overviewStaffPx: null,
    scoreEditionByMode: { scroll: 'full', paged: 'full' },
    commentaryLevel: 'beginner',
    commentaryAutoHide: true,
    commentaryAutoHideSec: 10,
    activeMotifId: null,
    showMotifOverlay: true,
    sidebarOpen: true,
    sidebarWidth: 360,
    commentaryFontScale: 1.0,
    calibratorOpen: false,
    lyricsOpen: false,
    activeRecordingId: 'demo',
    recordings: [slot],
    globalDelayMs: 0,
    ...overrides,
  }
}

function makeNoopActions(ui: AppUIState): FermataActions {
  return {
    setMode: vi.fn(),
    setScrollMode: vi.fn(),
    toggleScrollMode: vi.fn(),
    setScrollFraming: vi.fn(),
    setOverviewStaffPx: vi.fn(),
    setScoreEdition: vi.fn(),
    toggleScoreEdition: vi.fn(),
    toggleCommentaryLevel: vi.fn(),
    setCommentaryLevel: vi.fn(),
    toggleCommentaryAutoHide: vi.fn(),
    setCommentaryAutoHideSec: vi.fn(),
    setActiveMotifId: vi.fn(),
    toggleMotifOverlay: vi.fn(),
    toggleSidebar: vi.fn(),
    setSidebarWidth: vi.fn(),
    setCommentaryFontScale: vi.fn(),
    toggleCalibrator: vi.fn(),
    toggleLyrics: vi.fn(),
    reportScoreShellBridge: vi.fn(),
    seekPerfTick: vi.fn(),
    seekScoreTick: vi.fn(),
    seekMeasure: vi.fn(),
    seekTime: vi.fn(),
    togglePlay: vi.fn(),
    selectRecording: vi.fn(),
    tapSyncCurrentMeasure: vi.fn(),
    nudgeMeasurePin: vi.fn(),
    setGlobalDelayMs: vi.fn(),
    importPinsJson: vi.fn(async () => {}),
    exportPinsJson: vi.fn(),
    resetAlignmentToAuto: vi.fn(async () => {}),
    selectWorkMovement: vi.fn(),
    getActiveAlignment: () => ui.recordings[0].alignment,
    getActiveRecording: () => ui.recordings[0],
  }
}

describe('commentarySchedule deterministic math', () => {
  it('estimates sensible clamped reading durations for Chinese and English commentary', () => {
    const bundle = makeTestBundle()
    const enShort = estimateCommentaryReadSec(getCommentary(bundle)[0], 'beginner')
    expect(enShort).toBeGreaterThanOrEqual(8)
    expect(enShort).toBeLessThanOrEqual(22)

    const zhEntry = {
      ...getCommentary(bundle)[0],
      beginner: {
        title: '呈示部第一主题',
        body: '小提琴以明快的节奏奏出第一主题，随后木管声部轻柔应答，全乐队逐步推向高潮并转入属调。',
      },
    }
    const zhDuration = estimateCommentaryReadSec(zhEntry, 'beginner')
    expect(zhDuration).toBeGreaterThan(10)
    expect(zhDuration).toBeLessThan(18)

    const hugeEntry = {
      ...getCommentary(bundle)[0],
      beginner: {
        title: 'Long',
        body: 'word '.repeat(200),
      },
    }
    expect(estimateCommentaryReadSec(hugeEntry, 'beginner')).toBe(22)
  })

  it('computes anti-flicker hysteresis, repeat occurrences, and deterministic fade envelopes', () => {
    const bundle = makeTestBundle()
    const timeline = buildPerformanceTimeline(bundle.meter)
    const schedule = buildCommentarySchedule({
      entries: getCommentary(bundle),
      timeline,
      meter: bundle.meter,
      alignment: bundle.defaultAlignment.points,
      globalDelayMs: 0,
      level: 'beginner',
      fixedHoldSec: 10,
    })

    expect(schedule).toHaveLength(2)
    expect(schedule[0].startSec).toBeCloseTo(0, 3)
    expect(schedule[0].endSec).toBeCloseTo(40, 3)
    expect(schedule[0].shouldHide).toBe(true)
    expect(schedule[0].prevWasHidden).toBe(false)
    expect(schedule[1].startSec).toBeCloseTo(40, 3)
    expect(schedule[1].prevWasHidden).toBe(true)

    // Frame 0: immediately visible (no opening blank flash)
    const s0 = sampleCommentaryAtFrame(schedule, 0, 0, true)!
    expect(s0.phase).toBe('visible')
    expect(s0.visibility).toBe(1)

    // Mid-fade-out of entry 0
    const fadeOutMidSec = 10 + COMMENTARY_AUTOHIDE_FADE_OUT_SEC / 2
    const sFadeOut = sampleCommentaryAtFrame(schedule, 5000, fadeOutMidSec, true)!
    expect(sFadeOut.phase).toBe('fading-out')
    expect(sFadeOut.visibility).toBeCloseTo(0.5, 2)

    // Fully hidden after hold + fadeOut
    const sHidden = sampleCommentaryAtFrame(schedule, 15000, 15, true)!
    expect(sHidden.phase).toBe('hidden')
    expect(sHidden.visibility).toBe(0)

    // Entry 1 fades in smoothly because entry 0 had hidden
    const fadeInMidSec = 40 + COMMENTARY_AUTOHIDE_FADE_IN_SEC / 2
    const sFadeIn = sampleCommentaryAtFrame(schedule, 20 * 1920 + 100, fadeInMidSec, true)!
    expect(sFadeIn.occurrenceIndex).toBe(1)
    expect(sFadeIn.phase).toBe('fading-in')
    expect(sFadeIn.visibility).toBeCloseTo(0.5, 2)

    // Short entry (< hold + fadeOut + minGap) suppresses hiding to avoid flicker
    const shortSchedule = buildCommentarySchedule({
      entries: getCommentary(bundle),
      timeline,
      meter: bundle.meter,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 40 * 1920, m: 40, beat: 4, timeSec: 24 },
      ],
      globalDelayMs: 0,
      level: 'beginner',
      fixedHoldSec: 10,
    })
    expect(shortSchedule[0].shouldHide).toBe(false)
    expect(shortSchedule[1].prevWasHidden).toBe(false)
  })
})

describe('Commentary timed auto-hide UI integration', () => {
  beforeAll(() => {
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    return () => {
      context.mockRestore()
      load.mockRestore()
    }
  })

  it('renders one paragraph per non-empty advanced note and keeps single-line cards intact', () => {
    const bundle = makeTestBundle()
    const [first, second] = getCommentary(bundle)
    first.advanced.body = '  • Tonic statement  \n  \n • Syncopated strings\n'
    const ui = makeTestUi({ commentaryLevel: 'advanced' })
    const controller = new PlaybackController(bundle.meter, ui.recordings[0])
    const actions = makeNoopActions(ui)
    const host = document.createElement('div')
    const root = createRoot(host)
    const paragraphs = () => Array.from(host.querySelectorAll('p'), (p) => p.textContent)

    try {
      act(() => {
        root.render(
          <LocaleProvider>
            <FermataContext.Provider value={{ bundle, catalog: [], controller, ui, scoreBridge: null, actions }}>
              <CommentaryPlugin bundle={bundle} ui={ui} />
            </FermataContext.Provider>
          </LocaleProvider>
        )
      })
      expect(paragraphs()).toEqual(['• Tonic statement', '• Syncopated strings'])
      act(() => controller.renderAtDeterministic(41))
      expect(paragraphs()).toEqual([second.advanced.body])
    } finally {
      act(() => root.unmount())
      controller.dispose()
    }
  })

  it('mounts right overlay in Scroll mode, vanishes cleanly with zero stage chrome, and toggles cleanly via the bottom Studio Bar', () => {
    const bundle = makeTestBundle()
    const ui = makeTestUi({ mode: 'workbench', commentaryAutoHide: true, commentaryAutoHideSec: 10 })
    const controller = new PlaybackController(bundle.meter, ui.recordings[0])
    const actions = makeNoopActions(ui)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    const prevRo = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    const catalog = [
      {
        workId: 'test-sym',
        title: 'Symphony No. 2',
        composer: 'Beethoven',
        baseUrl: '/works/test-sym',
        source: 'external' as const,
        movements: [
          { id: 'm1', index: 1, title: 'I. Allegro' },
          { id: 'm2', index: 2, title: 'II. Larghetto' },
        ],
      },
    ]

    const renderWith = (nextUi: AppUIState) => {
      root.render(
        <LocaleProvider>
          <FermataContext.Provider
            value={{ bundle, catalog, controller, ui: nextUi, scoreBridge: null, actions }}
          >
            <FermataShell />
          </FermataContext.Provider>
        </LocaleProvider>
      )
    }

    try {
      act(() => renderWith(ui))

      const stage = host.querySelector('[data-fermata-stage]')!
      const footer = host.querySelector('footer')!
      // Overlay sits inside score stage (full-width main, zero flex reflow)
      const overlay = stage.querySelector('[data-commentary-overlay]')
      expect(overlay).not.toBeNull()
      const sheet = stage.querySelector('[data-commentary-sheet]') as HTMLDivElement
      expect(sheet).not.toBeNull()
      expect(Number(sheet.style.opacity)).toBe(1)

      // Bottom console hosts Work/Movement selector + Guide toggle
      const workSelect = footer.querySelector('select[aria-label="Work / Movement"]') as HTMLSelectElement
      expect(workSelect).not.toBeNull()
      expect(workSelect.value).toBe('test-sym::m1')

      const guideBtn = footer.querySelector('[data-studio-guide-toggle]') as HTMLButtonElement
      expect(guideBtn).not.toBeNull()
      expect(guideBtn.getAttribute('aria-pressed')).toBe('true')

      // Step deterministically past 10s + fadeOut -> sheet hides completely with zero residual pill on stage
      act(() => {
        controller.renderAtDeterministic(14)
      })
      expect(Number(sheet.style.opacity)).toBe(0)
      expect(sheet.style.pointerEvents).toBe('none')
      expect(stage.querySelector('[data-commentary-recall]')).toBeNull()
      expect(guideBtn.getAttribute('aria-pressed')).toBe('false')

      const aside = stage.querySelector('aside')!
      expect(aside.querySelectorAll('button, select, input').length).toBe(0)

      // Clicking bottom console Guide button re-shows the current commentary card
      act(() => {
        guideBtn.click()
      })
      expect(Number(sheet.style.opacity)).toBe(1)
      expect(guideBtn.getAttribute('aria-pressed')).toBe('true')

      // Clicking it again hides the current card immediately
      act(() => {
        guideBtn.click()
      })
      expect(Number(sheet.style.opacity)).toBe(0)
      expect(guideBtn.getAttribute('aria-pressed')).toBe('false')

      // Advancing to next passage clears the manual override and restores timed auto-hide
      act(() => {
        controller.renderAtDeterministic(41)
      })
      expect(Number(sheet.style.opacity)).toBe(1)
      expect(guideBtn.getAttribute('aria-pressed')).toBe('true')

      act(() => {
        controller.renderAtDeterministic(55)
      })
      expect(Number(sheet.style.opacity)).toBe(0)
      expect(guideBtn.getAttribute('aria-pressed')).toBe('false')

      // In Broadcast mode, Studio Bar is absent and zero buttons/controls exist inside [data-fermata-stage]
      act(() => renderWith({ ...ui, mode: 'broadcast' }))
      expect(host.querySelector('footer')).toBeNull()
      expect(
        stage.querySelectorAll(
          'button, select, input, textarea, [role="button"], [role="radio"], [role="separator"], [role="dialog"], [title]'
        ).length
      ).toBe(0)

      // Disabling commentaryAutoHide switches back to docked flex sidebar and stays fully visible
      act(() => renderWith({ ...ui, commentaryAutoHide: false }))
      expect(host.querySelector('[data-commentary-overlay]')).toBeNull()
      const dockedSheet = host.querySelector('[data-commentary-sheet]') as HTMLDivElement
      expect(Number(dockedSheet.style.opacity)).toBe(1)
    } finally {
      act(() => root.unmount())
      host.remove()
      controller.dispose()
      globalThis.ResizeObserver = prevRo
    }
  })

  it('exposes Auto-hide toggle and duration controls in SettingsPanel without Work selector', () => {
    const bundle = makeTestBundle()
    const ui = makeTestUi({ mode: 'workbench', commentaryAutoHide: true, commentaryAutoHideSec: null })
    const controller = new PlaybackController(bundle.meter, ui.recordings[0])
    const actions = makeNoopActions(ui)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    const prevRo = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    try {
      act(() => {
        root.render(
          <LocaleProvider>
            <FermataContext.Provider
              value={{ bundle, catalog: [], controller, ui, scoreBridge: null, actions }}
            >
              <FermataShell />
            </FermataContext.Provider>
          </LocaleProvider>
        )
      })

      const settingsBtn = host.querySelector('button[aria-controls="fermata-settings-panel"]') as HTMLButtonElement
      act(() => settingsBtn.click())

      const dialog = host.querySelector('#fermata-settings-panel')!
      // Work/Movement selector moved out of SettingsPanel into the bottom Studio Bar
      expect(dialog.querySelector('select[aria-label="Work / Movement"]')).toBeNull()

      const autoHideLabel = Array.from(dialog.querySelectorAll('label')).find((l) =>
        l.textContent?.includes('Auto-hide')
      )
      expect(autoHideLabel).toBeDefined()
      const checkbox = autoHideLabel!.querySelector('input[type="checkbox"]') as HTMLInputElement
      expect(checkbox.checked).toBe(true)

      act(() => checkbox.click())
      expect(actions.toggleCommentaryAutoHide).toHaveBeenCalledTimes(1)

      const timeSlider = dialog.querySelector('input[aria-label="Display time"]') as HTMLInputElement
      expect(timeSlider).not.toBeNull()
    } finally {
      act(() => root.unmount())
      host.remove()
      controller.dispose()
      globalThis.ResizeObserver = prevRo
    }
  })
})
