// @vitest-environment node
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { createServer, type Plugin, type ViteDevServer } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { discoverBrowser, probeFfmpegCapabilities } from '../../server/export/capabilities'
import { CheckpointStore } from '../../server/export/checkpointStore'
import { runExportWorker } from '../../server/export/exportWorker'
import { SessionStore, type RenderSessionRecord } from '../../server/export/sessionStore'
import { ffprobeOutputMp4 } from '../../server/export/validation'
import { resolveLoopbackOriginFromAddress } from '../../server/exportPlugin'
import {
  createLocalSecurityContext,
  isAuthorizedLocalRequest,
  sendJson,
  verifyWorkerCapability,
  type LocalSecurityContext,
} from '../../server/localRequest'
import type { ScoreScrollMode } from '../core/types'
import type { FramePlan, RenderSessionSnapshot, ScrollFramingMode } from '../export/contracts'
import { partitionFramePlan, type PartitionFramePlanOptions } from '../export/framePlan'

const RUN_E2E = process.env.FERMATA_RUN_E2E === '1'
const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const execFileAsync = promisify(execFile)
const STEPS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'] as const

interface XmlPartSpec {
  id: string
  name: string
  clefSign: 'G' | 'C' | 'F'
  clefLine: number
  baseOct: number
  isActive: (m: number) => boolean
}

function buildMusicXml(
  parts: readonly XmlPartSpec[],
  totalMeasures: number,
  opts?: { divisions?: 1 | 2; restMeasureAttr?: boolean }
): { xml: string; totalMeasures: number; partLabels: Record<string, string> } {
  const divisions = opts?.divisions ?? 1
  const notesPerBar = divisions * 4
  const noteType = divisions === 2 ? 'eighth' : 'quarter'
  const restTag = opts?.restMeasureAttr ? '<rest measure="yes"/>' : '<rest/>'

  const partList = parts
    .map((p) => `    <score-part id="${p.id}"><part-name>${p.name}</part-name></score-part>`)
    .join('\n')

  const partBodies = parts
    .map((p, partIdx) => {
      const measures: string[] = []
      for (let m = 1; m <= totalMeasures; m++) {
        const attrs =
          m === 1
            ? `<attributes><divisions>${divisions}</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>${p.clefSign}</sign><line>${p.clefLine}</line></clef></attributes>`
            : ''
        const notes = p.isActive(m)
          ? Array.from({ length: notesPerBar }, (_, b) => {
              const step = STEPS[(m + (divisions === 2 ? b : b * 2) + partIdx) % STEPS.length]
              const oct = p.baseOct + (divisions === 2 ? (b >= 6 ? 1 : 0) : b === 3 ? 1 : 0)
              return `<note><pitch><step>${step}</step><octave>${oct}</octave></pitch><duration>1</duration><type>${noteType}</type></note>`
            }).join('')
          : `<note>${restTag}<duration>${notesPerBar}</duration><type>whole</type></note>`
        measures.push(`    <measure number="${m}">${attrs}${notes}</measure>`)
      }
      return `  <part id="${p.id}">\n${measures.join('\n')}\n  </part>`
    })
    .join('\n')

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="3.1">
  <part-list>
${partList}
  </part-list>
${partBodies}
</score-partwise>`

  return { xml, totalMeasures, partLabels: Object.fromEntries(parts.map((p) => [p.id, p.name])) }
}

function buildDuoFixtureXml(): string {
  return buildMusicXml(
    [
      { id: 'P1', name: 'Violin', clefSign: 'G', clefLine: 2, baseOct: 4, isActive: () => true },
      {
        id: 'P2',
        name: 'Violoncello',
        clefSign: 'F',
        clefLine: 4,
        baseOct: 2,
        isActive: (m) => m < 5 || m > 8,
      },
    ],
    16
  ).xml
}

function buildSixStaffCondensationFixture() {
  return buildMusicXml(
    [
      { id: 'P1', name: 'Flute', clefSign: 'G', clefLine: 2, baseOct: 5, isActive: () => true },
      { id: 'P2', name: 'Oboe', clefSign: 'G', clefLine: 2, baseOct: 4, isActive: (m) => m >= 7 && m <= 14 },
      { id: 'P3', name: 'Clarinet', clefSign: 'G', clefLine: 2, baseOct: 4, isActive: (m) => m >= 8 && m <= 16 },
      { id: 'P4', name: 'Horn in F', clefSign: 'G', clefLine: 2, baseOct: 3, isActive: (m) => m >= 9 && m <= 18 },
      { id: 'P5', name: 'Viola', clefSign: 'C', clefLine: 3, baseOct: 3, isActive: (m) => m <= 6 || m >= 15 },
      { id: 'P6', name: 'Violoncello', clefSign: 'F', clefLine: 4, baseOct: 2, isActive: () => true },
    ],
    24,
    { restMeasureAttr: true }
  )
}

function buildOrchestral24StaffFixture() {
  const totalMeasures = 56
  const specs: Array<[string, 'G' | 'C' | 'F', number, number, ('opening' | 'closing')?]> = [
    ['Flute 1', 'G', 2, 5, 'opening'],
    ['Flute 2', 'G', 2, 5],
    ['Oboe 1', 'G', 2, 4],
    ['Oboe 2', 'G', 2, 4],
    ['Clarinet 1', 'G', 2, 4],
    ['Clarinet 2', 'G', 2, 4],
    ['Bassoon 1', 'F', 4, 3],
    ['Bassoon 2', 'F', 4, 2],
    ['Horn 1', 'G', 2, 3],
    ['Horn 2', 'G', 2, 3],
    ['Horn 3', 'G', 2, 3],
    ['Horn 4', 'G', 2, 3],
    ['Trumpet 1', 'G', 2, 4],
    ['Trumpet 2', 'G', 2, 4],
    ['Trombone 1', 'F', 4, 3],
    ['Trombone 2', 'F', 4, 2],
    ['Trombone 3', 'F', 4, 2],
    ['Tuba', 'F', 4, 2],
    ['Timpani', 'F', 4, 2],
    ['Violin I', 'G', 2, 4, 'opening'],
    ['Violin II', 'G', 2, 4],
    ['Viola', 'C', 3, 3],
    ['Violoncello', 'F', 4, 2, 'closing'],
    ['Contrabass', 'F', 4, 2, 'closing'],
  ]
  const parts: XmlPartSpec[] = specs.map(([name, clefSign, clefLine, baseOct, role], idx) => ({
    id: `P${idx + 1}`,
    name,
    clefSign,
    clefLine,
    baseOct,
    isActive: (m) => (m >= 34 && m <= 52 ? true : m <= 33 ? role === 'opening' : role === 'closing'),
  }))
  const built = buildMusicXml(parts, totalMeasures, { divisions: 2, restMeasureAttr: true })
  const tpm = 4 * 480
  const commentary: RenderSessionSnapshot['movement']['commentary'] = [
    {
      id: 'c-top', sectionId: 'sec-a', tickStart: 0, tickEnd: 26 * tpm, mStart: 1, mEnd: 26, motifIds: [],
      focus: { families: ['woodwinds'], instruments: ['flute'] },
      beginner: { title: 'High Woodwinds', body: 'Flute leads at top of score' },
      advanced: { title: 'High Woodwinds', body: 'Flute leads at top of score' },
    },
    {
      id: 'c-bot', sectionId: 'sec-b', tickStart: 26 * tpm, tickEnd: totalMeasures * tpm, mStart: 27, mEnd: totalMeasures, motifIds: [],
      focus: { families: ['strings_low'], instruments: ['contrabass'] },
      beginner: { title: 'Low Strings', body: 'Contrabass anchors bottom of score' },
      advanced: { title: 'Low Strings', body: 'Contrabass anchors bottom of score' },
    },
  ]
  return { ...built, commentary }
}

function makeSnapshotV2(opts: {
  xml: string
  mode: ScoreScrollMode
  durationSec: number
  audioKind?: 'silence' | 'uploaded'
  audioSha256?: string
  totalMeasures?: number
  partLabels?: Record<string, string>
  adaptiveCondense?: boolean
  condensationTransition?: 'snap' | 'smooth'
  scrollFraming?: ScrollFramingMode
  commentary?: RenderSessionSnapshot['movement']['commentary']
}): RenderSessionSnapshot {
  const totalMeasures = opts.totalMeasures ?? 16
  const half = Math.floor(totalMeasures / 2)
  const totalTicks = totalMeasures * 4 * 480
  return {
    schemaVersion: 3,
    locale: 'en',
    movement: {
      work: { workId: 'e2e-fixture', title: 'E2E Duo', composer: 'Fermata Test' },
      movementId: 'm1', title: 'I. Deterministico', tempoMarking: 'Moderato', keySignature: 'C major', timeSignature: '4/4',
      meter: { numerator: 4, denominator: 4, pickupBeats: 0, totalMeasures },
      enabledPlugins: ['score-verovio', 'form-timeline'], scoreMeasureOffset: 0,
      partLabels: opts.partLabels ?? { P1: 'Violin', P2: 'Violoncello' },
      form: [
        { id: 'sec-a', label: 'Section A', shortLabel: 'A', key: 'C', mStart: 1, mEnd: half, tickStart: 0, tickEnd: totalTicks / 2, color: '#2c5a7a', subs: [] },
        { id: 'sec-b', label: 'Section B', shortLabel: 'B', key: 'G', mStart: half + 1, mEnd: totalMeasures, tickStart: totalTicks / 2, tickEnd: totalTicks, color: '#8f4f32', subs: [] },
      ],
      motifs: [], commentary: opts.commentary ?? [], beatmapFamilies: [], beatmapEvents: [], lyrics: [],
    },
    score: {
      edition: 'study', mode: opts.mode, source: 'external',
      xmlSha256: crypto.createHash('sha256').update(opts.xml).digest('hex'),
      xmlBytes: Buffer.byteLength(opts.xml), normalizedForDisplay: true,
    },
    recording: {
      id: 'e2e-rec', label: 'E2E Audio', durationSec: opts.durationSec,
      alignment: [{ tick: 0, m: 1, beat: 1, timeSec: 0 }, { tick: totalTicks, m: totalMeasures, beat: 4, timeSec: opts.durationSec }],
      globalDelayMs: 0,
      audio:
        opts.audioKind === 'uploaded'
          ? { kind: 'uploaded', sha256: opts.audioSha256 ?? '0'.repeat(64) }
          : { kind: 'silence' },
    },
    settings: {
      adaptiveCondense: opts.adaptiveCondense ?? true, commentaryLevel: 'beginner', activeMotifId: null,
      showMotifOverlay: false, sidebarOpen: false, sidebarWidth: 360, beatmapOpen: false, beatmapHeight: 68,
      beatmapColorBy: 'family', commentaryFontScale: 1, lyricsOpen: false,
      condensationTransition: opts.condensationTransition ?? 'smooth', scrollFraming: opts.scrollFraming ?? 'fit-peak',
    },
    createdAt: new Date().toISOString(),
  }
}

function makePlan(startSec: number, durationSec: number, fps: 30 | 60 = 30): FramePlan {
  const scoreFrames = Math.max(1, Math.ceil(durationSec * fps - 1e-6))
  const outputAudioSamples = scoreFrames * (48_000 / fps)
  return {
    startSec,
    endSec: startSec + durationSec,
    fps,
    introFrames: 0,
    scoreFrames,
    outroFrames: 0,
    introFadeOutFrames: 0,
    outroFadeInFrames: 0,
    frameCount: scoreFrames,
    viewportWidth: 1920,
    viewportHeight: 1080,
    deviceScaleFactor: 1,
    outputWidth: 1920,
    outputHeight: 1080,
    introAudioSamples: 0,
    sourceAudioSamples: Math.min(Math.max(1, Math.round(durationSec * 48_000)), outputAudioSamples),
    outputAudioSamples,
    outputDurationSec: scoreFrames / fps,
  }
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

function decodePngPixels(png: Buffer): { width: number; height: number; pixels: Buffer } {
  let pos = 8
  let width = 0
  let height = 0
  let colorType = 6
  const idatParts: Buffer[] = []
  while (pos + 8 <= png.length) {
    const len = png.readUInt32BE(pos)
    const type = png.toString('ascii', pos + 4, pos + 8)
    const data = png.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      colorType = data[9]
    } else if (type === 'IDAT') {
      idatParts.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  const bpp = colorType === 2 ? 3 : 4
  const stride = width * bpp
  const inflated = zlib.inflateSync(Buffer.concat(idatParts))
  const pixels = Buffer.allocUnsafe(height * stride)
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c
    const pa = Math.abs(p - a)
    const pb = Math.abs(p - b)
    const pc = Math.abs(p - c)
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
  }
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)]
    const srcOff = y * (stride + 1) + 1
    const dstOff = y * stride
    for (let i = 0; i < stride; i++) {
      const raw = inflated[srcOff + i]
      const a = i >= bpp ? pixels[dstOff + i - bpp] : 0
      const b = y > 0 ? pixels[dstOff - stride + i] : 0
      const c = y > 0 && i >= bpp ? pixels[dstOff - stride + i - bpp] : 0
      pixels[dstOff + i] =
        filter === 1
          ? (raw + a) & 0xff
          : filter === 2
            ? (raw + b) & 0xff
            : filter === 3
              ? (raw + ((a + b) >> 1)) & 0xff
              : filter === 4
                ? (raw + paeth(a, b, c)) & 0xff
                : raw
    }
  }
  return { width, height, pixels }
}

function diffPngPixels(pngA: Buffer, pngB: Buffer, maxXLimit?: number): { diffPixels: number; maxDelta: number; bbox: string } {
  if (maxXLimit === undefined && pngA.equals(pngB)) return { diffPixels: 0, maxDelta: 0, bbox: '' }
  const decA = decodePngPixels(pngA)
  const decB = decodePngPixels(pngB)
  if (decA.width !== decB.width || decA.height !== decB.height) {
    return { diffPixels: decA.width * decA.height, maxDelta: 255, bbox: `dims ${decA.width}x${decA.height} vs ${decB.width}x${decB.height}` }
  }
  if (maxXLimit === undefined && decA.pixels.equals(decB.pixels)) return { diffPixels: 0, maxDelta: 0, bbox: '' }
  const bpp = decA.pixels.length / (decA.width * decA.height)
  const xEnd = maxXLimit === undefined ? decA.width : Math.min(maxXLimit, decA.width)
  let diffPixels = 0
  let maxDelta = 0
  let minX = decA.width
  let maxX = -1
  let minY = decA.height
  let maxY = -1
  for (let y = 0; y < decA.height; y++) {
    for (let x = 0; x < xEnd; x++) {
      const off = (y * decA.width + x) * bpp
      let changed = false
      for (let c = 0; c < bpp; c++) {
        const d = Math.abs(decA.pixels[off + c] - decB.pixels[off + c])
        if (d > 0) {
          changed = true
          if (d > maxDelta) maxDelta = d
        }
      }
      if (changed) {
        diffPixels++
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  return { diffPixels, maxDelta, bbox: `[${minX},${minY}..${maxX},${maxY}]` }
}

function collectPixelMismatches(framesA: Map<number, Buffer>, framesB: Map<number, Buffer>, frameCount: number): string[] {
  const mismatches: string[] = []
  for (let i = 0; i < frameCount; i++) {
    const diff = diffPngPixels(framesA.get(i)!, framesB.get(i)!)
    if (diff.diffPixels > 0) mismatches.push(`f${i}(px=${diff.diffPixels},maxD=${diff.maxDelta},bbox=${diff.bbox})`)
  }
  return mismatches
}

function createE2eRenderSessionPlugin(sessions: SessionStore, security: LocalSecurityContext): Plugin {
  return {
    name: 'fermata-e2e-render-session',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split(/[?#]/, 1)[0] ?? ''
        if (!pathname.startsWith('/api/export/render/')) {
          next()
          return
        }
        const auth = isAuthorizedLocalRequest(req, security)
        if (!auth.ok) return sendJson(res, 403, { error: auth.reason })
        const rest = pathname.slice('/api/export/render/'.length)
        const isScore = rest.endsWith('/score')
        const sessionId = isScore ? rest.slice(0, -'/score'.length) : rest
        const cap = verifyWorkerCapability(req, security, sessionId)
        if (!cap.ok) return sendJson(res, 403, { error: cap.reason })
        const rec = sessions.get(sessionId)
        if (!rec) return sendJson(res, 404, { error: 'Render session not found' })
        if (isScore) {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/xml; charset=utf-8')
          res.setHeader('Cache-Control', 'no-store')
          res.end(fs.readFileSync(rec.scorePath))
          return
        }
        sendJson(res, 200, rec.snapshot)
      })
    },
  }
}

describe.runIf(RUN_E2E)('Phase 2F deterministic E2E export harness', () => {
  let tmpRoot = ''
  let exportsDir = ''
  let sessions: SessionStore
  let security: LocalSecurityContext
  let server: ViteDevServer
  let serverOrigin = ''
  let prevExportsDir: string | undefined

  const fixtureXml = buildDuoFixtureXml()
  const fastThreeChunkOpts: PartitionFramePlanOptions = {
    singleChunkMaxSec: 1,
    targetChunkSec: 1,
    minFramesPerChunk: 10,
  }

  function createSealedSession(snapshot: RenderSessionSnapshot, xml: string, audioBuf?: Buffer): RenderSessionRecord {
    const rec = sessions.create(snapshot)
    fs.writeFileSync(rec.scorePath, xml)
    rec.hasScore = true
    if (audioBuf) {
      fs.writeFileSync(rec.audioPath, audioBuf)
      rec.hasAudio = true
    }
    expect(sessions.seal(rec.sessionId).ok).toBe(true)
    return rec
  }

  async function requireTools() {
    const [browser, ffmpeg] = await Promise.all([discoverBrowser(), probeFfmpegCapabilities()])
    expect(browser.available, 'Chromium browser required for FERMATA_RUN_E2E=1').toBe(true)
    expect(ffmpeg.available && ffmpeg.ffprobeAvailable && ffmpeg.encoders.includes('libx264')).toBe(true)
    return browser
  }

  async function runWorkerCapture(opts: {
    session: RenderSessionRecord
    plan: FramePlan
    tag: string
    requestedWorkers: 1 | 3
    browser: Awaited<ReturnType<typeof discoverBrowser>>
  }): Promise<Map<number, Buffer>> {
    const frames = new Map<number, Buffer>()
    const distinctWorkers = new Set<number>()
    const cpStore = new CheckpointStore(path.join(tmpRoot, `cp-${opts.tag}-w${opts.requestedWorkers}`), tmpRoot)
    const res = await runExportWorker({
      jobId: `exp_e2e_${opts.tag}_w${opts.requestedWorkers}`,
      session: opts.session,
      plan: opts.plan,
      encoder: 'libx264',
      filename: `e2e-${opts.tag}-w${opts.requestedWorkers}.mp4`,
      exportsDir,
      serverOrigin,
      browser: opts.browser,
      security,
      signal: new AbortController().signal,
      checkpointStore: cpStore,
      requestedWorkers: opts.requestedWorkers,
      partitionOptions: fastThreeChunkOpts,
      onStage: () => {},
      onProgress: () => {},
      onFrameCaptured: (idx, png, workerIndex) => {
        frames.set(idx, Buffer.from(png))
        if (workerIndex !== undefined) distinctWorkers.add(workerIndex)
      },
    })
    expect(res.ok, `${opts.tag} w=${opts.requestedWorkers} failed: ${res.ok ? '' : JSON.stringify(res)}`).toBe(true)
    if (opts.requestedWorkers === 3) {
      expect(
        distinctWorkers.size,
        `${opts.tag} 3-worker run must engage >= 2 distinct workers (observed: ${Array.from(distinctWorkers).join(', ')})`
      ).toBeGreaterThanOrEqual(2)
    } else {
      expect(distinctWorkers.size).toBe(1)
    }
    expect(frames.size).toBe(opts.plan.frameCount)
    return frames
  }

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fermata-e2e-'))
    exportsDir = path.join(tmpRoot, 'exports')
    fs.mkdirSync(exportsDir, { recursive: true })
    prevExportsDir = process.env.FERMATA_EXPORTS_DIR
    process.env.FERMATA_EXPORTS_DIR = exportsDir

    sessions = new SessionStore(path.join(tmpRoot, 'sessions'))
    let boundPort: number | null = null
    security = createLocalSecurityContext(() => boundPort)

    server = await createServer({
      configFile: false,
      root: WEB_ROOT,
      logLevel: 'error',
      plugins: [react(), tailwindcss(), createE2eRenderSessionPlugin(sessions, security)],
      resolve: { alias: { '@assets': path.resolve(WEB_ROOT, '../assets') } },
      worker: { format: 'es' },
      optimizeDeps: { exclude: ['verovio'] },
      server: {
        host: '127.0.0.1',
        port: 0,
        strictPort: false,
        fs: { allow: [path.resolve(WEB_ROOT, '..')] },
      },
    })
    await server.listen()
    const addr = server.httpServer?.address() as AddressInfo | null
    boundPort = addr?.port ?? null
    serverOrigin = resolveLoopbackOriginFromAddress(addr, boundPort ?? 0)
  }, 60_000)

  afterAll(async () => {
    await server?.close()
    if (prevExportsDir === undefined) delete process.env.FERMATA_EXPORTS_DIR
    else process.env.FERMATA_EXPORTS_DIR = prevExportsDir
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('verifies >15s plan partitioning and 1-vs-3 worker 0-pixel diff on both scroll and paged modes', async () => {
    const browser = await requireTools()
    expect(partitionFramePlan(makePlan(0, 16, 30)).map((c) => c.frameCount)).toEqual([300, 180])

    const plan = makePlan(0, 3.0, 30)
    expect(partitionFramePlan(plan, fastThreeChunkOpts).map((c) => c.frameCount)).toEqual([30, 30, 30])

    const modeResults: Record<string, string[]> = {}
    for (const mode of ['scroll', 'paged'] as const) {
      const session = createSealedSession(makeSnapshotV2({ xml: fixtureXml, mode, durationSec: 16.0 }), fixtureXml)
      const frames1 = await runWorkerCapture({ session, plan, tag: mode, requestedWorkers: 1, browser })
      const frames3 = await runWorkerCapture({ session, plan, tag: mode, requestedWorkers: 3, browser })
      modeResults[mode] = collectPixelMismatches(frames1, frames3, plan.frameCount)
    }
    expect(modeResults).toEqual({ scroll: [], paged: [] })
  }, 300_000)

  it('maintains <= +/-1 frame click-track A/V sync with 44.1 kHz audio and non-zero startSec across 3 workers', async () => {
    const browser = await discoverBrowser()
    const wavBuf = makeClickTrackWav44100(16.0, [1.5, 2.5, 3.5])
    const wavSha = crypto.createHash('sha256').update(wavBuf).digest('hex')
    const session = createSealedSession(
      makeSnapshotV2({ xml: fixtureXml, mode: 'scroll', durationSec: 16.0, audioKind: 'uploaded', audioSha256: wavSha }),
      fixtureXml,
      wavBuf
    )

    const plan = makePlan(1.0, 3.0, 30)
    const filename = 'e2e-click-sync.mp4'
    const res = await runExportWorker({
      jobId: 'exp_e2e_avsync_01',
      session,
      plan,
      encoder: 'libx264',
      filename,
      exportsDir,
      serverOrigin,
      browser,
      security,
      signal: new AbortController().signal,
      checkpointStore: new CheckpointStore(path.join(tmpRoot, 'cp-avsync')),
      requestedWorkers: 3,
      partitionOptions: fastThreeChunkOpts,
      onStage: () => {},
      onProgress: () => {},
    })
    expect(res.ok, res.ok ? '' : JSON.stringify(res)).toBe(true)

    const outPath = path.join(exportsDir, filename)
    const validated = await ffprobeOutputMp4(outPath, 1920, 1080, plan.outputDurationSec, {
      expectedFrameCount: plan.frameCount,
      expectedFps: plan.fps,
      verifyTimestamps: true,
    })
    expect(validated.ok, validated.ok ? '' : validated.message).toBe(true)

    const pcm = await decodeMp4Audio48kMono(outPath)
    for (const expectedSec of [0.5, 1.5, 2.5]) {
      expect(Math.abs(measureClickSecNear(pcm, expectedSec) - expectedSec)).toBeLessThanOrEqual(1 / plan.fps)
    }
  }, 180_000)

  it('persists partial checkpoint on mid-render kill and reuses chunk 0 on cold-start resume', async () => {
    const browser = await discoverBrowser()
    const session = createSealedSession(makeSnapshotV2({ xml: fixtureXml, mode: 'scroll', durationSec: 16.0 }), fixtureXml)
    const jobId = 'exp_e2e_resume_01'
    const plan = makePlan(0, 3.0, 30)
    const checkpointsDir = path.join(tmpRoot, 'cp-resume')
    const cpStore = new CheckpointStore(checkpointsDir, tmpRoot)
    const ac1 = new AbortController()
    let triggeredAbort = false

    const res1 = await runExportWorker({
      jobId,
      session,
      plan,
      encoder: 'libx264',
      filename: 'e2e-resume.mp4',
      exportsDir,
      serverOrigin,
      browser,
      security,
      signal: ac1.signal,
      checkpointStore: cpStore,
      requestedWorkers: 1,
      partitionOptions: fastThreeChunkOpts,
      onStage: () => {},
      onProgress: () => {},
      onCheckpointUpdated: () => {
        if (!triggeredAbort && fs.existsSync(cpStore.chunkPath(jobId, 0))) {
          triggeredAbort = true
          ac1.abort()
        }
      },
    })
    expect(triggeredAbort).toBe(true)
    expect(res1.ok).toBe(false)
    if (!res1.ok) expect(res1.cancelled).toBe(true)
    expect(fs.existsSync(cpStore.chunkPath(jobId, 0))).toBe(true)
    expect(fs.existsSync(cpStore.chunkPath(jobId, 1))).toBe(false)

    // Brand-new CheckpointStore proves cold-start disk recovery: chunk 0 skipped, chunks 1..2 rendered
    const resumedFrames = new Set<number>()
    const res2 = await runExportWorker({
      jobId,
      session,
      plan,
      encoder: 'libx264',
      filename: 'e2e-resume.mp4',
      exportsDir,
      serverOrigin,
      browser,
      security,
      signal: new AbortController().signal,
      checkpointStore: new CheckpointStore(checkpointsDir, tmpRoot),
      requestedWorkers: 2,
      partitionOptions: fastThreeChunkOpts,
      onStage: () => {},
      onProgress: () => {},
      onFrameCaptured: (idx) => resumedFrames.add(idx),
    })
    expect(res2.ok, res2.ok ? '' : JSON.stringify(res2)).toBe(true)
    for (let f = 0; f < 30; f++) expect(resumedFrames.has(f)).toBe(false)
    for (let f = 30; f < 90; f++) expect(resumedFrames.has(f)).toBe(true)

    const validated = await ffprobeOutputMp4(path.join(exportsDir, 'e2e-resume.mp4'), 1920, 1080, plan.outputDurationSec, {
      expectedFrameCount: plan.frameCount,
      expectedFps: plan.fps,
      verifyTimestamps: true,
    })
    expect(validated.ok, validated.ok ? '' : validated.message).toBe(true)
  }, 180_000)

  it('produces strict 0-pixel diff across 1-vs-3 workers during mid-transition smooth condensation across chunk boundaries', async () => {
    const browser = await requireTools()
    const multiStaff = buildSixStaffCondensationFixture()
    const makeCondenseSession = (condensationTransition: 'smooth' | 'snap') =>
      createSealedSession(
        makeSnapshotV2({
          xml: multiStaff.xml,
          mode: 'scroll',
          durationSec: 10.0,
          totalMeasures: multiStaff.totalMeasures,
          partLabels: multiStaff.partLabels,
          adaptiveCondense: true,
          condensationTransition,
        }),
        multiStaff.xml
      )

    const plan = makePlan(0, 3.0, 30)
    expect(partitionFramePlan(plan, fastThreeChunkOpts).map((c) => c.frameCount)).toEqual([30, 30, 30])

    const smoothSession = makeCondenseSession('smooth')
    const frames1 = await runWorkerCapture({ session: smoothSession, plan, tag: 'smooth_condense', requestedWorkers: 1, browser })
    const frames3 = await runWorkerCapture({ session: smoothSession, plan, tag: 'smooth_condense', requestedWorkers: 3, browser })
    const snapFrames = await runWorkerCapture({
      session: makeCondenseSession('snap'),
      plan,
      tag: 'snap_condense',
      requestedWorkers: 1,
      browser,
    })

    expect(diffPngPixels(frames1.get(0)!, frames1.get(30)!).diffPixels).toBeGreaterThan(0)
    expect(diffPngPixels(frames1.get(30)!, frames1.get(60)!).diffPixels).toBeGreaterThan(0)

    let smoothVsSnapDiffFrames = 0
    for (let i = 0; i < plan.frameCount; i++) {
      if (diffPngPixels(frames1.get(i)!, snapFrames.get(i)!).diffPixels > 0) smoothVsSnapDiffFrames++
    }
    expect(smoothVsSnapDiffFrames).toBeGreaterThanOrEqual(3)
    expect(collectPixelMismatches(frames1, frames3, plan.frameCount)).toEqual([])
  }, 300_000)

  it('produces strict 0-pixel diff across 1-vs-3 workers for adaptive-zoom and vertical-follow on a 24-staff score', async () => {
    const browser = await requireTools()
    const orchestral = buildOrchestral24StaffFixture()
    const makeFramingSession = (scrollFraming: ScrollFramingMode) =>
      createSealedSession(
        makeSnapshotV2({
          xml: orchestral.xml,
          mode: 'scroll',
          durationSec: 6.72,
          totalMeasures: orchestral.totalMeasures,
          partLabels: orchestral.partLabels,
          commentary: orchestral.commentary,
          adaptiveCondense: true,
          condensationTransition: 'smooth',
          scrollFraming,
        }),
        orchestral.xml
      )

    const plan = makePlan(1.0, 3.0, 30)
    expect(partitionFramePlan(plan, fastThreeChunkOpts).map((c) => c.frameCount)).toEqual([30, 30, 30])

    const fitPeakFrames = await runWorkerCapture({
      session: makeFramingSession('fit-peak'),
      plan,
      tag: 'framing_fit_peak',
      requestedWorkers: 1,
      browser,
    })
    const azSession = makeFramingSession('adaptive-zoom')
    const azFrames1 = await runWorkerCapture({ session: azSession, plan, tag: 'framing_az', requestedWorkers: 1, browser })
    const azFrames3 = await runWorkerCapture({ session: azSession, plan, tag: 'framing_az', requestedWorkers: 3, browser })

    const vfSession = makeFramingSession('vertical-follow')
    const vfFrames1 = await runWorkerCapture({ session: vfSession, plan, tag: 'framing_vf', requestedWorkers: 1, browser })
    const vfFrames3 = await runWorkerCapture({ session: vfSession, plan, tag: 'framing_vf', requestedWorkers: 3, browser })

    let azVsFitPeak = 0
    let vfVsFitPeak = 0
    for (let i = 0; i < plan.frameCount; i++) {
      if (diffPngPixels(azFrames1.get(i)!, fitPeakFrames.get(i)!).diffPixels > 0) azVsFitPeak++
      if (diffPngPixels(vfFrames1.get(i)!, fitPeakFrames.get(i)!).diffPixels > 0) vfVsFitPeak++
    }
    expect(azVsFitPeak).toBeGreaterThanOrEqual(5)
    expect(vfVsFitPeak).toBeGreaterThanOrEqual(5)

    // Verify dynamic zoom/pan transitions visibly shift the pinned left gutter (x < 140) across chunks
    expect(diffPngPixels(azFrames1.get(0)!, azFrames1.get(30)!, 140).diffPixels).toBeGreaterThan(0)
    expect(diffPngPixels(azFrames1.get(30)!, azFrames1.get(89)!, 140).diffPixels).toBeGreaterThan(0)
    expect(diffPngPixels(vfFrames1.get(0)!, vfFrames1.get(60)!, 140).diffPixels).toBeGreaterThan(0)
    expect(diffPngPixels(vfFrames1.get(60)!, vfFrames1.get(89)!, 140).diffPixels).toBeGreaterThan(0)

    expect({
      adaptiveZoom: collectPixelMismatches(azFrames1, azFrames3, plan.frameCount),
      verticalFollow: collectPixelMismatches(vfFrames1, vfFrames3, plan.frameCount),
    }).toEqual({ adaptiveZoom: [], verticalFollow: [] })
  }, 360_000)
})
