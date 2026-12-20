// @vitest-environment node
import { execFile, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { validateHeaderValue } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isAllowedCaptureRequestUrl,
  shouldAttachWorkerToken,
} from '../../server/export/browserDriver'
import {
  buildEncoderProbeArgs,
  probeEncoderRuntime,
  probeExportHealth,
  probeFfmpegCapabilities,
  resetEncoderProbeCacheForTests,
} from '../../server/export/capabilities'
import { CheckpointStore, chunkFilename } from '../../server/export/checkpointStore'
import { computeRenderFingerprint, runExportWorker } from '../../server/export/exportWorker'
import {
  buildCanonicalAudioFilter,
  buildFfmpegVideoOnlyChunkArgs,
  buildMuxChunksArgs,
  getFfmpegVersion,
  muxChunksWithAudio,
  startFfmpegChunkPipe,
} from '../../server/export/ffmpeg'
import { ExportJobManager } from '../../server/export/jobManager'
import {
  acquireExportStoreLock,
  DURABLE_JOB_RECORD_VERSION,
  JobStore,
  RESUMABLE_RETENTION_MS,
  type DurableJobRecord,
} from '../../server/export/jobStore'
import {
  buildContentDisposition,
  buildExportFilename,
  getStagingPartPath,
  publishMp4Atomically,
  resolveExportPaths,
  resolveExportPathsAsync,
  resolveSafeArtifactPath,
  sanitizeSlugSegment,
} from '../../server/export/outputStore'
import { SessionStore } from '../../server/export/sessionStore'
import {
  ffprobeOutputMp4,
  ffprobeVideoChunk,
  validateExportRequest,
  validateRenderSessionSnapshot,
} from '../../server/export/validation'
import {
  isExportApiUrl,
  isRequestTargetingProtectedExportDir,
  resolveLoopbackOriginFromAddress,
} from '../../server/exportPlugin'
import {
  createLocalSecurityContext,
  isAuthorizedLocalRequest,
  mintWorkerCapability,
  parseCookies,
  revokeWorkerCapability,
  verifyCsrfRequest,
  verifyWorkerCapability,
} from '../../server/localRequest'
import { resolveSafeExternalWorkFile } from '../../server/worksPlugin'
import type { CaptureRequest, ExportJob, FramePlan, RenderSessionSnapshot } from '../export/contracts'
import {
  computeCanonicalAudioBounds,
  partitionFramePlan,
  type FrameChunk,
} from '../export/framePlan'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function mockReq(opts: {
  remoteAddress?: string
  host?: string
  origin?: string
  headers?: Record<string, string>
}): IncomingMessage {
  return {
    socket: { remoteAddress: opts.remoteAddress ?? '127.0.0.1' },
    headers: {
      host: opts.host ?? 'localhost:5173',
      ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
      ...(opts.headers ?? {}),
    },
  } as unknown as IncomingMessage
}

function makePlan(opts: {
  startSec?: number
  durationSec: number
  fps?: 30 | 60
  width?: 1920 | 3840
  height?: 1080 | 2160
  introFrames?: number
  outroFrames?: number
  introFadeOutFrames?: number
  outroFadeInFrames?: number
}): FramePlan {
  const fps = opts.fps ?? 30
  const startSec = opts.startSec ?? 0
  const introFrames = opts.introFrames ?? 0
  const outroFrames = opts.outroFrames ?? 0
  const scoreFrames = Math.max(1, Math.ceil(opts.durationSec * fps - 1e-6))
  const frameCount = introFrames + scoreFrames + outroFrames
  const samplesPerFrame = 48_000 / fps
  const introAudioSamples = introFrames * samplesPerFrame
  const scoreAudioCap = scoreFrames * samplesPerFrame
  const outputAudioSamples = frameCount * samplesPerFrame
  const outputWidth = opts.width ?? 1920
  const outputHeight = opts.height ?? 1080
  return {
    startSec,
    endSec: startSec + opts.durationSec,
    fps,
    introFrames,
    scoreFrames,
    outroFrames,
    introFadeOutFrames: opts.introFadeOutFrames ?? 0,
    outroFadeInFrames: opts.outroFadeInFrames ?? 0,
    frameCount,
    viewportWidth: 1920,
    viewportHeight: 1080,
    deviceScaleFactor: outputWidth === 3840 ? 2 : 1,
    outputWidth,
    outputHeight,
    introAudioSamples,
    sourceAudioSamples: Math.min(Math.max(1, Math.round(opts.durationSec * 48_000)), scoreAudioCap),
    outputAudioSamples,
    outputDurationSec: frameCount / fps,
  }
}

function makeMinimalSnapshot(
  xml: string,
  audioKind: 'silence' | 'uploaded' = 'silence',
  audioSha256?: string
): RenderSessionSnapshot {
  return {
    schemaVersion: 4,
    locale: 'en',
    movement: {
      work: { workId: 'w', title: 'Test Work', composer: 'Composer' },
      movementId: 'm1',
      title: 'I. Test',
      tempoMarking: '',
      keySignature: 'C',
      timeSignature: '4/4',
      meter: { numerator: 4, denominator: 4, totalMeasures: 4 },
      enabledPlugins: ['score-verovio'],
      scoreMeasureOffset: 0,
      partLabels: { P1: 'Violin' },
      form: [],
      motifs: [],
      commentary: [],
      beatmapFamilies: [],
      beatmapEvents: [],
      lyrics: [],
    },
    score: {
      edition: 'study',
      mode: 'scroll',
      source: 'external',
      xmlSha256: crypto.createHash('sha256').update(xml).digest('hex'),
      xmlBytes: Buffer.byteLength(xml),
      normalizedForDisplay: true,
    },
    recording: {
      id: 'rec-1',
      label: 'Click Track',
      durationSec: 5,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 7680, m: 4, beat: 4, timeSec: 5 },
      ],
      globalDelayMs: 0,
      audio:
        audioKind === 'uploaded'
          ? { kind: 'uploaded', sha256: audioSha256 ?? '0'.repeat(64) }
          : { kind: 'silence' },
    },
    settings: {
      overviewStaffPx: null,
      commentaryLevel: 'beginner',
      activeMotifId: null,
      showMotifOverlay: true,
      sidebarOpen: false,
      sidebarWidth: 360,
      beatmapOpen: false,
      beatmapHeight: 68,
      beatmapColorBy: 'family',
      commentaryFontScale: 1,
      lyricsOpen: false,
      scrollFraming: 'directed',
    },
    createdAt: new Date().toISOString(),
  }
}

function createSealedSession(
  sessionsDir: string,
  xml = '<score-partwise version="3.1"/>',
  audioBuf?: Buffer
) {
  const store = new SessionStore(sessionsDir)
  const audioSha = audioBuf ? crypto.createHash('sha256').update(audioBuf).digest('hex') : undefined
  const snapshot = makeMinimalSnapshot(xml, audioBuf ? 'uploaded' : 'silence', audioSha)
  const session = store.create(snapshot)
  fs.writeFileSync(session.scorePath, xml)
  session.hasScore = true
  if (audioBuf) {
    fs.writeFileSync(session.audioPath, audioBuf)
    session.hasAudio = true
  }
  expect(store.seal(session.sessionId).ok).toBe(true)
  return { store, session, snapshot }
}

const FFMPEG_PROBE = (() => {
  const enc = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf-8', timeout: 5000 })
  const probe = spawnSync('ffprobe', ['-version'], { encoding: 'utf-8', timeout: 5000 })
  const out = enc.status === 0 ? enc.stdout : ''
  return {
    available: enc.status === 0 && probe.status === 0 && /\blibx264\b/.test(out),
    hasMp3: /\blibmp3lame\b/.test(out),
    hasFlac: /\bflac\b/.test(out),
  }
})()

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rowLen = 1 + width * 3
  const row = Buffer.alloc(rowLen)
  for (let x = 0; x < width; x++) {
    const off = 1 + x * 3
    row[off] = r
    row[off + 1] = g
    row[off + 2] = b
  }
  const raw = Buffer.allocUnsafe(rowLen * height)
  for (let y = 0; y < height; y++) row.copy(raw, y * rowLen)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function makeClickTrackWav44100(durationSec: number, clickTimesSec: readonly number[]): Buffer {
  const sr = 44_100
  const totalSamples = Math.round(durationSec * sr)
  const dataBytes = totalSamples * 4
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(2, 22)
  buf.writeUInt32LE(sr, 24)
  buf.writeUInt32LE(sr * 4, 28)
  buf.writeUInt16LE(4, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)

  const radius = Math.round(0.002 * sr)
  for (const tSec of clickTimesSec) {
    const center = Math.round(tSec * sr)
    for (let offset = -radius; offset <= radius; offset++) {
      const idx = center + offset
      if (idx < 0 || idx >= totalSamples) continue
      const win = 0.5 * (1 + Math.cos((Math.PI * offset) / radius))
      const val = Math.round(0.9 * 32767 * win * Math.cos((2 * Math.PI * 2500 * offset) / sr))
      const byteOff = 44 + idx * 4
      buf.writeInt16LE(val, byteOff)
      buf.writeInt16LE(val, byteOff + 2)
    }
  }
  return buf
}

async function decodeMp4Audio48kMono(mp4Path: string): Promise<Float32Array> {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-i', mp4Path, '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1'],
    { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: 20_000 }
  )
  const buf = Buffer.from(stdout)
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
}

function measureClickSecNear(pcm48k: Float32Array, expectedSec: number): number {
  const sr = 48_000
  const center = Math.round(expectedSec * sr)
  const lo = Math.max(0, center - Math.round(0.25 * sr))
  const hi = Math.min(pcm48k.length - 1, center + Math.round(0.25 * sr))
  let peakIdx = lo
  let peakAbs = -1
  for (let i = lo; i <= hi; i++) {
    const v = Math.abs(pcm48k[i])
    if (v > peakAbs) {
      peakAbs = v
      peakIdx = i
    }
  }
  expect(peakAbs).toBeGreaterThan(0.2)
  const wLo = Math.max(0, peakIdx - Math.round(0.005 * sr))
  const wHi = Math.min(pcm48k.length - 1, peakIdx + Math.round(0.005 * sr))
  let num = 0
  let den = 0
  for (let i = wLo; i <= wHi; i++) {
    const e = pcm48k[i] * pcm48k[i]
    num += i * e
    den += e
  }
  return (den > 0 ? num / den : peakIdx) / sr
}

async function encodeAndCommitRealChunk(
  cpStore: CheckpointStore,
  jobId: string,
  plan: FramePlan,
  chunk: FrameChunk,
  png: Buffer,
  signal: AbortSignal
): Promise<string> {
  const tmpPath = cpStore.chunkTempPath(jobId, chunk.index)
  const pipe = startFfmpegChunkPipe({ plan, chunk, encoder: 'libx264', outputChunkTmpPath: tmpPath })
  for (let i = 0; i < chunk.frameCount; i++) await pipe.writeFrame(png, signal)
  await pipe.finish(signal)
  const probe = await ffprobeVideoChunk(tmpPath, plan.outputWidth, plan.outputHeight, chunk.frameCount, plan.fps)
  expect(probe.ok, probe.ok ? '' : probe.message).toBe(true)
  const sig = probe.ok ? probe.codecSignature : ''
  cpStore.commitChunk({ jobId, chunk, tmpFilePath: tmpPath, codecSignature: sig })
  return sig
}

describe('server/localRequest security boundary', () => {
  it('enforces loopback, exact host port, same-origin, CSRF, and worker capability tokens', () => {
    const ctx = createLocalSecurityContext(() => 5173)

    expect(isAuthorizedLocalRequest(mockReq({}), ctx).ok).toBe(true)
    expect(isAuthorizedLocalRequest(mockReq({ remoteAddress: '10.0.0.5' }), ctx).ok).toBe(false)
    expect(isAuthorizedLocalRequest(mockReq({ host: 'evil.local:5173' }), ctx).ok).toBe(false)
    expect(isAuthorizedLocalRequest(mockReq({ host: 'localhost:9999' }), ctx).ok).toBe(false)
    expect(isAuthorizedLocalRequest(mockReq({ host: 'localhost' }), ctx).ok).toBe(false)
    expect(isAuthorizedLocalRequest(mockReq({ host: 'localhost:5173', origin: 'http://evil.com' }), ctx).ok).toBe(false)
    expect(isAuthorizedLocalRequest(mockReq({ host: 'localhost:5173', origin: 'http://localhost:5173' }), ctx).ok).toBe(true)

    expect(verifyCsrfRequest(mockReq({}), ctx).ok).toBe(false)
    expect(
      verifyCsrfRequest(
        mockReq({ headers: { 'x-fermata-csrf': ctx.csrfSecret, cookie: `fermata_export_csrf=${ctx.csrfSecret}` } }),
        ctx
      ).ok
    ).toBe(true)

    const tok = mintWorkerCapability(ctx, 'ses_abc123456789')
    expect(verifyWorkerCapability(mockReq({ headers: { 'x-fermata-worker-token': tok } }), ctx, 'ses_abc123456789').ok).toBe(true)
    expect(verifyWorkerCapability(mockReq({ headers: { 'x-fermata-worker-token': tok } }), ctx, 'ses_other_session').ok).toBe(false)
    revokeWorkerCapability(ctx, tok)
    expect(verifyWorkerCapability(mockReq({ headers: { 'x-fermata-worker-token': tok } }), ctx, 'ses_abc123456789').ok).toBe(false)
  })

  it('guards parseCookies against malformed percent-encoding and fails closed on malformed CSRF cookie', () => {
    const ctx = createLocalSecurityContext(() => 5173)
    const parsed = parseCookies(`bad=%E0%A4%A; fermata_export_csrf=${ctx.csrfSecret}`)
    expect(parsed.bad).toBeUndefined()
    expect(parsed.fermata_export_csrf).toBe(ctx.csrfSecret)

    expect(
      verifyCsrfRequest(
        mockReq({ headers: { 'x-fermata-csrf': ctx.csrfSecret, cookie: `broken=%ZZ; fermata_export_csrf=${ctx.csrfSecret}` } }),
        ctx
      ).ok
    ).toBe(true)
    expect(
      verifyCsrfRequest(
        mockReq({
          headers: {
            'x-fermata-csrf': ctx.csrfSecret,
            cookie: `fermata_export_csrf=${ctx.csrfSecret}; fermata_export_csrf=%ZZ`,
          },
        }),
        ctx
      ).ok
    ).toBe(false)
  })

  it('restricts capture requests to exact local origin and worker tokens to the two exact session GET URLs', () => {
    const origin = 'http://localhost:5173'
    const sid = 'ses_abc123456789'

    expect(isAllowedCaptureRequestUrl(`${origin}/?renderSession=${sid}`, origin)).toBe(true)
    expect(isAllowedCaptureRequestUrl('data:font/woff2;base64,AAA', origin)).toBe(true)
    expect(isAllowedCaptureRequestUrl('https://fonts.googleapis.com/css2?family=Noto', origin)).toBe(false)
    expect(isAllowedCaptureRequestUrl('http://localhost:5174/api/export/render/ses_abc', origin)).toBe(false)

    expect(shouldAttachWorkerToken(`${origin}/api/export/render/${sid}`, 'GET', origin, sid)).toBe(true)
    expect(shouldAttachWorkerToken(`${origin}/api/export/render/${sid}/score`, 'GET', origin, sid)).toBe(true)
    expect(shouldAttachWorkerToken(`${origin}/api/export/render/${sid}`, 'POST', origin, sid)).toBe(false)
    expect(shouldAttachWorkerToken(`${origin}/api/export/render/${sid}/other`, 'GET', origin, sid)).toBe(false)
    expect(shouldAttachWorkerToken(`${origin}/api/export/render/${sid}?q=1`, 'GET', origin, sid)).toBe(false)
    expect(shouldAttachWorkerToken(`${origin}/api/export/render/ses_other_99999`, 'GET', origin, sid)).toBe(false)
  })
})

describe('server/export/outputStore', () => {
  it('sanitizes filenames against traversal and Windows reserved names', () => {
    expect(sanitizeSlugSegment('../../etc/passwd', 'fallback')).toBe('etc-passwd')
    expect(sanitizeSlugSegment('CON', 'fallback')).toBe('fallback')
    expect(sanitizeSlugSegment('..', 'fallback')).toBe('fallback')

    const fn = buildExportFilename({
      workTitle: 'Mahler: Symphony No. 2 / Mvt. 2',
      scope: { kind: 'measures', firstMeasure: 1, lastMeasure: 32 },
      resolution: '1080p',
      fps: 60,
      jobId: 'exp_abc123',
    })
    expect(fn).toMatch(/\.mp4$/)
    expect(fn).not.toMatch(/[/\\:]/)
  })

  it('publishes atomically without overwriting and rejects symlink escapes', () => {
    const dir = makeTempDir('fermata-out-')
    const outside = makeTempDir('fermata-outside-')
    const part = path.join(dir, '.job1.mp4.part')
    const final = path.join(dir, 'render.mp4')
    fs.writeFileSync(part, 'fake-mp4')

    publishMp4Atomically(part, final)
    expect(fs.existsSync(final)).toBe(true)
    expect(fs.existsSync(part)).toBe(false)

    const part2 = path.join(dir, '.job2.mp4.part')
    fs.writeFileSync(part2, 'new-mp4')
    expect(() => publishMp4Atomically(part2, final)).toThrow()

    expect(resolveSafeArtifactPath(dir, 'render.mp4')).toBe(fs.realpathSync(final))
    expect(resolveSafeArtifactPath(dir, '../escape.mp4')).toBeNull()

    const secret = path.join(outside, 'secret.mp4')
    fs.writeFileSync(secret, 'secret')
    fs.symlinkSync(secret, path.join(dir, 'link.mp4'))
    expect(resolveSafeArtifactPath(dir, 'link.mp4')).toBeNull()
  })

  it('rejects FERMATA_EXPORTS_DIR overlapping web/public, web/dist, or symlinked web/src', async () => {
    const repo = makeTempDir('fermata-repo-')
    const webRoot = path.join(repo, 'web')
    fs.mkdirSync(path.join(webRoot, 'public'), { recursive: true })
    fs.mkdirSync(path.join(webRoot, 'dist'), { recursive: true })
    fs.mkdirSync(path.join(webRoot, 'src'), { recursive: true })
    const symToSrc = path.join(repo, 'sym-to-src')
    fs.symlinkSync(path.join(webRoot, 'src'), symToSrc)

    const prev = process.env.FERMATA_EXPORTS_DIR
    try {
      process.env.FERMATA_EXPORTS_DIR = path.join(webRoot, 'public', 'exports')
      expect(() => resolveExportPaths(webRoot)).toThrow(/web\/public/)
      process.env.FERMATA_EXPORTS_DIR = path.join(webRoot, 'dist', 'exports')
      expect(() => resolveExportPaths(webRoot)).toThrow(/web\/dist/)
      process.env.FERMATA_EXPORTS_DIR = symToSrc
      await expect(resolveExportPathsAsync(webRoot)).rejects.toThrow(/must not overlap web\/src/i)
    } finally {
      if (prev === undefined) delete process.env.FERMATA_EXPORTS_DIR
      else process.env.FERMATA_EXPORTS_DIR = prev
    }
  })

  it('rejects symlink escapes inside external works directories', () => {
    const extWorks = makeTempDir('fermata-ext-works-')
    const outside = makeTempDir('fermata-outside-work-')
    const workDir = path.join(extWorks, 'mahler-2')
    fs.mkdirSync(workDir, { recursive: true })
    const realFile = path.join(workDir, 'work.json')
    fs.writeFileSync(realFile, '{}')
    const secretFile = path.join(outside, 'secret.txt')
    fs.writeFileSync(secretFile, 'secret')
    fs.symlinkSync(secretFile, path.join(workDir, 'leak.json'))

    expect(resolveSafeExternalWorkFile(extWorks, 'mahler-2/work.json')).toBe(fs.realpathSync(realFile))
    expect(resolveSafeExternalWorkFile(extWorks, 'mahler-2/leak.json')).toBeNull()
    expect(resolveSafeExternalWorkFile(extWorks, 'mahler-2/../outside.json')).toBeNull()
  })
})

function makeJob(overrides: Partial<ExportJob> & { id: string }): ExportJob {
  return {
    status: 'rendering',
    targetKind: 'movement',
    resolution: '1080p',
    fps: 30,
    encoder: 'libx264',
    scope: { kind: 'full' },
    workTitle: 'Test Work',
    recordingLabel: 'Rec',
    createdAt: '2026-12-16T00:00:00.000Z',
    progress: { totalFrames: 300, capturedFrames: 100, submittedFrames: 100, percentage: 33 },
    ...overrides,
  }
}

describe('server/export/jobStore recovery & validation & ffmpeg args', () => {
  it('marks in-flight jobs interrupted on restart and keeps valid completed artifacts', () => {
    const root = makeTempDir('fermata-jobs-')
    const exportsDir = path.join(root, 'exports')
    fs.mkdirSync(exportsDir, { recursive: true })
    fs.writeFileSync(path.join(exportsDir, 'done.mp4'), 'mp4-bytes')

    const store = new JobStore(path.join(root, 'jobs'), exportsDir)
    store.saveAtomic(makeJob({ id: 'exp_running_1' }))
    store.saveAtomic(
      makeJob({
        id: 'exp_done_1',
        status: 'completed',
        createdAt: '2026-12-16T00:01:00.000Z',
        artifact: { filename: 'done.mp4', bytes: 9, durationSec: 10, downloadUrl: '/api/export/jobs/exp_done_1/download' },
      })
    )

    const recovered = store.loadAndRecover()
    expect(recovered.find((j) => j.id === 'exp_running_1')?.status).toBe('interrupted')
    expect(recovered.find((j) => j.id === 'exp_running_1')?.error?.code).toBe('SERVER_INTERRUPTED')
    expect(recovered.find((j) => j.id === 'exp_done_1')?.status).toBe('completed')
    expect(recovered.find((j) => j.id === 'exp_done_1')?.artifact?.filename).toBe('done.mp4')
  })

  it('rejects path-traversal job IDs on recovery and preserves unrelated .mp4.part files', () => {
    const root = makeTempDir('fermata-jobs-sec-')
    const jobsDir = path.join(root, 'jobs')
    const exportsDir = path.join(root, 'exports')
    fs.mkdirSync(jobsDir, { recursive: true })
    fs.mkdirSync(exportsDir, { recursive: true })

    const userPart = path.join(exportsDir, 'interview.mp4.part')
    fs.writeFileSync(userPart, 'user-data')
    const fermataPart = getStagingPartPath(exportsDir, 'exp_interrupted_1')
    fs.writeFileSync(fermataPart, 'partial')

    fs.writeFileSync(
      path.join(jobsDir, 'exp_malicious_1.json'),
      JSON.stringify({
        recordVersion: DURABLE_JOB_RECORD_VERSION,
        phase: 'rendering',
        job: { id: '../../escape', status: 'rendering', createdAt: '2026-12-16T00:00:00.000Z' },
      })
    )
    fs.writeFileSync(
      path.join(jobsDir, 'exp_legacy_v1.json'),
      JSON.stringify({ id: 'exp_legacy_v1', status: 'rendering', createdAt: '2026-12-16T00:00:00.000Z' })
    )
    fs.writeFileSync(
      path.join(jobsDir, 'exp_interrupted_1.json'),
      JSON.stringify({
        recordVersion: DURABLE_JOB_RECORD_VERSION,
        phase: 'rendering',
        job: makeJob({ id: 'exp_interrupted_1' }),
      })
    )

    const recovered = new JobStore(jobsDir, exportsDir).loadAndRecover()
    expect(recovered.map((j) => j.id)).toEqual(['exp_interrupted_1'])
    expect(fs.existsSync(userPart)).toBe(true)
    expect(fs.existsSync(fermataPart)).toBe(false)
    expect(fs.existsSync(path.join(root, 'escape.json'))).toBe(false)
  })

  it('produces valid RFC 5987 Content-Disposition headers and resolves IPv6/IPv4 loopback origins', () => {
    const header = buildContentDisposition('马勒第二交响曲_full_1080p60_abc123.mp4')
    expect(() => validateHeaderValue('Content-Disposition', header)).not.toThrow()
    expect(header).toContain("filename*=UTF-8''")
    expect(resolveLoopbackOriginFromAddress({ address: '::1', family: 'IPv6', port: 5173 }, 5173)).toBe('http://[::1]:5173')
    expect(resolveLoopbackOriginFromAddress({ address: '127.0.0.1', family: 'IPv4', port: 5199 }, 5173)).toBe('http://127.0.0.1:5199')
    expect(resolveLoopbackOriginFromAddress({ address: '::', family: 'IPv6', port: 5173 }, 5173)).toBe('http://localhost:5173')
  })

  it('builds authoritative video-chunk and concat-mux ffmpeg argv without -shortest', () => {
    const plan = makePlan({ startSec: 5, durationSec: 10, fps: 60 })
    const chunk: FrameChunk = { index: 0, startFrame: 0, endFrame: 600, frameCount: 600, startSec: 5, durationSec: 10 }
    const chunkArgs = buildFfmpegVideoOnlyChunkArgs({ plan, chunk, encoder: 'libx264', outputChunkTmpPath: '/tmp/chunk-0000.mp4.tmp' })
    expect(chunkArgs).toEqual(expect.arrayContaining(['image2pipe', '-an', 'libx264', '-bf', '0']))
    expect(chunkArgs).not.toContain('-shortest')

    const realMux = buildMuxChunksArgs({ plan, concatListPath: '/tmp/concat.txt', audioPath: '/tmp/audio.flac', outputPartPath: '/tmp/out.mp4.part' })
    expect(realMux).toEqual(expect.arrayContaining(['-f', 'concat', '-protocol_whitelist', 'file', '+faststart', '-map_chapters', '-map_metadata']))
    expect(realMux[realMux.indexOf('-map_chapters') + 1]).toBe('-1')
    expect(realMux[realMux.indexOf('-map_metadata') + 1]).toBe('-1')
    expect(realMux).not.toContain('-shortest')

    const silentMux = buildMuxChunksArgs({ plan, concatListPath: '/tmp/concat.txt', audioPath: null, outputPartPath: '/tmp/out.mp4.part' })
    expect(silentMux).toEqual(expect.arrayContaining(['anullsrc=r=48000:cl=stereo', '-c:v', 'copy', '-map_chapters', '-map_metadata']))
    expect(silentMux[silentMux.indexOf('-map_chapters') + 1]).toBe('-1')
    expect(silentMux[silentMux.indexOf('-map_metadata') + 1]).toBe('-1')
    expect(silentMux).not.toContain('-shortest')
  })

  it('accepts only schemaVersion 4 snapshots/requests and rejects legacy V1/V2/V3 payloads', () => {
    const validSnap = makeMinimalSnapshot('<score-partwise version="3.1"/>')
    expect(validateRenderSessionSnapshot(validSnap).ok).toBe(true)
    expect(validateRenderSessionSnapshot({ ...validSnap, schemaVersion: 3 }).ok).toBe(false)
    expect(validateRenderSessionSnapshot({ ...validSnap, schemaVersion: 2 }).ok).toBe(false)
    expect(validateRenderSessionSnapshot({ ...validSnap, schemaVersion: 1 }).ok).toBe(false)
    expect(
      validateRenderSessionSnapshot({
        ...validSnap,
        recording: { ...validSnap.recording, audio: { kind: 'uploaded', sha256: 'not-a-sha' } },
      }).ok
    ).toBe(false)

    const baseReq = {
      resolution: '4k',
      fps: 60,
      encoder: 'libx264',
      idempotencyKey: 'key-1234',
    }
    const validMvtTarget = { kind: 'movement', sessionId: 'ses_abc123456789', scope: { kind: 'full' } }
    expect(validateExportRequest({ ...baseReq, schemaVersion: 1, target: validMvtTarget }).ok).toBe(false)
    expect(validateExportRequest({ ...baseReq, schemaVersion: 2, target: validMvtTarget }).ok).toBe(false)
    expect(validateExportRequest({ ...baseReq, schemaVersion: 3, target: validMvtTarget }).ok).toBe(false)
    expect(
      validateExportRequest({
        ...baseReq,
        schemaVersion: 4,
        target: { kind: 'movement', sessionId: '../bad', scope: { kind: 'full' } },
      }).ok
    ).toBe(false)
    expect(validateExportRequest({ ...baseReq, schemaVersion: 4, target: validMvtTarget, workers: 3 }).ok).toBe(true)
    expect(validateExportRequest({ ...baseReq, schemaVersion: 4, target: validMvtTarget, workers: 99 }).ok).toBe(false)
    expect(
      validateExportRequest({
        ...baseReq,
        resolution: '1080p',
        schemaVersion: 4,
        target: validMvtTarget,
        supersample: true,
      }).ok
    ).toBe(true)
    expect(
      validateExportRequest({
        ...baseReq,
        resolution: '1080p',
        schemaVersion: 4,
        target: validMvtTarget,
        supersample: 'yes',
      }).ok
    ).toBe(false)
    // Work target validation
    expect(
      validateExportRequest({
        ...baseReq,
        schemaVersion: 4,
        target: {
          kind: 'work',
          workId: 'sym3',
          movements: [
            { movementId: 'm1', sessionId: 'ses_abc123456781' },
            { movementId: 'm2', sessionId: 'ses_abc123456782' },
          ],
        },
      }).ok
    ).toBe(true)
    expect(
      validateExportRequest({
        ...baseReq,
        schemaVersion: 4,
        target: {
          kind: 'work',
          workId: 'sym3',
          movements: [
            { movementId: 'm1', sessionId: 'ses_abc123456781' },
            { movementId: 'm1', sessionId: 'ses_abc123456782' },
          ],
        },
      }).ok
    ).toBe(false)
  })

  it('persists sealed sessions, refuses public DELETE, protects from GC, and catches SHA-256 disk tampering', () => {
    const root = makeTempDir('fermata-ses-durable-')
    const { store: store1, session: rec } = createSealedSession(root, '<score-partwise version="3.1"/>')
    expect(fs.existsSync(rec.snapshotPath)).toBe(true)

    const delRes = store1.deleteUnsealed(rec.sessionId)
    expect(delRes.ok).toBe(false)
    if (!delRes.ok) expect(delRes.status).toBe(409)

    // Backdate mtime past 30-min abandoned TTL and verify protected hydration survives pruning
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000)
    fs.utimesSync(rec.dir, oldTime, oldTime)

    const store2 = new SessionStore(root)
    const hydrated = store2.loadSealed(rec.sessionId)
    expect(hydrated?.snapshot.schemaVersion).toBe(4)
    store2.pruneAbandoned(new Set([rec.sessionId]))
    expect(fs.existsSync(rec.dir)).toBe(true)

    // Post-hydration disk tampering is caught by verifyDisk: true and evicts stale cache entry
    fs.writeFileSync(rec.scorePath, '<score-partwise version="tampered"/>')
    expect(store2.loadSealed(rec.sessionId, { verifyDisk: true })).toBeNull()
    expect(store2.loadSealed(rec.sessionId)).toBeNull()
    expect(new SessionStore(root).loadSealed(rec.sessionId)).toBeNull()
    expect(store1.deleteInternal(rec.sessionId)).toBe(true)
  })

  it('reconciles publishing-crash artifacts with SHA-256 verification, enforces 7-day retention, exempts resumable jobs from 40-job cap, and tolerates save errors', () => {
    const root = makeTempDir('fermata-jobs-durable-')
    const jobsDir = path.join(root, 'jobs')
    const exportsDir = path.join(root, 'exports')
    fs.mkdirSync(exportsDir, { recursive: true })
    const reconciledBytes = Buffer.from('valid-mp4-placeholder')
    fs.writeFileSync(path.join(exportsDir, 'reconciled.mp4'), reconciledBytes)
    const reconciledSha = crypto.createHash('sha256').update(reconciledBytes).digest('hex')

    const store = new JobStore(jobsDir, exportsDir)
    const dummyPlan = makePlan({ durationSec: 10, fps: 30 })

    const publishingRec: DurableJobRecord = {
      recordVersion: DURABLE_JOB_RECORD_VERSION,
      targetKind: 'movement',
      phase: 'publishing',
      members: [
        {
          movementId: 'm1',
          sessionId: 'ses_published_001',
          checkpointId: 'exp_pub_crash_1',
          plan: dummyPlan,
          chapterTitle: 'I. Test',
        },
      ],
      filename: 'reconciled.mp4',
      pendingArtifact: {
        filename: 'reconciled.mp4',
        bytes: reconciledBytes.length,
        sha256: reconciledSha,
        durationSec: 10,
        totalFrames: 300,
      },
      job: makeJob({
        id: 'exp_pub_crash_1',
        status: 'finalizing',
        createdAt: '2026-12-16T11:59:59.500Z',
        progress: { totalFrames: 300, capturedFrames: 300, submittedFrames: 300, percentage: 99 },
        artifact: { filename: 'reconciled.mp4', bytes: reconciledBytes.length, durationSec: 10, downloadUrl: '/api/export/jobs/exp_pub_crash_1/download' },
      }),
    }
    store.saveRecordAtomic(publishingRec)

    const nowMs = Date.parse('2026-12-16T12:00:00.000Z')
    const expiredDate = new Date(nowMs - RESUMABLE_RETENTION_MS - 60_000).toISOString()
    const resumableDate = new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString()
    for (const [id, sessionId, dt] of [
      ['exp_expired_1', 'ses_expired_001', expiredDate],
      ['exp_keep_resumable', 'ses_keep_resumable', resumableDate],
    ] as const) {
      store.saveRecordAtomic({
        recordVersion: DURABLE_JOB_RECORD_VERSION,
        targetKind: 'movement',
        phase: 'terminal',
        members: [
          {
            movementId: 'm1',
            sessionId,
            checkpointId: id,
            plan: dummyPlan,
            chapterTitle: 'I. Test',
          },
        ],
        filename: `${id}.mp4`,
        job: makeJob({ id, status: 'interrupted', resumable: true, createdAt: dt, finishedAt: dt }),
      })
    }
    for (let i = 0; i < 42; i++) {
      store.saveAtomic(
        makeJob({
          id: `exp_hist_${String(i).padStart(3, '0')}`,
          status: 'completed',
          createdAt: new Date(nowMs - (42 - i) * 1000).toISOString(),
          progress: { totalFrames: 10, capturedFrames: 10, submittedFrames: 10, percentage: 100 },
        })
      )
    }

    const { records, expiredSessionIds } = store.loadAndRecoverRecords(nowMs)
    const pub = records.find((r) => r.job.id === 'exp_pub_crash_1')
    expect(pub?.job.status).toBe('completed')
    expect(pub?.job.artifact?.filename).toBe('reconciled.mp4')
    expect(expiredSessionIds).toContain('ses_published_001')
    expect(expiredSessionIds).toContain('ses_expired_001')
    expect(records.filter((r) => !r.job.resumable)).toHaveLength(40)
    expect(records.filter((r) => r.job.resumable).map((r) => r.job.id)).toEqual(['exp_keep_resumable'])

    // Pre-persisted published MP4 still reconciles to completed even if recovery saveAtomic throws
    const roRoot = makeTempDir('fermata-jobs-ro-')
    const roExports = path.join(roRoot, 'exports')
    fs.mkdirSync(roExports, { recursive: true })
    const symBytes = Buffer.from('mp4-bytes')
    fs.writeFileSync(path.join(roExports, 'symphony.mp4'), symBytes)
    const symSha = crypto.createHash('sha256').update(symBytes).digest('hex')
    const roStore = new JobStore(path.join(roRoot, 'jobs'), roExports)
    roStore.saveRecordAtomic({
      recordVersion: DURABLE_JOB_RECORD_VERSION,
      targetKind: 'movement',
      phase: 'publishing',
      filename: 'symphony.mp4',
      pendingArtifact: {
        filename: 'symphony.mp4',
        bytes: symBytes.length,
        sha256: symSha,
        durationSec: 2,
        totalFrames: 60,
      },
      job: {
        ...publishingRec.job,
        id: 'exp_reconcile_1',
        artifact: { filename: 'symphony.mp4', bytes: symBytes.length, durationSec: 2, downloadUrl: '/api/export/jobs/exp_reconcile_1/download' },
      },
    })
    const saveSpy = vi.spyOn(roStore, 'saveAtomic').mockImplementation(() => {
      throw new Error('ENOSPC')
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const rec = roStore.loadAndRecover()
      expect(rec[0].status).toBe('completed')
      expect(rec[0].progress.percentage).toBe(100)
    } finally {
      saveSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  it('reports unavailable with load diagnostic when optional playwright-core fails to import', async () => {
    const webRoot = path.join(makeTempDir('fermata-exp-test-'), 'web')
    fs.mkdirSync(webRoot, { recursive: true })
    const { health } = await probeExportHealth(webRoot, {
      checkPlaywright: async () => ({ ok: false, reason: 'Cannot find package playwright-core' }),
    })
    expect(health.available).toBe(false)
    expect(health.browser.available).toBe(false)
    expect(health.problems.some((p) => p.message.includes('playwright-core'))).toBe(true)
  })

  it('enforces exclusive export store ownership under multi-process fresh, stale, and unreadable-lock contention', async () => {
    const esbuild = await import('esbuild')
    const tmp = makeTempDir('fermata-exp-lock-')
    const bundledJobStore = path.join(tmp, 'jobStore.bundle.mjs')
    await esbuild.build({
      entryPoints: [path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../server/export/jobStore.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: bundledJobStore,
    })

    const runWave = async (stateDir: string, workers: number) => {
      const script = `
        import { acquireExportStoreLock } from ${JSON.stringify(`file://${bundledJobStore}`)};
        const res = acquireExportStoreLock(${JSON.stringify(stateDir)});
        process.stdout.write(res.ok ? 'WON\\n' : 'LOST\\n');
        if (res.ok) setTimeout(() => { res.lock.release(); process.exit(0); }, 200);
      `
      const results = await Promise.all(
        Array.from({ length: workers }, () =>
          execFileAsync(process.execPath, ['--input-type=module', '-e', script], { timeout: 10_000 })
        )
      )
      return {
        wins: results.filter((r) => r.stdout.trim() === 'WON').length,
        losses: results.filter((r) => r.stdout.trim() === 'LOST').length,
      }
    }

    // 1. Fresh-directory contention: strictly 1 winner
    expect(await runWave(path.join(tmp, 'fresh'), 6)).toEqual({ wins: 1, losses: 5 })

    // 2. Stale-lock reclamation: strictly 1 winner
    const staleDir = path.join(tmp, 'stale')
    fs.mkdirSync(staleDir, { recursive: true })
    const deadLock = JSON.stringify({ pid: 999_999_999, token: 'dead', startedAt: new Date().toISOString() })
    fs.writeFileSync(path.join(staleDir, 'export.lock'), deadLock)
    expect(await runWave(staleDir, 6)).toEqual({ wins: 1, losses: 5 })

    // 3. Stale reclaim lock present: fails closed without unlinking either lock
    const staleReclaimDir = path.join(tmp, 'stale-reclaim')
    fs.mkdirSync(staleReclaimDir, { recursive: true })
    fs.writeFileSync(path.join(staleReclaimDir, 'export.lock'), deadLock)
    fs.writeFileSync(path.join(staleReclaimDir, 'export.lock.reclaim'), deadLock)
    expect(await runWave(staleReclaimDir, 4)).toEqual({ wins: 0, losses: 4 })
    expect(fs.readFileSync(path.join(staleReclaimDir, 'export.lock'), 'utf-8')).toBe(deadLock)

    // 4. Unreadable export.lock (EACCES): fails closed without unlinking
    const unreadableDir = path.join(tmp, 'unreadable')
    fs.mkdirSync(unreadableDir, { recursive: true })
    const unreadablePath = path.join(unreadableDir, 'export.lock')
    fs.writeFileSync(unreadablePath, deadLock)
    const origRead = fs.readFileSync.bind(fs)
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, o?: never) => {
      if (typeof p === 'string' && path.resolve(p) === path.resolve(unreadablePath)) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      }
      return origRead(p, o)
    }) as typeof fs.readFileSync)
    try {
      const res = acquireExportStoreLock(unreadableDir)
      expect(res.ok).toBe(false)
    } finally {
      spy.mockRestore()
    }
    expect(fs.readFileSync(unreadablePath, 'utf-8')).toBe(deadLock)
  })

  it('blocks runtime Vite /@fs/ and relative requests targeting active export directories', () => {
    const tmp = makeTempDir('fermata-exp-guard-')
    const webRoot = path.join(tmp, 'web')
    const exportsDir = path.join(tmp, 'custom-exports')
    const stateDir = path.join(tmp, '.fermata-export-state')
    const apiExportFiles = path.join(webRoot, 'api', 'export-files')
    const symRecovered = path.join(tmp, 'recovered-link')
    for (const d of [webRoot, exportsDir, stateDir, apiExportFiles]) fs.mkdirSync(d, { recursive: true })
    fs.symlinkSync(apiExportFiles, symRecovered)

    const roots = [exportsDir, stateDir, symRecovered, fs.realpathSync(symRecovered)]
    expect(isRequestTargetingProtectedExportDir(`/@fs/${exportsDir}/video.mp4`, webRoot, roots)).toBe(true)
    expect(isRequestTargetingProtectedExportDir('/../custom-exports/video.mp4', webRoot, roots)).toBe(true)
    expect(isRequestTargetingProtectedExportDir('/api/%65xport-files/video.mp4', webRoot, roots)).toBe(true)
    expect(isRequestTargetingProtectedExportDir('/src/App.tsx', webRoot, roots)).toBe(false)
    expect(isExportApiUrl('/api/export/jobs/exp_1/download')).toBe(true)
    expect(isExportApiUrl('/api/%65xport-files/video.mp4')).toBe(false)
  })
})

describe('M2.2 partitionFramePlan & computeCanonicalAudioBounds', () => {
  it('keeps clips <= 15s as a single contiguous chunk', () => {
    for (const [durationSec, fps, startSec] of [
      [3, 30, 0],
      [15, 30, 1.0],
      [15, 60, 0],
    ] as const) {
      const plan = makePlan({ startSec, durationSec, fps })
      const chunks = partitionFramePlan(plan)
      expect(chunks).toEqual([
        {
          index: 0,
          startFrame: 0,
          endFrame: plan.frameCount,
          frameCount: plan.frameCount,
          startSec: 0,
          durationSec: plan.frameCount / plan.fps,
        },
      ])
    }

    const single = partitionFramePlan(makePlan({ durationSec: 20, fps: 30 }), {
      singleChunkMaxSec: 5,
      targetChunkSec: 10,
      minFramesPerChunk: 350,
    })
    expect(single).toHaveLength(1)
    expect(single[0].frameCount).toBe(600)
  })

  it('splits > 15s plans into contiguous 10s chunks, merges undersized slivers, and preserves exact frameCount identity', () => {
    const plan30 = makePlan({ startSec: 1.5, durationSec: 30, fps: 30 })
    const chunks30 = partitionFramePlan(plan30)
    expect(chunks30.map((c) => [c.index, c.startFrame, c.endFrame, c.frameCount])).toEqual([
      [0, 0, 300, 300],
      [1, 300, 600, 300],
      [2, 600, 900, 300],
    ])
    expect(chunks30[1].startSec).toBeCloseTo(10.0, 9)
    expect(chunks30[2].startSec).toBeCloseTo(20.0, 9)

    expect(partitionFramePlan(makePlan({ durationSec: 25, fps: 30 })).map((c) => c.frameCount)).toEqual([300, 450])
    expect(partitionFramePlan(makePlan({ durationSec: 16, fps: 30 })).map((c) => c.frameCount)).toEqual([300, 180])
    expect(partitionFramePlan(makePlan({ durationSec: 15.5, fps: 30 })).map((c) => c.frameCount)).toEqual([465])
    expect(partitionFramePlan(makePlan({ durationSec: 25, fps: 60 })).map((c) => c.frameCount)).toEqual([600, 600, 300])

    for (const tc of [
      { startSec: 0, durationSec: 15.1, fps: 30 as const },
      { startSec: 3.333, durationSec: 47.7, fps: 30 as const },
      { startSec: 12.1, durationSec: 63.4, fps: 60 as const },
    ]) {
      const plan = makePlan(tc)
      const chunks = partitionFramePlan(plan)
      expect(chunks[0].startFrame).toBe(0)
      expect(chunks[chunks.length - 1].endFrame).toBe(plan.frameCount)
      let sum = 0
      for (let i = 0; i < chunks.length; i++) {
        const c = chunks[i]
        expect(c.index).toBe(i)
        expect(c.frameCount).toBe(c.endFrame - c.startFrame)
        expect(c.startSec).toBeCloseTo(c.startFrame / plan.fps, 12)
        if (i > 0) expect(c.startFrame).toBe(chunks[i - 1].endFrame)
        sum += c.frameCount
      }
      expect(sum).toBe(plan.frameCount)
    }
  })

  it('computes exact canonical 48 kHz audio bounds and filter strings including title card adelay', () => {
    const plan = makePlan({ startSec: 1.25, durationSec: 3.0, fps: 30 })
    expect(computeCanonicalAudioBounds(plan)).toEqual({
      sampleRate: 48_000,
      startSample: 60_000,
      endSample: 204_000,
      sourceSamples: 144_000,
      introSamples: 0,
      outputSamples: 144_000,
    })
    expect(
      computeCanonicalAudioBounds({
        startSec: 0.5,
        introAudioSamples: 48_000,
        sourceAudioSamples: 48_100,
        outputAudioSamples: 144_000,
      })
    ).toEqual({
      sampleRate: 48_000,
      startSample: 24_000,
      endSample: 72_100,
      sourceSamples: 48_100,
      introSamples: 48_000,
      outputSamples: 144_000,
    })
    expect(buildCanonicalAudioFilter(plan, true)).toBe(
      'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=60000:end_sample=204000,asetpts=N/SR/TB,apad=whole_len=144000,atrim=end_sample=144000,asetpts=N/SR/TB'
    )
    const planWithTitle = makePlan({ startSec: 1.0, durationSec: 2.0, fps: 30, introFrames: 30, outroFrames: 15 })
    expect(buildCanonicalAudioFilter(planWithTitle, true)).toBe(
      'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=48000:end_sample=144000,asetpts=N/SR/TB,adelay=48000S|48000S,apad=whole_len=168000,atrim=end_sample=168000,asetpts=N/SR/TB'
    )
    expect(buildCanonicalAudioFilter(plan, false)).toBe('atrim=end_sample=144000,asetpts=N/SR/TB')
  })
})

describe('M2.2 server/export/checkpointStore', () => {
  it('prepares fresh checkpoints, commits chunks atomically, reloads state, cleans stray .tmp files, and writes concat list', () => {
    const cpRoot = makeTempDir('fermata-cp-test-')
    const jobId = 'exp_cp_valid_001'
    const plan = makePlan({ startSec: 1.0, durationSec: 20, fps: 30 })
    const chunks = partitionFramePlan(plan)

    const store1 = new CheckpointStore(cpRoot)
    const fresh = store1.prepareOrLoad({ jobId, renderFingerprint: 'fp-aaa', plan, encoder: 'libx264', chunks })
    expect(fresh.invalidatedReason).toBeUndefined()
    expect(fresh.completedChunks.size).toBe(0)

    const tmp0 = store1.chunkTempPath(jobId, 0)
    const payload0 = Buffer.from('fake-mp4-chunk-0-payload')
    fs.writeFileSync(tmp0, payload0)
    const rec0 = store1.commitChunk({
      jobId,
      chunk: chunks[0],
      tmpFilePath: tmp0,
      codecSignature: 'h264|High|40|1920|1080|yuv420p|1/30000|abc',
    })
    expect(fs.existsSync(tmp0)).toBe(false)
    expect(fs.existsSync(store1.chunkPath(jobId, 0))).toBe(true)
    expect(rec0.sha256).toBe(crypto.createHash('sha256').update(payload0).digest('hex'))
    expect(rec0.filename).toBe(chunkFilename(0))

    const strayTmp = path.join(cpRoot, jobId, '.chunk-0001.mp4.tmp')
    fs.writeFileSync(strayTmp, 'partial-crash-garbage')

    const store2 = new CheckpointStore(cpRoot)
    const reloaded = store2.prepareOrLoad({ jobId, renderFingerprint: 'fp-aaa', plan, encoder: 'libx264', chunks })
    expect(reloaded.completedChunks.size).toBe(1)
    expect(reloaded.completedChunks.get(0)?.sha256).toBe(rec0.sha256)
    expect(fs.existsSync(strayTmp)).toBe(false)

    const tmp1 = store2.chunkTempPath(jobId, 1)
    fs.writeFileSync(tmp1, Buffer.from('fake-mp4-chunk-1-payload-longer'))
    store2.commitChunk({ jobId, chunk: chunks[1], tmpFilePath: tmp1, codecSignature: rec0.codecSignature })

    const concatText = fs.readFileSync(store2.writeConcatList(jobId, chunks, plan.fps), 'utf-8')
    expect(concatText).toBe(
      [
        'ffconcat version 1.0',
        "file 'chunk-0000.mp4'",
        `duration ${(chunks[0].frameCount / plan.fps).toFixed(9)}`,
        "file 'chunk-0001.mp4'",
        `duration ${(chunks[1].frameCount / plan.fps).toFixed(9)}`,
        '',
      ].join('\n')
    )
    expect(store2.computeCheckpointBytes(jobId)).toBeGreaterThan(payload0.length)
    expect(store2.computeCheckpointBytes('exp_nonexistent_999')).toBe(0)
  })

  it('rejects SHA-256 tampered chunks while preserving untouched chunks', () => {
    const cpRoot = makeTempDir('fermata-cp-tamper-')
    const jobId = 'exp_cp_tamper_001'
    const plan = makePlan({ durationSec: 20, fps: 30 })
    const chunks = partitionFramePlan(plan)
    const store = new CheckpointStore(cpRoot)
    store.prepareOrLoad({ jobId, renderFingerprint: 'fp-tamper', plan, encoder: 'libx264', chunks })

    const tmp0 = store.chunkTempPath(jobId, 0)
    const tmp1 = store.chunkTempPath(jobId, 1)
    fs.writeFileSync(tmp0, Buffer.from('AAAA-chunk-zero-bytes'))
    fs.writeFileSync(tmp1, Buffer.from('BBBB-chunk-one-bytes!'))
    store.commitChunk({ jobId, chunk: chunks[0], tmpFilePath: tmp0 })
    store.commitChunk({ jobId, chunk: chunks[1], tmpFilePath: tmp1 })

    fs.writeFileSync(store.chunkPath(jobId, 0), Buffer.from('XXXX-chunk-zero-bytes'))
    const reloaded = new CheckpointStore(cpRoot).prepareOrLoad({
      jobId,
      renderFingerprint: 'fp-tamper',
      plan,
      encoder: 'libx264',
      chunks,
    })
    expect(reloaded.completedChunks.has(0)).toBe(false)
    expect(reloaded.completedChunks.has(1)).toBe(true)
  })

  it('wipes and rebuilds checkpoint on renderFingerprint mismatch and prunes orphaned checkpoints', () => {
    const cpRoot = makeTempDir('fermata-cp-prune-')
    const plan = makePlan({ durationSec: 20, fps: 30 })
    const chunks = partitionFramePlan(plan)
    const store = new CheckpointStore(cpRoot)

    const jobA = 'exp_cp_keep_001'
    const jobB = 'exp_cp_orphan_002'
    store.prepareOrLoad({ jobId: jobA, renderFingerprint: 'fp-v1', plan, encoder: 'libx264', chunks })
    const tmpA = store.chunkTempPath(jobA, 0)
    fs.writeFileSync(tmpA, Buffer.from('chunk-a-v1'))
    store.commitChunk({ jobId: jobA, chunk: chunks[0], tmpFilePath: tmpA })

    const rebuilt = store.prepareOrLoad({ jobId: jobA, renderFingerprint: 'fp-v2', plan, encoder: 'libx264', chunks })
    expect(rebuilt.invalidatedReason).toMatch(/fingerprint/i)
    expect(rebuilt.completedChunks.size).toBe(0)
    expect(fs.existsSync(store.chunkPath(jobA, 0))).toBe(false)

    store.prepareOrLoad({ jobId: jobB, renderFingerprint: 'fp-b', plan, encoder: 'libx264', chunks })
    const unrelatedDir = path.join(cpRoot, 'not-a-job-dir')
    fs.mkdirSync(unrelatedDir, { recursive: true })
    store.pruneOrphanedCheckpoints(new Set([jobA]))
    expect(fs.existsSync(path.join(cpRoot, jobA))).toBe(true)
    expect(fs.existsSync(path.join(cpRoot, jobB))).toBe(false)
    expect(fs.existsSync(unrelatedDir)).toBe(true)
  })
})

describe.runIf(FFMPEG_PROBE.available)('M2.2 real FFmpeg chunk concat & 44.1 kHz click-track A/V sync', () => {
  it('encodes 2 chunks with extradata hash, muxes 44.1 kHz WAV/FLAC/MP3 at non-zero startSec with <= +/-1 frame sync, and detects broken PTS', async () => {
    const tmp = makeTempDir('fermata-ffmpeg-sync-')
    const cpStore = new CheckpointStore(path.join(tmp, 'checkpoints'))
    const jobId = 'exp_sync_click_001'
    const plan = makePlan({ startSec: 1.0, durationSec: 3.0, fps: 30 })
    const chunks = partitionFramePlan(plan, { singleChunkMaxSec: 1, targetChunkSec: 1.5, minFramesPerChunk: 20 })
    expect(chunks.map((c) => c.frameCount)).toEqual([45, 45])

    cpStore.prepareOrLoad({ jobId, renderFingerprint: 'fp-sync-test', plan, encoder: 'libx264', chunks })
    const ac = new AbortController()
    const sig0 = await encodeAndCommitRealChunk(cpStore, jobId, plan, chunks[0], makeSolidPng(1920, 1080, 240, 236, 228), ac.signal)
    const sig1 = await encodeAndCommitRealChunk(cpStore, jobId, plan, chunks[1], makeSolidPng(1920, 1080, 224, 232, 240), ac.signal)
    expect(sig0).toBe(sig1)
    expect(sig0.split('|')[7]).toMatch(/^SHA256[:=][0-9a-f]{64}$/i)

    const concatListPath = cpStore.writeConcatList(jobId, chunks, plan.fps)
    const wavPath = path.join(tmp, 'clicks-44100.wav')
    fs.writeFileSync(wavPath, makeClickTrackWav44100(5.0, [1.5, 2.5, 3.5]))

    const variants: Array<{ label: string; audioPath: string }> = [{ label: 'wav44100', audioPath: wavPath }]
    if (FFMPEG_PROBE.hasFlac) {
      const flacPath = path.join(tmp, 'clicks-44100.flac')
      await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', wavPath, '-c:a', 'flac', flacPath])
      variants.push({ label: 'flac44100', audioPath: flacPath })
    }
    if (FFMPEG_PROBE.hasMp3) {
      const mp3Path = path.join(tmp, 'clicks-44100.mp3')
      await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', wavPath, '-c:a', 'libmp3lame', '-b:a', '192k', mp3Path])
      variants.push({ label: 'mp3_44100', audioPath: mp3Path })
    }

    for (const variant of variants) {
      const outMp4 = path.join(tmp, `out-${variant.label}.mp4`)
      await muxChunksWithAudio({ plan, concatListPath, audioPath: variant.audioPath, outputPartPath: outMp4, signal: ac.signal })
      const validated = await ffprobeOutputMp4(outMp4, 1920, 1080, plan.outputDurationSec, {
        expectedFrameCount: 90,
        expectedFps: 30,
        verifyTimestamps: true,
      })
      expect(validated.ok, validated.ok ? '' : validated.message).toBe(true)

      const pcm = await decodeMp4Audio48kMono(outMp4)
      for (const expectedSec of [0.5, 1.5, 2.5]) {
        expect(Math.abs(measureClickSecNear(pcm, expectedSec) - expectedSec), `${variant.label} @ ${expectedSec}s`).toBeLessThanOrEqual(
          1 / plan.fps
        )
      }
    }

    // Broken PTS discontinuity is caught specifically when verifyTimestamps: true
    const brokenPtsMp4 = path.join(tmp, 'broken-pts.mp4')
    await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=white:s=320x240:r=30:d=1',
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
        '-t', '1',
        '-vf', "settb=1/30000,setpts='if(eq(N,15),(N+0.8)/30/TB,N/30/TB)'",
        '-fps_mode', 'passthrough', '-video_track_timescale', '30000', '-frames:v', '30',
        '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ar', '48000', '-ac', '2',
        brokenPtsMp4,
      ],
      { timeout: 20_000 }
    )
    expect((await ffprobeOutputMp4(brokenPtsMp4, 320, 240, 1.0, { expectedFrameCount: 30, expectedFps: 30, verifyTimestamps: false })).ok).toBe(true)
    const badProbe = await ffprobeOutputMp4(brokenPtsMp4, 320, 240, 1.0, { expectedFrameCount: 30, expectedFps: 30, verifyTimestamps: true })
    expect(badProbe.ok).toBe(false)
    if (!badProbe.ok) expect(badProbe.message).toMatch(/PTS|DTS|timestamp/i)

    // Source audio with long multi-movement chapters must NOT leak a chapter track into the muxed MP4
    const chapterMetaPath = path.join(tmp, 'chapters.ffmeta')
    fs.writeFileSync(
      chapterMetaPath,
      [
        ';FFMETADATA1',
        '[CHAPTER]',
        'TIMEBASE=1/1',
        'START=0',
        'END=565',
        'title=Movement I',
        '[CHAPTER]',
        'TIMEBASE=1/1',
        'START=565',
        'END=3634',
        'title=Movement V',
        '',
      ].join('\n'),
      'utf-8'
    )
    const chapteredAudioPath = path.join(tmp, 'chaptered-audio.m4a')
    await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', wavPath,
        '-i', chapterMetaPath,
        '-map', '0:a:0',
        '-map_chapters', '1',
        '-c:a', 'aac', '-b:a', '128k',
        chapteredAudioPath,
      ],
      { timeout: 20_000 }
    )
    const strippedOutMp4 = path.join(tmp, 'out-chaptered-stripped.mp4')
    await muxChunksWithAudio({ plan, concatListPath, audioPath: chapteredAudioPath, outputPartPath: strippedOutMp4, signal: ac.signal })
    const strippedProbe = await ffprobeOutputMp4(strippedOutMp4, 1920, 1080, plan.outputDurationSec, {
      expectedFrameCount: 90,
      expectedFps: 30,
      verifyTimestamps: true,
    })
    expect(strippedProbe.ok, strippedProbe.ok ? '' : strippedProbe.message).toBe(true)

    // Directly confirm ffprobeOutputMp4 rejects an MP4 containing an unexpected chapter data track
    const chapteredMp4 = path.join(tmp, 'leaked-chapters.mp4')
    await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=white:s=320x240:r=30:d=1',
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
        '-i', chapterMetaPath,
        '-t', '1',
        '-map', '0:v:0', '-map', '1:a:0', '-map_chapters', '2',
        '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ar', '48000', '-ac', '2',
        chapteredMp4,
      ],
      { timeout: 20_000 }
    )
    const chapteredProbe = await ffprobeOutputMp4(chapteredMp4, 320, 240, 1.0)
    expect(chapteredProbe.ok).toBe(false)
    if (!chapteredProbe.ok) expect(chapteredProbe.message).toMatch(/non-AV|chapter/i)
  }, 60_000)

  it('runs all-chunks-completed fast path in runExportWorker by muxing directly without launching Chromium', async () => {
    const tmp = makeTempDir('fermata-fastpath-')
    const exportsDir = path.join(tmp, 'exports')
    fs.mkdirSync(exportsDir, { recursive: true })
    const { session, snapshot } = createSealedSession(
      path.join(tmp, 'sessions'),
      '<score-partwise version="3.1"/>',
      makeClickTrackWav44100(5.0, [1.5, 2.5])
    )

    const jobId = 'exp_fastpath_001'
    const plan = makePlan({ startSec: 1.0, durationSec: 2.0, fps: 30 })
    const partitionOptions = { singleChunkMaxSec: 0.5, targetChunkSec: 1.0, minFramesPerChunk: 15 }
    const chunks = partitionFramePlan(plan, partitionOptions)

    const dummyBrowser = { available: false, executablePath: '/nonexistent/never-launched', version: 'DummyBrowser 0.0.0' }
    const chunkArgsTemplate = buildFfmpegVideoOnlyChunkArgs({
      plan,
      chunk: { index: 0, startFrame: 0, endFrame: 0, frameCount: 0, startSec: 0, durationSec: 0 },
      encoder: 'libx264',
      outputChunkTmpPath: '__CHUNK__',
    })
    const fingerprint = computeRenderFingerprint({
      snapshot,
      plan,
      chunks,
      encoder: 'libx264',
      browserVersion: dummyBrowser.version,
      ffmpegVersion: await getFfmpegVersion(),
      chunkArgsTemplate,
    })

    const cpStore = new CheckpointStore(path.join(tmp, 'checkpoints'))
    cpStore.prepareOrLoad({ jobId, renderFingerprint: fingerprint, plan, encoder: 'libx264', chunks })
    const png = makeSolidPng(1920, 1080, 245, 240, 230)
    const ac = new AbortController()
    for (const chunk of chunks) await encodeAndCommitRealChunk(cpStore, jobId, plan, chunk, png, ac.signal)

    const stages: string[] = []
    const capturedFrames: number[] = []
    const result = await runExportWorker({
      jobId,
      session,
      plan,
      encoder: 'libx264',
      filename: 'fastpath.mp4',
      exportsDir,
      serverOrigin: 'http://127.0.0.1:1',
      browser: dummyBrowser,
      security: createLocalSecurityContext(() => 1),
      signal: ac.signal,
      checkpointStore: cpStore,
      partitionOptions,
      onStage: (stage) => stages.push(stage),
      onProgress: () => {},
      onFrameCaptured: (idx) => {
        capturedFrames.push(idx)
      },
    })

    expect(result.ok).toBe(true)
    if (result.ok && result.kind === 'published') {
      expect(result.artifact.filename).toBe('fastpath.mp4')
      expect(result.progress.chunks).toEqual({ total: 2, completed: 2, activeWorkers: 0 })
    }
    expect(stages).toEqual(['preparing', 'finalizing'])
    expect(capturedFrames).toHaveLength(0)

    const validated = await ffprobeOutputMp4(path.join(exportsDir, 'fastpath.mp4'), 1920, 1080, 2.0, {
      expectedFrameCount: 60,
      expectedFps: 30,
      verifyTimestamps: true,
    })
    expect(validated.ok).toBe(true)
  }, 60_000)
})

describe('M2.2 ExportJobManager resume() and discard() state transitions', () => {
  function saveInterruptedRecord(opts: {
    jobsDir: string
    exportsDir: string
    sessionId: string
    jobId: string
    filename: string
    plan: FramePlan
    renderFingerprint?: string
  }) {
    const now = new Date().toISOString()
    new JobStore(opts.jobsDir, opts.exportsDir).saveRecordAtomic({
      recordVersion: DURABLE_JOB_RECORD_VERSION,
      targetKind: 'movement',
      phase: 'terminal',
      members: [
        {
          movementId: 'm1',
          sessionId: opts.sessionId,
          checkpointId: opts.jobId,
          plan: opts.plan,
          chapterTitle: 'I. Test',
          ...(opts.renderFingerprint ? { renderFingerprint: opts.renderFingerprint } : {}),
        },
      ],
      filename: opts.filename,
      request: {
        schemaVersion: 4,
        target: {
          kind: 'movement',
          sessionId: opts.sessionId,
          scope: { kind: 'full' },
        },
        resolution: '1080p',
        fps: 30,
        encoder: 'libx264',
        idempotencyKey: `idem-${opts.jobId}`,
      },
      job: {
        id: opts.jobId,
        targetKind: 'movement',
        movementCount: 1,
        status: 'interrupted',
        resumable: true,
        resolution: '1080p',
        fps: 30,
        encoder: 'libx264',
        scope: { kind: 'full' },
        workTitle: 'Test Work',
        recordingLabel: 'Rec',
        createdAt: now,
        finishedAt: now,
        progress: { totalFrames: opts.plan.frameCount, capturedFrames: opts.plan.frameCount, submittedFrames: opts.plan.frameCount, percentage: 90 },
      },
    })
  }

  it('discards interrupted resumable jobs, cleans sealed sessions & checkpoints, and rejects invalid/non-resumable calls', async () => {
    const tmp = makeTempDir('fermata-mgr-discard-')
    const webRoot = path.join(tmp, 'web')
    const exportsDir = path.join(tmp, 'exports')
    fs.mkdirSync(webRoot, { recursive: true })
    fs.mkdirSync(exportsDir, { recursive: true })

    const prevExportsDir = process.env.FERMATA_EXPORTS_DIR
    process.env.FERMATA_EXPORTS_DIR = exportsDir
    let manager: ExportJobManager | null = null
    try {
      const paths = resolveExportPaths(webRoot)
      const { session: ses } = createSealedSession(paths.sessionsDir)
      const jobId = 'exp_discard_test_001'
      const plan = makePlan({ durationSec: 20, fps: 30 })
      const chunks = partitionFramePlan(plan)
      const cpStore = new CheckpointStore(paths.checkpointsDir)
      cpStore.prepareOrLoad({ jobId, renderFingerprint: 'fp-discard', plan, encoder: 'libx264', chunks })
      const tmp0 = cpStore.chunkTempPath(jobId, 0)
      fs.writeFileSync(tmp0, Buffer.from('partial-chunk-bytes'))
      cpStore.commitChunk({ jobId, chunk: chunks[0], tmpFilePath: tmp0 })

      saveInterruptedRecord({ jobsDir: paths.jobsDir, exportsDir: paths.exportsDir, sessionId: ses.sessionId, jobId, filename: 'discard-me.mp4', plan })
      manager = new ExportJobManager({ webRoot, security: createLocalSecurityContext(() => 5173), getServerOrigin: () => 'http://127.0.0.1:5173' })

      expect(manager.getJob(jobId)?.resumable).toBe(true)
      expect(manager.getJob(jobId)?.checkpointBytes).toBeGreaterThan(0)
      expect(manager.discard('not-valid')).toEqual({ ok: false, status: 400, message: 'Invalid export job ID' })
      expect(manager.discard('exp_missing_000001')).toEqual({ ok: false, status: 404, message: 'Export job not found' })
      expect(await manager.resume('not-valid')).toEqual({ ok: false, status: 400, message: 'Invalid export job ID' })
      expect(await manager.resume('exp_missing_000001')).toEqual({ ok: false, status: 404, message: 'Export job not found' })

      const disc = manager.discard(jobId)
      expect(disc.ok).toBe(true)
      if (disc.ok) {
        expect(disc.job.resumable).toBe(false)
        expect(disc.job.checkpointBytes).toBeUndefined()
      }
      expect(fs.existsSync(ses.dir)).toBe(false)
      expect(fs.existsSync(path.join(paths.checkpointsDir, jobId))).toBe(false)

      const resAfterDiscard = await manager.resume(jobId)
      expect(resAfterDiscard.ok).toBe(false)
      if (!resAfterDiscard.ok) expect(resAfterDiscard.status).toBe(409)
    } finally {
      manager?.shutdown()
      if (prevExportsDir === undefined) delete process.env.FERMATA_EXPORTS_DIR
      else process.env.FERMATA_EXPORTS_DIR = prevExportsDir
    }
  })

  it.runIf(FFMPEG_PROBE.available)(
    'resumes an interrupted job via all-chunks-completed fast path and refuses discard()/resume() with 409 while active',
    async () => {
      const tmp = makeTempDir('fermata-mgr-resume-')
      const webRoot = path.join(tmp, 'web')
      const exportsDir = path.join(tmp, 'exports')
      fs.mkdirSync(webRoot, { recursive: true })
      fs.mkdirSync(exportsDir, { recursive: true })
      const stubBrowserPath = path.join(tmp, 'stub-chromium.sh')
      fs.writeFileSync(stubBrowserPath, '#!/bin/sh\necho "StubChromium 1.0.0"\n', { mode: 0o755 })

      const prevExportsDir = process.env.FERMATA_EXPORTS_DIR
      const prevBrowserPath = process.env.FERMATA_BROWSER_PATH
      process.env.FERMATA_EXPORTS_DIR = exportsDir
      process.env.FERMATA_BROWSER_PATH = stubBrowserPath
      let manager: ExportJobManager | null = null
      try {
        const paths = resolveExportPaths(webRoot)
        const { session: ses, snapshot } = createSealedSession(paths.sessionsDir)
        const jobId = 'exp_resume_active_001'
        const plan = makePlan({ startSec: 0, durationSec: 1.0, fps: 30 })
        const chunks = partitionFramePlan(plan)
        const fingerprint = computeRenderFingerprint({
          snapshot,
          plan,
          chunks,
          encoder: 'libx264',
          browserVersion: 'StubChromium 1.0.0',
          ffmpegVersion: await getFfmpegVersion(),
          chunkArgsTemplate: buildFfmpegVideoOnlyChunkArgs({
            plan,
            chunk: { index: 0, startFrame: 0, endFrame: 0, frameCount: 0, startSec: 0, durationSec: 0 },
            encoder: 'libx264',
            outputChunkTmpPath: '__CHUNK__',
          }),
        })

        const cpStore = new CheckpointStore(paths.checkpointsDir)
        cpStore.prepareOrLoad({ jobId, renderFingerprint: fingerprint, plan, encoder: 'libx264', chunks })
        await encodeAndCommitRealChunk(cpStore, jobId, plan, chunks[0], makeSolidPng(1920, 1080, 250, 248, 242), new AbortController().signal)

        saveInterruptedRecord({
          jobsDir: paths.jobsDir,
          exportsDir: paths.exportsDir,
          sessionId: ses.sessionId,
          jobId,
          filename: 'resumed-fastpath.mp4',
          plan,
          renderFingerprint: fingerprint,
        })
        manager = new ExportJobManager({ webRoot, security: createLocalSecurityContext(() => 5173), getServerOrigin: () => 'http://127.0.0.1:5173' })

        expect((await manager.resume(jobId)).ok).toBe(true)
        const discWhileActive = manager.discard(jobId)
        expect(discWhileActive.ok).toBe(false)
        if (!discWhileActive.ok) expect(discWhileActive.status).toBe(409)
        const resumeWhileActive = await manager.resume(jobId)
        expect(resumeWhileActive.ok).toBe(false)
        if (!resumeWhileActive.ok) expect(resumeWhileActive.status).toBe(409)

        const deadline = Date.now() + 20_000
        let finalJob = manager.getJob(jobId)
        while (finalJob && finalJob.status !== 'completed' && finalJob.status !== 'failed' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50))
          finalJob = manager.getJob(jobId)
        }
        expect(finalJob?.status).toBe('completed')
        expect(finalJob?.artifact?.filename).toBe('resumed-fastpath.mp4')
        expect(finalJob?.resumable).toBe(false)
        expect(fs.existsSync(path.join(exportsDir, 'resumed-fastpath.mp4'))).toBe(true)
        expect(fs.existsSync(path.join(paths.checkpointsDir, jobId))).toBe(false)
        expect(fs.existsSync(ses.dir)).toBe(false)
      } finally {
        await manager?.shutdownAsync()
        if (prevExportsDir === undefined) delete process.env.FERMATA_EXPORTS_DIR
        else process.env.FERMATA_EXPORTS_DIR = prevExportsDir
        if (prevBrowserPath === undefined) delete process.env.FERMATA_BROWSER_PATH
        else process.env.FERMATA_BROWSER_PATH = prevBrowserPath
      }
    },
    30_000
  )
})

describe('M2.4 encoder runtime probe & pipe-write overlap', () => {
  it.runIf(FFMPEG_PROBE.available)(
    'probes real encoders with production chunk flags, caches successes by resolution/fps, and never caches failed probes',
    async () => {
      const prevPath = process.env.PATH
      const emptyBinDir = makeTempDir('fermata-empty-path-')
      try {
        const probeArgs = buildEncoderProbeArgs('libx264', '1080p', 60)
        for (const flag of ['-fps_mode', 'cfr', '-video_track_timescale', '60000', '-g', '120', '-bf', '0', '-profile:v', 'high', '-colorspace', 'bt709', 'frag_keyframe+empty_moov']) {
          expect(probeArgs).toContain(flag)
        }
        expect(probeArgs[probeArgs.length - 1]).toBe('pipe:1')

        // Failed probe MUST NOT be permanently cached — restoring PATH self-heals without resetting cache
        resetEncoderProbeCacheForTests()
        process.env.PATH = emptyBinDir
        const failedFirst = await probeEncoderRuntime('libx264')
        expect(failedFirst.ok).toBe(false)
        expect(failedFirst.reason).toBeTruthy()

        process.env.PATH = prevPath
        const healed = await probeEncoderRuntime('libx264')
        expect(healed).toEqual({ ok: true })

        // Cache key includes resolution & fps: 1080p:60 is cached while 1080p:30 misses under empty PATH
        process.env.PATH = emptyBinDir
        expect(await probeEncoderRuntime('libx264', { resolution: '1080p', fps: 60 })).toEqual({ ok: true })
        expect((await probeEncoderRuntime('libx264', { resolution: '1080p', fps: 30 })).ok).toBe(false)

        // Reset cache & verify probeFfmpegCapabilities advertises working host encoders
        process.env.PATH = prevPath
        resetEncoderProbeCacheForTests()
        const caps = await probeFfmpegCapabilities()
        expect(caps.available && caps.ffprobeAvailable).toBe(true)
        expect(caps.encoders).toContain('libx264')
        for (const enc of caps.encoders) {
          expect((await probeEncoderRuntime(enc)).ok, `advertised encoder ${enc}`).toBe(true)
        }
      } finally {
        if (prevPath === undefined) delete process.env.PATH
        else process.env.PATH = prevPath
        resetEncoderProbeCacheForTests()
      }
    },
    30_000
  )

  async function runMockedPipeWorker(opts: {
    jobId: string
    frameCount: number
    introFrames?: number
    outroFrames?: number
    introFadeOutFrames?: number
    outroFadeInFrames?: number
    renderFrame: (req: CaptureRequest, timeoutMs: number, signal: AbortSignal) => Promise<{ seq: number; measure: number }>
    capturePng: () => Promise<Buffer>
    writeFrame: (png: Buffer) => Promise<void>
    onFinish?: (outputChunkTmpPath: string) => Promise<void>
    onAbortAndWait?: () => Promise<void>
    onProgress?: (submittedFrames: number) => void
    onFrameCaptured?: (frameIndex: number, png: Buffer) => void
  }) {
    const tmp = makeTempDir('fermata-pipe-overlap-')
    const exportsDir = path.join(tmp, 'exports')
    fs.mkdirSync(exportsDir, { recursive: true })
    const { session } = createSealedSession(path.join(tmp, 'sessions'))
    const introFrames = opts.introFrames ?? 0
    const outroFrames = opts.outroFrames ?? 0
    const scoreFrames = opts.frameCount - introFrames - outroFrames
    const plan: FramePlan = {
      startSec: 0,
      endSec: scoreFrames / 30,
      fps: 30,
      introFrames,
      scoreFrames,
      outroFrames,
      introFadeOutFrames: opts.introFadeOutFrames ?? 0,
      outroFadeInFrames: opts.outroFadeInFrames ?? 0,
      frameCount: opts.frameCount,
      viewportWidth: 1920,
      viewportHeight: 1080,
      deviceScaleFactor: 1,
      outputWidth: 1920,
      outputHeight: 1080,
      introAudioSamples: introFrames * 1600,
      sourceAudioSamples: scoreFrames * 1600,
      outputAudioSamples: opts.frameCount * 1600,
      outputDurationSec: opts.frameCount / 30,
    }

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)

    vi.resetModules()
    vi.doMock('../../server/export/browserDriver', async () => {
      const actual = await vi.importActual<typeof import('../../server/export/browserDriver')>('../../server/export/browserDriver')
      return {
        ...actual,
        launchCaptureBrowser: async () => ({
          waitReady: async () => ({ stageWidth: 1920, stageHeight: 1080 }),
          renderFrame: opts.renderFrame,
          capturePng: opts.capturePng,
          close: async () => {},
        }),
      }
    })
    vi.doMock('../../server/export/ffmpeg', async () => {
      const actual = await vi.importActual<typeof import('../../server/export/ffmpeg')>('../../server/export/ffmpeg')
      return {
        ...actual,
        getFfmpegVersion: async () => '7.0-mock',
        startFfmpegChunkPipe: (pipeOpts: { outputChunkTmpPath: string }) => ({
          writeFrame: opts.writeFrame,
          finish: async () => {
            if (opts.onFinish) await opts.onFinish(pipeOpts.outputChunkTmpPath)
          },
          abort: () => {},
          abortAndWait: async () => {
            if (opts.onAbortAndWait) await opts.onAbortAndWait()
          },
          getStderrTail: () => '',
        }),
        muxChunksWithAudio: async (muxOpts: { outputPartPath: string }) => {
          fs.writeFileSync(muxOpts.outputPartPath, Buffer.from('mock-final-mp4'))
        },
      }
    })
    vi.doMock('../../server/export/capabilities', async () => {
      const actual = await vi.importActual<typeof import('../../server/export/capabilities')>('../../server/export/capabilities')
      return {
        ...actual,
        probeEncoderRuntime: async () => ({ ok: true }),
      }
    })
    vi.doMock('../../server/export/validation', async () => {
      const actual = await vi.importActual<typeof import('../../server/export/validation')>('../../server/export/validation')
      return {
        ...actual,
        ffprobeVideoChunk: async () => ({
          ok: true,
          frameCount: opts.frameCount,
          codecSignature: `h264|High|40|1920|1080|yuv420p|1/30000|SHA256=${'a'.repeat(64)}`,
        }),
        ffprobeOutputMp4: async () => ({ ok: true, durationSec: plan.outputDurationSec }),
      }
    })

    try {
      const { runExportWorker: runMocked } = await import('../../server/export/exportWorker')
      const res = await runMocked({
        jobId: opts.jobId,
        session,
        plan,
        encoder: 'libx264',
        filename: `${opts.jobId}.mp4`,
        exportsDir,
        serverOrigin: 'http://127.0.0.1:1',
        browser: { available: true, executablePath: '/mock/chrome', version: 'Mock 1.0' },
        security: createLocalSecurityContext(() => 1),
        signal: new AbortController().signal,
        checkpointStore: new CheckpointStore(path.join(tmp, 'checkpoints'), tmp),
        requestedWorkers: 1,
        onStage: () => {},
        onProgress: (p) => opts.onProgress?.(p.submittedFrames),
        onFrameCaptured: opts.onFrameCaptured,
      })
      await new Promise((r) => setTimeout(r, 30))
      return { res, unhandled }
    } finally {
      process.off('unhandledRejection', onUnhandled)
      vi.doUnmock('../../server/export/browserDriver')
      vi.doUnmock('../../server/export/capabilities')
      vi.doUnmock('../../server/export/ffmpeg')
      vi.doUnmock('../../server/export/validation')
      vi.resetModules()
    }
  }

  it('overlaps 1-in-flight pipe writes with Chromium capture in strict frame order and drains before finish()', async () => {
    const frameCount = 6
    const pngs = Array.from({ length: frameCount }, (_, i) => makeSolidPng(1920, 1080, i * 30, 128, 255 - i * 30))
    const pngToIndex = new Map(pngs.map((buf, i) => [buf, i]))
    const deliveredOrder: number[] = []
    const submittedSnapshots: number[] = []
    let inFlight = 0
    let maxConcurrent = 0
    let overlapCount = 0
    let finishAfterAllWrites = false
    let renderCursor = 0

    const { res, unhandled } = await runMockedPipeWorker({
      jobId: 'exp_overlap_ok_001',
      frameCount,
      renderFrame: async (req) => {
        renderCursor = req.sequence - 1
        if (inFlight > 0) overlapCount++
        await new Promise((r) => setTimeout(r, 4))
        return { seq: req.sequence, measure: req.sequence }
      },
      capturePng: async () => pngs[renderCursor],
      writeFrame: async (png) => {
        const idx = pngToIndex.get(png) ?? -1
        inFlight++
        maxConcurrent = Math.max(maxConcurrent, inFlight)
        await new Promise((r) => setTimeout(r, 12))
        deliveredOrder.push(idx)
        inFlight--
      },
      onFinish: async (tmpPath) => {
        finishAfterAllWrites = inFlight === 0 && deliveredOrder.length === frameCount
        fs.writeFileSync(tmpPath, Buffer.from('mock-chunk-mp4'))
      },
      onProgress: (submitted) => submittedSnapshots.push(submitted),
    })

    expect(unhandled).toEqual([])
    expect(res.ok, res.ok ? '' : JSON.stringify(res)).toBe(true)
    expect(deliveredOrder).toEqual([0, 1, 2, 3, 4, 5])
    expect(maxConcurrent).toBe(1)
    expect(overlapCount).toBeGreaterThanOrEqual(frameCount - 1)
    expect(finishAfterAllWrites).toBe(true)
    expect(submittedSnapshots[submittedSnapshots.length - 1]).toBe(frameCount)
  })

  it('reports overlapped EPIPE/ENOSPC/final-frame failures with zero unhandled rejections and aborts hanging renderFrame immediately on ENOSPC', async () => {
    const validPng = makeSolidPng(1920, 1080, 200, 200, 200)
    const scenarios = [
      { label: 'mid-chunk EPIPE', failAtFrame: 1, error: new Error('ffmpeg stdin EPIPE'), expectedCode: 'ENCODER_FAILED' as const },
      { label: 'mid-chunk ENOSPC', failAtFrame: 2, error: Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }), expectedCode: 'DISK_FULL' as const },
      { label: 'final-frame failure', failAtFrame: 5, error: new Error('ffmpeg failed on final frame'), expectedCode: 'ENCODER_FAILED' as const },
    ]

    for (const tc of scenarios) {
      let rendered = 0
      let writeIdx = 0
      let finishCalled = false
      let abortAndWaitCalled = false
      const { res, unhandled } = await runMockedPipeWorker({
        jobId: `exp_overlap_err_${tc.failAtFrame}`,
        frameCount: 6,
        renderFrame: async (req) => {
          rendered++
          await new Promise((r) => setTimeout(r, 8))
          return { seq: req.sequence, measure: req.sequence }
        },
        capturePng: async () => validPng,
        writeFrame: async () => {
          const i = writeIdx++
          await new Promise((r) => setTimeout(r, 2))
          if (i === tc.failAtFrame) throw tc.error
        },
        onFinish: async () => {
          finishCalled = true
        },
        onAbortAndWait: async () => {
          abortAndWaitCalled = true
        },
      })

      expect(unhandled, tc.label).toEqual([])
      expect(res.ok, tc.label).toBe(false)
      if (!res.ok && !res.cancelled) {
        expect(res.failure.code, tc.label).toBe(tc.expectedCode)
        expect(res.failure.frameIndex, tc.label).toBe(tc.failAtFrame)
      } else {
        expect.unreachable(`${tc.label}: expected structured failure`)
      }
      expect(finishCalled).toBe(false)
      expect(abortAndWaitCalled).toBe(true)
      if (tc.failAtFrame < 4) expect(rendered).toBeLessThan(6)
    }

    // Immediate ENOSPC failure aborts a hanging subsequent renderFrame so DISK_FULL wins over FRAME_TIMEOUT
    let abortedImmediately = false
    let elapsedMs = Number.POSITIVE_INFINITY
    let abortAndWaitCalled = false
    const { res, unhandled } = await runMockedPipeWorker({
      jobId: 'exp_overlap_enospc_wins',
      frameCount: 4,
      renderFrame: async (req, _timeoutMs, signal) => {
        if (req.sequence === 1) return { seq: req.sequence, measure: 1 }
        const t0 = Date.now()
        return await new Promise((_resolve, reject) => {
          const timer = setTimeout(() => {
            elapsedMs = Date.now() - t0
            reject(new Error('Simulated Chromium FRAME_TIMEOUT'))
          }, 350)
          const onAbort = () => {
            clearTimeout(timer)
            abortedImmediately = true
            elapsedMs = Date.now() - t0
            reject(new DOMException('Aborted', 'AbortError'))
          }
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        })
      },
      capturePng: async () => validPng,
      writeFrame: async () => {
        await new Promise((r) => setTimeout(r, 15))
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      },
      onAbortAndWait: async () => {
        abortAndWaitCalled = true
      },
    })

    expect(unhandled).toEqual([])
    expect(abortedImmediately).toBe(true)
    expect(elapsedMs).toBeLessThan(200)
    expect(abortAndWaitCalled).toBe(true)
    expect(res.ok).toBe(false)
    if (!res.ok && !res.cancelled) {
      expect(res.failure.code).toBe('DISK_FULL')
      expect(res.failure.frameIndex).toBe(0)
    } else {
      expect.unreachable('expected DISK_FULL failure')
    }
  })

  it('validates checkpoints asynchronously with cancellation and hardens job recovery edge cases', async () => {
    const dir = makeTempDir('fermata-cr-fixes-')
    const cpStore = new CheckpointStore(path.join(dir, 'checkpoints'))
    const plan: FramePlan = {
      startSec: 0,
      endSec: 12,
      fps: 30,
      introFrames: 0,
      scoreFrames: 360,
      outroFrames: 0,
      introFadeOutFrames: 0,
      outroFadeInFrames: 0,
      frameCount: 360,
      viewportWidth: 1920,
      viewportHeight: 1080,
      deviceScaleFactor: 1,
      outputWidth: 1920,
      outputHeight: 1080,
      introAudioSamples: 0,
      sourceAudioSamples: 12 * 48_000,
      outputAudioSamples: 12 * 48_000,
      outputDurationSec: 12,
    }
    const chunks = partitionFramePlan(plan, { targetChunkSec: 6, minFramesPerChunk: 60, singleChunkMaxSec: 1 })
    const jobId = 'exp_async_hash_1'
    cpStore.prepareOrLoad({ jobId, renderFingerprint: 'fp-async', plan, encoder: 'libx264', chunks })
    const tmp0 = cpStore.chunkTempPath(jobId, 0)
    fs.writeFileSync(tmp0, Buffer.from('chunk-0-async-bytes'))
    cpStore.commitChunk({ jobId, chunk: chunks[0], tmpFilePath: tmp0 })

    const loaded = await new CheckpointStore(path.join(dir, 'checkpoints')).prepareOrLoadAsync({
      jobId,
      renderFingerprint: 'fp-async',
      plan,
      encoder: 'libx264',
      chunks,
    })
    expect(loaded.completedChunks.has(0)).toBe(true)

    const ac = new AbortController()
    ac.abort()
    await expect(
      cpStore.prepareOrLoadAsync({ jobId, renderFingerprint: 'fp-async', plan, encoder: 'libx264', chunks }, ac.signal)
    ).rejects.toThrow()

    // JobStore normalizes missing progress, recovers cancelling -> cancelled, and flags read errors
    const jobsDir = path.join(dir, 'jobs')
    const exportsDir = path.join(dir, 'exports')
    fs.mkdirSync(jobsDir, { recursive: true })
    fs.mkdirSync(exportsDir, { recursive: true })
    fs.writeFileSync(
      path.join(jobsDir, 'exp_no_progress1.json'),
      JSON.stringify({
        recordVersion: DURABLE_JOB_RECORD_VERSION,
        phase: 'terminal',
        job: { id: 'exp_no_progress1', status: 'completed', createdAt: '2026-12-16T10:00:00.000Z' },
      })
    )
    fs.writeFileSync(
      path.join(jobsDir, 'exp_cancelling01.json'),
      JSON.stringify({
        recordVersion: DURABLE_JOB_RECORD_VERSION,
        targetKind: 'movement',
        phase: 'rendering',
        members: [
          {
            movementId: 'm1',
            sessionId: 'ses_cancel_123456',
            checkpointId: 'exp_cancelling01',
            plan: makePlan({ durationSec: 2, fps: 30 }),
            chapterTitle: 'I. Test',
          },
        ],
        filename: 'cancel.mp4',
        job: {
          id: 'exp_cancelling01',
          targetKind: 'movement',
          status: 'cancelling',
          createdAt: '2026-12-16T11:00:00.000Z',
          progress: { totalFrames: 60, capturedFrames: 10, submittedFrames: 10, percentage: 16 },
        },
      })
    )
    fs.writeFileSync(path.join(jobsDir, 'exp_corrupt_0001.json'), '{not-json')

    const store = new JobStore(jobsDir, exportsDir)
    const { records, expiredSessionIds, hadReadErrors } = store.loadAndRecoverRecords()
    expect(hadReadErrors).toBe(true)
    const noProg = records.find((r) => r.job.id === 'exp_no_progress1')
    expect(noProg?.job.progress.totalFrames).toBe(0)
    const cancelling = records.find((r) => r.job.id === 'exp_cancelling01')
    expect(cancelling?.job.status).toBe('cancelled')
    expect(cancelling?.job.resumable).toBe(false)
    expect(expiredSessionIds).toContain('ses_cancel_123456')
  })

  it('reuses static opaque title/outro hold PNGs per chunk while firing onFrameCaptured and progress for every frame', async () => {
    const titlePng = makeSolidPng(1920, 1080, 247, 245, 240)
    const scorePng = makeSolidPng(1920, 1080, 200, 220, 230)
    const outroPng = makeSolidPng(1920, 1080, 241, 238, 231)
    let renderCalls = 0
    let captureCalls = 0
    let lastPhase = 'title'
    const capturedIndices: number[] = []
    let writtenFrames = 0

    // 10 frames: 4 title (3 static hold + 1 fade), 2 score, 4 outro (1 fade + 3 static hold)
    const { res, unhandled } = await runMockedPipeWorker({
      jobId: 'exp_static_card_001',
      frameCount: 10,
      introFrames: 4,
      introFadeOutFrames: 1,
      outroFrames: 4,
      outroFadeInFrames: 1,
      renderFrame: async (req) => {
        renderCalls++
        lastPhase = req.phase
        return { seq: req.sequence, measure: 1 }
      },
      capturePng: async () => {
        captureCalls++
        return lastPhase === 'title' ? titlePng : lastPhase === 'outro' ? outroPng : scorePng
      },
      writeFrame: async () => {
        writtenFrames++
      },
      onFinish: async (tmpPath) => {
        fs.writeFileSync(tmpPath, Buffer.from('mock-chunk-mp4'))
      },
      onFrameCaptured: (idx) => {
        capturedIndices.push(idx)
      },
    })

    expect(unhandled).toEqual([])
    expect(res.ok, res.ok ? '' : JSON.stringify(res)).toBe(true)
    // 3 title hold -> 1 render, 1 title fade -> 1, 2 score -> 2, 1 outro fade -> 1, 3 outro hold -> 1 = 6 total!
    expect(renderCalls).toBe(6)
    expect(captureCalls).toBe(6)
    expect(writtenFrames).toBe(10)
    expect(capturedIndices).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  it.runIf(FFMPEG_PROBE.available)(
    'delays 44.1 kHz audio by exact title-card intro samples in real FFmpeg mux and validates stereo 48 kHz output',
    async () => {
      const tmp = makeTempDir('fermata-title-sync-')
      const cpStore = new CheckpointStore(path.join(tmp, 'checkpoints'))
      const jobId = 'exp_title_sync_001'
      // 1.0s title card + 2.0s score starting at 1.0s + 0.5s outro = 3.5s @ 30fps (105 frames)
      const plan = makePlan({ startSec: 1.0, durationSec: 2.0, fps: 30, introFrames: 30, outroFrames: 15 })
      const chunks = partitionFramePlan(plan, { singleChunkMaxSec: 10 })
      cpStore.prepareOrLoad({ jobId, renderFingerprint: 'fp-title-sync', plan, encoder: 'libx264', chunks })
      const ac = new AbortController()
      await encodeAndCommitRealChunk(cpStore, jobId, plan, chunks[0], makeSolidPng(1920, 1080, 247, 245, 240), ac.signal)

      // Source clicks at 1.5s and 2.5s -> after startSec=1.0s + intro=1.0s -> expected at 1.5s and 2.5s in output!
      const wavPath = path.join(tmp, 'clicks-44100.wav')
      fs.writeFileSync(wavPath, makeClickTrackWav44100(4.0, [1.5, 2.5]))

      const outMp4 = path.join(tmp, 'out-title-sync.mp4')
      const concatListPath = cpStore.writeConcatList(jobId, chunks, plan.fps)
      await muxChunksWithAudio({ plan, concatListPath, audioPath: wavPath, outputPartPath: outMp4, signal: ac.signal })

      const validated = await ffprobeOutputMp4(outMp4, 1920, 1080, plan.outputDurationSec, {
        expectedFrameCount: plan.frameCount,
        expectedFps: plan.fps,
        verifyTimestamps: true,
      })
      expect(validated.ok, validated.ok ? '' : validated.message).toBe(true)

      // Decode audio back to 48 kHz f32le mono and confirm exact click positions
      const { stdout: pcmBuf } = await execFileAsync(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-i', outMp4, '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1'],
        { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 }
      )
      const samples = new Float32Array(pcmBuf.buffer, pcmBuf.byteOffset, pcmBuf.byteLength / 4)
      const findPeakSec = (centerSec: number) => {
        const start = Math.max(0, Math.floor((centerSec - 0.15) * 48_000))
        const end = Math.min(samples.length, Math.ceil((centerSec + 0.15) * 48_000))
        let peakIdx = start
        let peakVal = 0
        for (let i = start; i < end; i++) {
          const v = Math.abs(samples[i])
          if (v > peakVal) {
            peakVal = v
            peakIdx = i
          }
        }
        return { sec: peakIdx / 48_000, peakVal }
      }
      // Title card silence window (0.0s..0.9s) must be silent
      const titleCheck = findPeakSec(0.5)
      expect(titleCheck.peakVal).toBeLessThan(0.01)
      // Shifted clicks at 1.5s and 2.5s must land within <= 1 frame (33.3ms)
      const c1 = findPeakSec(1.5)
      const c2 = findPeakSec(2.5)
      expect(c1.peakVal).toBeGreaterThan(0.2)
      expect(c2.peakVal).toBeGreaterThan(0.2)
      expect(Math.abs(c1.sec - 1.5)).toBeLessThanOrEqual(1 / 30)
      expect(Math.abs(c2.sec - 2.5)).toBeLessThanOrEqual(1 / 30)
    },
    30_000
  )
})
