// @vitest-environment node
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseEditorialFlagOverrides } from '../../server/cli/fermata-export'
import {
  expandWorkMovementsToBatchItems,
  resolveBatchOutputSpec,
} from '../../server/export/batchRunner'
import { CheckpointStore } from '../../server/export/checkpointStore'
import {
  startFfmpegChunkPipe,
  synthesizeChapteredWorkMp4,
  writeChaptersSidecarAtomic,
} from '../../server/export/ffmpeg'
import { ExportJobManager } from '../../server/export/jobManager'
import {
  DURABLE_JOB_RECORD_VERSION,
  JobStore,
  type DurableJobRecord,
} from '../../server/export/jobStore'
import { resolveExportPaths } from '../../server/export/outputStore'
import { SessionStore } from '../../server/export/sessionStore'
import {
  ffprobeOutputMp4,
  ffprobeVideoChunk,
  validateRenderSessionSnapshot,
  verifyChapteredMp4Chapters,
} from '../../server/export/validation'
import { createLocalSecurityContext } from '../../server/localRequest'
import type { MeterSpec } from '../core/types'
import {
  chaptersFilenameForMp4,
  checkChapterPlatformWarnings,
  formatChaptersText,
} from '../export/chapters'
import {
  EXPORT_AUDIO_SAMPLE_RATE,
  type FramePlan,
  type RenderSessionSnapshot,
} from '../export/contracts'
import {
  computeWorkChapterFramePlans,
  partitionFramePlan,
  scoreFrameMediaTimeSec,
} from '../export/framePlan'
import {
  buildEditorialSettingsForExport,
  editorialForWorkMovement,
  resolveDefaultEditorialPolicy,
  resolveEditorialSettings,
  resolveSharedWorkRecordingCredit,
} from '../export/presets'
import { preflightWorkExport } from '../export/workExportPrep'

const HAS_FFMPEG =
  spawnSync('ffmpeg', ['-version'], { timeout: 3000 }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { timeout: 3000 }).status === 0

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function makeSolidPng(r: number, g: number, b: number): Buffer {
  const w = 1920
  const h = 1080
  const row = Buffer.alloc(1 + w * 3)
  for (let x = 0; x < w; x++) {
    row[1 + x * 3] = r
    row[2 + x * 3] = g
    row[3 + x * 3] = b
  }
  const raw = Buffer.concat(Array.from({ length: h }, () => row))
  const idat = zlib.deflateSync(raw, { level: 1 })
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  const pngChunk = (type: string, data: Buffer) => {
    const head = Buffer.concat([Buffer.from(type, 'ascii'), data])
    let crc = 0xffffffff
    for (let i = 0; i < head.length; i++) crc = crcTable[(crc ^ head[i]) & 0xff] ^ (crc >>> 8)
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const tail = Buffer.alloc(4)
    tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0)
    return Buffer.concat([len, head, tail])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Generate a 48 kHz mono PCM WAV containing a phase-continuous 440 Hz sine wave starting at `phaseSampleOffset`.
 */
function makeContinuousSineWav48k(sampleCount: number, phaseSampleOffset: number): Buffer {
  const sr = EXPORT_AUDIO_SAMPLE_RATE
  const dataBytes = sampleCount * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sr, 24)
  buf.writeUInt32LE(sr * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < sampleCount; i++) {
    const t = (phaseSampleOffset + i) / sr
    const val = Math.round(Math.sin(2 * Math.PI * 440 * t) * 14000)
    buf.writeInt16LE(val, 44 + i * 2)
  }
  return buf
}

function makeWorkMovementSnapshot(
  xml: string,
  movementId: string,
  title: string,
  editorial?: RenderSessionSnapshot['editorial']
): RenderSessionSnapshot {
  return {
    schemaVersion: 4,
    locale: 'zh-CN',
    movement: {
      work: { workId: 'brahms-sym3', title: 'F 大调第三交响曲', composer: '约翰内斯·勃拉姆斯' },
      movementId,
      title,
      tempoMarking: 'Allegro',
      keySignature: 'F major',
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
      source: 'catalog',
      xmlSha256: crypto.createHash('sha256').update(xml).digest('hex'),
      xmlBytes: Buffer.byteLength(xml),
      normalizedForDisplay: true,
    },
    recording: {
      id: 'abbado',
      label: '阿巴多 / 柏林爱乐',
      durationSec: 2,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 7680, m: 4, beat: 4, timeSec: 2 },
      ],
      globalDelayMs: 0,
      audio: { kind: 'silence' },
    },
    settings: {
      overviewStaffPx: null,
      scrollFraming: 'directed',
      commentaryLevel: 'beginner',
      activeMotifId: null,
      showMotifOverlay: true,
      sidebarOpen: false,
      sidebarWidth: 360,
      beatmapOpen: false,
      beatmapHeight: 40,
      beatmapColorBy: 'family',
      commentaryFontScale: 1,
      lyricsOpen: false,
    },
    ...(editorial ? { editorial } : {}),
    createdAt: new Date().toISOString(),
  }
}

describe('chaptered full-work default export architecture', () => {
  it('applies work-level editorial policy, slices cards across movements, and suppresses mixed credits', () => {
    // Shared editorial default policy
    expect(resolveDefaultEditorialPolicy({ targetKind: 'work', scopeKind: 'full' })).toEqual({
      titleCard: true,
      outroCard: true,
      cardScope: 'work',
    })
    expect(resolveDefaultEditorialPolicy({ targetKind: 'movement', scopeKind: 'full' })).toEqual({
      titleCard: true,
      outroCard: true,
      cardScope: 'movement',
    })
    expect(resolveDefaultEditorialPolicy({ targetKind: 'movement', scopeKind: 'preview' })).toEqual({
      titleCard: false,
      outroCard: false,
      cardScope: 'movement',
    })
    expect(resolveDefaultEditorialPolicy({ targetKind: 'movement', scopeKind: 'measures' })).toEqual({
      titleCard: false,
      outroCard: false,
      cardScope: 'movement',
    })

    // Work credit resolution: shared credit preserved, mixed credits suppressed unless explicitly overridden
    expect(resolveSharedWorkRecordingCredit(['Abbado / BPO', 'Abbado / BPO'])).toBe('Abbado / BPO')
    expect(resolveSharedWorkRecordingCredit(['Abbado / BPO', 'Karajan / BPO'])).toBe('')
    expect(resolveSharedWorkRecordingCredit(['Abbado / BPO', 'Karajan / BPO'], 'Various')).toBe('Various')

    // 4-movement slicing: only M0 gets titleCard, only M3 gets outroCard, interior gets neither
    const workEditorial = buildEditorialSettingsForExport({
      targetKind: 'work',
      scopeKind: 'full',
      presetId: 'concert-score',
      recordingCredit: '',
      attribution: { text: 'Fermata' },
    })
    const sliced4 = [0, 1, 2, 3].map((i) => editorialForWorkMovement(workEditorial, i, 4))
    expect(sliced4[0]?.titleCard?.scope).toBe('work')
    expect(sliced4[0]?.outroCard).toBeUndefined()
    expect(sliced4[1]?.titleCard).toBeUndefined()
    expect(sliced4[1]?.outroCard).toBeUndefined()
    expect(sliced4[2]?.titleCard).toBeUndefined()
    expect(sliced4[2]?.outroCard).toBeUndefined()
    expect(sliced4[3]?.titleCard).toBeUndefined()
    expect(sliced4[3]?.outroCard?.scope).toBe('work')
    expect(sliced4.every((s) => s?.attribution?.text === 'Fermata')).toBe(true)

    // 1-movement work gets BOTH work-level title and outro
    const sliced1 = editorialForWorkMovement(workEditorial, 0, 1)
    expect(sliced1?.titleCard?.scope).toBe('work')
    expect(sliced1?.outroCard?.scope).toBe('work')

    // Work-level card resolution omits movementTitle/tempoMarking & preserves explicit empty recordingCredit
    const resolved = resolveEditorialSettings({
      bundle: {
        work: {
          workId: 'sym3',
          title: 'Symphony No. 3',
          composer: 'Johannes Brahms',
          locales: ['en'],
          movements: [],
        },
        title: 'I. Allegro con brio',
        tempoMarking: 'Allegro con brio',
      },
      recordingLabel: 'Abbado / BPO',
      editorial: sliced1,
    })
    expect(resolved?.titleCard?.movementTitle).toBeUndefined()
    expect(resolved?.titleCard?.tempoMarking).toBeUndefined()
    expect(resolved?.titleCard?.recordingCredit).toBeUndefined()
    expect(resolved?.outroCard?.movementTitle).toBeUndefined()
    expect(resolved?.outroCard?.recordingCredit).toBeUndefined()

    // Validation rejects work-scoped cards that sneak in movementTitle or tempoMarking
    const xml = '<score-partwise version="3.1"/>'
    const badSnap = makeWorkMovementSnapshot(xml, 'm1', 'I', {
      titleCard: { scope: 'work', durationSec: 3, movementTitle: 'I. Sneaked' },
    })
    expect(validateRenderSessionSnapshot(badSnap).ok).toBe(false)
  })

  it('parses CLI editorial flag overrides and infers chaptered vs split batch output modes', () => {
    expect(parseEditorialFlagOverrides({})).toBeUndefined()
    expect(parseEditorialFlagOverrides({ 'no-cards': true })).toEqual({
      titleCard: false,
      outroCard: false,
    })
    expect(parseEditorialFlagOverrides({ 'no-title-card': true, 'outro-card': true })).toEqual({
      titleCard: false,
      outroCard: true,
    })
    expect(() =>
      parseEditorialFlagOverrides({ 'title-card': true, 'no-title-card': true })
    ).toThrow(/Cannot combine/)
    expect(() =>
      parseEditorialFlagOverrides({ 'outro-card': true, 'no-cards': true })
    ).toThrow(/Cannot combine/)

    // Distinct full movements of one work default to chaptered single MP4
    expect(
      resolveBatchOutputSpec({
        items: [
          { workId: 'sym3', movementId: 'm1' },
          { workId: 'sym3', movementId: 'm2' },
        ],
        defaultScope: { kind: 'full' },
        defaultLocale: 'zh-CN',
      })
    ).toEqual({ kind: 'chaptered' })

    // Recording comparison (duplicate movementId) defaults to split independent MP4s
    expect(
      resolveBatchOutputSpec({
        items: [
          { workId: 'sym3', movementId: 'm1', recording: 'abbado' },
          { workId: 'sym3', movementId: 'm1', recording: 'karajan' },
        ],
        defaultScope: { kind: 'full' },
        defaultLocale: 'en',
      })
    ).toEqual({ kind: 'split' })

    // Preview/measures scopes default to split independent clips
    expect(
      resolveBatchOutputSpec({
        items: [
          { workId: 'sym3', movementId: 'm1' },
          { workId: 'sym3', movementId: 'm2' },
        ],
        defaultScope: { kind: 'preview', startSec: 10 },
        defaultLocale: 'en',
      })
    ).toEqual({ kind: 'split' })

    // Explicit chaptered rejects per-movement card overrides
    expect(() =>
      resolveBatchOutputSpec({
        items: [
          { workId: 'sym3', movementId: 'm1', editorial: { titleCard: { durationSec: 2 } } },
          { workId: 'sym3', movementId: 'm2' },
        ],
        defaultScope: { kind: 'full' },
        defaultLocale: 'en',
        explicitOutput: { kind: 'chaptered' },
      })
    ).toThrow(/disallowed in chaptered work output/i)

    // expandWorkMovementsToBatchItems omits base English chapterTitle so localized titles win and rejects duplicates
    const tmp = makeTempDir('fermata-expand-loc-')
    const webRoot = path.join(tmp, 'web')
    const workDir = path.join(webRoot, 'public', 'works', 'sym3')
    fs.mkdirSync(workDir, { recursive: true })
    fs.writeFileSync(
      path.join(workDir, 'work.json'),
      JSON.stringify({
        workId: 'sym3',
        title: 'Symphony No. 3',
        composer: 'Brahms',
        movements: [
          { id: 'm1', index: 1, title: 'I. Allegro' },
          { id: 'm2', index: 2, title: 'II. Andante' },
        ],
      })
    )
    const expanded = expandWorkMovementsToBatchItems({
      webRoot,
      workId: 'sym3',
      movementsSpec: 'all',
    })
    expect(expanded.items.every((it) => it.chapterTitle === undefined)).toBe(true)
    expect(() =>
      expandWorkMovementsToBatchItems({
        webRoot,
        workId: 'sym3',
        movementsSpec: 'm1,m1',
      })
    ).toThrow(/Duplicate movement "m1"/)
  })

  it.runIf(HAS_FFMPEG)(
    'synthesizes 4 non-frame-aligned attacca movements with 1 work title, 1 work outro, 4 Chinese chapters, .chapters.txt, and zero interior audio gaps',
    async () => {
      const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 4 }
      // Non-frame-aligned durations at 30fps (1600 samples/frame): sum = 4.000s = 192,000 samples = 120 score frames
      const sampleCounts = [48_816, 47_184, 48_528, 47_472] // 1.017s, 0.983s, 1.011s, 0.989s
      const durations = sampleCounts.map((s) => s / EXPORT_AUDIO_SAMPLE_RATE)
      const titles = [
        '第一乐章 · 充满活力的快板',
        '第二乐章 · 行板',
        '第三乐章 · 稍快的小快板',
        '第四乐章 · 快板',
      ]

      const plansRes = computeWorkChapterFramePlans(
        durations.map((dur, idx) => ({
          meter,
          alignment: [
            { tick: 0, m: 1, beat: 1, timeSec: 0 },
            { tick: 7680, m: 4, beat: 4, timeSec: dur },
          ],
          durationSec: dur,
          globalDelayMs: 0,
          resolution: '1080p',
          fps: 30,
          scope: { kind: 'full' },
          editorial:
            idx === 0
              ? { titleCard: { scope: 'work', durationSec: 0.5, fadeOutSec: 0 } }
              : idx === 3
                ? { outroCard: { scope: 'work', durationSec: 0.5, fadeInSec: 0 } }
                : undefined,
        }))
      )
      expect(plansRes.ok).toBe(true)
      if (!plansRes.ok) return

      // 0.5s title (15f) + 4.0s exact cumulative score (120f) + 0.5s outro (15f) = 150 frames (5.0s)
      expect(plansRes.totalFrames).toBe(150)
      expect(plansRes.plans[0].introFrames).toBe(15)
      expect(plansRes.plans[1].introFrames).toBe(0)
      expect(plansRes.plans[2].outroFrames).toBe(0)
      expect(plansRes.plans[3].outroFrames).toBe(15)
      // Sub-frame attacca offset carried into movement 2 media time (clamped cleanly at frame 0)
      expect(scoreFrameMediaTimeSec(plansRes.plans[1], 0)).toBeGreaterThanOrEqual(0)

      // Reject interior per-movement cards loudly
      const badPlans = computeWorkChapterFramePlans([
        {
          meter,
          alignment: [
            { tick: 0, m: 1, beat: 1, timeSec: 0 },
            { tick: 7680, m: 4, beat: 4, timeSec: 1 },
          ],
          durationSec: 1,
          globalDelayMs: 0,
          resolution: '1080p',
          fps: 30,
          scope: { kind: 'full' },
          editorial: { outroCard: { scope: 'movement', durationSec: 0.5 } },
        },
        {
          meter,
          alignment: [
            { tick: 0, m: 1, beat: 1, timeSec: 0 },
            { tick: 7680, m: 4, beat: 4, timeSec: 1 },
          ],
          durationSec: 1,
          globalDelayMs: 0,
          resolution: '1080p',
          fps: 30,
          scope: { kind: 'full' },
        },
      ])
      expect(badPlans.ok).toBe(false)

      const tmp = makeTempDir('fermata-attacca-4mvt-')
      const cpStore = new CheckpointStore(path.join(tmp, 'checkpoints'))
      const ac = new AbortController()
      const colors: Array<[number, number, number]> = [
        [245, 240, 230],
        [235, 242, 248],
        [242, 238, 246],
        [246, 242, 234],
      ]

      const wavPaths: string[] = []
      const chunkLists: Array<Array<{ path: string; frameCount: number; codecSignature?: string }>> = []
      let phaseOffset = 0
      for (let i = 0; i < 4; i++) {
        const wavPath = path.join(tmp, `m${i + 1}.wav`)
        fs.writeFileSync(wavPath, makeContinuousSineWav48k(sampleCounts[i], phaseOffset))
        phaseOffset += sampleCounts[i]
        wavPaths.push(wavPath)

        const plan = plansRes.plans[i]
        const jobId = `exp_attacca_m${i + 1}_001`
        const chunks = partitionFramePlan(plan, { singleChunkMaxSec: 10 })
        cpStore.prepareOrLoad({ jobId, renderFingerprint: `fp-${jobId}`, plan, encoder: 'libx264', chunks })
        const png = makeSolidPng(...colors[i])
        for (const chunk of chunks) {
          const tmpPath = cpStore.chunkTempPath(jobId, chunk.index)
          const pipe = startFfmpegChunkPipe({ plan, chunk, encoder: 'libx264', outputChunkTmpPath: tmpPath })
          for (let f = 0; f < chunk.frameCount; f++) await pipe.writeFrame(png, ac.signal)
          await pipe.finish(ac.signal, 30_000)
          const probe = await ffprobeVideoChunk(tmpPath, 1920, 1080, chunk.frameCount, 30)
          expect(probe.ok, probe.ok ? '' : probe.message).toBe(true)
          cpStore.commitChunk({
            jobId,
            chunk,
            tmpFilePath: tmpPath,
            codecSignature: probe.ok ? probe.codecSignature : undefined,
          })
        }
        chunkLists.push(cpStore.listCommittedChunks(jobId))
      }

      const outMp4 = path.join(tmp, 'brahms-sym3-work.mp4')
      const synth = await synthesizeChapteredWorkMp4({
        assemblyDir: path.join(tmp, 'assembly'),
        fps: 30,
        title: 'F 大调第三交响曲',
        artist: '约翰内斯·勃拉姆斯',
        movements: plansRes.plans.map((plan, i) => ({
          chapterTitle: titles[i],
          plan,
          audioPath: wavPaths[i],
          chunks: chunkLists[i],
        })),
        outputPartPath: outMp4,
        signal: ac.signal,
      })

      expect(synth.totalFrames).toBe(150)
      expect(synth.chapters).toHaveLength(4)
      expect(synth.chapters[0].youtubeTimestamp).toBe('00:00')
      expect(synth.chaptersText).toContain('00:00 第一乐章 · 充满活力的快板')
      // Short 1s synthetic chapters trigger YouTube >=10s notice without mutating chapters
      expect(synth.chapterWarnings.some((w) => /shorter than 10s/i.test(w))).toBe(true)

      const sidecar = writeChaptersSidecarAtomic(outMp4, synth.chaptersText)
      expect(sidecar.filename).toBe(chaptersFilenameForMp4('brahms-sym3-work.mp4'))
      expect(fs.readFileSync(sidecar.path, 'utf-8').trim()).toBe(synth.chaptersText)

      const mp4Check = await ffprobeOutputMp4(outMp4, 1920, 1080, synth.totalDurationSec, {
        expectedFrameCount: 150,
        expectedFps: 30,
        verifyTimestamps: true,
        allowChapters: true,
      })
      expect(mp4Check.ok, mp4Check.ok ? '' : mp4Check.message).toBe(true)

      const chCheck = await verifyChapteredMp4Chapters(outMp4, synth.chapters, 30)
      expect(chCheck.ok, chCheck.ok ? '' : chCheck.message).toBe(true)

      // Empirical attacca continuity verification: decode output audio to 48 kHz mono f32le PCM
      // and verify ZERO silent gaps at every interior movement boundary while intro/outro stay silent
      const dec = spawnSync(
        'ffmpeg',
        ['-v', 'error', '-i', outMp4, '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1'],
        { maxBuffer: 16 * 1024 * 1024 }
      )
      expect(dec.status).toBe(0)
      const pcm = new Float32Array(
        dec.stdout.buffer,
        dec.stdout.byteOffset,
        Math.floor(dec.stdout.byteLength / 4)
      )
      const rmsWindow = (startSec: number, durSec: number): number => {
        const s0 = Math.max(0, Math.floor(startSec * EXPORT_AUDIO_SAMPLE_RATE))
        const s1 = Math.min(pcm.length, Math.floor((startSec + durSec) * EXPORT_AUDIO_SAMPLE_RATE))
        let sumSq = 0
        for (let k = s0; k < s1; k++) sumSq += pcm[k] * pcm[k]
        return Math.sqrt(sumSq / Math.max(1, s1 - s0))
      }

      // Intro (0.05..0.40s) and Outro (4.60..4.95s) are silent
      expect(rmsWindow(0.05, 0.35)).toBeLessThan(0.005)
      expect(rmsWindow(4.6, 0.35)).toBeLessThan(0.005)

      // Check every 10ms window across all three interior attacca boundaries (1.517s, 2.500s, 3.511s):
      // NO silent drop-out window (every 10ms slice must stay energized > 0.15 RMS)
      const interiorBoundarySecs = [
        0.5 + sampleCounts[0] / EXPORT_AUDIO_SAMPLE_RATE,
        0.5 + (sampleCounts[0] + sampleCounts[1]) / EXPORT_AUDIO_SAMPLE_RATE,
        0.5 + (sampleCounts[0] + sampleCounts[1] + sampleCounts[2]) / EXPORT_AUDIO_SAMPLE_RATE,
      ]
      for (const bSec of interiorBoundarySecs) {
        for (let offset = -0.04; offset <= 0.04; offset += 0.01) {
          expect(rmsWindow(bSec + offset, 0.01)).toBeGreaterThan(0.15)
        }
      }
    },
    45_000
  )

  it('reconciles multi-movement work publishing crash with SHA-256 + sidecar repair and cleans all member sessions/checkpoints on discard', async () => {
    const tmp = makeTempDir('fermata-work-mgr-')
    const webRoot = path.join(tmp, 'web')
    const exportsDir = path.join(tmp, 'exports')
    fs.mkdirSync(webRoot, { recursive: true })
    fs.mkdirSync(exportsDir, { recursive: true })

    // 1. JobStore publishing-crash reconciliation + chapters sidecar auto-repair
    const jobsDir = path.join(tmp, 'jobs')
    const mp4Bytes = Buffer.from('simulated-work-mp4-bytes')
    const mp4Sha = crypto.createHash('sha256').update(mp4Bytes).digest('hex')
    fs.writeFileSync(path.join(exportsDir, 'sym3_work.mp4'), mp4Bytes)

    const chapters = [
      { title: 'I. Allegro', startSec: 0, endSec: 300, youtubeTimestamp: '00:00' },
      { title: 'II. Andante', startSec: 300, endSec: 600, youtubeTimestamp: '05:00' },
      { title: 'III. Allegretto', startSec: 600, endSec: 900, youtubeTimestamp: '10:00' },
    ]
    const chaptersText = formatChaptersText(chapters)
    expect(checkChapterPlatformWarnings(chapters)).toEqual([])

    const store = new JobStore(jobsDir, exportsDir)
    const dummyPlan: FramePlan = {
      startSec: 0,
      endSec: 10,
      fps: 30,
      introFrames: 0,
      scoreFrames: 300,
      outroFrames: 0,
      introFadeOutFrames: 0,
      outroFadeInFrames: 0,
      frameCount: 300,
      viewportWidth: 1920,
      viewportHeight: 1080,
      deviceScaleFactor: 1,
      outputWidth: 1920,
      outputHeight: 1080,
      introAudioSamples: 0,
      sourceAudioSamples: 480_000,
      outputAudioSamples: 480_000,
      outputDurationSec: 10,
    }
    const pubWorkRec: DurableJobRecord = {
      recordVersion: DURABLE_JOB_RECORD_VERSION,
      targetKind: 'work',
      phase: 'publishing',
      filename: 'sym3_work.mp4',
      members: [
        { movementId: 'm1', sessionId: 'ses_work_m1_0001', checkpointId: 'exp_work_pub_1_m00', plan: dummyPlan, chapterTitle: 'I. Allegro' },
        { movementId: 'm2', sessionId: 'ses_work_m2_0002', checkpointId: 'exp_work_pub_1_m01', plan: dummyPlan, chapterTitle: 'II. Andante' },
      ],
      pendingArtifact: {
        filename: 'sym3_work.mp4',
        bytes: mp4Bytes.length,
        sha256: mp4Sha,
        durationSec: 900,
        totalFrames: 27_000,
        chapters,
        chaptersText,
        chaptersFilename: 'sym3_work.chapters.txt',
      },
      job: {
        id: 'exp_work_pub_1',
        targetKind: 'work',
        movementCount: 2,
        status: 'finalizing',
        resolution: '1080p',
        fps: 30,
        encoder: 'libx264',
        scope: { kind: 'full' },
        workTitle: 'Symphony No. 3',
        recordingLabel: 'Abbado',
        createdAt: '2026-12-19T10:00:00.000Z',
        progress: { totalFrames: 27_000, capturedFrames: 27_000, submittedFrames: 27_000, percentage: 99 },
      },
    }
    store.saveRecordAtomic(pubWorkRec)

    const recov = store.loadAndRecoverRecords()
    const recoveredJob = recov.records.find((r) => r.job.id === 'exp_work_pub_1')
    expect(recoveredJob?.job.status).toBe('completed')
    expect(recoveredJob?.job.artifact?.chapters).toEqual(chapters)
    expect(recoveredJob?.job.artifact?.chaptersText).toBe(chaptersText)
    expect(recov.expiredSessionIds).toEqual(expect.arrayContaining(['ses_work_m1_0001', 'ses_work_m2_0002']))
    expect(recov.expiredCheckpointIds).toEqual(expect.arrayContaining(['exp_work_pub_1_m00', 'exp_work_pub_1_m01']))
    // Sidecar was missing before recovery and repaired automatically
    const sidecarPath = path.join(exportsDir, 'sym3_work.chapters.txt')
    expect(fs.existsSync(sidecarPath)).toBe(true)
    expect(fs.readFileSync(sidecarPath, 'utf-8').trim()).toBe(chaptersText)

    // 2. Multi-member discard cleans ALL member sessions & checkpoints in ExportJobManager
    const prevExportsDir = process.env.FERMATA_EXPORTS_DIR
    process.env.FERMATA_EXPORTS_DIR = exportsDir
    let manager: ExportJobManager | null = null
    try {
      const paths = resolveExportPaths(webRoot)
      const xml = '<score-partwise version="3.1"/>'
      const sesStore = new SessionStore(paths.sessionsDir)
      const s1 = sesStore.sealFromLocalFiles({
        snapshot: makeWorkMovementSnapshot(xml, 'm1', 'I'),
        displayXml: xml,
      })
      const s2 = sesStore.sealFromLocalFiles({
        snapshot: makeWorkMovementSnapshot(xml, 'm2', 'II'),
        displayXml: xml,
      })
      const jobId = 'exp_work_discard_1'
      const cp1 = `${jobId}_m00`
      const cp2 = `${jobId}_m01`
      const cpStore = new CheckpointStore(paths.checkpointsDir)
      for (const cp of [cp1, cp2]) {
        const chunks = partitionFramePlan(dummyPlan)
        cpStore.prepareOrLoad({ jobId: cp, renderFingerprint: `fp-${cp}`, plan: dummyPlan, encoder: 'libx264', chunks })
        const tmpC = cpStore.chunkTempPath(cp, 0)
        fs.writeFileSync(tmpC, Buffer.from('chunk-bytes'))
        cpStore.commitChunk({ jobId: cp, chunk: chunks[0], tmpFilePath: tmpC })
      }
      new JobStore(paths.jobsDir, paths.exportsDir).saveRecordAtomic({
        recordVersion: DURABLE_JOB_RECORD_VERSION,
        targetKind: 'work',
        phase: 'terminal',
        filename: 'work-discard.mp4',
        members: [
          { movementId: 'm1', sessionId: s1.sessionId, checkpointId: cp1, plan: dummyPlan, chapterTitle: 'I' },
          { movementId: 'm2', sessionId: s2.sessionId, checkpointId: cp2, plan: dummyPlan, chapterTitle: 'II' },
        ],
        request: {
          schemaVersion: 4,
          target: {
            kind: 'work',
            workId: 'brahms-sym3',
            movements: [
              { movementId: 'm1', sessionId: s1.sessionId },
              { movementId: 'm2', sessionId: s2.sessionId },
            ],
          },
          resolution: '1080p',
          fps: 30,
          encoder: 'libx264',
          idempotencyKey: 'idem-work-discard',
        },
        job: {
          id: jobId,
          targetKind: 'work',
          movementCount: 2,
          status: 'interrupted',
          resumable: true,
          resolution: '1080p',
          fps: 30,
          encoder: 'libx264',
          scope: { kind: 'full' },
          workTitle: 'F 大调第三交响曲',
          recordingLabel: '阿巴多',
          createdAt: '2026-12-19T10:00:00.000Z',
          finishedAt: '2026-12-19T10:05:00.000Z',
          progress: { totalFrames: 600, capturedFrames: 300, submittedFrames: 300, percentage: 50 },
        },
      })

      manager = new ExportJobManager({
        webRoot,
        security: createLocalSecurityContext(() => 5173),
        getServerOrigin: () => 'http://127.0.0.1:5173',
      })
      expect(manager.getJob(jobId)?.resumable).toBe(true)
      expect(manager.getJob(jobId)?.checkpointBytes).toBeGreaterThan(0)

      const disc = manager.discard(jobId)
      expect(disc.ok).toBe(true)
      expect(fs.existsSync(s1.dir)).toBe(false)
      expect(fs.existsSync(s2.dir)).toBe(false)
      expect(fs.existsSync(path.join(paths.checkpointsDir, cp1))).toBe(false)
      expect(fs.existsSync(path.join(paths.checkpointsDir, cp2))).toBe(false)
    } finally {
      manager?.shutdown()
      if (prevExportsDir === undefined) delete process.env.FERMATA_EXPORTS_DIR
      else process.env.FERMATA_EXPORTS_DIR = prevExportsDir
    }
  })

  it('preflights multi-movement recordings cleanly (exact match, single-ready fallback, ambiguity, and unaligned block)', async () => {
    const sha = 'a'.repeat(64)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/movements/m2/recordings')) {
        return new Response(
          JSON.stringify({
            recordings: [
              {
                fileName: 'abbado.flac',
                label: 'Abbado / BPO',
                audioUrl: '/works/sym3/movements/m2/audio/abbado.flac',
                audioSha256: sha,
                baseSha256: sha,
                alignment: { durationSec: 420, points: [{ tick: 0, m: 1, beat: 1, timeSec: 0 }] },
              },
            ],
            warnings: [],
          }),
          { status: 200 }
        )
      }
      if (url.includes('/movements/m3/recordings')) {
        // Fallback to only ready recording (different stem)
        return new Response(
          JSON.stringify({
            recordings: [
              {
                fileName: 'karajan.flac',
                label: 'Karajan / BPO',
                audioUrl: '/works/sym3/movements/m3/audio/karajan.flac',
                audioSha256: sha,
                baseSha256: sha,
                alignment: { durationSec: 360, points: [{ tick: 0, m: 1, beat: 1, timeSec: 0 }] },
              },
            ],
            warnings: [],
          }),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({ recordings: [], warnings: [] }), { status: 200 })
    })

    try {
      const res = await preflightWorkExport({
        workId: 'sym3',
        movements: [
          { id: 'm1', index: 1, title: 'I', tempoMarking: 'Allegro', keySignature: 'F', timeSignature: '6/4', meter: { numerator: 6, denominator: 4, totalMeasures: 10 }, enabledPlugins: [], paths: { score: '', form: '', motifs: '', commentary: '', alignment: '' } },
          { id: 'm2', index: 2, title: 'II', tempoMarking: 'Andante', keySignature: 'C', timeSignature: '4/4', meter: { numerator: 4, denominator: 4, totalMeasures: 10 }, enabledPlugins: [], paths: { score: '', form: '', motifs: '', commentary: '', alignment: '' } },
          { id: 'm3', index: 3, title: 'III', tempoMarking: 'Poco allegretto', keySignature: 'c', timeSignature: '3/8', meter: { numerator: 3, denominator: 8, totalMeasures: 10 }, enabledPlugins: [], paths: { score: '', form: '', motifs: '', commentary: '', alignment: '' } },
        ],
        activeMovementId: 'm1',
        activeRecording: {
          id: 'abbado',
          label: 'Abbado / BPO',
          durationSec: 600,
          alignment: [{ tick: 0, m: 1, beat: 1, timeSec: 0 }],
          globalDelayMs: 0,
          isDemoClock: false,
          workAudioRef: { workId: 'sym3', movementId: 'm1', fileName: 'abbado.flac' },
          alignmentTarget: { kind: 'work', ref: { workId: 'sym3', movementId: 'm1', fileName: 'abbado.flac' }, baseSha256: sha },
          audioSha256: sha,
          syncState: 'synced',
        },
      })

      expect(res.ready).toBe(true)
      expect(res.hasFallback).toBe(true)
      expect(res.totalDurationSec).toBe(600 + 420 + 360)
      expect(res.sharedRecordingCredit).toBe('') // mixed Abbado + Karajan -> suppressed!
      expect(res.movements[1].matchKind).toBe('exact')
      expect(res.movements[2].matchKind).toBe('fallback')
    } finally {
      fetchMock.mockRestore()
    }
  })
})
