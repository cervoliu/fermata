import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  EXPORT_SCHEMA_VERSION,
  isKnownExportEncoder,
  type ExportRequest,
  type ExportVideoCodec,
  type RenderSessionSnapshot,
} from '../../src/export/contracts'
import { validateMeterSpec } from '../../src/core/invariants'
import { isValidMeasureSegments } from '../../src/core/performanceTimeline'
import type { MeterSpec } from '../../src/core/types'
import { isValidAlignmentPoints, isValidGlobalDelayMs, isValidSha256 } from '../alignCache'
import { isValidSessionId } from './sessionStore'

const execFileAsync = promisify(execFile)
const DISALLOWED_FORMATS = new Set(['hls', 'applehttp', 'concat', 'm3u8', 'dash'])
const VALID_SCROLL_FRAMING_MODES = new Set(['overview', 'directed'])
const VALID_PRESET_IDS = new Set([
  'workbench-current',
  'concert-score',
  'study-commentary',
  'clean-paged',
])

export function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function isIntInRange(v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max
}

function isFiniteInRange(v: unknown, min: number, max = Infinity): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max
}

export function validateRenderSessionSnapshot(
  raw: unknown
): { ok: true; snapshot: RenderSessionSnapshot } | { ok: false; message: string } {
  if (!isRecord(raw) || raw.schemaVersion !== EXPORT_SCHEMA_VERSION) {
    return {
      ok: false,
      message: `Snapshot must be schemaVersion ${EXPORT_SCHEMA_VERSION} object.`,
    }
  }
  if (typeof raw.locale !== 'string' || raw.locale.trim().length === 0 || raw.locale.length > 24) {
    return { ok: false, message: 'Invalid snapshot locale.' }
  }
  if (!isRecord(raw.movement) || !isRecord(raw.movement.work) || !isRecord(raw.movement.meter)) {
    return { ok: false, message: 'Missing movement, work, or meter in snapshot.' }
  }
  const meterErr = validateMeterSpec(raw.movement.meter, 'snapshot.movement.meter')
  if (meterErr) {
    return { ok: false, message: `Invalid meter specification in snapshot (${meterErr}).` }
  }
  const meter = raw.movement.meter as unknown as MeterSpec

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
  if (!isIntInRange(raw.score.xmlBytes, 1)) {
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
  if (raw.recording.segments !== undefined && !isValidMeasureSegments(raw.recording.segments, meter)) {
    return { ok: false, message: 'Invalid recording segments in snapshot.' }
  }
  if (!isValidGlobalDelayMs(raw.recording.globalDelayMs)) {
    return { ok: false, message: 'Invalid globalDelayMs in snapshot.' }
  }
  if (!isRecord(raw.recording.audio)) {
    return { ok: false, message: 'Missing recording audio descriptor.' }
  }
  if (raw.recording.audio.kind === 'uploaded') {
    if (
      typeof raw.recording.audio.sha256 !== 'string' ||
      !isValidSha256(raw.recording.audio.sha256)
    ) {
      return { ok: false, message: 'Uploaded recording audio must include a valid sha256 digest.' }
    }
  } else if (raw.recording.audio.kind !== 'silence') {
    return { ok: false, message: 'Invalid recording audio kind.' }
  }

  if (!isRecord(raw.settings)) {
    return { ok: false, message: 'Missing visual settings in snapshot.' }
  }
  const s = raw.settings
  if (s.commentaryLevel !== 'beginner' && s.commentaryLevel !== 'advanced') {
    return { ok: false, message: 'Invalid settings.commentaryLevel.' }
  }
  if (!isFiniteInRange(s.sidebarWidth, 200, 700)) {
    return { ok: false, message: 'Invalid settings.sidebarWidth.' }
  }
  if (!isFiniteInRange(s.beatmapHeight, 15, 80)) {
    return { ok: false, message: 'Invalid settings.beatmapHeight.' }
  }
  if (!isFiniteInRange(s.commentaryFontScale, 0.7, 2.0)) {
    return { ok: false, message: 'Invalid settings.commentaryFontScale.' }
  }
  if (s.commentaryAutoHide !== undefined && typeof s.commentaryAutoHide !== 'boolean') {
    return { ok: false, message: 'Invalid settings.commentaryAutoHide.' }
  }
  if (
    s.commentaryAutoHideSec !== undefined &&
    s.commentaryAutoHideSec !== null &&
    !isFiniteInRange(s.commentaryAutoHideSec, 6, 30)
  ) {
    return { ok: false, message: 'Invalid settings.commentaryAutoHideSec.' }
  }
  if (
    s.overviewStaffPx !== null &&
    s.overviewStaffPx !== undefined &&
    !isFiniteInRange(s.overviewStaffPx, 12, 48)
  ) {
    return { ok: false, message: 'Invalid settings.overviewStaffPx.' }
  }
  if (typeof s.scrollFraming !== 'string' || !VALID_SCROLL_FRAMING_MODES.has(s.scrollFraming)) {
    return { ok: false, message: 'Invalid settings.scrollFraming.' }
  }

  if (raw.editorial !== undefined) {
    if (!isRecord(raw.editorial)) {
      return { ok: false, message: 'Invalid editorial settings.' }
    }
    const ed = raw.editorial
    if (
      ed.presetId !== undefined &&
      (typeof ed.presetId !== 'string' || !VALID_PRESET_IDS.has(ed.presetId))
    ) {
      return { ok: false, message: 'Invalid editorial.presetId.' }
    }
    if (ed.titleCard !== undefined) {
      if (!isRecord(ed.titleCard) || !isFiniteInRange(ed.titleCard.durationSec, 0.5, 15)) {
        return { ok: false, message: 'Invalid editorial.titleCard.durationSec (must be 0.5–15s).' }
      }
      if (
        ed.titleCard.scope !== undefined &&
        ed.titleCard.scope !== 'work' &&
        ed.titleCard.scope !== 'movement'
      ) {
        return { ok: false, message: 'Invalid editorial.titleCard.scope (expected "work" or "movement").' }
      }
      if (
        ed.titleCard.fadeOutSec !== undefined &&
        !isFiniteInRange(ed.titleCard.fadeOutSec, 0, ed.titleCard.durationSec)
      ) {
        return { ok: false, message: 'Invalid editorial.titleCard.fadeOutSec.' }
      }
      for (const field of [
        'composer',
        'workTitle',
        'movementTitle',
        'tempoMarking',
        'recordingCredit',
      ] as const) {
        if (ed.titleCard[field] !== undefined && typeof ed.titleCard[field] !== 'string') {
          return { ok: false, message: `Invalid editorial.titleCard.${field} (must be string).` }
        }
      }
      if (ed.titleCard.scope === 'work') {
        if (typeof ed.titleCard.movementTitle === 'string' && ed.titleCard.movementTitle.trim()) {
          return { ok: false, message: 'Work-level titleCard must not include movementTitle.' }
        }
        if (typeof ed.titleCard.tempoMarking === 'string' && ed.titleCard.tempoMarking.trim()) {
          return { ok: false, message: 'Work-level titleCard must not include tempoMarking.' }
        }
      }
    }
    if (ed.outroCard !== undefined) {
      if (!isRecord(ed.outroCard) || !isFiniteInRange(ed.outroCard.durationSec, 0.5, 15)) {
        return { ok: false, message: 'Invalid editorial.outroCard.durationSec (must be 0.5–15s).' }
      }
      if (
        ed.outroCard.scope !== undefined &&
        ed.outroCard.scope !== 'work' &&
        ed.outroCard.scope !== 'movement'
      ) {
        return { ok: false, message: 'Invalid editorial.outroCard.scope (expected "work" or "movement").' }
      }
      if (
        ed.outroCard.fadeInSec !== undefined &&
        !isFiniteInRange(ed.outroCard.fadeInSec, 0, ed.outroCard.durationSec)
      ) {
        return { ok: false, message: 'Invalid editorial.outroCard.fadeInSec.' }
      }
      for (const field of ['workTitle', 'movementTitle', 'recordingCredit'] as const) {
        if (ed.outroCard[field] !== undefined && typeof ed.outroCard[field] !== 'string') {
          return { ok: false, message: `Invalid editorial.outroCard.${field} (must be string).` }
        }
      }
      if (ed.outroCard.scope === 'work') {
        if (typeof ed.outroCard.movementTitle === 'string' && ed.outroCard.movementTitle.trim()) {
          return { ok: false, message: 'Work-level outroCard must not include movementTitle.' }
        }
      }
    }
    if (ed.attribution !== undefined) {
      if (
        !isRecord(ed.attribution) ||
        typeof ed.attribution.text !== 'string' ||
        ed.attribution.text.trim().length === 0 ||
        ed.attribution.text.length > 200
      ) {
        return { ok: false, message: 'Invalid editorial.attribution.' }
      }
    }
  }

  return { ok: true, snapshot: raw as unknown as RenderSessionSnapshot }
}

function validateScopeObject(rawScope: unknown): { ok: true } | { ok: false; message: string } {
  if (!isRecord(rawScope)) {
    return { ok: false, message: 'Missing export scope.' }
  }
  const kind = rawScope.kind
  if (kind === 'measures') {
    if (
      !isIntInRange(rawScope.firstMeasure, -Number.MAX_SAFE_INTEGER) ||
      !isIntInRange(rawScope.lastMeasure, -Number.MAX_SAFE_INTEGER) ||
      rawScope.firstMeasure > rawScope.lastMeasure
    ) {
      return { ok: false, message: 'Invalid measure range scope.' }
    }
    return { ok: true }
  }
  if (kind === 'preview') {
    if (!isFiniteInRange(rawScope.startSec, 0)) {
      return { ok: false, message: 'Invalid preview startSec.' }
    }
    return { ok: true }
  }
  if (kind === 'full') {
    return { ok: true }
  }
  return { ok: false, message: 'Unsupported scope kind.' }
}

export function validateExportRequest(
  raw: unknown
): { ok: true; request: ExportRequest } | { ok: false; message: string } {
  if (!isRecord(raw) || raw.schemaVersion !== EXPORT_SCHEMA_VERSION) {
    return {
      ok: false,
      message: `ExportRequest must have schemaVersion ${EXPORT_SCHEMA_VERSION}.`,
    }
  }
  if (!isRecord(raw.target)) {
    return { ok: false, message: 'Missing export target.' }
  }
  const target = raw.target
  if (target.kind === 'movement') {
    if (typeof target.sessionId !== 'string' || !isValidSessionId(target.sessionId)) {
      return { ok: false, message: 'Invalid target.sessionId.' }
    }
    const scopeCheck = validateScopeObject(target.scope)
    if (!scopeCheck.ok) return scopeCheck
  } else if (target.kind === 'work') {
    if (typeof target.workId !== 'string' || target.workId.trim().length === 0 || target.workId.length > 128) {
      return { ok: false, message: 'Invalid target.workId.' }
    }
    if (target.workTitle !== undefined && (typeof target.workTitle !== 'string' || target.workTitle.length > 240)) {
      return { ok: false, message: 'Invalid target.workTitle.' }
    }
    if (target.artist !== undefined && (typeof target.artist !== 'string' || target.artist.length > 240)) {
      return { ok: false, message: 'Invalid target.artist.' }
    }
    if (!Array.isArray(target.movements) || target.movements.length === 0 || target.movements.length > 64) {
      return { ok: false, message: 'Work export target requires between 1 and 64 movements.' }
    }
    const seenSessionIds = new Set<string>()
    const seenMovementIds = new Set<string>()
    for (let i = 0; i < target.movements.length; i++) {
      const m = target.movements[i]
      if (!isRecord(m)) {
        return { ok: false, message: `Invalid target.movements[${i}].` }
      }
      if (typeof m.movementId !== 'string' || m.movementId.trim().length === 0 || m.movementId.length > 128) {
        return { ok: false, message: `Invalid target.movements[${i}].movementId.` }
      }
      if (typeof m.sessionId !== 'string' || !isValidSessionId(m.sessionId)) {
        return { ok: false, message: `Invalid target.movements[${i}].sessionId.` }
      }
      if (m.chapterTitle !== undefined && (typeof m.chapterTitle !== 'string' || m.chapterTitle.length > 240)) {
        return { ok: false, message: `Invalid target.movements[${i}].chapterTitle.` }
      }
      if (seenSessionIds.has(m.sessionId)) {
        return { ok: false, message: `Duplicate sessionId "${m.sessionId}" in work export target.` }
      }
      if (seenMovementIds.has(m.movementId)) {
        return { ok: false, message: `Duplicate movementId "${m.movementId}" in work export target.` }
      }
      seenSessionIds.add(m.sessionId)
      seenMovementIds.add(m.movementId)
    }
  } else {
    return { ok: false, message: 'Unsupported target.kind (expected "movement" or "work").' }
  }

  if (raw.resolution !== '1080p' && raw.resolution !== '4k') {
    return { ok: false, message: 'resolution must be 1080p or 4k.' }
  }
  if (raw.supersample !== undefined && typeof raw.supersample !== 'boolean') {
    return { ok: false, message: 'supersample must be a boolean.' }
  }
  if (raw.fps !== 30 && raw.fps !== 60) {
    return { ok: false, message: 'fps must be 30 or 60.' }
  }
  if (!isKnownExportEncoder(raw.encoder)) {
    return { ok: false, message: 'Unsupported video encoder.' }
  }
  if (
    typeof raw.idempotencyKey !== 'string' ||
    raw.idempotencyKey.trim().length < 4 ||
    raw.idempotencyKey.length > 128
  ) {
    return { ok: false, message: 'Invalid idempotencyKey.' }
  }
  if (
    raw.filenameLabel !== undefined &&
    (typeof raw.filenameLabel !== 'string' || raw.filenameLabel.length > 120)
  ) {
    return { ok: false, message: 'Invalid filenameLabel.' }
  }
  if (raw.workers !== undefined && !isIntInRange(raw.workers, 1, 16)) {
    return { ok: false, message: 'workers must be an integer between 1 and 16.' }
  }

  return { ok: true, request: raw as unknown as ExportRequest }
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

export async function ffprobeVideoChunk(
  chunkPath: string,
  expectedWidth: number,
  expectedHeight: number,
  expectedFrameCount: number,
  expectedFps: number,
  expectedCodec: ExportVideoCodec = 'h264',
  expectedTag?: string
): Promise<
  | { ok: true; frameCount: number; durationSec: number; codecSignature: string }
  | { ok: false; message: string }
> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-count_packets',
        '-show_data_hash',
        'sha256',
        '-show_entries',
        'format=duration:stream=codec_type,codec_name,codec_tag_string,profile,level,width,height,pix_fmt,time_base,start_time,nb_read_packets,extradata_hash',
        '-of',
        'json',
        chunkPath,
      ],
      { timeout: 20_000 }
    )
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string }
      streams?: Array<{
        codec_type?: string
        codec_name?: string
        codec_tag_string?: string
        profile?: string
        level?: number | string
        width?: number
        height?: number
        pix_fmt?: string
        time_base?: string
        start_time?: string
        nb_read_packets?: string | number
        extradata_hash?: string
      }>
    }
    const video = parsed.streams?.find((s) => s.codec_type === 'video')
    if (!video || video.codec_name !== expectedCodec) {
      return {
        ok: false,
        message: `Video chunk codec "${video?.codec_name ?? 'missing'}" does not match expected ${expectedCodec}.`,
      }
    }
    if (expectedTag && video.codec_tag_string !== expectedTag) {
      return {
        ok: false,
        message: `Video chunk tag "${video.codec_tag_string ?? 'missing'}" does not match expected ${expectedTag}.`,
      }
    }
    if (video.width !== expectedWidth || video.height !== expectedHeight) {
      return {
        ok: false,
        message: `Chunk dimensions ${video.width}x${video.height} do not match expected ${expectedWidth}x${expectedHeight}.`,
      }
    }
    if (video.pix_fmt !== 'yuv420p') {
      return {
        ok: false,
        message: `Chunk pixel format ${video.pix_fmt ?? 'unknown'} does not match expected yuv420p.`,
      }
    }
    const frameCount = Number(video.nb_read_packets)
    if (!Number.isInteger(frameCount) || frameCount !== expectedFrameCount) {
      return {
        ok: false,
        message: `Chunk frame count ${video.nb_read_packets ?? 'unknown'} does not match expected ${expectedFrameCount}.`,
      }
    }
    const startTime = Number.parseFloat(video.start_time ?? '')
    if (Number.isFinite(startTime) && Math.abs(startTime) > 0.05) {
      return {
        ok: false,
        message: `Chunk start_time ${startTime.toFixed(4)}s exceeds 0.05s tolerance.`,
      }
    }
    const durationSec = Number.parseFloat(parsed.format?.duration ?? '')
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      return { ok: false, message: 'Video chunk has invalid duration.' }
    }
    if (Number.isFinite(expectedFps) && expectedFps > 0) {
      const expectedDurationSec = expectedFrameCount / expectedFps
      const tolSec = Math.max(2 / expectedFps, expectedDurationSec * 0.05)
      if (Math.abs(durationSec - expectedDurationSec) > tolSec) {
        return {
          ok: false,
          message: `Chunk duration ${durationSec.toFixed(3)}s diverged from expected ${expectedDurationSec.toFixed(3)}s.`,
        }
      }
    }
    const extradataHash =
      typeof video.extradata_hash === 'string' ? video.extradata_hash.trim() : ''
    if (extradataHash.length === 0) {
      return {
        ok: false,
        message: 'Video chunk is missing H.264 extradata_hash (SPS/PPS signature).',
      }
    }
    const codecSignature = [
      video.codec_name ?? '',
      video.profile ?? '',
      video.level ?? '',
      video.width ?? '',
      video.height ?? '',
      video.pix_fmt ?? '',
      video.time_base ?? '',
      extradataHash,
    ].join('|')
    return { ok: true, frameCount, durationSec, codecSignature }
  } catch (err) {
    return {
      ok: false,
      message: `Video chunk validation failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export interface FfprobeOutputMp4Options {
  expectedFrameCount?: number
  expectedFps?: number
  verifyTimestamps?: boolean
  expectedCodec?: ExportVideoCodec
  expectedTag?: string
  allowChapters?: boolean
}

export async function ffprobeOutputMp4(
  mp4Path: string,
  expectedWidth: number,
  expectedHeight: number,
  expectedDurationSec: number,
  opts?: FfprobeOutputMp4Options
): Promise<{ ok: true; durationSec: number } | { ok: false; message: string }> {
  try {
    const checkFrameCount = opts?.expectedFrameCount !== undefined
    const probeArgs = ['-v', 'error', '-protocol_whitelist', 'file']
    if (checkFrameCount) {
      probeArgs.push('-count_packets')
    }
    probeArgs.push(
      '-show_entries',
      checkFrameCount
        ? 'format=duration:stream=codec_type,codec_name,codec_tag_string,width,height,pix_fmt,sample_rate,channels,nb_read_packets:chapter=id'
        : 'format=duration:stream=codec_type,codec_name,codec_tag_string,width,height,pix_fmt,sample_rate,channels:chapter=id',
      '-of',
      'json',
      mp4Path
    )

    const { stdout } = await execFileAsync('ffprobe', probeArgs, { timeout: 20_000 })
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string }
      chapters?: Array<{ id?: number }>
      streams?: Array<{
        codec_type?: string
        codec_name?: string
        codec_tag_string?: string
        width?: number
        height?: number
        pix_fmt?: string
        sample_rate?: string | number
        channels?: number
        nb_read_packets?: string | number
      }>
    }
    const unexpectedStreams = (parsed.streams ?? []).filter(
      (s) =>
        s.codec_type !== 'video' &&
        s.codec_type !== 'audio' &&
        !(opts?.allowChapters && s.codec_type === 'data')
    )
    if (unexpectedStreams.length > 0) {
      return {
        ok: false,
        message: `Output MP4 contains unexpected non-AV stream(s): ${unexpectedStreams.map((s) => s.codec_type ?? 'unknown').join(', ')}.`,
      }
    }
    if (!opts?.allowChapters && Array.isArray(parsed.chapters) && parsed.chapters.length > 0) {
      return {
        ok: false,
        message: `Output MP4 contains ${parsed.chapters.length} unexpected chapter(s).`,
      }
    }
    const video = parsed.streams?.find((s) => s.codec_type === 'video')
    const audio = parsed.streams?.find((s) => s.codec_type === 'audio')
    const expectedCodec: ExportVideoCodec = opts?.expectedCodec ?? 'h264'
    if (!video || video.codec_name !== expectedCodec) {
      return {
        ok: false,
        message: `Output MP4 video codec "${video?.codec_name ?? 'missing'}" does not match expected ${expectedCodec}.`,
      }
    }
    if (opts?.expectedTag && video.codec_tag_string !== opts.expectedTag) {
      return {
        ok: false,
        message: `Output MP4 video tag "${video.codec_tag_string ?? 'missing'}" does not match expected ${opts.expectedTag}.`,
      }
    }
    if (video.width !== expectedWidth || video.height !== expectedHeight) {
      return {
        ok: false,
        message: `Output dimensions ${video.width}x${video.height} do not match expected ${expectedWidth}x${expectedHeight}.`,
      }
    }
    if (checkFrameCount) {
      const actualFrameCount = Number(video.nb_read_packets)
      if (!Number.isInteger(actualFrameCount) || actualFrameCount !== opts.expectedFrameCount) {
        return {
          ok: false,
          message: `Output video frame count ${video.nb_read_packets ?? 'unknown'} does not match expected ${opts.expectedFrameCount}.`,
        }
      }
    }
    if (!audio || audio.codec_name !== 'aac') {
      return { ok: false, message: 'Output MP4 is missing an AAC audio stream.' }
    }
    const audioSampleRate = Number(audio.sample_rate)
    if (Number.isFinite(audioSampleRate) && audioSampleRate !== 48_000) {
      return {
        ok: false,
        message: `Output audio sample rate ${audio.sample_rate} does not match canonical 48000 Hz.`,
      }
    }
    if (audio.channels !== undefined && audio.channels !== 2) {
      return {
        ok: false,
        message: `Output audio channel count ${audio.channels} does not match canonical stereo (2).`,
      }
    }
    const actualDur = Number.parseFloat(parsed.format?.duration ?? '')
    const durationTolSec = opts?.expectedFps
      ? Math.max(0.5, 4 / opts.expectedFps + 0.25)
      : 0.75
    if (!Number.isFinite(actualDur) || Math.abs(actualDur - expectedDurationSec) > durationTolSec) {
      return {
        ok: false,
        message: `Output duration ${actualDur}s diverged from expected ${expectedDurationSec.toFixed(2)}s (tolerance ${durationTolSec.toFixed(2)}s).`,
      }
    }

    if (opts?.verifyTimestamps && opts.expectedFps !== undefined) {
      const fps = opts.expectedFps
      if (!Number.isFinite(fps) || fps <= 0) {
        return { ok: false, message: 'Invalid expectedFps for timestamp verification.' }
      }
      const { stdout: packetStdout } = await execFileAsync(
        'ffprobe',
        [
          '-v',
          'error',
          '-protocol_whitelist',
          'file',
          '-select_streams',
          'v:0',
          '-show_entries',
          'packet=pts,dts,pts_time',
          '-of',
          'csv=p=0',
          mp4Path,
        ],
        { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }
      )
      const lines = packetStdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)

      if (lines.length === 0) {
        return { ok: false, message: 'Output MP4 contains no video packets.' }
      }
      if (opts.expectedFrameCount !== undefined && lines.length !== opts.expectedFrameCount) {
        return {
          ok: false,
          message: `Output MP4 video packet count ${lines.length} does not match expected ${opts.expectedFrameCount}.`,
        }
      }

      // ffprobe emits packet fields in AVPacket struct order: pts, pts_time, dts
      const ptsTimes: number[] = []
      let prevDts: number | null = null
      for (let i = 0; i < lines.length; i++) {
        const [ptsRaw = '', ptsTimeRaw = '', dtsRaw = ''] = lines[i].split(',')
        const ptsInt = ptsRaw.trim() ? Number(ptsRaw.trim()) : Number.NaN
        const ptsTime = ptsTimeRaw.trim() ? Number(ptsTimeRaw.trim()) : Number.NaN
        const dts = dtsRaw.trim() ? Number(dtsRaw.trim()) : Number.NaN
        if (!Number.isInteger(ptsInt) || !Number.isFinite(ptsTime) || !Number.isInteger(dts)) {
          return {
            ok: false,
            message: `Invalid video packet timestamp at index ${i}: "${lines[i]}".`,
          }
        }
        if (prevDts !== null && dts <= prevDts) {
          return {
            ok: false,
            message: `Non-monotonic video DTS at packet ${i}: ${dts} <= ${prevDts}.`,
          }
        }
        prevDts = dts
        ptsTimes.push(ptsTime)
      }

      ptsTimes.sort((a, b) => a - b)
      const tolSec = 0.5 / fps
      const minStepSec = 0.5 / fps
      const maxStepSec = 1.5 / fps
      if (Math.abs(ptsTimes[0]) > tolSec) {
        return {
          ok: false,
          message: `Output MP4 first video PTS ${ptsTimes[0]}s exceeds tolerance ${tolSec.toFixed(6)}s from 0.`,
        }
      }
      for (let k = 0; k < ptsTimes.length; k++) {
        const pts = ptsTimes[k]
        if (k > 0) {
          const prevPts = ptsTimes[k - 1]
          const delta = pts - prevPts
          if (delta <= 0) {
            return {
              ok: false,
              message: `Output MP4 video PTS is not strictly increasing at frame ${k}: ${pts.toFixed(6)}s <= ${prevPts.toFixed(6)}s.`,
            }
          }
          if (delta < minStepSec || delta > maxStepSec) {
            return {
              ok: false,
              message: `Output MP4 video PTS spacing at frame ${k} (${delta.toFixed(6)}s) is outside [${minStepSec.toFixed(6)}s, ${maxStepSec.toFixed(6)}s].`,
            }
          }
        }
        const expectedPts = k / fps
        if (Math.abs(pts - expectedPts) > tolSec) {
          return {
            ok: false,
            message: `Output MP4 video PTS drift at frame ${k}: got ${pts.toFixed(6)}s, expected ${expectedPts.toFixed(6)}s (tolerance ${tolSec.toFixed(6)}s).`,
          }
        }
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

export interface ProbedChapter {
  startSec: number
  endSec: number
  title: string
}

export async function ffprobeChapters(
  mp4Path: string
): Promise<{ ok: true; chapters: ProbedChapter[] } | { ok: false; message: string }> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-show_chapters',
        '-of',
        'json',
        mp4Path,
      ],
      { timeout: 15_000 }
    )
    const parsed = JSON.parse(stdout) as {
      chapters?: Array<{
        start_time?: string
        end_time?: string
        tags?: { title?: string }
      }>
    }
    const chapters: ProbedChapter[] = (parsed.chapters ?? []).map((ch) => ({
      startSec: Number.parseFloat(ch.start_time ?? '0'),
      endSec: Number.parseFloat(ch.end_time ?? '0'),
      title: ch.tags?.title ?? '',
    }))
    return { ok: true, chapters }
  } catch (err) {
    return {
      ok: false,
      message: `ffprobe chapters failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export async function verifyChapteredMp4Chapters(
  mp4Path: string,
  expected: ReadonlyArray<{ title: string; startSec: number; endSec: number }>,
  fps: number
): Promise<{ ok: true; chapters: ProbedChapter[] } | { ok: false; message: string }> {
  const probed = await ffprobeChapters(mp4Path)
  if (!probed.ok) return probed
  if (probed.chapters.length !== expected.length) {
    return {
      ok: false,
      message: `Expected ${expected.length} chapter(s), got ${probed.chapters.length}.`,
    }
  }
  const tolSec = Math.max(0.05, 2 / Math.max(1, fps))
  for (let i = 0; i < expected.length; i++) {
    const exp = expected[i]
    const act = probed.chapters[i]
    if (act.title !== exp.title) {
      return {
        ok: false,
        message: `Chapter ${i} title mismatch: expected "${exp.title}", got "${act.title}".`,
      }
    }
    if (Math.abs(act.startSec - exp.startSec) > tolSec) {
      return {
        ok: false,
        message: `Chapter ${i} startSec mismatch: expected ${exp.startSec.toFixed(3)}s, got ${act.startSec.toFixed(3)}s (tol ${tolSec.toFixed(3)}s).`,
      }
    }
    if (Math.abs(act.endSec - exp.endSec) > tolSec) {
      return {
        ok: false,
        message: `Chapter ${i} endSec mismatch: expected ${exp.endSec.toFixed(3)}s, got ${act.endSec.toFixed(3)}s (tol ${tolSec.toFixed(3)}s).`,
      }
    }
  }
  return { ok: true, chapters: probed.chapters }
}
