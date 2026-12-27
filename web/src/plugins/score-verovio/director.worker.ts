/**
 * Dedicated ES module Web Worker for off-thread auto-director planning (ADR-5 item 3).
 *
 * Keeps the semi-Markov DAG optimization (about 1–3 s per movement) off the main UI thread.
 * Maintains a small LRU scene cache (size 3) so viewport resizes and recording rebinds transfer
 * only a few KB instead of re-cloning multi-megabyte `SceneInkGeometry` Float32 profiles.
 */
import type { AlignmentPoint, DirectionFile, FormSection, MeterSpec } from '../../core/types'
import type { StaffGeom } from './staffGutter'
import type { CameraKnot, MeasureGeom } from './scrollCamera'
import type { SceneInkGeometry } from './staffInkProfiles'
import { createPlacementSolver } from './placementSolver'
import {
  hydratePassageModel,
  type SerializablePassageModelData,
} from './occurrencePassageModel'
import { planDirectedPresentation } from './directorPlanner'
import type { PresentationPlan } from './trajectorySampler'

export interface DirectorWorkerScenePayload {
  readonly sessionKey: string
  /** Optional monotonic client-assigned model revision for strict parameter-only cache matching. */
  readonly modelRev?: number
  readonly modelData: SerializablePassageModelData
  readonly inkGeometry: SceneInkGeometry
  readonly staffGeoms: readonly StaffGeom[]
  readonly measureGeoms: readonly MeasureGeom[]
  readonly cameraKnots?: readonly CameraKnot[]
  readonly medianStaffHeight: number
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly openingHeaderUnits: number
}

export interface DirectorWorkerPlanParams {
  readonly sessionKey: string
  /** Expected cached `modelRev` when sending a lightweight `plan` request. */
  readonly modelRev?: number
  readonly alignment: readonly AlignmentPoint[]
  readonly durationSec: number
  readonly globalDelayMs: number
  readonly meter: MeterSpec
  readonly hostH: number
  readonly topPadPx: number
  readonly bottomPadPx: number
  readonly form?: readonly FormSection[]
  readonly direction?: DirectionFile
}

export type DirectorWorkerRequest =
  | {
      readonly id: number
      readonly kind: 'planWithScene'
      readonly scene: DirectorWorkerScenePayload
      readonly params: DirectorWorkerPlanParams
    }
  | {
      readonly id: number
      readonly kind: 'plan'
      readonly params: DirectorWorkerPlanParams
    }
  | {
      readonly id: number
      readonly kind: 'releaseScene'
      readonly sessionKey: string
    }

export type DirectorWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly plan: PresentationPlan }
  | { readonly id: number; readonly ok: false; readonly cacheMiss: true }
  | { readonly id: number; readonly ok: false; readonly superseded: true }
  | { readonly id: number; readonly ok: false; readonly cacheMiss?: false; readonly error: string }

interface WorkerScope {
  onmessage: ((ev: MessageEvent<DirectorWorkerRequest>) => void) | null
  postMessage: (msg: DirectorWorkerResponse) => void
}

const workerScope = self as unknown as WorkerScope

const MAX_CACHED_SCENES = 3
const sceneCache = new Map<string, DirectorWorkerScenePayload>()

function putScene(scene: DirectorWorkerScenePayload): void {
  sceneCache.delete(scene.sessionKey)
  sceneCache.set(scene.sessionKey, scene)
  while (sceneCache.size > MAX_CACHED_SCENES) {
    const oldest = sceneCache.keys().next().value
    if (oldest !== undefined) sceneCache.delete(oldest)
    else break
  }
}

function getScene(sessionKey: string): DirectorWorkerScenePayload | undefined {
  const hit = sceneCache.get(sessionKey)
  if (!hit) return undefined
  // Refresh LRU recency
  sceneCache.delete(sessionKey)
  sceneCache.set(sessionKey, hit)
  return hit
}

function executePlan(
  scene: DirectorWorkerScenePayload,
  params: DirectorWorkerPlanParams
): PresentationPlan {
  const model = hydratePassageModel(
    scene.modelData,
    params.alignment,
    params.durationSec,
    params.globalDelayMs
  )
  const solver = createPlacementSolver({
    staffGeoms: scene.staffGeoms,
    blocks: model.roster.blocks,
    measureGeoms: scene.measureGeoms,
    inkTable: scene.modelData.inkTable,
    inkGeometry: scene.inkGeometry,
    familyByBlock: model.roster.familyByBlock,
    medianStaffHeight: scene.medianStaffHeight,
    origWorldTopY: scene.origWorldTopY,
    origWorldBottomY: scene.origWorldBottomY,
    hostH: params.hostH,
    topPadPx: params.topPadPx,
    bottomPadPx: params.bottomPadPx,
    openingHeaderUnits: scene.openingHeaderUnits,
  })
  return planDirectedPresentation({
    model,
    solver,
    meter: params.meter,
    hostH: params.hostH,
    topPadPx: params.topPadPx,
    bottomPadPx: params.bottomPadPx,
    origWorldTopY: scene.origWorldTopY,
    origWorldBottomY: scene.origWorldBottomY,
    form: params.form,
    direction: params.direction,
    cameraKnots: scene.cameraKnots,
  })
}

// Requests pile up while a long plan runs. Take them one per task, so everything that
// arrived meanwhile is queued first, and answer a plan request that a later one for the
// same scene session replaces without computing it.
const queue: DirectorWorkerRequest[] = []

function handle(req: DirectorWorkerRequest): void {
  if (req.kind === 'releaseScene') {
    sceneCache.delete(req.sessionKey)
    return
  }
  if (req.kind === 'planWithScene') putScene(req.scene)
  if (queue.some((q) => q.kind !== 'releaseScene' && q.params.sessionKey === req.params.sessionKey)) {
    workerScope.postMessage({ id: req.id, ok: false, superseded: true })
    return
  }
  try {
    let scene: DirectorWorkerScenePayload | undefined
    if (req.kind === 'planWithScene') {
      scene = req.scene
    } else {
      scene = getScene(req.params.sessionKey)
      if (!scene || (req.params.modelRev !== undefined && scene.modelRev !== req.params.modelRev)) {
        workerScope.postMessage({ id: req.id, ok: false, cacheMiss: true })
        return
      }
    }
    const plan = executePlan(scene, req.params)
    workerScope.postMessage({ id: req.id, ok: true, plan })
  } catch (err) {
    workerScope.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : 'DIRECTOR_WORKER_PLAN_FAILED',
    })
  }
}

function drain(): void {
  handle(queue.shift()!)
  if (queue.length) setTimeout(drain, 0)
}

workerScope.onmessage = (ev: MessageEvent<DirectorWorkerRequest>) => {
  if (!ev.data) return
  queue.push(ev.data)
  if (queue.length === 1) setTimeout(drain, 0)
}
