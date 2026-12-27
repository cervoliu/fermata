import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ScoreEdition, ScoreScrollMode } from '../../src/core/types'
import type {
  CoverCardSpec,
  ExportChapterSummary,
  ExportEditorialSettings,
  ExportEncoder,
  ExportFps,
  ExportPresetId,
  ExportResolution,
  ExportScope,
  FramePlan,
  ScrollFramingMode,
} from '../../src/export/contracts'
import type { LocaleCode } from '../../src/i18n/types'
import { acquireExportStoreLock, isValidJobId, type ExportStoreLock } from './exportLock'
import { isValidExportFilename } from './outputStore'
import { isValidSessionId } from './sessionStore'

export const CLI_RUN_STATE_VERSION = 3 as const

export type CliRunItemStatus =
  | 'pending'
  | 'preparing'
  | 'rendering'
  | 'publishing'
  | 'completed'
  | 'failed'
  | 'interrupted'

export interface CliRunItemPrepSpec {
  locale: LocaleCode
  presetId: ExportPresetId
  scope: ExportScope
  editionOverride?: ScoreEdition
  modeOverride?: ScoreScrollMode
  scrollFramingOverride?: ScrollFramingMode
  editorial?: ExportEditorialSettings
  recordingLabel?: string
  filenameLabel?: string
  saveBundleDir?: string
  /** Set ONLY when the user explicitly specified a custom chapterTitle override. */
  chapterTitleOverride?: string
}

export interface CliPendingItemArtifact {
  filename: string
  path: string
  bytes: number
  sha256: string
  durationSec: number
}

interface CoverPlan {
  generateCover?: boolean
  coverCard?: CoverCardSpec
  recordingCredit?: string
}

interface CoverResult {
  cover?: { filename: string; path: string; bytes: number }
  coverWarning?: string
}

export interface CliRunItemState extends CoverPlan {
  itemId: string
  jobId: string
  label: string
  chapterTitle: string
  workId?: string
  movementId?: string
  bundleDir?: string
  audioPath?: string
  alignmentPath?: string
  prepSpec: CliRunItemPrepSpec
  sessionId?: string
  plan?: FramePlan
  filename?: string
  renderFingerprint?: string
  status: CliRunItemStatus
  pendingArtifact?: CliPendingItemArtifact
  artifact?: CoverResult & {
    filename: string
    path: string
    bytes: number
    sha256: string
    durationSec: number
  }
  error?: string
}

export type CliChapterSummary = ExportChapterSummary

export interface CliWorkOutputPlan extends CoverPlan {
  outputFilename?: string
  title?: string
  artist?: string
  album?: string
  status: 'pending' | 'rendering' | 'synthesizing' | 'publishing' | 'completed' | 'failed'
  pendingArtifact?: {
    filename: string
    path: string
    bytes: number
    sha256: string
    durationSec: number
    totalFrames: number
    chapters: CliChapterSummary[]
    chaptersText: string
    chaptersFilename: string
    chapterWarnings?: string[]
  }
  artifact?: CoverResult & {
    filename: string
    path: string
    bytes: number
    sha256: string
    durationSec: number
    chapters: CliChapterSummary[]
    chaptersText: string
    chaptersFilename: string
    chaptersPath?: string
    chapterWarnings?: string[]
  }
  error?: string
}

export interface CliRunState {
  stateVersion: 3
  runId: string
  createdAt: string
  updatedAt: string
  outDir: string
  outputMode: 'chaptered' | 'split'
  resolution: ExportResolution
  supersample?: boolean
  fps: ExportFps
  encoder: ExportEncoder
  scope: ExportScope
  workers?: number
  continueOnError: boolean
  items: CliRunItemState[]
  workOutput?: CliWorkOutputPlan
}

export interface CliRunPaths {
  stateRoot: string
  runDir: string
  statePath: string
  reportPath: string
  sessionsDir: string
  checkpointsDir: string
  assemblyDir: string
}

export function resolveCliStateRoot(webRoot: string, override?: string): string {
  if (override) return path.resolve(override)
  const repoRoot = path.resolve(webRoot, '..')
  return path.resolve(repoRoot, '.fermata-export-cli')
}

export function buildCliRunId(): string {
  return `run_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`
}

export function buildCliItemJobId(runId: string, itemIndex: number): string {
  const shortRun = runId.replace(/^run_/, '').replace(/[^a-z0-9_]/gi, '').slice(0, 20) || 'cli'
  const id = `exp_${shortRun}_i${String(itemIndex).padStart(3, '0')}`
  if (!isValidJobId(id)) {
    throw new Error(`Generated invalid CLI jobId: ${id}`)
  }
  return id
}

export function getCliRunPaths(stateRoot: string, runId: string): CliRunPaths {
  const resolvedRoot = path.resolve(stateRoot)
  if (!/^run_[a-z0-9_-]{4,48}$/i.test(runId)) {
    throw new Error(`Invalid CLI run ID: ${runId}`)
  }
  const runDir = path.resolve(resolvedRoot, 'runs', runId)
  if (!runDir.startsWith(path.join(resolvedRoot, 'runs') + path.sep)) {
    throw new Error(`Run path escapes stateRoot: ${runId}`)
  }
  return {
    stateRoot: resolvedRoot,
    runDir,
    statePath: path.join(runDir, 'state.json'),
    reportPath: path.join(runDir, 'report.json'),
    sessionsDir: path.join(runDir, 'sessions'),
    checkpointsDir: path.join(runDir, 'checkpoints'),
    assemblyDir: path.join(runDir, 'assembly'),
  }
}

export function ensureCliRunDirs(paths: CliRunPaths): void {
  fs.mkdirSync(paths.sessionsDir, { recursive: true })
  fs.mkdirSync(paths.checkpointsDir, { recursive: true })
  fs.mkdirSync(paths.assemblyDir, { recursive: true })
}

export function acquireCliStateLock(stateRoot: string): ExportStoreLock {
  const res = acquireExportStoreLock(stateRoot)
  if (!res.ok) {
    throw new Error(res.message)
  }
  return res.lock
}

function writeJsonAtomic(targetPath: string, data: unknown): void {
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8')
  fs.renameSync(tmp, targetPath)
}

export function saveCliRunState(paths: CliRunPaths, state: CliRunState): void {
  state.updatedAt = new Date().toISOString()
  writeJsonAtomic(paths.statePath, state)
  const report = {
    runId: state.runId,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    outDir: state.outDir,
    outputMode: state.outputMode,
    resolution: state.resolution,
    fps: state.fps,
    encoder: state.encoder,
    items: state.items.map((item) => ({
      itemId: item.itemId,
      label: item.label,
      chapterTitle: item.chapterTitle,
      status: item.status,
      artifact: item.artifact,
      error: item.error,
    })),
    ...(state.workOutput ? { workOutput: state.workOutput } : {}),
  }
  writeJsonAtomic(paths.reportPath, report)
}

export function loadCliRunState(paths: CliRunPaths): CliRunState {
  if (!fs.existsSync(paths.statePath)) {
    throw new Error(`CLI run state not found: ${paths.statePath}`)
  }
  const raw = JSON.parse(fs.readFileSync(paths.statePath, 'utf-8')) as Partial<CliRunState>
  if (
    !raw ||
    raw.stateVersion !== CLI_RUN_STATE_VERSION ||
    (raw.outputMode !== 'chaptered' && raw.outputMode !== 'split') ||
    !Array.isArray(raw.items)
  ) {
    throw new Error(`Incompatible or corrupt CLI run state at ${paths.statePath}.`)
  }
  for (const item of raw.items) {
    if (!item.prepSpec || typeof item.prepSpec !== 'object') {
      throw new Error(`CLI run item "${item.itemId}" is missing durable prepSpec.`)
    }
    if (item.sessionId !== undefined && !isValidSessionId(item.sessionId)) {
      throw new Error(`Invalid sessionId in CLI run state for item "${item.itemId}".`)
    }
    if (item.filename !== undefined && !isValidExportFilename(item.filename)) {
      throw new Error(`Invalid filename in CLI run state for item "${item.itemId}".`)
    }
  }
  return raw as CliRunState
}
