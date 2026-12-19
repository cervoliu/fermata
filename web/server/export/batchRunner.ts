import fs from 'node:fs'
import path from 'node:path'
import type { ScoreEdition, ScoreScrollMode } from '../../src/core/types'
import {
  isKnownExportEncoder,
  type CondensationTransitionMode,
  type ExportEditorialSettings,
  type ExportEncoderChoice,
  type ExportFps,
  type ExportPresetId,
  type ExportResolution,
  type ExportScope,
  type ScrollFramingMode,
} from '../../src/export/contracts'
import {
  computeFramePlan,
  estimateExportRenderTime,
  formatExportEtaRange,
} from '../../src/export/framePlan'
import type { LocaleCode } from '../../src/i18n/types'
import { listWorksCatalog } from '../worksPlugin'
import { resolveWorkRecordingAudioPath } from '../workAlignment'
import { computeWorkerBudget, probeExportHealth } from './capabilities'
import { CheckpointStore, sha256FileAsync } from './checkpointStore'
import { prepareMovementSessionViaBrowser } from './cliPrep'
import {
  acquireCliStateLock,
  buildCliItemJobId,
  buildCliRunId,
  CLI_RUN_STATE_VERSION,
  ensureCliRunDirs,
  getCliRunPaths,
  loadCliRunState,
  resolveCliStateRoot,
  saveCliRunState,
  type CliConcatPlan,
  type CliRunItemState,
  type CliRunPaths,
  type CliRunState,
} from './cliRunStore'
import { getEncoderSpec, resolveConcreteEncoder } from './encoders'
import { runExportWorker } from './exportWorker'
import { synthesizeChapteredWorkMp4, type ChapteredWorkMovementInput } from './ffmpeg'
import {
  buildExportFilename,
  getStagingPartPath,
  isValidExportFilename,
  publishMp4Atomically,
  resolveExportPaths,
} from './outputStore'
import { readBundleRenderRecipe, SessionStore } from './sessionStore'
import { startStandaloneRenderServer } from './standaloneServer'
import { ffprobeChapters, ffprobeOutputMp4 } from './validation'

export interface BatchItemSpec {
  id?: string
  workId?: string
  movementId?: string
  bundleDir?: string
  saveBundleDir?: string
  audioPath?: string
  recording?: string
  silent?: boolean
  alignmentPath?: string
  recordingLabel?: string
  chapterTitle?: string
  filenameLabel?: string
  locale?: LocaleCode
  presetId?: Exclude<ExportPresetId, 'workbench-current'>
  editionOverride?: ScoreEdition
  modeOverride?: ScoreScrollMode
  scrollFramingOverride?: ScrollFramingMode
  condensationOverride?: CondensationTransitionMode
  editorial?: ExportEditorialSettings
  scope?: ExportScope
}

export interface BatchConcatSpec {
  outputFilename: string
  title: string
  artist?: string
  album?: string
}

export interface BatchManifestFile {
  outDir?: string
  resolution?: ExportResolution
  supersample?: boolean
  fps?: ExportFps
  encoder?: ExportEncoderChoice
  workers?: number
  locale?: LocaleCode
  presetId?: Exclude<ExportPresetId, 'workbench-current'>
  recording?: string
  silent?: boolean
  editorial?: ExportEditorialSettings
  scope?: ExportScope
  continueOnError?: boolean
  items: BatchItemSpec[]
  concat?: BatchConcatSpec
}

export interface RunBatchParams {
  webRoot: string
  distDir?: string
  stateDir?: string
  outDir?: string
  resolution: ExportResolution
  supersample?: boolean
  fps: ExportFps
  encoder: ExportEncoderChoice
  scope: ExportScope
  /** Explicit CLI `--scope` override (takes precedence over bundle `render.json` scope). */
  scopeOverride?: ExportScope
  workers?: number
  locale: LocaleCode
  presetId: Exclude<ExportPresetId, 'workbench-current'>
  editorial?: ExportEditorialSettings
  continueOnError?: boolean
  items?: BatchItemSpec[]
  concat?: BatchConcatSpec
  resumeRunId?: string
  alignCacheRoot?: string
  signal?: AbortSignal
  log?: (msg: string) => void
}

/**
 * Expand `--work <id> --movements all|m1,m2` against the discovered works catalog.
 * Throws explicitly on unknown workId or movementId (never silently falls back to movement 1).
 */
export function expandWorkMovementsToBatchItems(params: {
  webRoot: string
  workId: string
  movementsSpec: string
  audioDir?: string
}): { workTitle: string; artist: string; items: BatchItemSpec[] } {
  const catalog = listWorksCatalog(params.webRoot)
  const work = catalog.works.find((w) => w.workId === params.workId)
  if (!work) {
    throw new Error(
      `Work "${params.workId}" not found in bundled or FERMATA_WORKS_DIR catalog.`
    )
  }
  const requestedIds =
    params.movementsSpec.trim().toLowerCase() === 'all'
      ? work.movements.map((m) => m.id)
      : params.movementsSpec
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)

  if (requestedIds.length === 0) {
    throw new Error(`No movements specified for work "${params.workId}".`)
  }

  const audioExts = ['.flac', '.wav', '.mp3', '.m4a', '.ogg', '.aac', '.alac']
  const resolvedAudioDir = params.audioDir ? path.resolve(params.audioDir) : undefined
  if (resolvedAudioDir && (!fs.existsSync(resolvedAudioDir) || !fs.statSync(resolvedAudioDir).isDirectory())) {
    throw new Error(`Audio directory not found: ${resolvedAudioDir}`)
  }

  const items: BatchItemSpec[] = requestedIds.map((mvtId) => {
    const found = work.movements.find((m) => m.id === mvtId)
    if (!found) {
      throw new Error(
        `Movement "${mvtId}" not found in work "${params.workId}" (available: ${work.movements.map((m) => m.id).join(', ')}).`
      )
    }
    let audioPath: string | undefined
    if (resolvedAudioDir) {
      for (const ext of audioExts) {
        const candidate = path.join(resolvedAudioDir, `${mvtId}${ext}`)
        if (fs.existsSync(candidate)) {
          audioPath = candidate
          break
        }
      }
      if (!audioPath) {
        throw new Error(
          `No audio file matching "${mvtId}.{flac,wav,mp3,m4a,ogg,aac,alac}" found in --audio-dir "${resolvedAudioDir}". Rename files to match movement IDs or use --manifest <batch.json> for custom filenames.`
        )
      }
    }
    return {
      id: mvtId,
      workId: work.workId,
      movementId: found.id,
      chapterTitle: found.title,
      audioPath,
    }
  })

  return {
    workTitle: work.title,
    artist: work.composer,
    items,
  }
}

function validateManifestScope(raw: unknown, label: string): ExportScope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid ${label}: expected scope object.`)
  }
  const s = raw as Record<string, unknown>
  if (s.kind === 'full') return { kind: 'full' }
  if (s.kind === 'preview') {
    if (typeof s.startSec === 'number' && Number.isFinite(s.startSec) && s.startSec >= 0) {
      return { kind: 'preview', startSec: s.startSec }
    }
    throw new Error(`Invalid ${label}: preview startSec must be a non-negative number.`)
  }
  if (s.kind === 'measures') {
    if (
      typeof s.firstMeasure === 'number' &&
      Number.isInteger(s.firstMeasure) &&
      typeof s.lastMeasure === 'number' &&
      Number.isInteger(s.lastMeasure) &&
      s.firstMeasure <= s.lastMeasure
    ) {
      return { kind: 'measures', firstMeasure: s.firstMeasure, lastMeasure: s.lastMeasure }
    }
    throw new Error(`Invalid ${label}: measures bounds must be integers with firstMeasure <= lastMeasure.`)
  }
  throw new Error(`Invalid ${label}: unsupported scope kind "${String(s.kind)}".`)
}

export interface LoadBatchManifestOverrides {
  resolution?: boolean
  fps?: boolean
  encoder?: boolean
  scope?: boolean
}

export function loadBatchManifest(
  manifestPath: string,
  cliOverrides?: LoadBatchManifestOverrides
): BatchManifestFile {
  const resolved = path.resolve(manifestPath)
  const baseDir = path.dirname(resolved)
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf-8')) as BatchManifestFile
  if (!raw || !Array.isArray(raw.items) || raw.items.length === 0) {
    throw new Error(`Batch manifest "${resolved}" must contain a non-empty items array.`)
  }
  if (
    !cliOverrides?.resolution &&
    raw.resolution !== undefined &&
    raw.resolution !== '1080p' &&
    raw.resolution !== '4k'
  ) {
    throw new Error(
      `Invalid manifest resolution "${String(raw.resolution)}" in "${resolved}". Expected "1080p" or "4k".`
    )
  }
  if (!cliOverrides?.fps && raw.fps !== undefined && raw.fps !== 30 && raw.fps !== 60) {
    throw new Error(
      `Invalid manifest fps "${String(raw.fps)}" in "${resolved}". Expected 30 or 60.`
    )
  }
  if (
    !cliOverrides?.encoder &&
    raw.encoder !== undefined &&
    raw.encoder !== 'auto' &&
    !isKnownExportEncoder(raw.encoder)
  ) {
    throw new Error(`Invalid manifest encoder "${String(raw.encoder)}" in "${resolved}".`)
  }
  if (!cliOverrides?.scope && raw.scope !== undefined) {
    validateManifestScope(raw.scope, `manifest scope in "${resolved}"`)
  }
  const resolveRel = (p: string | undefined) => (p ? path.resolve(baseDir, p) : undefined)
  return {
    ...raw,
    outDir: resolveRel(raw.outDir),
    items: raw.items.map((item, idx) => {
      if (item.scope !== undefined) {
        validateManifestScope(item.scope, `items[${idx}].scope in "${resolved}"`)
      }
      return {
        ...item,
        recording: item.recording ?? (!item.audioPath && !item.silent ? raw.recording : undefined),
        silent: item.silent ?? (!item.audioPath && !item.recording ? raw.silent : undefined),
        bundleDir: resolveRel(item.bundleDir),
        saveBundleDir: resolveRel(item.saveBundleDir),
        audioPath: resolveRel(item.audioPath),
        alignmentPath: resolveRel(item.alignmentPath),
      }
    }),
  }
}

/**
 * Reconcile a crash that occurred right after atomic publication (before `completed` was persisted).
 * Verifies exact SHA-256 identity against the staged MP4 before promoting to `completed`.
 */
export async function reconcilePendingPublications(params: {
  state: CliRunState
  runPaths: CliRunPaths
}): Promise<boolean> {
  const { state, runPaths } = params
  const encSpec = getEncoderSpec(state.encoder)
  const expectedWidth = state.resolution === '4k' ? 3840 : 1920
  const expectedHeight = state.resolution === '4k' ? 2160 : 1080
  let dirty = false

  for (const item of state.items) {
    if (item.status !== 'publishing' || !item.pendingArtifact) continue
    const pending = item.pendingArtifact
    if (!fs.existsSync(pending.path)) {
      item.status = 'interrupted'
      item.pendingArtifact = undefined
      dirty = true
      continue
    }
    const stat = fs.statSync(pending.path)
    if (!stat.isFile() || stat.size !== pending.bytes) {
      throw new Error(
        `Cannot reconcile pending published artifact "${pending.path}" for item "${item.itemId}" (size mismatch: expected ${pending.bytes}, got ${stat.size}).`
      )
    }
    const actualSha256 = await sha256FileAsync(pending.path)
    if (actualSha256 !== pending.sha256) {
      throw new Error(
        `Cannot reconcile pending published artifact "${pending.path}" for item "${item.itemId}": SHA-256 mismatch (file does not match staged bytes).`
      )
    }
    const check = await ffprobeOutputMp4(
      pending.path,
      expectedWidth,
      expectedHeight,
      pending.durationSec,
      {
        expectedFrameCount: item.plan?.frameCount,
        expectedFps: state.fps,
        expectedCodec: encSpec.codec,
        expectedTag: encSpec.mp4Tag,
      }
    )
    if (!check.ok) {
      throw new Error(
        `Cannot reconcile pending published artifact "${pending.path}" for item "${item.itemId}": ${check.message}`
      )
    }
    item.status = 'completed'
    item.artifact = {
      filename: pending.filename,
      path: pending.path,
      bytes: pending.bytes,
      sha256: actualSha256,
      durationSec: pending.durationSec,
    }
    item.pendingArtifact = undefined
    item.error = undefined
    dirty = true
  }

  if (state.concat && state.concat.status === 'publishing' && state.concat.pendingArtifact) {
    const pending = state.concat.pendingArtifact
    if (!fs.existsSync(pending.path)) {
      state.concat.status = 'pending'
      state.concat.pendingArtifact = undefined
      dirty = true
    } else {
      const stat = fs.statSync(pending.path)
      if (!stat.isFile() || stat.size !== pending.bytes) {
        throw new Error(
          `Cannot reconcile pending published full-work MP4 "${pending.path}" (size mismatch: expected ${pending.bytes}, got ${stat.size}).`
        )
      }
      const actualSha256 = await sha256FileAsync(pending.path)
      if (actualSha256 !== pending.sha256) {
        throw new Error(
          `Cannot reconcile pending published full-work MP4 "${pending.path}": SHA-256 mismatch (file does not match staged bytes).`
        )
      }
      const mp4Check = await ffprobeOutputMp4(
        pending.path,
        expectedWidth,
        expectedHeight,
        pending.durationSec,
        {
          expectedFrameCount: pending.totalFrames,
          expectedFps: state.fps,
          expectedCodec: encSpec.codec,
          expectedTag: encSpec.mp4Tag,
          allowChapters: true,
        }
      )
      if (!mp4Check.ok) {
        throw new Error(
          `Cannot reconcile pending published full-work MP4 "${pending.path}": ${mp4Check.message}`
        )
      }
      const chCheck = await ffprobeChapters(pending.path)
      if (!chCheck.ok || chCheck.chapters.length !== pending.chapters.length) {
        throw new Error(
          `Cannot reconcile pending published full-work MP4 "${pending.path}" chapters: ${chCheck.ok ? `got ${chCheck.chapters.length}` : chCheck.message}.`
        )
      }
      state.concat.status = 'completed'
      state.concat.artifact = {
        filename: pending.filename,
        path: pending.path,
        bytes: pending.bytes,
        durationSec: pending.durationSec,
        chapters: pending.chapters,
      }
      state.concat.pendingArtifact = undefined
      state.concat.error = undefined
      dirty = true
    }
  }

  if (dirty) {
    saveCliRunState(runPaths, state)
  }
  return dirty
}

async function isCompletedArtifactIntact(item: CliRunItemState): Promise<boolean> {
  if (item.status !== 'completed' || !item.artifact) return false
  if (!fs.existsSync(item.artifact.path)) return false
  try {
    const stat = fs.statSync(item.artifact.path)
    if (!stat.isFile() || stat.size !== item.artifact.bytes) return false
    const sha = await sha256FileAsync(item.artifact.path)
    return sha === item.artifact.sha256
  } catch {
    return false
  }
}

function areSynthesisInputsIntact(
  item: CliRunItemState,
  sessions: SessionStore,
  checkpoints: CheckpointStore
): boolean {
  if (!item.sessionId || !sessions.loadSealed(item.sessionId, { verifyDisk: true })) {
    return false
  }
  try {
    checkpoints.listCommittedChunks(item.jobId)
    return true
  } catch {
    return false
  }
}

function safeBestEffortCleanup(fn: () => void, label: string, log: (msg: string) => void): void {
  try {
    fn()
  } catch (err) {
    log(
      `[fermata-export] Warning: post-commit cleanup failed (${label}): ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

/**
 * Unified sequential runner for single-item CLI exports, multi-movement/multi-recording batches,
 * crash-resume (`--resume --run <id>`), and chaptered full-work MP4 synthesis from validated
 * video-only checkpoint chunks + single continuous 48 kHz AAC audio encode.
 */
export async function runCliBatchOrSingle(params: RunBatchParams): Promise<CliRunState> {
  const log = params.log ?? ((msg: string) => process.stderr.write(`${msg}\n`))

  const stateRoot = resolveCliStateRoot(params.webRoot, params.stateDir)
  fs.mkdirSync(stateRoot, { recursive: true })
  const storeLock = acquireCliStateLock(stateRoot)
  const onProcessExit = () => storeLock.release()
  process.once('exit', onProcessExit)

  let server: Awaited<ReturnType<typeof startStandaloneRenderServer>> | null = null
  try {
    const runId = params.resumeRunId ?? buildCliRunId()
    const runPaths = getCliRunPaths(stateRoot, runId)
    ensureCliRunDirs(runPaths)

    const loadedResumeState = params.resumeRunId ? loadCliRunState(runPaths) : null
    const effectiveOutDir = loadedResumeState
      ? loadedResumeState.outDir
      : params.outDir
        ? path.resolve(params.outDir)
        : resolveExportPaths(params.webRoot).exportsDir

    const { health, browser } = await probeExportHealth(params.webRoot, {
      exportsDirOverride: effectiveOutDir,
    })
    if (!health.available) {
      throw new Error(health.problems.map((p) => p.message).join('; ') || 'Export host unavailable.')
    }

    const sessions = new SessionStore(runPaths.sessionsDir)
    const checkpoints = new CheckpointStore(runPaths.checkpointsDir)

    server = await startStandaloneRenderServer({
      webRoot: params.webRoot,
      distDir: params.distDir,
      sessions,
    })

    let state: CliRunState
    if (loadedResumeState) {
      state = loadedResumeState
      if (!health.ffmpeg.encoders.includes(state.encoder)) {
        throw new Error(
          `Resumed run "${state.runId}" requires encoder "${state.encoder}", which is unavailable on this host.`
        )
      }
      await reconcilePendingPublications({ state, runPaths })
      log(`[fermata-export] Resuming run ${state.runId} (${state.items.length} item(s))`)
    } else {
      const concreteEncoder = resolveConcreteEncoder(params.encoder, health.ffmpeg.encoders)
      const specs = params.items ?? []
      if (specs.length === 0) {
        throw new Error('At least one export item is required.')
      }
      if (params.concat && !isValidExportFilename(params.concat.outputFilename)) {
        throw new Error(`Invalid concat output filename: ${params.concat.outputFilename}`)
      }
      const outDir = effectiveOutDir
      fs.mkdirSync(outDir, { recursive: true })

      // Persist every normalized per-item prepSpec directly inside state.json (single source of truth
      // for both initial execution and --resume, with zero in-memory parallel maps).
      const items: CliRunItemState[] = await Promise.all(
        specs.map(async (spec, idx): Promise<CliRunItemState> => {
          const itemId = spec.id?.trim() ? `${spec.id.trim()}` : `item-${idx}`
          const explicitChapterTitle = Boolean(spec.chapterTitle?.trim())
          const resolvedBundleDir = spec.bundleDir ? path.resolve(spec.bundleDir) : undefined
          const bundleRecipe = resolvedBundleDir
            ? readBundleRenderRecipe(resolvedBundleDir)
            : undefined

          let resolvedAudioPath = spec.audioPath ? path.resolve(spec.audioPath) : undefined
          if (spec.silent && (resolvedAudioPath || spec.recording)) {
            throw new Error(
              `Item "${itemId}" cannot combine silent=true with audioPath or recording.`
            )
          }
          if (spec.recording && resolvedAudioPath) {
            throw new Error(
              `Item "${itemId}" cannot specify both audioPath and recording ("${spec.recording}").`
            )
          }
          if (!resolvedBundleDir && !spec.silent && !resolvedAudioPath) {
            const recordingSpec = spec.recording ?? 'auto'
            if (!spec.workId || !spec.movementId) {
              throw new Error(
                `Item "${itemId}" requires both workId and movementId to resolve recording "${recordingSpec}".`
              )
            }
            const resolvedRec = await resolveWorkRecordingAudioPath({
              webRoot: params.webRoot,
              workId: spec.workId,
              movementId: spec.movementId,
              recording: recordingSpec,
            })
            resolvedAudioPath = resolvedRec.audioPath
          }

          return {
            itemId,
            jobId: buildCliItemJobId(runId, idx),
            label: spec.recordingLabel || spec.chapterTitle || spec.movementId || itemId,
            chapterTitle: spec.chapterTitle?.trim() || spec.movementId || `Part ${idx + 1}`,
            workId: spec.workId,
            movementId: spec.movementId,
            bundleDir: resolvedBundleDir,
            audioPath: resolvedAudioPath,
            alignmentPath: spec.alignmentPath ? path.resolve(spec.alignmentPath) : undefined,
            prepSpec: {
              locale: spec.locale ?? params.locale,
              presetId: spec.presetId ?? params.presetId,
              scope: spec.scope ?? params.scopeOverride ?? bundleRecipe?.scope ?? params.scope,
              editionOverride: spec.editionOverride,
              modeOverride: spec.modeOverride,
              scrollFramingOverride: spec.scrollFramingOverride,
              condensationOverride: spec.condensationOverride,
              editorial: spec.editorial ?? params.editorial,
              recordingLabel: spec.recordingLabel,
              filenameLabel: spec.filenameLabel ?? bundleRecipe?.filenameLabel,
              saveBundleDir: spec.saveBundleDir ? path.resolve(spec.saveBundleDir) : undefined,
              explicitChapterTitle,
            },
            status: 'pending',
          }
        })
      )

      const concat: CliConcatPlan | undefined = params.concat
        ? {
            outputFilename: params.concat.outputFilename,
            title: params.concat.title,
            artist: params.concat.artist,
            album: params.concat.album,
            status: 'pending',
          }
        : undefined

      state = {
        stateVersion: CLI_RUN_STATE_VERSION,
        runId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        outDir,
        resolution: params.resolution,
        ...(params.supersample ? { supersample: true } : {}),
        fps: params.fps,
        encoder: concreteEncoder,
        scope: params.scope,
        workers: params.workers,
        continueOnError: Boolean(params.continueOnError),
        items,
        ...(concat ? { concat } : {}),
      }
      saveCliRunState(runPaths, state)
    }

    const retainForSynthesis = Boolean(state.concat && state.concat.status !== 'completed')
    const ac = new AbortController()
    const onExternalAbort = () => ac.abort()
    params.signal?.addEventListener('abort', onExternalAbort, { once: true })
    if (params.signal?.aborted) ac.abort()

    let failedCount = 0

    try {
      for (let i = 0; i < state.items.length; i++) {
        if (ac.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError')
        }
        const item = state.items[i]
        const { prepSpec } = item

        const artifactAlreadyIntact = await isCompletedArtifactIntact(item)
        if (artifactAlreadyIntact) {
          if (!retainForSynthesis || areSynthesisInputsIntact(item, sessions, checkpoints)) {
            log(`[fermata-export] [${i + 1}/${state.items.length}] Skipping completed: ${item.label}`)
            continue
          }
          log(
            `[fermata-export] [${i + 1}/${state.items.length}] Movement MP4 verified; rebuilding missing synthesis chunks only: ${item.label}`
          )
        }

        const rebuildChunksOnly = artifactAlreadyIntact && retainForSynthesis
        let itemPublishedOnDisk = false
        try {
          let session = item.sessionId
            ? sessions.loadSealed(item.sessionId, { verifyDisk: true })
            : null

          if (!session) {
            if (!rebuildChunksOnly) {
              item.status = 'preparing'
              saveCliRunState(runPaths, state)
            }

            if (item.bundleDir) {
              log(`[fermata-export] [${i + 1}/${state.items.length}] Importing bundle ${item.bundleDir}…`)
              const imported = sessions.importBundle(item.bundleDir)
              session = imported.record
            } else {
              if (!item.workId || !item.movementId) {
                throw new Error(
                  `Item "${item.itemId}" requires either bundleDir or workId + movementId.`
                )
              }
              log(
                `[fermata-export] [${i + 1}/${state.items.length}] Preparing ${item.workId}/${item.movementId}…`
              )
              const prepared = await prepareMovementSessionViaBrowser({
                webRoot: params.webRoot,
                serverOrigin: server.origin,
                browser,
                workId: item.workId,
                movementId: item.movementId,
                locale: prepSpec.locale,
                presetId: prepSpec.presetId,
                editionOverride: prepSpec.editionOverride,
                modeOverride: prepSpec.modeOverride,
                scrollFramingOverride: prepSpec.scrollFramingOverride,
                condensationOverride: prepSpec.condensationOverride,
                editorial: prepSpec.editorial,
                audioPath: item.audioPath,
                alignmentPath: item.alignmentPath,
                recordingLabel: prepSpec.recordingLabel,
                alignCacheRoot: params.alignCacheRoot,
                signal: ac.signal,
              })
              session = sessions.sealFromLocalFiles({
                snapshot: prepared.snapshot,
                displayXml: prepared.displayXml,
                audioSourcePath: prepared.audioPath,
              })
            }

            if (prepSpec.saveBundleDir && !rebuildChunksOnly) {
              sessions.exportBundle(session.sessionId, prepSpec.saveBundleDir, {
                recipeVersion: 1,
                resolution: state.resolution,
                fps: state.fps,
                scope: prepSpec.scope,
                encoder: state.encoder,
                filenameLabel: prepSpec.filenameLabel,
              })
              log(`[fermata-export] Saved portable session bundle: ${prepSpec.saveBundleDir}`)
            }

            item.sessionId = session.sessionId
            // Invalidate any stale plan when a missing sealed session had to be recreated/re-imported
            item.plan = undefined
            const workTitle = `${session.snapshot.movement.work.title} · ${session.snapshot.movement.title}`
            item.label = prepSpec.recordingLabel
              ? `${workTitle} (${prepSpec.recordingLabel})`
              : workTitle
            if (!prepSpec.explicitChapterTitle) {
              item.chapterTitle = session.snapshot.movement.title
            }
          }

          if (!item.plan) {
            const planResult = computeFramePlan({
              meter: session.snapshot.movement.meter,
              alignment: session.snapshot.recording.alignment,
              segments: session.snapshot.recording.segments,
              durationSec: session.snapshot.recording.durationSec,
              globalDelayMs: session.snapshot.recording.globalDelayMs,
              resolution: state.resolution,
              supersample: state.supersample,
              fps: state.fps,
              scope: prepSpec.scope,
              editorial: session.snapshot.editorial,
            })
            if (!planResult.ok) {
              throw new Error(planResult.message)
            }
            item.plan = planResult.plan
          }

          if (!item.filename) {
            item.filename = buildExportFilename({
              workTitle: item.label,
              filenameLabel: prepSpec.filenameLabel,
              scope: prepSpec.scope,
              resolution: state.resolution,
              fps: state.fps,
              jobId: item.jobId,
            })
          }

          if (!rebuildChunksOnly) {
            item.status = 'rendering'
          }
          item.error = undefined
          saveCliRunState(runPaths, state)

          const etaWorkers =
            state.workers ??
            computeWorkerBudget(state.resolution, item.plan.deviceScaleFactor).defaultWorkers
          const eta = estimateExportRenderTime({
            plan: item.plan,
            encoder: state.encoder,
            workers: etaWorkers,
            edition: session.snapshot.score.edition,
            mode: session.snapshot.score.mode,
          })
          log(
            `[fermata-export] [${i + 1}/${state.items.length}] Est. render time: ${formatExportEtaRange(eta.minSec, eta.maxSec, 'en')} (${item.plan.frameCount.toLocaleString()} frames, ${eta.effectiveWorkers} workers)`
          )

          let lastPct = -1
          const workerRes = await runExportWorker({
            jobId: item.jobId,
            session,
            plan: item.plan,
            encoder: state.encoder,
            filename: item.filename,
            exportsDir: state.outDir,
            serverOrigin: server.origin,
            browser,
            security: server.security,
            signal: ac.signal,
            checkpointStore: checkpoints,
            requestedWorkers: state.workers,
            rendererBuildId: server.rendererBuildId,
            skipFinalPublish: rebuildChunksOnly,
            onFingerprint: (fp) => {
              item.renderFingerprint = fp
              saveCliRunState(runPaths, state)
            },
            onStage: (_stage, prog) => {
              if (prog.stageLabel) {
                log(`[fermata-export] [${i + 1}/${state.items.length}] ${prog.stageLabel}`)
              }
            },
            onProgress: (prog) => {
              if (prog.percentage !== lastPct && prog.percentage % 10 === 0) {
                lastPct = prog.percentage
                log(
                  `[fermata-export] [${i + 1}/${state.items.length}] ${prog.percentage}% (${prog.submittedFrames}/${prog.totalFrames} frames)`
                )
              }
            },
            onBeforePublish: (artifact, stagedSha256) => {
              item.status = 'publishing'
              item.pendingArtifact = {
                filename: artifact.filename,
                path: path.join(state.outDir, artifact.filename),
                bytes: artifact.bytes,
                sha256: stagedSha256,
                durationSec: artifact.durationSec,
              }
              saveCliRunState(runPaths, state)
            },
          })

          if (workerRes.ok) {
            if (rebuildChunksOnly) {
              item.status = 'completed'
              item.error = undefined
              saveCliRunState(runPaths, state)
              log(`[fermata-export] [${i + 1}/${state.items.length}] Rebuilt synthesis chunks: ${item.label}`)
            } else {
              // MP4 is already atomically published on disk; preserve `publishing` + `pendingArtifact`
              // if terminal state save fails so resume reconciles instead of hitting no-overwrite.
              itemPublishedOnDisk = true
              const finalPath = path.join(state.outDir, workerRes.artifact.filename)
              const sha256 = workerRes.sha256 ?? (await sha256FileAsync(finalPath))
              item.status = 'completed'
              item.pendingArtifact = undefined
              item.artifact = {
                filename: workerRes.artifact.filename,
                path: finalPath,
                bytes: workerRes.artifact.bytes,
                sha256,
                durationSec: workerRes.artifact.durationSec,
              }
              item.error = undefined
              saveCliRunState(runPaths, state)

              if (!retainForSynthesis) {
                safeBestEffortCleanup(
                  () => {
                    checkpoints.deleteCheckpoint(item.jobId)
                    sessions.deleteInternal(session.sessionId)
                  },
                  item.jobId,
                  log
                )
              }
              log(`[fermata-export] [${i + 1}/${state.items.length}] Completed: ${finalPath}`)
            }
          } else if (workerRes.cancelled) {
            if (!rebuildChunksOnly) {
              item.status = 'interrupted'
              item.pendingArtifact = undefined
              item.error = 'Interrupted by signal'
              saveCliRunState(runPaths, state)
            }
            throw new Error(
              `Batch interrupted at item ${i + 1}/${state.items.length}. Resume with: fermata-export resume --run ${state.runId}`
            )
          } else {
            throw new Error(`${workerRes.failure.code}: ${workerRes.failure.message}`)
          }
        } catch (err) {
          if (itemPublishedOnDisk || rebuildChunksOnly) {
            // Never overwrite an already-verified completed movement artifact or published pendingArtifact
            throw err
          }
          if (ac.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
            item.status = 'interrupted'
            item.pendingArtifact = undefined
            item.error = 'Interrupted by signal'
            saveCliRunState(runPaths, state)
            throw new Error(
              `Batch interrupted. Resume with: fermata-export resume --run ${state.runId}`
            )
          }
          failedCount += 1
          item.status = 'failed'
          item.pendingArtifact = undefined
          item.error = err instanceof Error ? err.message : String(err)
          saveCliRunState(runPaths, state)
          if (!state.continueOnError) {
            throw err
          }
          log(`[fermata-export] [${i + 1}/${state.items.length}] Failed (continuing): ${item.error}`)
        }
      }

      // Durable full-work chaptered synthesis phase (runs only when all items completed)
      if (state.concat && state.concat.status !== 'completed') {
        const allCompleted = state.items.every((it) => it.status === 'completed')
        if (!allCompleted) {
          state.concat.status = 'failed'
          state.concat.error = 'Skipped full-work synthesis because one or more movements failed.'
          saveCliRunState(runPaths, state)
          throw new Error(state.concat.error)
        }

        state.concat.status = 'synthesizing'
        state.concat.error = undefined
        saveCliRunState(runPaths, state)
        log(`[fermata-export] Synthesizing chaptered full-work MP4 (${state.items.length} movements)…`)

        const movements: ChapteredWorkMovementInput[] = state.items.map((it) => {
          if (!it.sessionId || !it.plan) {
            throw new Error(`Item "${it.itemId}" is missing sealed session or plan for synthesis.`)
          }
          const ses = sessions.loadSealed(it.sessionId, { verifyDisk: true })
          if (!ses) {
            throw new Error(
              `Sealed session "${it.sessionId}" for "${it.label}" is missing or corrupted; cannot synthesize lossless full-work audio.`
            )
          }
          const chunks = checkpoints.listCommittedChunks(it.jobId)
          return {
            chapterTitle: it.chapterTitle,
            plan: it.plan,
            audioPath: ses.snapshot.recording.audio.kind === 'uploaded' ? ses.audioPath : null,
            chunks,
          }
        })

        const concatPartPath = getStagingPartPath(state.outDir, `${state.runId}_concat`)
        const concatFinalPath = path.join(state.outDir, state.concat.outputFilename)
        const encSpec = getEncoderSpec(state.encoder)
        let concatPublishedOnDisk = false
        try {
          if (fs.existsSync(concatPartPath)) fs.unlinkSync(concatPartPath)
          const synth = await synthesizeChapteredWorkMp4({
            assemblyDir: runPaths.assemblyDir,
            fps: state.fps,
            title: state.concat.title,
            artist: state.concat.artist,
            album: state.concat.album,
            movements,
            outputPartPath: concatPartPath,
            videoTag: encSpec.mp4Tag,
            signal: ac.signal,
          })

          const expectedWidth = state.resolution === '4k' ? 3840 : 1920
          const expectedHeight = state.resolution === '4k' ? 2160 : 1080
          const mp4Check = await ffprobeOutputMp4(
            concatPartPath,
            expectedWidth,
            expectedHeight,
            synth.totalDurationSec,
            {
              expectedFrameCount: synth.totalFrames,
              expectedFps: state.fps,
              verifyTimestamps: true,
              expectedCodec: encSpec.codec,
              expectedTag: encSpec.mp4Tag,
              allowChapters: true,
            }
          )
          if (!mp4Check.ok) {
            throw new Error(`Chaptered full-work validation failed: ${mp4Check.message}`)
          }
          const chapterCheck = await ffprobeChapters(concatPartPath)
          if (!chapterCheck.ok || chapterCheck.chapters.length !== synth.chapters.length) {
            throw new Error(
              `Chapter verification failed: expected ${synth.chapters.length} chapters, got ${chapterCheck.ok ? chapterCheck.chapters.length : chapterCheck.message}.`
            )
          }

          const partStat = fs.statSync(concatPartPath)
          const stagedConcatSha256 = await sha256FileAsync(concatPartPath, ac.signal)
          const chapterSummaries = synth.chapters.map((c) => ({
            title: c.title,
            startSec: Number(c.startSec.toFixed(3)),
            endSec: Number(c.endSec.toFixed(3)),
            youtubeTimestamp: c.youtubeTimestamp,
          }))

          // Persist pending concat artifact & staged SHA-256 BEFORE atomic publish for crash reconciliation
          state.concat.status = 'publishing'
          state.concat.pendingArtifact = {
            filename: state.concat.outputFilename,
            path: concatFinalPath,
            bytes: partStat.size,
            sha256: stagedConcatSha256,
            durationSec: Number(mp4Check.durationSec.toFixed(3)),
            totalFrames: synth.totalFrames,
            chapters: chapterSummaries,
          }
          saveCliRunState(runPaths, state)

          publishMp4Atomically(concatPartPath, concatFinalPath)
          concatPublishedOnDisk = true

          state.concat.status = 'completed'
          state.concat.pendingArtifact = undefined
          state.concat.artifact = {
            filename: state.concat.outputFilename,
            path: concatFinalPath,
            bytes: partStat.size,
            durationSec: Number(mp4Check.durationSec.toFixed(3)),
            chapters: chapterSummaries,
          }
          saveCliRunState(runPaths, state)
        } catch (err) {
          if (concatPublishedOnDisk) {
            throw err
          }
          try { if (fs.existsSync(concatPartPath)) fs.unlinkSync(concatPartPath) } catch { /* ignore */ }
          state.concat.status = 'failed'
          state.concat.pendingArtifact = undefined
          state.concat.error = err instanceof Error ? err.message : String(err)
          saveCliRunState(runPaths, state)
          throw err
        }

        // Release retained checkpoints & sealed sessions outside synthesis try/catch so cleanup
        // errors can never flip a committed full-work MP4 back to failed.
        safeBestEffortCleanup(
          () => {
            for (const it of state.items) {
              checkpoints.deleteCheckpoint(it.jobId)
              if (it.sessionId) sessions.deleteInternal(it.sessionId)
            }
            fs.rmSync(runPaths.assemblyDir, { recursive: true, force: true })
          },
          'full-work-synthesis-cleanup',
          log
        )
        log(`[fermata-export] Full-work chaptered MP4 ready: ${concatFinalPath}`)
      }

      if (failedCount > 0) {
        throw new Error(`Batch finished with ${failedCount} failed item(s). See ${runPaths.reportPath}.`)
      }

      return state
    } finally {
      params.signal?.removeEventListener('abort', onExternalAbort)
    }
  } finally {
    if (server) await server.close().catch(() => {})
    process.off('exit', onProcessExit)
    storeLock.release()
  }
}
