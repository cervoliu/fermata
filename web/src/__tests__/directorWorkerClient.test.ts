// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AlignmentPoint, MeterSpec } from '../core/types'
import { buildContinuousScoreProjection } from '../plugins/score-verovio/continuousScoreProjection'
import {
  canUseDirectorWorker,
  planDirectedInWorker,
  releaseDirectorWorkerScene,
  resetDirectorWorkerClientForTests,
} from '../plugins/score-verovio/directorClient'
import type {
  DirectorWorkerPlanParams,
  DirectorWorkerRequest,
  DirectorWorkerResponse,
  DirectorWorkerScenePayload,
} from '../plugins/score-verovio/director.worker'
import { buildOccurrencePassageModel, hydratePassageModel } from '../plugins/score-verovio/occurrencePassageModel'
import { buildDefaultMeasureInkTable, createPlacementSolver } from '../plugins/score-verovio/placementSolver'
import { buildSyntheticSceneInkGeometry } from '../plugins/score-verovio/staffInkProfiles'
import { planDirectedPresentation } from '../plugins/score-verovio/directorPlanner'
import type { StaffGeom } from '../plugins/score-verovio/staffGutter'
import type { MeasureGeom } from '../plugins/score-verovio/scrollCamera'

function makeFixture() {
  const totalBars = 4
  const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: totalBars }
  const xml = `<?xml version="1.0"?><score-partwise version="4.0">
    <part-list>
      <score-part id="P1"><part-name>Flute</part-name></score-part>
      <score-part id="P2"><part-name>Violin 1</part-name></score-part>
    </part-list>
    <part id="P1">${Array.from({ length: totalBars }, (_, i) => `<measure number="${i + 1}">${i === 0 ? '<attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>' : ''}<note><pitch><step>G</step><octave>5</octave></pitch><duration>16</duration></note></measure>`).join('')}</part>
    <part id="P2">${Array.from({ length: totalBars }, (_, i) => `<measure number="${i + 1}">${i === 0 ? '<attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>' : ''}<note><pitch><step>C</step><octave>5</octave></pitch><duration>16</duration></note></measure>`).join('')}</part>
  </score-partwise>`
  const staffGeoms: StaffGeom[] = ['Flute', 'Violin 1'].map((label, staffIdx) => ({
    label,
    staffIdx,
    topY: 1000 + staffIdx * 2120,
    centerY: 1360 + staffIdx * 2120,
    bottomY: 1720 + staffIdx * 2120,
    height: 720,
    lineCount: 5,
  }))
  const measureGeoms: MeasureGeom[] = Array.from({ length: totalBars }, (_, i) => ({
    mNum: i + 1,
    printedLabel: String(i + 1),
    svgId: `m${i + 1}`,
    left: 400 + i * 2200,
    contentLeft: 600 + i * 2200,
    right: 400 + (i + 1) * 2200,
    inkLeft: 400 + i * 2200,
    inkRight: 400 + (i + 1) * 2200,
  }))
  const inkTable = buildDefaultMeasureInkTable(staffGeoms, totalBars)
  const alignment: AlignmentPoint[] = Array.from({ length: totalBars + 1 }, (_, i) => ({
    tick: i * 1920,
    m: i + 1,
    beat: 1,
    timeSec: i * 3,
  }))
  const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
  const model = buildOccurrencePassageModel({
    projection,
    staffGeoms,
    measureGeoms,
    inkTable,
    alignment,
    durationSec: 12,
    globalDelayMs: 0,
    meter,
  })
  const inkGeometry = buildSyntheticSceneInkGeometry({
    staffGeoms,
    blocks: model.roster.blocks,
    measureGeoms,
    coarse: inkTable,
    medianStaffHeight: 720,
  })
  return { meter, staffGeoms, measureGeoms, inkTable, inkGeometry, alignment, model }
}

describe('directorClient off-thread Worker bridge', () => {
  const originalWorker = globalThis.Worker

  afterEach(() => {
    resetDirectorWorkerClientForTests()
    globalThis.Worker = originalWorker
  })

  it('reports canUseDirectorWorker() === false when Worker is unavailable (jsdom default)', () => {
    ;(globalThis as { Worker?: typeof Worker }).Worker = undefined
    expect(canUseDirectorWorker()).toBe(false)
  })

  it('uploads scene once via planWithScene, reuses cache on resize, retries on cacheMiss, and releases on cleanup', async () => {
    const sentKinds: string[] = []
    const cache = new Map<string, DirectorWorkerScenePayload>()
    let forceCacheMissOnce = false

    class FakeWorker {
      onmessage: ((e: MessageEvent<DirectorWorkerResponse>) => void) | null = null
      onerror: ((e: ErrorEvent) => void) | null = null
      onmessageerror: (() => void) | null = null
      terminate = vi.fn()
      postMessage(msg: DirectorWorkerRequest) {
        sentKinds.push(msg.kind)
        if (msg.kind === 'releaseScene') {
          cache.delete(msg.sessionKey)
          return
        }
        queueMicrotask(() => {
          if (msg.kind === 'planWithScene') {
            cache.set(msg.scene.sessionKey, msg.scene)
          }
          if (msg.kind === 'plan' && (forceCacheMissOnce || !cache.has(msg.params.sessionKey))) {
            forceCacheMissOnce = false
            this.onmessage?.({ data: { id: msg.id, ok: false, cacheMiss: true } } as MessageEvent<DirectorWorkerResponse>)
            return
          }
          const scene = cache.get(msg.params.sessionKey)!
          const hydrated = hydratePassageModel(
            scene.modelData,
            msg.params.alignment,
            msg.params.durationSec,
            msg.params.globalDelayMs,
          )
          const solver = createPlacementSolver({
            staffGeoms: scene.staffGeoms,
            blocks: hydrated.roster.blocks,
            measureGeoms: scene.measureGeoms,
            inkTable: scene.inkGeometry.coarse,
            inkGeometry: scene.inkGeometry,
            medianStaffHeight: scene.medianStaffHeight,
            origWorldTopY: scene.origWorldTopY,
            origWorldBottomY: scene.origWorldBottomY,
            hostH: msg.params.hostH,
            topPadPx: msg.params.topPadPx,
            bottomPadPx: msg.params.bottomPadPx,
            openingHeaderUnits: scene.openingHeaderUnits,
          })
          const plan = planDirectedPresentation({
            model: hydrated,
            solver,
            meter: msg.params.meter,
            hostH: msg.params.hostH,
            topPadPx: msg.params.topPadPx,
            bottomPadPx: msg.params.bottomPadPx,
            origWorldTopY: scene.origWorldTopY,
            origWorldBottomY: scene.origWorldBottomY,
          })
          this.onmessage?.({ data: { id: msg.id, ok: true, plan } } as MessageEvent<DirectorWorkerResponse>)
        })
      }
    }

    globalThis.Worker = FakeWorker as unknown as typeof Worker
    expect(canUseDirectorWorker()).toBe(true)

    const { meter, staffGeoms, measureGeoms, inkGeometry, alignment, model } = makeFixture()
    const scenePayload: DirectorWorkerScenePayload = {
      sessionKey: 'scene-A',
      modelData: model.serializableData,
      inkGeometry,
      staffGeoms,
      measureGeoms,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[1].bottomY + 800,
      openingHeaderUnits: 200,
    }
    const baseParams: DirectorWorkerPlanParams = {
      sessionKey: 'scene-A',
      alignment,
      durationSec: 12,
      globalDelayMs: 0,
      meter,
      hostH: 700,
      topPadPx: 8,
      bottomPadPx: 12,
    }

    const plan1 = await planDirectedInWorker(scenePayload, baseParams)
    expect(plan1.shots.length).toBeGreaterThanOrEqual(1)
    expect(sentKinds).toEqual(['planWithScene'])

    const plan2 = await planDirectedInWorker(scenePayload, { ...baseParams, hostH: 480 })
    expect(plan2.hostH).toBe(480)
    expect(sentKinds).toEqual(['planWithScene', 'plan'])

    forceCacheMissOnce = true
    const plan3 = await planDirectedInWorker(scenePayload, { ...baseParams, hostH: 360 })
    expect(plan3.hostH).toBe(360)
    expect(sentKinds).toEqual(['planWithScene', 'plan', 'plan', 'planWithScene'])

    releaseDirectorWorkerScene('scene-A')
    expect(sentKinds[sentKinds.length - 1]).toBe('releaseScene')
    expect(cache.has('scene-A')).toBe(false)
  })

  it('rejects its own Promise on 120s Worker timeout and flips canUseDirectorWorker() to false (P0 regression)', async () => {
    vi.useFakeTimers()
    try {
      class SilentWorker {
        onmessage: ((e: MessageEvent<DirectorWorkerResponse>) => void) | null = null
        onerror: ((e: ErrorEvent) => void) | null = null
        onmessageerror: (() => void) | null = null
        terminate = vi.fn()
        postMessage(_msg: DirectorWorkerRequest) {
          // Intentionally never replies
        }
      }
      globalThis.Worker = SilentWorker as unknown as typeof Worker
      const { meter, staffGeoms, measureGeoms, inkGeometry, alignment, model } = makeFixture()
      const scenePayload: DirectorWorkerScenePayload = {
        sessionKey: 'scene-timeout',
        modelData: model.serializableData,
        inkGeometry,
        staffGeoms,
        measureGeoms,
        medianStaffHeight: 720,
        origWorldTopY: 400,
        origWorldBottomY: staffGeoms[1].bottomY + 800,
        openingHeaderUnits: 200,
      }
      const params: DirectorWorkerPlanParams = {
        sessionKey: 'scene-timeout',
        alignment,
        durationSec: 12,
        globalDelayMs: 0,
        meter,
        hostH: 700,
        topPadPx: 8,
        bottomPadPx: 12,
      }
      const promise = planDirectedInWorker(scenePayload, params)
      const outcome = promise.then(
        () => 'resolved',
        (e: Error) => e.message,
      )
      await vi.advanceTimersByTimeAsync(120_005)
      expect(await outcome).toBe('DIRECTOR_WORKER_TIMEOUT')
      expect(canUseDirectorWorker()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not re-cache a scene released while its initial upload was in flight (P2 regression)', async () => {
    const sentKinds: string[] = []
    let releaseResolvers: Array<() => void> = []

    class DeferredWorker {
      onmessage: ((e: MessageEvent<DirectorWorkerResponse>) => void) | null = null
      onerror: ((e: ErrorEvent) => void) | null = null
      onmessageerror: (() => void) | null = null
      terminate = vi.fn()
      postMessage(msg: DirectorWorkerRequest) {
        sentKinds.push(msg.kind)
        if (msg.kind === 'releaseScene') return
        releaseResolvers.push(() => {
          this.onmessage?.({
            data: { id: msg.id, ok: true, plan: { shots: [], motion: [], diagnostics: [] } as any },
          } as MessageEvent<DirectorWorkerResponse>)
        })
      }
    }

    globalThis.Worker = DeferredWorker as unknown as typeof Worker
    const { meter, staffGeoms, measureGeoms, inkGeometry, alignment, model } = makeFixture()
    const scenePayload: DirectorWorkerScenePayload = {
      sessionKey: 'scene-race',
      modelData: model.serializableData,
      inkGeometry,
      staffGeoms,
      measureGeoms,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[1].bottomY + 800,
      openingHeaderUnits: 200,
    }
    const params: DirectorWorkerPlanParams = {
      sessionKey: 'scene-race',
      alignment,
      durationSec: 12,
      globalDelayMs: 0,
      meter,
      hostH: 700,
      topPadPx: 8,
      bottomPadPx: 12,
    }

    const p1 = planDirectedInWorker(scenePayload, params)
    releaseDirectorWorkerScene('scene-race')
    releaseResolvers.shift()!()
    await p1

    const p2 = planDirectedInWorker(scenePayload, params)
    releaseResolvers.shift()!()
    await p2

    // Second call MUST send planWithScene (not plan) because releaseScene invalidated the in-flight upload!
    expect(sentKinds).toEqual(['planWithScene', 'releaseScene', 'planWithScene'])
  })

  it('prevents A->B->A model replacement race from evaluating A against B scene (F3 regression)', async () => {
    const trace: string[] = []
    const queue: Array<() => void> = []
    const workerScene = new Map<string, { label: string; modelRev?: number }>()

    class FifoDeferredWorker {
      onmessage: ((e: MessageEvent<DirectorWorkerResponse>) => void) | null = null
      onerror: ((e: ErrorEvent) => void) | null = null
      onmessageerror: (() => void) | null = null
      terminate = vi.fn()
      postMessage(msg: DirectorWorkerRequest) {
        if (msg.kind === 'releaseScene') return
        queue.push(() => {
          if (msg.kind === 'planWithScene') {
            const label = (msg.scene.modelData as unknown as { __tag: string }).__tag
            workerScene.set(msg.scene.sessionKey, { label, modelRev: msg.scene.modelRev })
            trace.push(`planWithScene:${label}`)
            this.onmessage?.({
              data: { id: msg.id, ok: true, plan: { tag: label } as any },
            } as MessageEvent<DirectorWorkerResponse>)
          } else {
            const cur = workerScene.get(msg.params.sessionKey)
            if (!cur || (msg.params.modelRev !== undefined && cur.modelRev !== msg.params.modelRev)) {
              trace.push('plan:cacheMiss')
              this.onmessage?.({
                data: { id: msg.id, ok: false, cacheMiss: true },
              } as MessageEvent<DirectorWorkerResponse>)
              return
            }
            trace.push(`plan:${cur.label}`)
            this.onmessage?.({
              data: { id: msg.id, ok: true, plan: { tag: cur.label } as any },
            } as MessageEvent<DirectorWorkerResponse>)
          }
        })
      }
    }

    globalThis.Worker = FifoDeferredWorker as unknown as typeof Worker
    const { meter, staffGeoms, measureGeoms, inkGeometry, alignment, model } = makeFixture()
    const modelA = Object.assign({ ...model.serializableData }, { __tag: 'A' })
    const modelB = Object.assign({ ...model.serializableData }, { __tag: 'B' })
    const makeScene = (md: typeof modelA): DirectorWorkerScenePayload => ({
      sessionKey: 'scene-aba',
      modelData: md,
      inkGeometry,
      staffGeoms,
      measureGeoms,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[1].bottomY + 800,
      openingHeaderUnits: 200,
    })
    const params: DirectorWorkerPlanParams = {
      sessionKey: 'scene-aba',
      alignment,
      durationSec: 12,
      globalDelayMs: 0,
      meter,
      hostH: 700,
      topPadPx: 8,
      bottomPadPx: 12,
    }

    // 1. Upload A and complete it
    const pA1 = planDirectedInWorker(makeScene(modelA), params)
    queue.shift()!()
    expect(((await pA1) as unknown as { tag: string }).tag).toBe('A')

    // 2. Submit B (in flight), then request A BEFORE B finishes!
    const pB = planDirectedInWorker(makeScene(modelB), params)
    const pA2 = planDirectedInWorker(makeScene(modelA), params)
    while (queue.length > 0) queue.shift()!()
    const [resB, resA] = await Promise.all([pB, pA2])

    expect((resB as unknown as { tag: string }).tag).toBe('B')
    expect((resA as unknown as { tag: string }).tag).toBe('A')
    expect(trace).toEqual(['planWithScene:A', 'planWithScene:B', 'planWithScene:A'])
  })
})

describe('director worker queue', () => {
  it('answers a plan request replaced by a later one for the same scene without computing it', async () => {
    const posted: DirectorWorkerResponse[] = []
    const scope = { onmessage: null as ((e: { data: DirectorWorkerRequest }) => void) | null, postMessage: (m: DirectorWorkerResponse) => posted.push(m) }
    vi.stubGlobal('self', scope)
    vi.resetModules()
    await import('../plugins/score-verovio/director.worker')
    const plan = (id: number, sessionKey: string) =>
      ({ id, kind: 'plan', params: { sessionKey, modelRev: 1 } }) as unknown as DirectorWorkerRequest
    for (const req of [plan(1, 's'), plan(2, 'other'), plan(3, 's'), plan(4, 's')]) scope.onmessage!({ data: req })
    await vi.waitFor(() => expect(posted).toHaveLength(4))
    // Unknown scenes answer cacheMiss; only the newest request per session gets that far.
    expect(posted).toEqual([
      { id: 1, ok: false, superseded: true },
      { id: 2, ok: false, cacheMiss: true },
      { id: 3, ok: false, superseded: true },
      { id: 4, ok: false, cacheMiss: true },
    ])
    vi.unstubAllGlobals()
  })
})
