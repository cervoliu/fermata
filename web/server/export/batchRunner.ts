import fs from 'node:fs'
import path from 'node:path'
import type { ScoreEdition, ScoreScrollMode } from '../../src/core/types'
import type {
  CondensationTransitionMode,
  ExportEditorialSettings,
  ExportEncoderChoice,
  ExportFps,
  ExportPresetId,
  ExportResolution,
  ExportScope,
  ScrollFramingMode,
} from '../../src/export/contracts'
import { computeFramePlan } from '../../src/export/framePlan'
import type { LocaleCode } from '../../src/i18n/types'
import { listWorksCatalog } from '../worksPlugin'
import { probeExportHealth } from './capabilities'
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
  fps?: ExportFps
  encoder?: ExportEncoderChoice
  workers?: number
  locale?: LocaleCode
  presetId?: Exclude<ExportPresetId, 'workbench-current'>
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
  fps: ExportFps
  encoder: ExportEncoderChoice
  scope: ExportScope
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

export function loadBatchManifest(manifestPath: string): BatchManifestFile {
  const resolved = path.resolve(manifestPath)
  const baseDir = path.dirname(resolved)
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf-8')) as BatchManifestFile
  if (!raw || !Array.isArray(raw.items) || raw.items.length === 0) {
    throw new Error(`Batch manifest "${resolved}" must contain a non-empty items array.`)
  }
  const resolveRel = (p: string | undefined) => (p ? path.resolve(baseDir, p) : undefined)
  return {
    ...raw,
    outDir: resolveRel(raw.outDir),
    items: raw.items.map((item) => ({
      ...item,
      bundleDir: resolveRel(item.bundleDir),
      saveBundleDir: resolveRel(item.saveBundleDir),
      audioPath: resolveRel(item.audioPath),
      alignmentPath: resolveRel(item.alignmentPath),
    })),
  }
}

/**
 * Reconcile a crash that occurred right after atomic publication (before `completed` was persisted).
 * Promotes the verified on-disk MP4 cleanly to `completed` so resume never fails on the no-overwrite guard.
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
    const sha256 = await sha256FileAsync(pending.path)
    item.status = 'completed'
    item.artifact = {
      filename: pending.filename,
      path: pending.path,
      bytes: pending.bytes,
      sha256,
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

async function isCompletedItemReusable(
  item: CliRunItemState,
  needSynthesisInputs: boolean,
  sessions: SessionStore,
  checkpoints: CheckpointStore
): Promise<boolean> {
  if (item.status !== 'completed' || !item.artifact) return false
  if (!fs.existsSync(item.artifact.path)) return false
  try {
    const stat = fs.statSync(item.artifact.path)
    if (!stat.isFile() || stat.size !== item.artifact.bytes) return false
    const sha = await sha256FileAsync(item.artifact.path)
    if (sha !== item.artifact.sha256) return false
  } catch {
    return false
  }
  if (needSynthesisInputs) {
    if (!item.sessionId || !sessions.loadSealed(item.sessionId, { verifyDisk: true })) {
      return false
    }
    try {
      checkpoints.listCommittedChunks(item.jobId)
    } catch {
      return false
    }
  }
  return true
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
  const { health, browser } = await probeExportHealth(params.webRoot)
  if (!health.available) {
    throw new Error(health.problems.map((p) => p.message).join('; ') || 'Export host unavailable.')
  }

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

    const sessions = new SessionStore(runPaths.sessionsDir)
    const checkpoints = new CheckpointStore(runPaths.checkpointsDir)

    server = await startStandaloneRenderServer({
      webRoot: params.webRoot,
      distDir: params.distDir,
      sessions,
    })

    let state: CliRunState
    if (params.resumeRunId) {
      state = loadCliRunState(runPaths)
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
      const outDir = params.outDir
        ? path.resolve(params.outDir)
        : resolveExportPaths(params.webRoot).exportsDir
      fs.mkdirSync(outDir, { recursive: true })

      // Persist every normalized per-item prepSpec directly inside state.json (single source of truth
      // for both initial execution and --resume, with zero in-memory parallel maps).
      const items: CliRunItemState[] = specs.map((spec, idx) => {
        const itemId = spec.id?.trim() ? `${spec.id.trim()}` : `item-${idx}`
        const explicitChapterTitle = Boolean(spec.chapterTitle?.trim())
        const resolvedBundleDir = spec.bundleDir ? path.resolve(spec.bundleDir) : undefined
        const bundleRecipe = resolvedBundleDir
          ? readBundleRenderRecipe(resolvedBundleDir)
          : undefined
        return {
          itemId,
          jobId: buildCliItemJobId(runId, idx),
          label: spec.recordingLabel || spec.chapterTitle || spec.movementId || itemId,
          chapterTitle: spec.chapterTitle?.trim() || spec.movementId || `Part ${idx + 1}`,
          workId: spec.workId,
          movementId: spec.movementId,
          bundleDir: resolvedBundleDir,
          audioPath: spec.audioPath ? path.resolve(spec.audioPath) : undefined,
          alignmentPath: spec.alignmentPath ? path.resolve(spec.alignmentPath) : undefined,
          prepSpec: {
            locale: spec.locale ?? params.locale,
            presetId: spec.presetId ?? params.presetId,
            scope: spec.scope ?? bundleRecipe?.scope ?? params.scope,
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

        if (await isCompletedItemReusable(item, retainForSynthesis, sessions, checkpoints)) {
          log(`[fermata-export] [${i + 1}/${state.items.length}] Skipping completed: ${item.label}`)
          continue
        }

        let itemPublishedOnDisk = false
        try {
          let session = item.sessionId
            ? sessions.loadSealed(item.sessionId, { verifyDisk: true })
            : null

          if (!session) {
            item.status = 'preparing'
            saveCliRunState(runPaths, state)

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

            if (prepSpec.saveBundleDir) {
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
              durationSec: session.snapshot.recording.durationSec,
              globalDelayMs: session.snapshot.recording.globalDelayMs,
              resolution: state.resolution,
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

          item.status = 'rendering'
          item.error = undefined
          saveCliRunState(runPaths, state)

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
            onBeforePublish: (artifact) => {
              item.status = 'publishing'
              item.pendingArtifact = {
                filename: artifact.filename,
                path: path.join(state.outDir, artifact.filename),
                bytes: artifact.bytes,
                durationSec: artifact.durationSec,
              }
              saveCliRunState(runPaths, state)
            },
          })

          if (workerRes.ok) {
            // MP4 is already atomically published on disk; preserve `publishing` + `pendingArtifact`
            // if hashing or terminal state save fails so resume reconciles instead of hitting no-overwrite.
            itemPublishedOnDisk = true
            const finalPath = path.join(state.outDir, workerRes.artifact.filename)
            const sha256 = await sha256FileAsync(finalPath)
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
          } else if (workerRes.cancelled) {
            item.status = 'interrupted'
            item.pendingArtifact = undefined
            item.error = 'Interrupted by signal'
            saveCliRunState(runPaths, state)
            throw new Error(
              `Batch interrupted at item ${i + 1}/${state.items.length}. Resume with: fermata-export resume --run ${state.runId}`
            )
          } else {
            throw new Error(`${workerRes.failure.code}: ${workerRes.failure.message}`)
          }
        } catch (err) {
          if (itemPublishedOnDisk) {
            // Never erase pendingArtifact once the file is already published on disk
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
          const chapterSummaries = synth.chapters.map((c) => ({
            title: c.title,
            startSec: Number(c.startSec.toFixed(3)),
            endSec: Number(c.endSec.toFixed(3)),
            youtubeTimestamp: c.youtubeTimestamp,
          }))

          // Persist pending concat artifact BEFORE atomic publish for crash reconciliation
          state.concat.status = 'publishing'
          state.concat.pendingArtifact = {
            filename: state.concat.outputFilename,
            path: concatFinalPath,
            bytes: partStat.size,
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
