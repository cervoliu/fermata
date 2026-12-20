import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { FermataContext, type FermataActions } from '../core/context'
import { PlaybackController } from '../core/playbackController'
import { acquireFullScoreXml, buildFullScoreCacheKey, evictFullScoreCacheKey } from '../core/scoreResources'
import type { AppUIState, MovementBundle, RecordingSlot } from '../core/types'
import {
  resolveCaptureSettingsFromSnapshot,
  type ExportHealth,
  type ExportJob,
} from '../export/contracts'
import * as exportClient from '../export/exportClient'
import { resolveEditorialSettings } from '../export/presets'
import {
  buildRenderSessionSnapshot,
  buildRenderSessionSnapshotFromPrepared,
} from '../export/snapshot'
import { useExportJobs, type UseExportJobsState } from '../export/useExportJobs'
import { LocaleProvider } from '../i18n/context'
import { ExportPanel } from '../layout/ExportPanel'
import { SegmentedRadio } from '../layout/SegmentedRadio'
import { CaptureCoordinator } from '../render/CaptureCoordinator'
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
    scoreMeasureOffset: 0,
    enabledPlugins: ['score-verovio', 'form-timeline'],
    musicXml: SAMPLE_XML,
    partLabels: { P1: 'Violin' },
    form: [],
    motifs: [],
    commentary: [],
    beatmapFamilies: [],
    beatmapEvents: [],
    lyrics: [],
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
    scoreEditionByMode: { scroll: 'study', paged: 'full' },
    commentaryLevel: 'beginner',
    activeMotifId: null,
    showMotifOverlay: true,
    sidebarOpen: true,
    sidebarWidth: 360,
    beatmapOpen: false,
    beatmapHeight: 68,
    beatmapColorBy: 'family',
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

  it('freezes allowlisted visual settings and display XML without leaking blob URLs or fullScoreUrl', async () => {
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

    const bundle = makeBundle({ fullScoreUrl: '/works/test-work/movements/m1/score/full.mxl' })
    const built = await buildRenderSessionSnapshot({
      bundle,
      ui: makeUi(demoSlot),
      locale: 'zh-CN',
      activeRecording: demoSlot,
    })

    expect(built.snapshot.schemaVersion).toBe(4)
    expect(built.snapshot.settings.scrollFraming).toBe('directed')
    expect(built.snapshot.settings.overviewStaffPx).toBeNull()
    expect(resolveCaptureSettingsFromSnapshot(built.snapshot)).toEqual({
      edition: 'study',
      mode: 'scroll',
      scrollFraming: 'directed',
      overviewStaffPx: null,
    })
    expect(built.snapshot.locale).toBe('zh-CN')
    expect(built.snapshot.score.edition).toBe('study')
    expect(built.snapshot.score.mode).toBe('scroll')
    expect(built.snapshot.score.source).toBe('catalog')
    expect(built.snapshot.score.normalizedForDisplay).toBe(true)
    expect(built.snapshot.score.xmlSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(built.snapshot.recording.audio).toEqual({ kind: 'silence' })
    expect(built.snapshot.recording.globalDelayMs).toBe(120)
    expect(built.audioFile).toBeUndefined()
    expect(JSON.stringify(built.snapshot)).not.toContain('blob:')
    expect(JSON.stringify(built.snapshot)).not.toContain('fullScoreUrl')

    // CLI prepared-recording path preserves uploaded audio metadata without a browser File handle
    const cliAudioSha = 'a'.repeat(64)
    const cliBuilt = await buildRenderSessionSnapshotFromPrepared({
      bundle,
      locale: 'en',
      mode: 'scroll',
      requestedEdition: 'study',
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
    expect(cliBuilt.snapshot.schemaVersion).toBe(4)
    expect(cliBuilt.snapshot.recording.audio).toEqual({
      kind: 'uploaded',
      sha256: cliAudioSha,
    })
    expect(cliBuilt.snapshot.recording.globalDelayMs).toBe(-40)

    // Snapshot inherits preview ui.scrollFraming in scroll mode and clamps to overview in paged mode
    const inheritedScroll = await buildRenderSessionSnapshot({
      bundle,
      ui: { ...makeUi(demoSlot), scrollFraming: 'overview', overviewStaffPx: 28 },
      locale: 'en',
      activeRecording: demoSlot,
    })
    expect(inheritedScroll.snapshot.settings.scrollFraming).toBe('overview')
    expect(inheritedScroll.snapshot.settings.overviewStaffPx).toBe(28)

    const clampedPaged = await buildRenderSessionSnapshot({
      bundle,
      ui: {
        ...makeUi(demoSlot),
        scrollMode: 'paged',
        scoreEditionByMode: { scroll: 'study', paged: 'study' },
        scrollFraming: 'directed',
      },
      locale: 'en',
      activeRecording: demoSlot,
    })
    expect(clampedPaged.snapshot.settings.scrollFraming).toBe('overview')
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
    coord.configure({ edition: 'study', mode: 'paged', requiredViews: [] })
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
    coord.configure({ edition: 'study', mode: 'scroll', requiredViews: [] })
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

  it('exportClient reads plain-text and JSON error bodies once and retries once after CSRF rotation', async () => {
    exportClient.resetCachedCsrfTokenForTests()
    const jsonRes = new Response(JSON.stringify({ error: 'Disk full' }), { status: 507 })
    expect(await exportClient.readErrorMessage(jsonRes, 'fallback')).toBe('Disk full')

    const textRes = new Response('Plain upstream error', { status: 502 })
    expect(await exportClient.readErrorMessage(textRes, 'fallback')).toBe('Plain upstream error')

    const cancelJobFixture: ExportJob = {
      id: 'exp_retry_1',
      status: 'cancelled',
      targetKind: 'movement',
      resolution: '1080p',
      fps: 30,
      encoder: 'libx264',
      scope: { kind: 'full' },
      workTitle: 'Work',
      recordingLabel: 'Rec',
      createdAt: '2026-12-16T00:00:00.000Z',
      progress: { totalFrames: 30, capturedFrames: 0, submittedFrames: 0, percentage: 0 },
    }
    let healthCalls = 0
    let cancelCalls = 0
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === '/api/export/health') {
        healthCalls += 1
        return new Response(
          JSON.stringify({ available: true, csrfToken: `tok_${healthCalls}` }),
          { status: 200 }
        )
      }
      if (url.endsWith('/cancel')) {
        cancelCalls += 1
        if (cancelCalls === 1) {
          return new Response(
            JSON.stringify({ error: 'Missing or invalid X-Fermata-Csrf header' }),
            { status: 403 }
          )
        }
        return new Response(JSON.stringify(cancelJobFixture), { status: 200 })
      }
      return new Response('Not found', { status: 404 })
    })
    try {
      const res = await exportClient.cancelExportJob('exp_retry_1')
      expect(res.status).toBe('cancelled')
      expect(healthCalls).toBe(2)
      expect(cancelCalls).toBe(2)
    } finally {
      fetchSpy.mockRestore()
      exportClient.resetCachedCsrfTokenForTests()
    }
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
    coord.configure({ edition: 'study', mode: 'scroll', requiredViews: [] })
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

  it('useExportJobs discards stale in-flight poll responses after queue submit and cancel mutations', async () => {
    vi.useFakeTimers()
    const makeJob = (id: string, status: ExportJob['status']): ExportJob => ({
      id,
      status,
      targetKind: 'movement',
      createdAt: '2026-12-16T00:00:00.000Z',
      workTitle: 'Test Symphony',
      recordingLabel: 'Rec',
      resolution: '1080p',
      fps: 30,
      encoder: 'libx264',
      scope: { kind: 'full' },
      progress: { totalFrames: 60, capturedFrames: 0, submittedFrames: 0, percentage: 0 },
    })

    const runningA = makeJob('exp_job_a', 'rendering')
    const queuedB = makeJob('exp_job_b', 'queued')
    const cancelledB = makeJob('exp_job_b', 'cancelled')
    const health: ExportHealth = {
      available: true,
      node: { version: '22.0.0', supported: true },
      browser: { available: true, name: 'chrome', source: 'installed' },
      ffmpeg: { available: true, ffprobeAvailable: true, encoders: ['libx264'] },
      output: { displayDirectory: 'recordings/exports', writable: true },
      limits: { maxAudioBytes: 512 * 1024 * 1024, maxScoreBytes: 32 * 1024 * 1024, maxSnapshotBytes: 32 * 1024 * 1024, maxQueuedJobs: 8 },
      problems: [],
    }

    let resolvePoll1: ((jobs: ExportJob[] | null) => void) | null = null
    let resolvePoll2: ((jobs: ExportJob[] | null) => void) | null = null
    let listCallCount = 0

    const fetchHealthSpy = vi.spyOn(exportClient, 'fetchExportHealth').mockResolvedValue(health)
    const listJobsSpy = vi.spyOn(exportClient, 'listExportJobs').mockImplementation(() => {
      listCallCount += 1
      if (listCallCount === 1) return Promise.resolve([runningA])
      if (listCallCount === 2) {
        return new Promise((resolve) => {
          resolvePoll1 = resolve
        })
      }
      return new Promise((resolve) => {
        resolvePoll2 = resolve
      })
    })
    const submitSpy = vi.spyOn(exportClient, 'submitExportJob').mockResolvedValue(queuedB)
    const cancelSpy = vi.spyOn(exportClient, 'cancelExportJob').mockResolvedValue(cancelledB)

    let latestState: UseExportJobsState | null = null
    function Harness() {
      latestState = useExportJobs(true)
      return null
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<Harness />)
        await Promise.resolve()
      })
      expect(latestState!.jobs.map((j) => `${j.id}:${j.status}`)).toEqual(['exp_job_a:rendering'])

      // Start poll #1 (in flight while job A is running)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(800)
      })
      expect(resolvePoll1).not.toBeNull()

      // Queue job B before stale poll #1 resolves
      const demoSlot: RecordingSlot = {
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
      await act(async () => {
        await latestState!.startExport({
          bundle: makeBundle(),
          ui: makeUi(demoSlot),
          locale: 'en',
          activeRecording: demoSlot,
          resolution: '1080p',
          fps: 30,
          encoder: 'libx264',
          scope: { kind: 'full' },
        })
      })
      expect(latestState!.jobs.map((j) => `${j.id}:${j.status}`)).toEqual([
        'exp_job_b:queued',
        'exp_job_a:rendering',
      ])

      // Stale poll #1 resolves with pre-submit snapshot ([runningA]) -> must NOT hide job B
      await act(async () => {
        resolvePoll1!([runningA])
        await Promise.resolve()
      })
      expect(latestState!.jobs.map((j) => `${j.id}:${j.status}`)).toEqual([
        'exp_job_b:queued',
        'exp_job_a:rendering',
      ])

      // Start poll #2 (in flight with runningA + queuedB), then cancel queuedB before poll #2 resolves
      await act(async () => {
        await vi.advanceTimersByTimeAsync(800)
      })
      expect(resolvePoll2).not.toBeNull()

      await act(async () => {
        await latestState!.cancelJob('exp_job_b')
      })
      expect(latestState!.jobs.map((j) => `${j.id}:${j.status}`)).toEqual([
        'exp_job_b:cancelled',
        'exp_job_a:rendering',
      ])

      // Stale poll #2 resolves with pre-cancel snapshot ([runningA, queuedB]) -> must NOT resurrect queuedB
      await act(async () => {
        resolvePoll2!([runningA, queuedB])
        await Promise.resolve()
      })
      expect(latestState!.jobs.map((j) => `${j.id}:${j.status}`)).toEqual([
        'exp_job_b:cancelled',
        'exp_job_a:rendering',
      ])
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
      fetchHealthSpy.mockRestore()
      listJobsSpy.mockRestore()
      submitSpy.mockRestore()
      cancelSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('useExportJobs serializes slow polls (900ms latency) without starving completion updates', async () => {
    vi.useFakeTimers()
    const makeJob = (status: ExportJob['status']): ExportJob => ({
      id: 'exp_slow_1',
      status,
      targetKind: 'movement',
      createdAt: '2026-12-16T00:00:00.000Z',
      workTitle: 'Test Symphony',
      recordingLabel: 'Rec',
      resolution: '1080p',
      fps: 30,
      encoder: 'libx264',
      scope: { kind: 'full' },
      progress: { totalFrames: 60, capturedFrames: status === 'completed' ? 60 : 30, submittedFrames: 30, percentage: status === 'completed' ? 100 : 50 },
    })

    const health: ExportHealth = {
      available: true,
      node: { version: '22.0.0', supported: true },
      browser: { available: true, name: 'chrome', source: 'installed' },
      ffmpeg: { available: true, ffprobeAvailable: true, encoders: ['libx264'] },
      output: { displayDirectory: 'recordings/exports', writable: true },
      limits: { maxAudioBytes: 512 * 1024 * 1024, maxScoreBytes: 32 * 1024 * 1024, maxSnapshotBytes: 32 * 1024 * 1024, maxQueuedJobs: 8 },
      problems: [],
    }

    let listCalls = 0
    const fetchHealthSpy = vi.spyOn(exportClient, 'fetchExportHealth').mockResolvedValue(health)
    const listJobsSpy = vi.spyOn(exportClient, 'listExportJobs').mockImplementation(() => {
      listCalls += 1
      if (listCalls === 1) return Promise.resolve([makeJob('rendering')])
      // Subsequent polls take 900ms (> 800ms poll interval) and return completed on call 3
      const payload = listCalls >= 3 ? [makeJob('completed')] : [makeJob('rendering')]
      return new Promise((resolve) => {
        window.setTimeout(() => resolve(payload), 900)
      })
    })

    let latestState: UseExportJobsState | null = null
    function Harness() {
      latestState = useExportJobs(true)
      return null
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<Harness />)
        await Promise.resolve()
      })
      expect(latestState!.jobs[0]?.status).toBe('rendering')

      // Advance past poll #2 (800ms wait + 900ms latency) and poll #3 (800ms wait + 900ms latency)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3500)
      })
      expect(latestState!.jobs[0]?.status).toBe('completed')
      expect(latestState!.recentCompleted).toBe(true)

      // Once completed, polling stops cleanly
      const callsAtCompletion = listCalls
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })
      expect(listCalls).toBe(callsAtCompletion)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
      fetchHealthSpy.mockRestore()
      listJobsSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('acquireFullScoreXml aborts stalled fetches when last subscriber leaves and expires timed-out entries', async () => {
    const bundle = makeBundle({
      movementId: 'm_abort_test',
      fullScoreUrl: '/works/test-work/movements/m1/score/full.xml',
      fullScorePreNormalized: true,
    })
    const cacheKey = buildFullScoreCacheKey(bundle)!
    evictFullScoreCacheKey(cacheKey)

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
      const p1 = acquireFullScoreXml(bundle, ac1.signal)
      ac1.abort()
      await expect(p1).rejects.toThrow(/Aborted/)
      expect(signals[0].aborted).toBe(true)

      // 2. Timeout aborts and evicts stalled entry so subsequent retry fetches cleanly
      const p2 = acquireFullScoreXml(bundle, undefined, 25)
      await expect(p2).rejects.toThrow(/timed out/i)
      expect(signals[1].aborted).toBe(true)

      // 3. Retry succeeds with a fresh fetch
      const xml = await acquireFullScoreXml(bundle)
      expect(xml).toContain('<score-partwise')
      expect(fetchCount).toBe(3)
    } finally {
      evictFullScoreCacheKey(cacheKey)
      globalThis.fetch = origFetch
    }
  })

  it('EditorialOverlays renders stacked serif credits without Study Score and suppresses redundant tempo markings', async () => {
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
      expect(text).not.toContain('Study Score')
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

  it('ExportPanel defaults multi-movement works to Full Work chaptered mode with Title + Outro ON and shows Copy Chapters on completed work jobs', async () => {
    const sha = 'a'.repeat(64)
    const activeSlot: RecordingSlot = {
      id: 'abbado',
      label: 'Abbado / BPO',
      durationSec: 300,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 7680, m: 4, beat: 4, timeSec: 300 },
      ],
      globalDelayMs: 0,
      isDemoClock: false,
      workAudioRef: { workId: 'sym3', movementId: 'm1', fileName: 'abbado.flac' },
      alignmentTarget: { kind: 'work', ref: { workId: 'sym3', movementId: 'm1', fileName: 'abbado.flac' }, baseSha256: sha },
      audioSha256: sha,
      syncState: 'synced',
    }
    const multiMvtBundle = makeBundle({
      work: {
        workId: 'sym3',
        title: 'Symphony No. 3',
        composer: 'Brahms',
        locales: ['en'],
        movements: [
          { id: 'm1', index: 1, title: 'I. Allegro', tempoMarking: 'Allegro con brio', keySignature: 'F', timeSignature: '6/4', meter: { numerator: 6, denominator: 4, totalMeasures: 4 }, enabledPlugins: [], paths: { score: '', form: '', motifs: '', commentary: '', alignment: '' } },
          { id: 'm2', index: 2, title: 'II. Andante', tempoMarking: 'Andante', keySignature: 'C', timeSignature: '4/4', meter: { numerator: 4, denominator: 4, totalMeasures: 4 }, enabledPlugins: [], paths: { score: '', form: '', motifs: '', commentary: '', alignment: '' } },
        ],
      },
      movementId: 'm1',
      isExternalImport: false,
    })
    const ctrl = new PlaybackController(multiMvtBundle.meter, activeSlot)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          recordings: [
            {
              fileName: 'abbado.flac',
              label: 'Abbado / BPO',
              audioUrl: '/works/sym3/movements/m2/audio/abbado.flac',
              audioSha256: sha,
              baseSha256: sha,
              alignment: { durationSec: 240, points: [{ tick: 0, m: 1, beat: 1, timeSec: 0 }] },
            },
          ],
          warnings: [],
        }),
        { status: 200 }
      )
    )

    const completedWorkJob: ExportJob = {
      id: 'exp_work_done_1',
      targetKind: 'work',
      movementCount: 2,
      status: 'completed',
      resolution: '1080p',
      fps: 60,
      encoder: 'libx264',
      scope: { kind: 'full' },
      workTitle: 'Symphony No. 3',
      recordingLabel: 'Abbado / BPO',
      createdAt: '2026-12-19T10:00:00.000Z',
      progress: { totalFrames: 32400, capturedFrames: 32400, submittedFrames: 32400, percentage: 100 },
      artifact: {
        filename: 'Symphony-No-3_work_1080p60_done.mp4',
        bytes: 42 * 1024 * 1024,
        durationSec: 545.5,
        downloadUrl: '/api/export/jobs/exp_work_done_1/download',
        chapters: [
          { title: 'I. Allegro', startSec: 0, endSec: 303, youtubeTimestamp: '00:00' },
          { title: 'II. Andante', startSec: 303, endSec: 545.5, youtubeTimestamp: '05:03' },
        ],
        chaptersText: '00:00 I. Allegro\n05:03 II. Andante',
        chaptersFilename: 'Symphony-No-3_work_1080p60_done.chapters.txt',
        chaptersDownloadUrl: '/api/export/jobs/exp_work_done_1/chapters',
      },
    }

    const startWorkExport = vi.fn().mockResolvedValue(completedWorkJob)
    const exportState: UseExportJobsState = {
      health: {
        available: true,
        node: { version: 'v22.0.0', supported: true },
        browser: { available: true, name: 'chrome', source: 'installed' },
        ffmpeg: { available: true, ffprobeAvailable: true, encoders: ['libx264'] },
        output: { writable: true, displayDirectory: 'recordings/exports' },
        limits: { maxAudioBytes: 1e9, maxScoreBytes: 1e7, maxSnapshotBytes: 1e7, maxQueuedJobs: 8 },
        problems: [],
      },
      healthLoading: false,
      jobs: [completedWorkJob],
      activeJob: null,
      recentCompleted: false,
      submitting: false,
      uploadStage: null,
      uploadMovementProgress: null,
      submitError: null,
      refreshHealth: vi.fn().mockResolvedValue(undefined),
      refreshJobs: vi.fn().mockResolvedValue(undefined),
      startExport: vi.fn().mockResolvedValue(null),
      startWorkExport,
      cancelJob: vi.fn().mockResolvedValue(undefined),
      resumeJob: vi.fn().mockResolvedValue(undefined),
      discardJob: vi.fn().mockResolvedValue(undefined),
      clearRecentCompleted: vi.fn(),
      clearSubmitError: vi.fn(),
    }

    const actions = {
      getActiveRecording: () => activeSlot,
      getActiveAlignment: () => activeSlot.alignment,
      setScrollFraming: () => {},
      cancelAlignment: async () => {},
    } as unknown as FermataActions

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <LocaleProvider fixedLocale="en">
            <FermataContext.Provider
              value={{
                bundle: multiMvtBundle,
                catalog: [],
                controller: ctrl,
                ui: makeUi(activeSlot),
                surface: 'interactive',
                scoreBridge: null,
                actions,
              }}
            >
              <ExportPanel
                open={true}
                onClose={() => {}}
                triggerRef={{ current: null }}
                exportState={exportState}
              />
            </FermataContext.Provider>
          </LocaleProvider>
        )
        await Promise.resolve()
        await Promise.resolve()
      })

      // Default scope is Full Work (checked radio) and both Title & Outro checkboxes default to ON
      const fullWorkRadio = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
        .find((el) => el.textContent === 'Full Work')
      expect(fullWorkRadio?.getAttribute('aria-checked')).toBe('true')

      const checkboxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
      expect(checkboxes).toHaveLength(2)
      expect(checkboxes[0].checked).toBe(true)
      expect(checkboxes[1].checked).toBe(true)

      // Completed work job renders Copy Chapters button and chapter timestamps preview
      expect(container.textContent).toContain('Copy Chapters')
      expect(container.textContent).toContain('00:00 I. Allegro')
      expect(container.textContent).toContain('05:03 II. Andante')

      // Switching to 15s preview defaults Title & Outro to OFF
      const previewRadio = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
        .find((el) => el.textContent === '15s')
      expect(previewRadio).toBeDefined()
      await act(async () => {
        previewRadio!.click()
      })
      const afterPreviewBoxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
      expect(afterPreviewBoxes[0].checked).toBe(false)
      expect(afterPreviewBoxes[1].checked).toBe(false)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
      ctrl.dispose()
      fetchSpy.mockRestore()
    }
  })
})
