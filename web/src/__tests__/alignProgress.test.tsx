// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ALIGN_PROGRESS_PREFIX,
  applyAlignProgressUpdate,
  createStderrProgressScanner,
  defaultAlignStageLabel,
  parseAlignProgressLine,
  type AlignProgressState,
  type ParsedAlignProgress,
} from '../../server/alignProgress'
import { cancelAlignment, resolveWorkAudioAlignment } from '../core/alignClient'
import type { AlignmentProgressUpdate, RecordingSlot } from '../core/types'
import { LocaleProvider } from '../i18n/context'
import { AlignProgress, formatAlignElapsed } from '../layout/AlignProgress'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mountedRoots: Array<{ root: Root; container: HTMLDivElement }> = []

function renderInDom(node: React.ReactElement): HTMLDivElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(node)
  })
  mountedRoots.push({ root, container })
  return container
}

afterEach(() => {
  while (mountedRoots.length > 0) {
    const entry = mountedRoots.pop()!
    act(() => {
      entry.root.unmount()
    })
    entry.container.remove()
  }
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('alignProgress server parser & monotonic state', () => {
  it('parses valid structured FERMATA_PROGRESS lines and clamps out-of-range progress', () => {
    const parsed = parseAlignProgressLine(
      `${ALIGN_PROGRESS_PREFIX}{"stage":"audio_features","progress":0.4234,"detail":"chroma 44/88","audioDurationSec":1682.4}`
    )
    expect(parsed).toEqual({
      stageId: 'audio_features',
      progress: 0.4234,
      detail: 'chroma 44/88',
      audioDurationSec: 1682.4,
    })

    const over = parseAlignProgressLine(
      `${ALIGN_PROGRESS_PREFIX}{"stage":"finalize","progress":1.5,"detail":"\\u0007ok"}`
    )
    expect(over?.progress).toBe(1)
    expect(over?.detail).toBe('ok')

    const under = parseAlignProgressLine(
      `${ALIGN_PROGRESS_PREFIX}{"stage":"parse_score","progress":-0.25,"audioDurationSec":-5}`
    )
    expect(under?.progress).toBe(0)
    expect(under?.audioDurationSec).toBeUndefined()
  })

  it('rejects non-progress lines, malformed JSON, unknown stages, and non-finite numbers', () => {
    expect(parseAlignProgressLine('2026-12-18 | INFO | fermata.align | Stage start')).toBeNull()
    expect(parseAlignProgressLine(`${ALIGN_PROGRESS_PREFIX}{broken json`)).toBeNull()
    expect(
      parseAlignProgressLine(`${ALIGN_PROGRESS_PREFIX}{"stage":"unknown_stage","progress":0.5}`)
    ).toBeNull()
    expect(
      parseAlignProgressLine(`${ALIGN_PROGRESS_PREFIX}{"stage":"parse_score","progress":"0.5"}`)
    ).toBeNull()
    expect(parseAlignProgressLine(`${ALIGN_PROGRESS_PREFIX}[]`)).toBeNull()
  })

  it('enforces monotonic progress and stage progression, capping running progress at 0.99', () => {
    let state: AlignProgressState = {
      stageId: 'starting',
      stage: defaultAlignStageLabel('starting'),
      progress: 0.01,
    }

    state = applyAlignProgressUpdate(state, {
      stageId: 'load_audio',
      progress: 0.2,
      audioDurationSec: 1680,
    })
    expect(state.stageId).toBe('load_audio')
    expect(state.progress).toBe(0.2)
    expect(state.audioDurationSec).toBe(1680)

    state = applyAlignProgressUpdate(state, {
      stageId: 'audio_features',
      progress: 0.55,
      detail: 'onsets 12/88',
    })
    expect(state.stageId).toBe('audio_features')
    expect(state.progress).toBe(0.55)
    expect(state.detail).toBe('onsets 12/88')
    expect(state.audioDurationSec).toBe(1680)

    // Backward progress & stage regression must never regress state
    state = applyAlignProgressUpdate(state, {
      stageId: 'parse_score',
      progress: 0.1,
      detail: 'stale',
    })
    expect(state.stageId).toBe('audio_features')
    expect(state.progress).toBe(0.55)
    expect(state.detail).toBe('onsets 12/88')

    // Running updates cap at 0.99 until job completion
    state = applyAlignProgressUpdate(state, {
      stageId: 'finalize',
      progress: 1.0,
      detail: 'written',
    })
    expect(state.stageId).toBe('finalize')
    expect(state.progress).toBe(0.99)
  })

  it('scans stderr across arbitrary chunk boundaries and separates progress from logs', () => {
    const updates: ParsedAlignProgress[] = []
    const logs: string[] = []
    const scanner = createStderrProgressScanner(
      (u) => updates.push(u),
      (l) => logs.push(l)
    )

    scanner.push('2026-12-18 | INFO | Stage start: parse score\nFERMATA_PROG')
    scanner.push('RESS {"stage":"parse_score","progress":0.12}\r\nFERMATA_PROGRESS {bad}\n')
    scanner.push('2026-12-18 | ERROR | something failed')
    scanner.flush()

    expect(updates).toEqual([{ stageId: 'parse_score', progress: 0.12 }])
    expect(logs).toEqual([
      '2026-12-18 | INFO | Stage start: parse score',
      '2026-12-18 | ERROR | something failed',
    ])
  })
})

describe('alignClient polling & monotonic clamping', () => {
  it('propagates structured progress updates monotonically across polls', async () => {
    vi.useFakeTimers()
    const responses: Array<Record<string, unknown>> = [
      { ok: true, pipelineVersion: '2.2.0' }, // /api/align/health
      {
        jobId: 'job_test_1',
        status: 'queued',
        stageId: 'queued',
        stage: 'Queued for alignment…',
        progress: 0,
        queuePosition: 2,
        elapsedMs: 100,
      }, // POST /api/align/jobs/work-audio
      {
        jobId: 'job_test_1',
        status: 'running',
        stageId: 'audio_features',
        stage: 'Extracting audio features…',
        progress: 0.45,
        detail: 'chroma 40/88',
        audioDurationSec: 1680,
        elapsedMs: 12000,
      }, // poll 1
      {
        jobId: 'job_test_1',
        status: 'running',
        stageId: 'audio_features',
        stage: 'Extracting audio features…',
        progress: 0.3, // out-of-order regression must be clamped to 0.45
        elapsedMs: 12500,
      }, // poll 2
      {
        jobId: 'job_test_1',
        baseSha256: 'c'.repeat(64),
        status: 'done',
        stageId: 'done',
        stage: 'Synced',
        progress: 1,
        hasOverride: false,
        alignment: {
          recordingId: 'rec',
          label: 'Mahler 9',
          durationSec: 1680,
          points: [
            { tick: 0, m: 1, beat: 1, timeSec: 0 },
            { tick: 1920, m: 2, beat: 1, timeSec: 4 },
          ],
        },
      }, // poll 3
    ]
    let callIdx = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const body = responses[Math.min(callIdx++, responses.length - 1)]
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      })
    )

    const seen: AlignmentProgressUpdate[] = []
    const promise = resolveWorkAudioAlignment({
      workAudioRef: { workId: 'mahler9', movementId: 'm1', fileName: 'rec.flac' },
      scoreSource: 'canonical',
      label: 'Mahler 9',
      onProgress: (u) => seen.push(u),
    })

    await vi.runAllTimersAsync()
    const result = await promise

    expect(result.status).toBe('done')
    expect(seen.map((u) => u.progress)).toEqual([0, 0.45, 0.45, 1])
    expect(seen[0].queuePosition).toBe(2)
    expect(seen[1].stageId).toBe('audio_features')
    expect(seen[1].audioDurationSec).toBe(1680)
  })

  it('calls POST /api/align/jobs/:jobId/cancel and resolves cancelled status cleanly during polling', async () => {
    vi.useFakeTimers()
    const calls: Array<{ url: string; method: string }> = []
    const responses: Array<Record<string, unknown>> = [
      { ok: true, pipelineVersion: '2.2.0' }, // /api/align/health (may be cached)
      {
        jobId: 'job_cancel_me',
        status: 'running',
        stageId: 'audio_features',
        progress: 0.3,
      },
      {
        jobId: 'job_cancel_me',
        status: 'cancelled',
        progress: 0.3,
      },
      {
        jobId: 'job_cancel_me',
        status: 'cancelled',
        progress: 0.3,
      },
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        calls.push({ url, method })
        if (url.endsWith('/health')) {
          return new Response(JSON.stringify(responses[0]), { status: 200 })
        }
        if (url.endsWith('/work-audio')) {
          return new Response(JSON.stringify(responses[1]), { status: 202 })
        }
        if (url.endsWith('/cancel')) {
          return new Response(JSON.stringify(responses[3]), { status: 200 })
        }
        return new Response(JSON.stringify(responses[2]), { status: 200 })
      })
    )

    let reportedJobId = ''
    const promise = resolveWorkAudioAlignment({
      workAudioRef: { workId: 'mahler9', movementId: 'm1', fileName: 'full.flac' },
      scoreSource: 'canonical',
      label: 'Full Symphony',
      onJobId: (id) => {
        reportedJobId = id
      },
    })

    await vi.runAllTimersAsync()
    const result = await promise

    expect(reportedJobId).toBe('job_cancel_me')
    expect(result.status).toBe('cancelled')

    const cancelRes = await cancelAlignment('job_cancel_me', { clientId: 'cli_test' })
    expect(cancelRes.ok).toBe(true)
    expect(cancelRes.status).toBe('cancelled')
    expect(calls).toContainEqual({
      url: '/api/align/jobs/job_cancel_me/cancel?clientId=cli_test',
      method: 'POST',
    })
  })
})

describe('AlignProgress UI component', () => {
  const baseRec: RecordingSlot = {
    id: 'local:test',
    label: 'Mahler 9 Mvt 1',
    durationSec: 1682,
    alignment: [
      { tick: 0, m: 1, beat: 1, timeSec: 0 },
      { tick: 1920, m: 2, beat: 1, timeSec: 4 },
    ],
    globalDelayMs: 0,
    isDemoClock: false,
    syncState: 'aligning',
    syncStageId: 'audio_features',
    syncProgress: 0.48,
    syncDetail: 'chroma 44/88',
    syncElapsedMs: 34_000,
    syncAudioDurationSec: 1682,
  }

  it('formats elapsed durations cleanly', () => {
    expect(formatAlignElapsed(0)).toBe('0:00')
    expect(formatAlignElapsed(34_900)).toBe('0:34')
    expect(formatAlignElapsed(125_000)).toBe('2:05')
    expect(formatAlignElapsed(3_665_000)).toBe('1:01:05')
  })

  it('renders inline progress bar with localized stage, percentage, and elapsed time', () => {
    const container = renderInDom(
      <LocaleProvider>
        <AlignProgress recording={baseRec} variant="inline" />
      </LocaleProvider>
    )

    const bar = container.querySelector('[role="progressbar"]')
    expect(bar).not.toBeNull()
    expect(bar?.getAttribute('aria-valuenow')).toBe('48')
    expect(container.textContent).toContain('Extracting audio features…')
    expect(container.textContent).toContain('48%')
    expect(container.textContent).toContain('0:34')
  })

  it('renders queued position and banner message cleanly', () => {
    const queuedRec: RecordingSlot = {
      ...baseRec,
      syncStageId: 'queued',
      syncProgress: 0,
      syncQueuePosition: 2,
      syncDetail: undefined,
      syncElapsedMs: 5_000,
    }
    const container = renderInDom(
      <LocaleProvider>
        <AlignProgress
          recording={queuedRec}
          variant="banner"
          message="Automatic alignment is still running."
        />
      </LocaleProvider>
    )

    const bar = container.querySelector('[role="progressbar"]')
    expect(bar).not.toBeNull()
    expect(bar?.getAttribute('aria-valuenow')).toBe('0')
    expect(container.textContent).toContain('Queued (#2)')
    expect(container.textContent).toContain('Automatic alignment is still running.')
  })

  it('renders Urtext Cancel button and invokes onCancel in both inline and banner variants', () => {
    const onCancelInline = vi.fn()
    const inlineEl = renderInDom(
      <LocaleProvider>
        <AlignProgress recording={baseRec} variant="inline" onCancel={onCancelInline} />
      </LocaleProvider>
    )
    const inlineBtn = inlineEl.querySelector('button')
    expect(inlineBtn?.textContent).toBe('Cancel')
    act(() => {
      inlineBtn?.click()
    })
    expect(onCancelInline).toHaveBeenCalledTimes(1)

    const onCancelBanner = vi.fn()
    const bannerEl = renderInDom(
      <LocaleProvider>
        <AlignProgress
          recording={baseRec}
          variant="banner"
          message="Aligning"
          onCancel={onCancelBanner}
        />
      </LocaleProvider>
    )
    const bannerBtn = bannerEl.querySelector('button')
    expect(bannerBtn?.textContent).toBe('Cancel')
    act(() => {
      bannerBtn?.click()
    })
    expect(onCancelBanner).toHaveBeenCalledTimes(1)
  })
})
