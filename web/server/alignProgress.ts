export const ALIGN_PROGRESS_PREFIX = 'FERMATA_PROGRESS '

export const ALIGN_STAGE_IDS = [
  'queued',
  'starting',
  'parse_score',
  'load_audio',
  'audio_features',
  'align_dtw',
  'finalize',
  'done',
] as const

export type AlignStageId = (typeof ALIGN_STAGE_IDS)[number]

const STAGE_ORDER: Record<AlignStageId, number> = {
  queued: 0,
  starting: 1,
  parse_score: 2,
  load_audio: 3,
  audio_features: 4,
  align_dtw: 5,
  finalize: 6,
  done: 7,
}

const DEFAULT_STAGE_LABELS: Record<AlignStageId, string> = {
  queued: 'Queued for alignment…',
  starting: 'Starting SyncToolbox MrMsDTW…',
  parse_score: 'Parsing score…',
  load_audio: 'Loading audio…',
  audio_features: 'Extracting audio features…',
  align_dtw: 'Aligning score & audio…',
  finalize: 'Verifying & saving alignment…',
  done: 'Synced',
}

export interface ParsedAlignProgress {
  stageId: AlignStageId
  progress: number
  detail?: string
  audioDurationSec?: number
}

export interface AlignProgressState {
  stageId: AlignStageId
  stage: string
  progress: number
  detail?: string
  audioDurationSec?: number
}

export function isAlignStageId(value: unknown): value is AlignStageId {
  return typeof value === 'string' && value in STAGE_ORDER
}

export function defaultAlignStageLabel(stageId: AlignStageId, detail?: string): string {
  const base = DEFAULT_STAGE_LABELS[stageId]
  return detail ? `${base} (${detail})` : base
}

function sanitizeDetail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120)
  return cleaned || undefined
}

export function parseAlignProgressLine(rawLine: string): ParsedAlignProgress | null {
  const line = rawLine.trim()
  if (!line.startsWith(ALIGN_PROGRESS_PREFIX)) {
    return null
  }
  const jsonText = line.slice(ALIGN_PROGRESS_PREFIX.length).trim()
  if (!jsonText) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null
  }
  const obj = parsed as Record<string, unknown>
  if (!isAlignStageId(obj.stage)) {
    return null
  }
  if (typeof obj.progress !== 'number' || !Number.isFinite(obj.progress)) {
    return null
  }

  const progress = Math.max(0, Math.min(1, obj.progress))
  const detail = sanitizeDetail(obj.detail)
  const audioDurationSec =
    typeof obj.audioDurationSec === 'number' &&
    Number.isFinite(obj.audioDurationSec) &&
    obj.audioDurationSec > 0
      ? obj.audioDurationSec
      : undefined

  return {
    stageId: obj.stage,
    progress,
    ...(detail ? { detail } : {}),
    ...(audioDurationSec !== undefined ? { audioDurationSec } : {}),
  }
}

export function applyAlignProgressUpdate(
  current: AlignProgressState,
  update: ParsedAlignProgress
): AlignProgressState {
  const cappedIncoming = Math.min(0.99, Math.max(0, update.progress))
  const nextProgress = Math.max(current.progress, cappedIncoming)

  const curOrder = STAGE_ORDER[current.stageId]
  const incOrder = STAGE_ORDER[update.stageId]
  const allowStageAdvance = incOrder >= curOrder
  const nextStageId = allowStageAdvance ? update.stageId : current.stageId
  const nextDetail = allowStageAdvance ? update.detail : current.detail

  return {
    stageId: nextStageId,
    stage: defaultAlignStageLabel(nextStageId, nextDetail),
    progress: nextProgress,
    ...(nextDetail ? { detail: nextDetail } : {}),
    ...(update.audioDurationSec !== undefined
      ? { audioDurationSec: update.audioDurationSec }
      : current.audioDurationSec !== undefined
        ? { audioDurationSec: current.audioDurationSec }
        : {}),
  }
}

export function createStderrProgressScanner(
  onProgress: (update: ParsedAlignProgress) => void,
  onLogLine: (line: string) => void
): { push: (chunk: string) => void; flush: () => void } {
  let remainder = ''

  const handleLine = (raw: string) => {
    const line = raw.trim()
    if (!line) return
    if (line.startsWith(ALIGN_PROGRESS_PREFIX)) {
      const parsed = parseAlignProgressLine(line)
      if (parsed) {
        onProgress(parsed)
      }
      return
    }
    onLogLine(line)
  }

  return {
    push(chunk: string) {
      remainder += chunk
      const parts = remainder.split(/\r?\n/)
      remainder = parts.pop() ?? ''
      for (const part of parts) {
        handleLine(part)
      }
    },
    flush() {
      if (remainder) {
        handleLine(remainder)
        remainder = ''
      }
    },
  }
}
