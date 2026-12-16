import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { PlaybackController } from '../core/playbackController'
import { acquireFullScoreXml, buildFullScoreCacheKey, evictFullScoreCacheKey } from '../core/scoreResources'
import type { AppUIState, MovementBundle, RecordingSlot } from '../core/types'
import type { ExportHealth, ExportJob } from '../export/contracts'
import * as exportClient from '../export/exportClient'
import { buildRenderSessionSnapshot } from '../export/snapshot'
import { useExportJobs, type UseExportJobsState } from '../export/useExportJobs'
import { CaptureCoordinator } from '../render/CaptureCoordinator'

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
    meter: { numerator: 4, denominator: 4, pickupBeats: 0, totalMeasures: 4 },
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
    scoreEditionByMode: { scroll: 'study', paged: 'full' },
    adaptiveCondense: true,
    commentaryLevel: 'beginner',
    activeMotifId: null,
    showMotifOverlay: true,
    sidebarOpen: true,
    sidebarWidth: 360,
    beatmapOpen: false,
    beatmapHeight: 68,
    beatmapColorBy: 'family',
    commentaryFontScale: 1.0,
    calibratorOpen: false,
    lyricsOpen: false,
    activeRecordingId: slot.id,
    recordings: [slot],
    globalDelayMs: slot.globalDelayMs,
  }
}

describe('export/snapshot & CaptureCoordinator', () => {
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

    expect(built.snapshot.schemaVersion).toBe(1)
    expect(built.snapshot.locale).toBe('zh-CN')
    expect(built.snapshot.score.edition).toBe('study')
    expect(built.snapshot.score.source).toBe('catalog')
    expect(built.snapshot.score.normalizedForDisplay).toBe(true)
    expect(built.snapshot.score.xmlSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(built.snapshot.recording.audioKind).toBe('silence')
    expect(built.snapshot.recording.globalDelayMs).toBe(120)
    expect(built.audioFile).toBeUndefined()
    expect(JSON.stringify(built.snapshot)).not.toContain('blob:')
    expect(JSON.stringify(built.snapshot)).not.toContain('fullScoreUrl')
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
      { numerator: 4, denominator: 4, pickupBeats: 0, totalMeasures: 4 },
      slot
    )

    const coord = new CaptureCoordinator()
    coord.configure({ edition: 'study', mode: 'paged', requiredViews: [] })
    coord.bindReactCommitTrigger((seq) => {
      // Simulate React useLayoutEffect commit
      queueMicrotask(() => coord.reportReactCommitted(seq))
    })

    const bridge = coord.buildBridge(ctrl)

    // Start frame 1 -> should stay pending until ScoreAck arrives (simulating async page turn)
    let resolved = false
    const framePromise = bridge.renderFrame({ sequence: 1, timeSec: 4.0 }).then((r) => {
      resolved = true
      return r
    })

    // Concurrent renderFrame must reject
    await expect(bridge.renderFrame({ sequence: 2, timeSec: 4.1 })).rejects.toThrow(/already in flight/i)
    await Promise.resolve()
    expect(resolved).toBe(false)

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
    await expect(bridge.renderFrame({ sequence: 1, timeSec: 4.0 })).rejects.toThrow(/non-monotonic/i)

    // Fatal score error rejects active waiter
    const p2 = bridge.renderFrame({ sequence: 2, timeSec: 8.0 })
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
      { numerator: 4, denominator: 4, pickupBeats: 0, totalMeasures: 4 },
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
    coord.bindReactCommitTrigger((seq) => {
      queueMicrotask(() => coord.reportReactCommitted(seq))
    })

    const bridge = coord.buildBridge(ctrl)
    const p = bridge.renderFrame({ sequence: 1, timeSec: 4.0 })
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

  it('useExportJobs discards stale in-flight poll responses after queue submit and cancel mutations', async () => {
    vi.useFakeTimers()
    const makeJob = (id: string, status: ExportJob['status']): ExportJob => ({
      id,
      status,
      createdAt: '2026-12-16T00:00:00.000Z',
      workTitle: 'Test Symphony',
      movementTitle: 'I. Allegro',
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
      nodeVersion: '22.0.0',
      nodeSupported: true,
      browser: { available: true, name: 'chrome', source: 'installed' },
      ffmpeg: { available: true, encoders: ['libx264'] },
      ffprobe: { available: true },
      output: { displayDirectory: 'recordings/exports', writable: true },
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
      createdAt: '2026-12-16T00:00:00.000Z',
      workTitle: 'Test Symphony',
      movementTitle: 'I. Allegro',
      resolution: '1080p',
      fps: 30,
      encoder: 'libx264',
      scope: { kind: 'full' },
      progress: { totalFrames: 60, capturedFrames: status === 'completed' ? 60 : 30, submittedFrames: 30, percentage: status === 'completed' ? 100 : 50 },
    })

    const health: ExportHealth = {
      available: true,
      nodeVersion: '22.0.0',
      nodeSupported: true,
      browser: { available: true, name: 'chrome', source: 'installed' },
      ffmpeg: { available: true, encoders: ['libx264'] },
      ffprobe: { available: true },
      output: { displayDirectory: 'recordings/exports', writable: true },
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
})
