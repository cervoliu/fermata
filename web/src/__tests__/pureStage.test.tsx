// @vitest-environment jsdom
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { LOCALE_LIST, normalizeLocale } from '../i18n/registry'
import { LocaleProvider } from '../i18n/context'
import {
  createStaffGutterController,
  resolveKeySignatureStaffPositions,
  type StaffGeom,
  type StaffSignatureEvent,
} from '../plugins/score-verovio/staffGutter'
import { FermataContext, type FermataActions } from '../core/context'
import { PlaybackController } from '../core/playbackController'
import type { AppUIState, MovementBundle, RecordingSlot } from '../core/types'
import { FermataShell } from '../layout/FermataShell'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeTestBundle(): MovementBundle {
  const meter = { numerator: 3, denominator: 8, totalMeasures: 4, irregularBars: [{ m: 0, ticks: 240 }] }
  return {
    work: {
      workId: 'test-work',
      title: 'Test Symphony',
      composer: 'Test Composer',
      locales: ['en', 'zh-CN'],
      movements: [],
    },
    movementId: 'm1',
    title: 'I. Andante',
    tempoMarking: 'Sehr gemächlich',
    keySignature: 'A♭ major',
    timeSignature: '3/8',
    meter,
    scoreMeasureOffset: 0,
    enabledPlugins: ['orchestra-beatmap', 'multi-level-commentary', 'form-timeline'],
    musicXml: '<score-partwise version="3.1"><part-list/><part id="P1"/></score-partwise>',
    partLabels: { P1: 'Violin I' },
    form: [
      {
        id: 'A1',
        label: 'A1 Opening',
        shortLabel: 'A1',
        key: 'A♭ major',
        tempo: 'Andante',
        mStart: 0,
        mEnd: 4,
        tickStart: 0,
        tickEnd: 3120,
        color: '#2b7a9b',
        subs: [
          {
            id: 'A1-a',
            label: 'Theme',
            mStart: 0,
            mEnd: 4,
            tickStart: 0,
            tickEnd: 3120,
          },
        ],
      },
    ],
    motifs: [
      {
        id: 'M1',
        code: 'M1',
        name: 'Primary Theme',
        color: '#2b7a9b',
        description: 'Opening motif',
        occurrences: [
          {
            id: 'M1-1',
            start: { m: 0, beat: 1 },
            end: { m: 2, beat: 3 },
            target: { families: ['strings_high'], instruments: ['violin_1'] },
            tickStart: 0,
            tickEnd: 1680,
          },
        ],
      },
    ],
    commentary: [
      {
        id: 'c1',
        mStart: 0,
        mEnd: 4,
        tickStart: 0,
        tickEnd: 3120,
        sectionId: 'A1',
        focus: { families: ['strings_high'], instruments: ['violin_1'] },
        motifIds: ['M1'],
        beginner: { title: 'Opening', body: 'Gentle opening theme.' },
        advanced: { title: 'Exposition', body: 'Anacrusis on scale degree 5.' },
      },
    ],
    beatmapFamilies: [{ id: 'strings_high', label: 'Strings (High)', color: '#2b7a9b' }],
    beatmapEvents: [
      {
        mStart: 0,
        mEnd: 4,
        tickStart: 0,
        tickEnd: 3120,
        familyId: 'strings_high',
        intensity: 0.7,
        articulation: 'legato',
        motifId: 'M1',
      },
    ],
    lyrics: [],
    defaultAlignment: {
      recordingId: 'demo',
      label: 'Demo Clock',
      durationSec: 12,
      points: [
        { tick: 0, m: 0, beat: 1, timeSec: 0 },
        { tick: 3120, m: 4, beat: 3, timeSec: 12 },
      ],
    },
  }
}

function makeTestUi(mode: 'workbench' | 'broadcast'): AppUIState {
  const slot: RecordingSlot = {
    id: 'demo',
    label: 'Demo Clock',
    durationSec: 12,
    alignment: [
      { tick: 0, m: 0, beat: 1, timeSec: 0 },
      { tick: 3120, m: 4, beat: 3, timeSec: 12 },
    ],
    globalDelayMs: 0,
    isDemoClock: true,
    syncState: 'bundled',
  }
  return {
    mode,
    scrollMode: 'scroll',
    scrollFraming: 'overview',
    overviewStaffPx: null,
    scoreEditionByMode: { scroll: 'study', paged: 'full' },
    commentaryLevel: 'beginner',
    commentaryAutoHide: true,
    commentaryAutoHideSec: null,
    activeMotifId: null,
    showMotifOverlay: true,
    sidebarOpen: true,
    sidebarWidth: 360,
    beatmapOpen: true,
    beatmapHeight: 68,
    beatmapColorBy: 'family',
    commentaryFontScale: 1.0,
    calibratorOpen: false,
    lyricsOpen: false,
    activeRecordingId: 'demo',
    recordings: [slot],
    globalDelayMs: 0,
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
    toggleBeatmap: vi.fn(),
    setBeatmapHeight: vi.fn(),
    setBeatmapColorBy: vi.fn(),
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
    addLocalRecording: vi.fn(async () => {}),
    importMusicXml: vi.fn(async () => {}),
    tapSyncCurrentMeasure: vi.fn(),
    nudgeMeasurePin: vi.fn(),
    setGlobalDelayMs: vi.fn(),
    importPinsJson: vi.fn(async () => {}),
    exportPinsJson: vi.fn(),
    retryAlignment: vi.fn(),
    cancelAlignment: vi.fn(async () => {}),
    resetAlignmentToAuto: vi.fn(async () => {}),
    selectWorkMovement: vi.fn(),
    getActiveAlignment: () => ui.recordings[0].alignment,
    getActiveRecording: () => ui.recordings[0],
  }
}

describe('Extensible i18n locale registry', () => {
  it('resolves exact codes, aliases, and safe base fallbacks without coercing Traditional Chinese', () => {
    expect(normalizeLocale('en')).toBe('en')
    expect(normalizeLocale('en-US')).toBe('en')
    expect(normalizeLocale('en-NZ')).toBe('en')
    expect(normalizeLocale('zh')).toBe('zh-CN')
    expect(normalizeLocale('zh-CN')).toBe('zh-CN')
    expect(normalizeLocale('zh_Hans_CN')).toBe('zh-CN')
    expect(normalizeLocale('zh-TW')).toBeNull()
    expect(normalizeLocale('zh-Hant')).toBeNull()
    expect(normalizeLocale('ja')).toBeNull()
    expect(LOCALE_LIST.map((l) => [l.code, l.nativeName])).toEqual([
      ['en', 'English'],
      ['zh-CN', '简体中文'],
    ])
  })
})

describe('Scroll-mode authentic engraved key signatures in staff gutter', () => {
  it('computes exact clef-aware diatonic staff positions for treble, bass, alto, and tenor clefs', () => {
    expect(resolveKeySignatureStaffPositions('#E050-a', 540, 720, 'flat', 4)).toEqual([2, 0.5, 2.5, 1])
    expect(resolveKeySignatureStaffPositions('#E062-a', 180, 720, 'flat', 4)).toEqual([3, 1.5, 3.5, 2])
    expect(resolveKeySignatureStaffPositions('#E050-a', 540, 720, 'sharp', 5)).toEqual([0, 1.5, -0.5, 1, 2.5])
    expect(resolveKeySignatureStaffPositions('#E05C-a', 360, 720, 'flat', 3)).toEqual([2.5, 1, 3])
    expect(resolveKeySignatureStaffPositions('#E05C-a', 180, 720, 'sharp', 3)).toEqual([3, 1, 2.5])
  })

  it('renders individual engraved accidental <use> glyphs instead of compressed numeric shorthand', () => {
    const stage = document.createElement('div')
    const defsSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    defsSvg.innerHTML = `<defs>
      <g id="E050-test"><path d="M0 0"/></g>
      <g id="E260-test"><path d="M0 0"/></g>
      <g id="E262-test"><path d="M0 0"/></g>
    </defs>`
    const srcDefs = defsSvg.querySelector('defs')

    const staffGeoms: StaffGeom[] = [
      { staffIdx: 0, label: 'Woodwinds', topY: 1000, bottomY: 1720, centerY: 1360, height: 720, lineCount: 5 },
    ]
    const timelines: StaffSignatureEvent[][] = [
      [
        {
          tick: 0,
          mNum: 0,
          clefHref: '#E050-test',
          clefYRel: 540,
          clefScale: 0.72,
          keyCount: 4,
          keyAccidType: 'flat',
          keyAccidHref: '#E260-test',
        },
        {
          tick: 480,
          mNum: 1,
          clefHref: '#E050-test',
          clefYRel: 540,
          clefScale: 0.72,
          keyCount: 0,
          keyAccidType: null,
          keyAccidHref: null,
        },
        {
          tick: 960,
          mNum: 2,
          clefHref: '#E050-test',
          clefYRel: 540,
          clefScale: 0.72,
          keyCount: 5,
          keyAccidType: 'sharp',
          keyAccidHref: '#E262-test',
        },
      ],
    ]

    const gutter = createStaffGutterController(stage, srcDefs, 'test', staffGeoms, timelines)
    gutter.updateLayout(192 + gutter.extraSignatureWidth, 480, 0.055, 0)
    gutter.updateForTick(0)

    const sigGroup = gutter.rows[0].sigGroup
    expect(sigGroup.querySelectorAll('.fm-gutter-key-accid').length).toBe(4)
    expect(sigGroup.querySelectorAll('text').length).toBe(0)

    // Explicit cancellation to C major removes all accidentals while preserving clef + staff lines
    gutter.updateForTick(480)
    expect(sigGroup.querySelectorAll('.fm-gutter-key-accid').length).toBe(0)
    expect(sigGroup.querySelectorAll('line').length).toBe(5)

    gutter.updateForTick(960)
    expect(sigGroup.querySelectorAll('.fm-gutter-key-accid').length).toBe(5)
    expect(sigGroup.querySelectorAll('text').length).toBe(0)
  })
})

describe('Pure Stage & 16:9 Broadcast export purity', () => {
  // jsdom has no media loader or canvas drawing context.
  beforeAll(() => {
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    return () => {
      context.mockRestore()
      load.mockRestore()
    }
  })

  it('renders zero buttons, selects, inputs, or resize separators inside [data-fermata-stage] in Broadcast mode', () => {
    const bundle = makeTestBundle()
    const ui = makeTestUi('broadcast')
    const controller = new PlaybackController(bundle.meter, ui.recordings[0])
    const actions = makeNoopActions(ui)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    // Stub ResizeObserver & canvas context in jsdom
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

      const stage = host.querySelector('[data-fermata-stage]')
      expect(stage).not.toBeNull()
      expect(
        stage!.querySelectorAll(
          'button, select, input, textarea, [role="button"], [role="radio"], [role="separator"], [role="dialog"], [title]'
        ).length
      ).toBe(0)

      // Exit Broadcast button exists strictly OUTSIDE [data-fermata-stage]
      const allButtons = Array.from(host.querySelectorAll('button'))
      expect(allButtons.length).toBe(1)
      expect(stage!.contains(allButtons[0])).toBe(false)
    } finally {
      act(() => root.unmount())
      host.remove()
      controller.dispose()
      globalThis.ResizeObserver = prevRo
    }
  })

  it('keeps Workbench masthead & commentary free of toggles, preserves Settings focus, isolates T/[ /] shortcuts, and supports radio arrow keys', () => {
    const bundle = makeTestBundle()
    const ui = { ...makeTestUi('workbench'), calibratorOpen: true }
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

    const renderShell = (nextUi: AppUIState) => {
      root.render(
        <LocaleProvider>
          <FermataContext.Provider
            value={{ bundle, catalog: [], controller, ui: nextUi, scoreBridge: null, actions }}
          >
            <FermataShell />
          </FermataContext.Provider>
        </LocaleProvider>
      )
    }

    try {
      act(() => renderShell(ui))

      const stage = host.querySelector('[data-fermata-stage]')!
      const header = stage.querySelector('header')!
      const aside = stage.querySelector('aside')!
      expect(header.querySelectorAll('button:not([data-motif-legend-item]), select, input').length).toBe(0)
      expect(aside.querySelectorAll('button, select, input').length).toBe(0)
      expect(stage.querySelectorAll('[role="separator"]').length).toBe(0)

      // Open Settings popover from the Studio Bar
      const settingsBtn = host.querySelector('button[aria-controls="fermata-settings-panel"]') as HTMLButtonElement
      expect(settingsBtn).not.toBeNull()
      act(() => {
        settingsBtn.click()
      })

      const dialog = host.querySelector('#fermata-settings-panel')!
      expect(dialog).not.toBeNull()
      expect(stage.contains(dialog)).toBe(false)

      // Language selector is an extensible <select>, not a binary toggle
      const langOptions = Array.from(dialog.querySelectorAll('select option')).map((o) => o.textContent)
      expect(langOptions).toContain('English')
      expect(langOptions).toContain('简体中文')

      // H3: Pressing T, [, or ] while Settings is open must NOT mutate calibration or seek
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'T', bubbles: true }))
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true }))
        window.dispatchEvent(new KeyboardEvent('keydown', { key: ']', bubbles: true }))
      })
      expect(actions.tapSyncCurrentMeasure).not.toHaveBeenCalled()
      expect(actions.seekPerfTick).not.toHaveBeenCalled()

      // H2: Parent rerender while interacting with a Settings slider must NOT steal focus to Close
      const slider = dialog.querySelector('input[type="range"]') as HTMLInputElement
      expect(slider).not.toBeNull()
      act(() => {
        slider.focus()
      })
      expect(document.activeElement).toBe(slider)
      act(() => renderShell({ ...ui, sidebarWidth: 380 }))
      expect(document.activeElement).toBe(slider)

      // M7: Segmented radio group supports ArrowRight keyboard selection & roving tabIndex
      const scrollRadio = dialog.querySelector('button[role="radio"][aria-checked="true"]') as HTMLButtonElement
      expect(scrollRadio).not.toBeNull()
      act(() => {
        scrollRadio.focus()
        scrollRadio.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      })
      expect(actions.setScrollMode).toHaveBeenCalledWith('paged')

      // Scroll Framing selector is exposed in SettingsPanel while in scroll mode and triggers setScrollFraming
      const framingGroup = dialog.querySelector('[role="radiogroup"][aria-label="Framing"]')
      expect(framingGroup).not.toBeNull()
      const directedBtn = Array.from(framingGroup!.querySelectorAll('button[role="radio"]')).find(
        (b) => b.textContent === 'Directed'
      ) as HTMLButtonElement | undefined
      expect(directedBtn).toBeDefined()
      act(() => {
        directedBtn!.click()
      })
      expect(actions.setScrollFraming).toHaveBeenCalledWith('directed')

      // Switching to paged mode hides the scroll-only Framing control
      act(() => renderShell({ ...ui, scrollMode: 'paged' }))
      expect(dialog.querySelector('[role="radiogroup"][aria-label="Framing"]')).toBeNull()
    } finally {
      act(() => root.unmount())
      host.remove()
      controller.dispose()
      globalThis.ResizeObserver = prevRo
    }
  })

  it('supports ArrowLeft and ArrowRight timeline seeking with Shift large steps while ignoring inputs, popovers, and capture mode', () => {
    const bundle = makeTestBundle()
    const baseUi = makeTestUi('workbench')
    const longSlot: RecordingSlot = {
      ...baseUi.recordings[0],
      durationSec: 60,
      alignment: [
        { tick: 0, m: 0, beat: 1, timeSec: 0 },
        { tick: 3120, m: 4, beat: 3, timeSec: 60 },
      ],
    }
    const ui: AppUIState = { ...baseUi, recordings: [longSlot], calibratorOpen: true }
    const controller = new PlaybackController(bundle.meter, longSlot)
    const actions: FermataActions = {
      ...makeNoopActions(ui),
      seekTime: vi.fn((sec: number) => controller.seekTime(sec)),
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    const prevRo = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    const renderShell = (surface: 'interactive' | 'capture' = 'interactive') => {
      root.render(
        <LocaleProvider>
          <FermataContext.Provider
            value={{ bundle, catalog: [], controller, ui, surface, scoreBridge: null, actions }}
          >
            <FermataShell />
          </FermataContext.Provider>
        </LocaleProvider>
      )
    }

    try {
      act(() => renderShell('interactive'))

      // ArrowRight seeks forward 5s; ArrowLeft seeks backward 5s and clamps at 0
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      })
      expect(actions.seekTime).toHaveBeenLastCalledWith(5)
      expect(controller.getFrame().timeSec).toBe(5)

      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true })
        )
      })
      expect(actions.seekTime).toHaveBeenLastCalledWith(20)
      expect(controller.getFrame().timeSec).toBe(20)

      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true })
        )
      })
      expect(actions.seekTime).toHaveBeenLastCalledWith(5)
      expect(controller.getFrame().timeSec).toBe(5)

      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true })
        )
      })
      expect(actions.seekTime).toHaveBeenLastCalledWith(0)
      expect(controller.getFrame().timeSec).toBe(0)

      // Upper clamp at durationSec
      controller.seekTime(57)
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      })
      expect(actions.seekTime).toHaveBeenLastCalledWith(60)
      expect(controller.getFrame().timeSec).toBe(60)

      // Works when focus is on a regular transport button (e.g. Play)
      const playBtn = host.querySelector('footer button[aria-label]') as HTMLButtonElement
      expect(playBtn).not.toBeNull()
      act(() => {
        playBtn.focus()
        playBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
      })
      expect(actions.seekTime).toHaveBeenLastCalledWith(55)

      // Ignored on form controls (<select>, <input>) and with modifier chords
      const callCountBeforeGuards = (actions.seekTime as ReturnType<typeof vi.fn>).mock.calls.length
      const recordingSelect = host.querySelector('footer select') as HTMLSelectElement
      const rangeInput = host.querySelector('input[type="range"]') as HTMLInputElement
      expect(recordingSelect).not.toBeNull()
      expect(rangeInput).not.toBeNull()

      act(() => {
        recordingSelect.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
        rangeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowLeft', metaKey: true, bubbles: true })
        )
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true, bubbles: true })
        )
      })
      expect(actions.seekTime).toHaveBeenCalledTimes(callCountBeforeGuards)

      // Ignored while Settings popover is open
      const settingsBtn = host.querySelector(
        'button[aria-controls="fermata-settings-panel"]'
      ) as HTMLButtonElement
      act(() => {
        settingsBtn.click()
      })
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      })
      expect(actions.seekTime).toHaveBeenCalledTimes(callCountBeforeGuards)

      // Strictly disabled on capture surface
      act(() => renderShell('capture'))
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      })
      expect(actions.seekTime).toHaveBeenCalledTimes(callCountBeforeGuards)
    } finally {
      act(() => root.unmount())
      host.remove()
      controller.dispose()
      globalThis.ResizeObserver = prevRo
    }
  })
})
