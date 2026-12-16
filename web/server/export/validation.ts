import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type {
  ExportRequestV1,
  RenderSessionSnapshotV1,
} from '../../src/export/contracts'
import { isValidAlignmentPoints, isValidGlobalDelayMs, isValidSha256 } from '../alignCache'
import { isValidSessionId } from './sessionStore'

const execFileAsync = promisify(execFile)
const DISALLOWED_FORMATS = new Set(['hls', 'applehttp', 'concat', 'm3u8', 'dash'])

export function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

export function validateRenderSessionSnapshot(
  raw: unknown
): { ok: true; snapshot: RenderSessionSnapshotV1 } | { ok: false; message: string } {
  if (!isRecord(raw) || raw.schemaVersion !== 1) {
    return { ok: false, message: 'Snapshot must be schemaVersion 1 object.' }
  }
  if (typeof raw.locale !== 'string' || raw.locale.trim().length === 0 || raw.locale.length > 24) {
    return { ok: false, message: 'Invalid snapshot locale.' }
  }
  if (!isRecord(raw.movement) || !isRecord(raw.movement.work) || !isRecord(raw.movement.meter)) {
    return { ok: false, message: 'Missing movement, work, or meter in snapshot.' }
  }
  const meter = raw.movement.meter
  if (
    typeof meter.numerator !== 'number' ||
    !Number.isInteger(meter.numerator) ||
    meter.numerator < 1 ||
    meter.numerator > 64 ||
    typeof meter.denominator !== 'number' ||
    !Number.isInteger(meter.denominator) ||
    meter.denominator < 1 ||
    meter.denominator > 64 ||
    typeof meter.pickupBeats !== 'number' ||
    !Number.isFinite(meter.pickupBeats) ||
    meter.pickupBeats < 0 ||
    typeof meter.totalMeasures !== 'number' ||
    !Number.isInteger(meter.totalMeasures) ||
    meter.totalMeasures < 1
  ) {
    return { ok: false, message: 'Invalid meter specification in snapshot.' }
  }

  if (!isRecord(raw.score)) {
    return { ok: false, message: 'Missing score metadata in snapshot.' }
  }
  if (raw.score.edition !== 'study' && raw.score.edition !== 'full') {
    return { ok: false, message: 'Invalid score edition.' }
  }
  if (raw.score.mode !== 'scroll' && raw.score.mode !== 'paged') {
    return { ok: false, message: 'Invalid score scroll mode.' }
  }
  if (
    raw.score.source !== 'catalog' &&
    raw.score.source !== 'catalog-replacement' &&
    raw.score.source !== 'external'
  ) {
    return { ok: false, message: 'Invalid score source.' }
  }
  if (typeof raw.score.xmlSha256 !== 'string' || !isValidSha256(raw.score.xmlSha256)) {
    return { ok: false, message: 'Invalid score xmlSha256.' }
  }
  if (
    typeof raw.score.xmlBytes !== 'number' ||
    !Number.isInteger(raw.score.xmlBytes) ||
    raw.score.xmlBytes <= 0
  ) {
    return { ok: false, message: 'Invalid score xmlBytes.' }
  }
  if (raw.score.normalizedForDisplay !== true) {
    return { ok: false, message: 'Score snapshot must be normalizedForDisplay: true.' }
  }

  if (!isRecord(raw.recording)) {
    return { ok: false, message: 'Missing recording metadata in snapshot.' }
  }
  if (
    typeof raw.recording.durationSec !== 'number' ||
    !Number.isFinite(raw.recording.durationSec) ||
    raw.recording.durationSec <= 0
  ) {
    return { ok: false, message: 'Invalid recording durationSec.' }
  }
  if (!isValidAlignmentPoints(raw.recording.alignment)) {
    return { ok: false, message: 'Invalid alignment points in snapshot.' }
  }
  if (!isValidGlobalDelayMs(raw.recording.globalDelayMs)) {
    return { ok: false, message: 'Invalid globalDelayMs in snapshot.' }
  }
  if (raw.recording.audioKind !== 'uploaded' && raw.recording.audioKind !== 'silence') {
    return { ok: false, message: 'Invalid recording audioKind.' }
  }
  if (
    raw.recording.audioSha256 !== undefined &&
    (typeof raw.recording.audioSha256 !== 'string' || !isValidSha256(raw.recording.audioSha256))
  ) {
    return { ok: false, message: 'Invalid recording audioSha256.' }
  }

  if (!isRecord(raw.settings)) {
    return { ok: false, message: 'Missing visual settings in snapshot.' }
  }
  const s = raw.settings
  if (s.scrollMode !== 'scroll' && s.scrollMode !== 'paged') {
    return { ok: false, message: 'Invalid settings.scrollMode.' }
  }
  if (s.commentaryLevel !== 'beginner' && s.commentaryLevel !== 'advanced') {
    return { ok: false, message: 'Invalid settings.commentaryLevel.' }
  }
  if (
    typeof s.sidebarWidth !== 'number' ||
    !Number.isFinite(s.sidebarWidth) ||
    s.sidebarWidth < 200 ||
    s.sidebarWidth > 700
  ) {
    return { ok: false, message: 'Invalid settings.sidebarWidth.' }
  }
  if (
    typeof s.beatmapHeight !== 'number' ||
    !Number.isFinite(s.beatmapHeight) ||
    s.beatmapHeight < 32 ||
    s.beatmapHeight > 300
  ) {
    return { ok: false, message: 'Invalid settings.beatmapHeight.' }
  }
  if (
    typeof s.commentaryFontScale !== 'number' ||
    !Number.isFinite(s.commentaryFontScale) ||
    s.commentaryFontScale < 0.7 ||
    s.commentaryFontScale > 2.0
  ) {
    return { ok: false, message: 'Invalid settings.commentaryFontScale.' }
  }

  return { ok: true, snapshot: raw as unknown as RenderSessionSnapshotV1 }
}

export function validateExportRequest(
  raw: unknown
): { ok: true; request: ExportRequestV1 } | { ok: false; message: string } {
  if (!isRecord(raw) || raw.schemaVersion !== 1) {
    return { ok: false, message: 'ExportRequest must have schemaVersion: 1.' }
  }
  if (typeof raw.sessionId !== 'string' || !isValidSessionId(raw.sessionId)) {
    return { ok: false, message: 'Invalid sessionId.' }
  }
  if (raw.resolution !== '1080p' && raw.resolution !== '4k') {
    return { ok: false, message: 'resolution must be 1080p or 4k.' }
  }
  if (raw.fps !== 30 && raw.fps !== 60) {
    return { ok: false, message: 'fps must be 30 or 60.' }
  }
  if (raw.encoder !== 'libx264' && raw.encoder !== 'h264_videotoolbox') {
    return { ok: false, message: 'Unsupported video encoder.' }
  }
  if (
    typeof raw.idempotencyKey !== 'string' ||
    raw.idempotencyKey.trim().length < 4 ||
    raw.idempotencyKey.length > 128
  ) {
    return { ok: false, message: 'Invalid idempotencyKey.' }
  }
  if (raw.filenameLabel !== undefined && (typeof raw.filenameLabel !== 'string' || raw.filenameLabel.length > 120)) {
    return { ok: false, message: 'Invalid filenameLabel.' }
  }
  if (!isRecord(raw.scope)) {
    return { ok: false, message: 'Missing export scope.' }
  }
  const kind = raw.scope.kind
  if (kind === 'full') {
    // valid
  } else if (kind === 'measures') {
    if (
      typeof raw.scope.firstMeasure !== 'number' ||
      !Number.isInteger(raw.scope.firstMeasure) ||
      typeof raw.scope.lastMeasure !== 'number' ||
      !Number.isInteger(raw.scope.lastMeasure) ||
      raw.scope.firstMeasure > raw.scope.lastMeasure
    ) {
      return { ok: false, message: 'Invalid measure range scope.' }
    }
  } else if (kind === 'preview') {
    if (
      typeof raw.scope.startSec !== 'number' ||
      !Number.isFinite(raw.scope.startSec) ||
      raw.scope.startSec < 0
    ) {
      return { ok: false, message: 'Invalid preview startSec.' }
    }
  } else {
    return { ok: false, message: 'Unsupported scope kind.' }
  }

  return { ok: true, request: raw as unknown as ExportRequestV1 }
}

export async function ffprobeAudioFile(
  audioPath: string
): Promise<{ ok: true; durationSec: number } | { ok: false; message: string }> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-show_entries',
        'format=duration,format_name:stream=codec_type,sample_rate,channels',
        '-of',
        'json',
        audioPath,
      ],
      { timeout: 15_000 }
    )
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string; format_name?: string }
      streams?: Array<{ codec_type?: string }>
    }
    const formatNames = (parsed.format?.format_name ?? '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim())
    if (formatNames.some((f) => DISALLOWED_FORMATS.has(f))) {
      return { ok: false, message: 'Playlist/remote container formats are not allowed.' }
    }
    const hasAudio = Boolean(parsed.streams?.some((s) => s.codec_type === 'audio'))
    if (!hasAudio) {
      return { ok: false, message: 'Uploaded file contains no decodable audio stream.' }
    }
    const durationSec = Number.parseFloat(parsed.format?.duration ?? '')
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      return { ok: false, message: 'Uploaded audio file has invalid duration.' }
    }
    return { ok: true, durationSec }
  } catch (err) {
    return {
      ok: false,
      message: `ffprobe rejected audio file: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export async function ffprobeOutputMp4(
  mp4Path: string,
  expectedWidth: number,
  expectedHeight: number,
  expectedDurationSec: number
): Promise<{ ok: true; durationSec: number } | { ok: false; message: string }> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-show_entries',
        'format=duration:stream=codec_type,codec_name,width,height,pix_fmt,sample_rate',
        '-of',
        'json',
        mp4Path,
      ],
      { timeout: 20_000 }
    )
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string }
      streams?: Array<{
        codec_type?: string
        codec_name?: string
        width?: number
        height?: number
        pix_fmt?: string
      }>
    }
    const video = parsed.streams?.find((s) => s.codec_type === 'video')
    const audio = parsed.streams?.find((s) => s.codec_type === 'audio')
    if (!video || video.codec_name !== 'h264') {
      return { ok: false, message: 'Output MP4 is missing an H.264 video stream.' }
    }
    if (video.width !== expectedWidth || video.height !== expectedHeight) {
      return {
        ok: false,
        message: `Output dimensions ${video.width}x${video.height} do not match expected ${expectedWidth}x${expectedHeight}.`,
      }
    }
    if (!audio || audio.codec_name !== 'aac') {
      return { ok: false, message: 'Output MP4 is missing an AAC audio stream.' }
    }
    const actualDur = Number.parseFloat(parsed.format?.duration ?? '')
    if (!Number.isFinite(actualDur) || Math.abs(actualDur - expectedDurationSec) > Math.max(1.0, expectedDurationSec * 0.05)) {
      return {
        ok: false,
        message: `Output duration ${actualDur}s diverged from expected ${expectedDurationSec.toFixed(2)}s.`,
      }
    }
    return { ok: true, durationSec: actualDur }
  } catch (err) {
    return {
      ok: false,
      message: `Output MP4 validation failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}
