// @vitest-environment node
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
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
import {
  ffprobeOutputMp4,
  ffprobeVideoChunk,
  validateRenderSessionSnapshot,
  verifyChapteredMp4Chapters,
} from '../../server/export/validation'
import type { MeterSpec } from '../core/types'
import { chaptersFilenameForMp4 } from '../export/chapters'
import { EXPORT_AUDIO_SAMPLE_RATE, type RenderSessionSnapshot } from '../export/contracts'
import {
  computeWorkChapterFramePlans,
  partitionFramePlan,
  scoreFrameMediaTimeSec,
} from '../export/framePlan'
import {
  buildCoverCardSpec,
  buildEditorialSettingsForExport,
  editorialForWorkMovement,
  resolveDefaultEditorialPolicy,
  resolveEditorialSettings,
  resolveSharedWorkRecordingCredit,
} from '../export/presets'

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
      partLabels: { P1: 'Violin' },
      form: [],
      motifs: [],
      commentary: [],
      beatmapFamilies: [],
      beatmapEvents: [],
      lyrics: [],
    },
    score: {
      edition: 'condensed',
      mode: 'scroll',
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

})

it('shares normalized cover text with video titles while keeping movement tempo video-only', () => {
  const bundle = {
    work: { workId: 'demo', composer: 'Composer · dates / alias', title: 'Work', movements: [] },
    title: 'Movement', tempoMarking: 'Allegro',
  }
  for (const scope of ['work', 'movement'] as const) {
    const card = buildCoverCardSpec(bundle, scope, ' Credit ')
    const video = resolveEditorialSettings({
      bundle, recordingLabel: ' Credit ', editorial: { titleCard: { scope, durationSec: 3 } },
    })
    expect(card).toEqual({
      scope, composer: 'Composer', workTitle: 'Work', recordingCredit: 'Credit',
      ...(scope === 'movement' ? { movementTitle: 'Movement' } : {}),
    })
    expect(video?.titleCard).toMatchObject(card)
    expect(video?.titleCard?.tempoMarking).toBe(scope === 'work' ? undefined : 'Allegro')
  }
})
