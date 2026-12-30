import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { PlaybackController } from '../core/playbackController'
import { acquireScoreXml, buildScoreCacheKey, evictScoreCacheKey } from '../core/scoreResources'
import type { AppUIState, MovementBundle, RecordingSlot } from '../core/types'
import { resolveEditorialSettings } from '../export/presets'
import {
  buildRenderSessionSnapshotFromPrepared,
} from '../export/snapshot'
import { SegmentedRadio } from '../layout/SegmentedRadio'
import { CaptureCoordinator } from '../render/CaptureCoordinator'
import { CoverApp } from '../render/CoverApp'
import { EditorialOverlays } from '../render/EditorialOverlays'

const SAMPLE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Violin</part-name></score-part></part-list>
  <part id="P1"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note></measure></part>
</score-partwise>`

function makeBundle(overrides: Partial<MovementBundle> = {}): MovementBundle {
  return {
    work: {
      workId: 'test-work',
      title: 'Test Symphony',
      composer: 'Test Composer',
      locales: ['en', 'zh-CN'],
      movements: [],
    },
    movementId: 'm1',
    title: 'I. Allegro',
    tempoMarking: 'Allegro',
    keySignature: 'C major',
    timeSignature: '4/4',
    meter: { numerator: 4, denominator: 4, totalMeasures: 4 },
    enabledPlugins: ['score-verovio', 'form-timeline'],
    musicXml: SAMPLE_XML,
    partLabels: { P1: 'Violin' },
    form: [],
    plugins: {},
    defaultAlignment: {
      recordingId: 'demo',
      label: 'Demo Clock',
      durationSec: 16,
      globalDelayMs: 0,
      points: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 7680, m: 4, beat: 4, timeSec: 16 },
      ],
    },
    ...overrides,
  }
}

function makeUi(slot: RecordingSlot): AppUIState {
  return {
    mode: 'workbench',
    scrollMode: 'scroll',
    scrollFraming: 'directed',
    overviewStaffPx: null,
    scoreEditionByMode: { scroll: 'condensed', paged: 'expanded' },
    commentaryLevel: 'beginner',
    activeMotifId: null,
    showMotifOverlay: true,
    sidebarOpen: true,
    sidebarWidth: 360,
    commentaryFontScale: 1.0,
    commentaryAutoHide: false,
    commentaryAutoHideSec: 10,
    calibratorOpen: false,
    lyricsOpen: false,
    activeRecordingId: slot.id,
    recordings: [slot],
    globalDelayMs: slot.globalDelayMs,
  }
}

describe('export/snapshot & CaptureCoordinator', () => {
  // jsdom has no media loader.
  beforeAll(() => {
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    return () => load.mockRestore()
  })

  it('freezes the requested edition XML exactly and refuses an edition the movement lacks', async () => {
    const fullXml = SAMPLE_XML.replace('<part-name>Violin</part-name>', '<part-name>Violin I</part-name>')
    const prepare = (bundle: MovementBundle) =>
      buildRenderSessionSnapshotFromPrepared({
        bundle,
        locale: 'en',
        mode: 'scroll',
        requestedEdition: 'full',
        visualSettings: makeUi({
          id: 'demo', label: 'Demo', durationSec: 16, alignment: [], globalDelayMs: 0, isDemoClock: true,
        }),
        recording: { id: 'demo', label: 'Demo', durationSec: 16, alignment: [], globalDelayMs: 0, audio: { kind: 'silence' } },
      })

    const built = await prepare(makeBundle({ fullScoreXml: fullXml }))
    expect(built.snapshot.score.edition).toBe('full')
    expect(built.displayXml).toBe(fullXml)
    expect(JSON.stringify(built.snapshot)).not.toContain('Violin I')

    await expect(prepare(makeBundle())).rejects.toThrow('has no full score edition')
  })

  it('freezes allowlisted visual settings and display XML without leaking blob URLs or scoreUrl', async () => {
    const demoSlot: RecordingSlot = {
      id: 'demo',
      label: 'Demo Clock',
      objectUrl: 'blob:http://localhost:5173/should-not-leak',
      durationSec: 16,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 7680, m: 4, beat: 4, timeSec: 16 },
      ],
      globalDelayMs: 120,
      isDemoClock: true,
      syncState: 'bundled',
    }

    const bundle = makeBundle({ scoreUrl: '/works/test-work/movements/m1/score/full.mxl' })
    const built = await buildRenderSessionSnapshotFromPrepared({
      bundle,
      locale: 'zh-CN',
      mode: 'scroll',
      requestedEdition: 'condensed',
      visualSettings: makeUi(demoSlot),
      recording: {
        id: demoSlot.id,
        label: demoSlot.label,
        durationSec: demoSlot.durationSec,
        alignment: demoSlot.alignment,
        globalDelayMs: demoSlot.globalDelayMs,
        audio: { kind: 'silence' },
      },
    })

    expect(built.snapshot.schemaVersion).toBe(4)
    expect(built.snapshot.settings.scrollFraming).toBe('directed')
    expect(built.snapshot.settings.overviewStaffPx).toBeNull()
    expect(built.snapshot.locale).toBe('zh-CN')
    expect(built.snapshot.score.edition).toBe('condensed')
    expect(built.snapshot.score.normalizedForDisplay).toBe(true)
    expect(built.snapshot.score.xmlSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(built.snapshot.recording.audio).toEqual({ kind: 'silence' })
    expect(built.snapshot.recording.globalDelayMs).toBe(120)
    expect(JSON.stringify(built.snapshot)).not.toContain('blob:')
    expect(JSON.stringify(built.snapshot)).not.toContain('scoreUrl')

    // Uploaded audio metadata is preserved without a browser File handle
    const cliAudioSha = 'a'.repeat(64)
    const cliBuilt = await buildRenderSessionSnapshotFromPrepared({
      bundle,
      locale: 'en',
      mode: 'scroll',
      requestedEdition: 'condensed',
      visualSettings: makeUi(demoSlot),
      recording: {
        id: 'cli-rec',
        label: 'Karajan 1962',
        durationSec: 16,
        alignment: demoSlot.alignment,
        globalDelayMs: -40,
        audio: { kind: 'uploaded', sha256: cliAudioSha },
      },
    })
    expect(cliBuilt.snapshot.recording.audio).toEqual({ kind: 'uploaded', sha256: cliAudioSha })
    expect(cliBuilt.snapshot.recording.globalDelayMs).toBe(-40)
  })

  it('CaptureCoordinator enforces monotonic sequences, waits for React + Score acks, and rejects on error', async () => {
    const slot: RecordingSlot = {
      id: 'demo',
      label: 'Demo',
      durationSec: 16,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 7680, m: 4, beat: 4, timeSec: 16 },
      ],
      globalDelayMs: 0,
      isDemoClock: true,
    }
    const ctrl = new PlaybackController(
      { numerator: 4, denominator: 4, totalMeasures: 4 },
      slot
    )

    const coord = new CaptureCoordinator()
    coord.configure({ edition: 'condensed', mode: 'paged', requiredViews: [] })
    const observedCommits: Array<{ sequence: number; phase: string; overlayOpacity: number }> = []
    coord.bindReactCommitTrigger((payload) => {
      observedCommits.push(payload)
      // Simulate React useLayoutEffect commit
      queueMicrotask(() => coord.reportReactCommitted(payload.sequence))
    })

    const bridge = coord.buildBridge(ctrl)

    // Start frame 1 -> should stay pending until ScoreAck arrives (simulating async page turn)
    let resolved = false
    const framePromise = bridge
      .renderFrame({ sequence: 1, outputFrame: 0, timeSec: 4.0, phase: 'title', overlayOpacity: 0.75 })
      .then((r) => {
        resolved = true
        return r
      })

    // Concurrent renderFrame must reject
    await expect(
      bridge.renderFrame({ sequence: 2, outputFrame: 1, timeSec: 4.1, phase: 'score', overlayOpacity: 0 })
    ).rejects.toThrow(/already in flight/i)
    await Promise.resolve()
    expect(resolved).toBe(false)
    expect(observedCommits[0]).toEqual({ sequence: 1, phase: 'title', overlayOpacity: 0.75 })

    // Deliver ScoreAck for sequence 1
    coord.reportScoreAck({
      sequence: 1,
      generation: 1,
      mode: 'paged',
      tick: 1920,
      measure: 2,
      page: 2,
      geometryRevision: 1,
    })

    const receipt = await framePromise
    expect(receipt.sequence).toBe(1)
    expect(receipt.measure).toBe(2)
    expect(receipt.page).toBe(2)
    expect(receipt.reactCommitted).toBe(true)
    expect(receipt.scoreReady).toBe(true)

    // Non-monotonic sequence rejected
    await expect(
      bridge.renderFrame({ sequence: 1, outputFrame: 0, timeSec: 4.0, phase: 'score', overlayOpacity: 0 })
    ).rejects.toThrow(/non-monotonic/i)

    // Fatal score error rejects active waiter
    const p2 = bridge.renderFrame({
      sequence: 2,
      outputFrame: 1,
      timeSec: 8.0,
      phase: 'score',
      overlayOpacity: 0,
    })
    coord.reportScoreError('Verovio worker crashed')
    await expect(p2).rejects.toThrow(/Verovio worker crashed/)

    coord.dispose()
    ctrl.dispose()
  })

  it('CaptureCoordinator re-stabilizes and runs reapply when layout invalidates mid-rAF', async () => {
    const slot: RecordingSlot = {
      id: 'demo',
      label: 'Demo',
      durationSec: 16,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 7680, m: 4, beat: 4, timeSec: 16 },
      ],
      globalDelayMs: 0,
      isDemoClock: true,
    }
    const ctrl = new PlaybackController(
      { numerator: 4, denominator: 4, totalMeasures: 4 },
      slot
    )

    const coord = new CaptureCoordinator()
    coord.configure({ edition: 'condensed', mode: 'scroll', requiredViews: [] })
    let reapplyCount = 0
    coord.registerReapply(() => {
      reapplyCount += 1
      // Mirror ContinuousScoreView.updateViewportLayout(): bumps layoutRevision before reporting ScoreAck
      coord.notifyLayoutInvalidated()
      coord.reportScoreAck({
        sequence: 1,
        generation: 1,
        mode: 'scroll',
        tick: 1920,
        measure: 2,
        geometryRevision: 2,
      })
    })
    coord.bindReactCommitTrigger((payload) => {
      queueMicrotask(() => coord.reportReactCommitted(payload.sequence))
    })

    const bridge = coord.buildBridge(ctrl)
    const p = bridge.renderFrame({
      sequence: 1,
      outputFrame: 0,
      timeSec: 4.0,
      phase: 'score',
      overlayOpacity: 0,
    })
    coord.reportScoreAck({
      sequence: 1,
      generation: 1,
      mode: 'scroll',
      tick: 1920,
      measure: 2,
      geometryRevision: 1,
    })
    // Invalidate layout after ack scheduled its rAF but before rAF executes
    coord.notifyLayoutInvalidated()

    const receipt = await p
    expect(reapplyCount).toBe(1)
    expect(receipt.geometryRevision).toBe(2)

    coord.dispose()
    ctrl.dispose()
  })

  it('CaptureCoordinator rejects ready() when required local fonts fail to load', async () => {
    const slot: RecordingSlot = {
      id: 'demo',
      label: 'Demo',
      durationSec: 16,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 7680, m: 4, beat: 4, timeSec: 16 },
      ],
      globalDelayMs: 0,
      isDemoClock: true,
    }
    const ctrl = new PlaybackController(
      { numerator: 4, denominator: 4, totalMeasures: 4 },
      slot
    )
    const stage = document.createElement('div')
    stage.setAttribute('data-fermata-stage', '')
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
      top: 0,
      left: 0,
      bottom: 1080,
      right: 1920,
      toJSON: () => ({}),
    })
    document.body.appendChild(stage)

    const origFonts = Object.getOwnPropertyDescriptor(document, 'fonts')
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: {
        ready: Promise.resolve(),
        load: vi.fn().mockResolvedValue([]),
      },
    })

    const coord = new CaptureCoordinator()
    coord.configure({ edition: 'condensed', mode: 'scroll', requiredViews: [] })
    const bridge = coord.buildBridge(ctrl)
    try {
      const readyPromise = bridge.ready()
      coord.setSessionHydrated(true)
      coord.setLocaleReady(true)
      coord.reportScoreAck({
        sequence: 0,
        generation: 1,
        mode: 'scroll',
        tick: 0,
        measure: 1,
        geometryRevision: 1,
      })
      await expect(readyPromise).rejects.toThrow(/Required local capture fonts unavailable/i)
    } finally {
      coord.dispose()
      ctrl.dispose()
      stage.remove()
      if (origFonts) {
        Object.defineProperty(document, 'fonts', origFonts)
      } else {
        delete (document as unknown as { fonts?: unknown }).fonts
      }
    }
  })

  it('SegmentedRadio keeps a focusable tab stop even when the selected option is disabled', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <SegmentedRadio
            name="Encoder"
            value="hw"
            options={[
              { value: 'sw', label: 'Software' },
              { value: 'hw', label: 'Hardware', disabled: true },
            ]}
            onChange={() => {}}
          />
        )
      })
      const radios = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      expect(radios).toHaveLength(2)
      expect(radios[0].tabIndex).toBe(0)
      expect(radios[1].tabIndex).toBe(-1)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  it('acquireScoreXml aborts stalled fetches when last subscriber leaves and expires timed-out entries', async () => {
    const bundle = makeBundle({
      movementId: 'm_abort_test',
      scoreUrl: '/works/test-work/movements/m1/score/full.xml',
    })
    const cacheKey = buildScoreCacheKey(bundle)!
    evictScoreCacheKey(cacheKey)

    const signals: AbortSignal[] = []
    let fetchCount = 0
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCount += 1
      const sig = init?.signal as AbortSignal
      signals.push(sig)
      if (fetchCount === 1) {
        // Stalled first request that rejects when its AbortSignal fires
        return new Promise<Response>((_resolve, reject) => {
          sig.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          })
        })
      }
      if (fetchCount === 2) {
        // Second request stays stalled to test timeout expiration
        return new Promise<Response>((_resolve, reject) => {
          sig.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          })
        })
      }
      return Promise.resolve(new Response(SAMPLE_XML, { status: 200 }))
    }) as unknown as typeof fetch

    try {
      // 1. Last subscriber aborts -> underlying fetch is aborted and removed from inflight cache
      const ac1 = new AbortController()
      const p1 = acquireScoreXml(bundle, ac1.signal)
      ac1.abort()
      await expect(p1).rejects.toThrow(/Aborted/)
      expect(signals[0].aborted).toBe(true)

      // 2. Timeout aborts and evicts stalled entry so subsequent retry fetches cleanly
      const p2 = acquireScoreXml(bundle, undefined, 25)
      await expect(p2).rejects.toThrow(/timed out/i)
      expect(signals[1].aborted).toBe(true)

      // 3. Retry succeeds with a fresh fetch
      const xml = await acquireScoreXml(bundle)
      expect(xml).toContain('<score-partwise')
      expect(fetchCount).toBe(3)
    } finally {
      evictScoreCacheKey(cacheKey)
      globalThis.fetch = origFetch
    }
  })

  it('EditorialOverlays renders stacked serif credits without condensed score and suppresses redundant tempo markings', async () => {
    const bundle = makeBundle({
      work: {
        workId: 'brahms-sym3',
        title: 'F 大调第三交响曲，Op. 90',
        composer: '约翰内斯·勃拉姆斯',
        locales: ['zh-CN'],
        movements: [],
      },
      title: 'I. Allegro con brio',
      tempoMarking: 'Allegro con brio',
    })
    const editorial = resolveEditorialSettings({
      bundle,
      recordingLabel: 'Claudio Abbado / Berliner Philharmoniker',
      editorial: { titleCard: { durationSec: 3 }, outroCard: { durationSec: 2.5 } },
    })
    expect(editorial?.titleCard).toBeDefined()
    expect('editionLabel' in (editorial?.titleCard ?? {})).toBe(false)
    expect(editorial?.outroCard).toBeDefined()
    expect(editorial?.outroCard?.workTitle).toBe('F 大调第三交响曲，Op. 90')
    expect(editorial?.outroCard?.movementTitle).toBe('I. Allegro con brio')
    expect(editorial?.outroCard?.recordingCredit).toBe('Claudio Abbado / Berliner Philharmoniker')

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <EditorialOverlays
            phase="title"
            overlayOpacity={1}
            titleCard={editorial?.titleCard}
          />
        )
      })
      const card = container.querySelector('[data-fermata-title-card]')
      expect(card).not.toBeNull()
      const text = card?.textContent ?? ''
      expect(text).toContain('fermata')
      expect(text).toContain('Claudio Abbado')
      expect(text).toContain('Berliner Philharmoniker')
      expect(text).not.toContain('/')
      expect(text).not.toContain('condensed score')
      expect(text.match(/Allegro con brio/g)).toHaveLength(1)

      // Distinct tempo marking is still shown when movementTitle doesn't already end with it
      await act(async () => {
        root.render(
          <EditorialOverlays
            phase="title"
            overlayOpacity={1}
            titleCard={{
              ...editorial!.titleCard!,
              movementTitle: 'I. Trauermarsch',
              tempoMarking: 'In gemessenem Schritt',
              recordingCredit: '克劳迪奥·阿巴多 / 柏林爱乐乐团',
            }}
          />
        )
      })
      const updated = container.querySelector('[data-fermata-title-card]')?.textContent ?? ''
      expect(updated).toContain('I. Trauermarsch')
      expect(updated).toContain('In gemessenem Schritt')
      expect(updated).toContain('克劳迪奥·阿巴多')
      expect(updated).toContain('柏林爱乐乐团')

      // Outro card renders matching colophon + 3-tier work/movement/credit without Verovio or slashes
      await act(async () => {
        root.render(
          <EditorialOverlays
            phase="outro"
            overlayOpacity={1}
            outroCard={editorial?.outroCard}
          />
        )
      })
      const outro = container.querySelector('[data-fermata-outro-card]')
      expect(outro).not.toBeNull()
      const outroText = outro?.textContent ?? ''
      expect(outroText).toContain('fermata')
      expect(outroText).toContain('F 大调第三交响曲，Op. 90')
      expect(outroText).toContain('I. Allegro con brio')
      expect(outroText).toContain('Claudio Abbado')
      expect(outroText).toContain('Berliner Philharmoniker')
      expect(outroText).not.toContain('Verovio')
      expect(outroText).not.toContain('/')

      // Work-level title & outro cards omit movementTitle and tempoMarking cleanly
      const workEditorial = resolveEditorialSettings({
        bundle,
        recordingLabel: 'Claudio Abbado / Berliner Philharmoniker',
        editorial: {
          titleCard: { scope: 'work', durationSec: 3 },
          outroCard: { scope: 'work', durationSec: 2.5 },
        },
      })
      expect(workEditorial?.titleCard?.scope).toBe('work')
      expect(workEditorial?.titleCard?.movementTitle).toBeUndefined()
      expect(workEditorial?.titleCard?.tempoMarking).toBeUndefined()
      expect(workEditorial?.outroCard?.scope).toBe('work')
      expect(workEditorial?.outroCard?.movementTitle).toBeUndefined()

      await act(async () => {
        root.render(
          <EditorialOverlays
            phase="title"
            overlayOpacity={1}
            titleCard={workEditorial?.titleCard}
          />
        )
      })
      const workTitleText = container.querySelector('[data-fermata-title-card]')?.textContent ?? ''
      expect(workTitleText).toContain('F 大调第三交响曲，Op. 90')
      expect(workTitleText).toContain('约翰内斯·勃拉姆斯')
      expect(workTitleText).not.toContain('I. Allegro con brio')

      await act(async () => {
        root.render(
          <EditorialOverlays
            phase="outro"
            overlayOpacity={1}
            outroCard={workEditorial?.outroCard}
          />
        )
      })
      const workOutroText = container.querySelector('[data-fermata-outro-card]')?.textContent ?? ''
      expect(workOutroText).toContain('F 大调第三交响曲，Op. 90')
      expect(workOutroText).not.toContain('I. Allegro con brio')
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

})

it('commits borderless work and movement covers before awaiting Newsreader', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const load = vi.fn(async () => {
    expect(container.querySelector('[data-fermata-cover-card]')).toBeTruthy()
    return []
  })
  const fonts = Object.getOwnPropertyDescriptor(document, 'fonts')
  Object.defineProperty(document, 'fonts', { configurable: true, value: { load, ready: Promise.resolve() } })
  try {
    await act(() => root.render(<CoverApp />))
    await act(async () => {
      expect(await window.__fermataCover!.renderCover({
        scope: 'work', workTitle: 'Symphony', recordingCredit: 'A / B ／ C',
      })).toEqual({ ready: true })
    })
    expect(load).toHaveBeenCalledTimes(2)
    expect(container.querySelector('h1')?.classList.contains('text-[132px]')).toBe(true)
    expect(container.textContent).toContain('B · C')
    expect(container.querySelector('[data-fermata-title-card]')).toBeNull()
    const movement = {
      scope: 'movement' as const, workTitle: '曲'.repeat(16), movementTitle: 'I. First', tempoMarking: 'Hidden',
    }
    await act(async () => { await window.__fermataCover!.renderCover(movement) })
    expect(container.querySelector('h1')?.classList.contains('text-[98px]')).toBe(true)
    expect(container.textContent).toContain('I. First')
    expect(container.textContent).not.toContain('Hidden')
    expect(container.querySelector('[class*="hairline"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    container.remove()
    if (fonts) Object.defineProperty(document, 'fonts', fonts)
    else Reflect.deleteProperty(document, 'fonts')
  }
})
