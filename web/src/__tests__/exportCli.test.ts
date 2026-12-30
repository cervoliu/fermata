// @vitest-environment node
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveEditorialSettings } from '../export/presets'
import * as capabilities from '../../server/export/capabilities'
import * as worker from '../../server/export/exportWorker'
import * as driver from '../../server/export/browserDriver'
import { deriveCoverFilename, generateStandaloneCover, resolveWorkCoverCard, writeCoverPngAtomically } from '../../server/export/cover'
import { runCliMain, resolveOutputSettingsWithRecipe } from '../../server/cli/fermata-export'
import {
  expandWorkMovementsToBatchItems,
  loadBatchManifest,
  reconcilePendingPublications,
  runCliBatchOrSingle,
} from '../../server/export/batchRunner'
import {
  readBundleRenderRecipe,
  SessionStore,
} from '../../server/export/sessionStore'
import {
  ffprobeChapters,
  ffprobeOutputMp4,
  ffprobeVideoChunk,
  validateRenderSessionSnapshot,
} from '../../server/export/validation'
import { resolveSafeWorkAssetFile } from '../../server/worksPlugin'
import { buildExportFilename } from '../../server/export/outputStore'
import { CheckpointStore } from '../../server/export/checkpointStore'
import {
  acquireCliStateLock,
  buildCliItemJobId,
  buildCliRunId,
  CLI_RUN_STATE_VERSION,
  ensureCliRunDirs,
  getCliRunPaths,
  loadCliRunState,
  saveCliRunState,
  type CliRunState,
} from '../../server/export/cliRunStore'
import {
  buildEncoderProbeArgs,
  computeWorkerBudget,
  probeEncoderRuntime,
} from '../../server/export/capabilities'
import {
  getEncoderSpec,
  listCandidateEncodersForPlatform,
  resolveConcreteEncoder,
} from '../../server/export/encoders'
import {
  buildFfmpegVideoOnlyChunkArgs,
  escapeFfmetadataValue,
  formatYoutubeTimestamp,
  muxChunksWithAudio,
  startFfmpegChunkPipe,
  synthesizeChapteredWorkMp4,
} from '../../server/export/ffmpeg'
import {
  computeRendererBuildId,
  startStandaloneRenderServer,
} from '../../server/export/standaloneServer'
import { mintWorkerCapability, revokeWorkerCapability } from '../../server/localRequest'
import type { FramePlan, RenderSessionSnapshot } from '../export/contracts'
import { partitionFramePlan } from '../export/framePlan'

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
    const dir = tempDirs.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function makeSnapshot(xml: string, audioSha?: string): RenderSessionSnapshot {
  return {
    schemaVersion: 4,
    locale: 'en',
    movement: {
      work: { workId: 'sym-test', title: 'Test Symphony', composer: 'Test Composer' },
      movementId: 'm1',
      title: 'I. Allegro',
      tempoMarking: 'Allegro',
      keySignature: 'C major',
      timeSignature: '4/4',
      meter: { numerator: 4, denominator: 4, totalMeasures: 4 },
      enabledPlugins: ['score-verovio'],
      partLabels: { P1: 'Violin' },
      form: [],
      plugins: {},
    },
    score: {
      edition: 'condensed',
      mode: 'scroll',
      xmlSha256: crypto.createHash('sha256').update(xml).digest('hex'),
      xmlBytes: Buffer.byteLength(xml),
      normalizedForDisplay: true,
    },
    recording: {
      id: 'cli-rec',
      label: 'Karajan',
      durationSec: 12,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 7680, m: 4, beat: 4, timeSec: 12 },
      ],
      globalDelayMs: 0,
      audio: audioSha ? { kind: 'uploaded', sha256: audioSha } : { kind: 'silence' },
    },
    settings: {
      overviewStaffPx: null,
      scrollFraming: 'directed',
      commentaryLevel: 'beginner',
      activeMotifId: null,
      showMotifOverlay: true,
      sidebarOpen: false,
      sidebarWidth: 360,
      commentaryFontScale: 1,
      lyricsOpen: false,
    },
    createdAt: new Date().toISOString(),
  }
}

describe('M3.2 standalone server, portable session bundles, and CLI run state', () => {
  it('seals local files into a portable bundle, isolates audio from source deletion, and detects tampering', () => {
    const tmp = makeTempDir('fermata-bundle-')
    const srcAudio = path.join(tmp, 'recording.flac')
    const audioBytes = Buffer.from('fake-flac-bytes-for-bundle-isolation-test')
    fs.writeFileSync(srcAudio, audioBytes)
    const audioSha = crypto.createHash('sha256').update(audioBytes).digest('hex')

    const xml = '<score-partwise version="3.1"><part id="P1"/></score-partwise>'
    const snapshot = makeSnapshot(xml, audioSha)

    const store1 = new SessionStore(path.join(tmp, 'sessions-1'))
    const sealed = store1.sealFromLocalFiles({
      snapshot,
      displayXml: xml,
      audioSourcePath: srcAudio,
    })

    // Removing the original source file does not affect the sealed session or exported bundle
    fs.unlinkSync(srcAudio)
    const bundleDir = path.join(tmp, 'portable-bundle')
    store1.exportSessionBundle(sealed.sessionId, bundleDir, {
      recipeVersion: 1,
      resolution: '4k',
      fps: 60,
      scope: { kind: 'full' },
      encoder: 'libx264',
    })
    expect(fs.existsSync(path.join(bundleDir, 'snapshot.json'))).toBe(true)
    expect(fs.existsSync(path.join(bundleDir, 'display.musicxml'))).toBe(true)
    expect(fs.existsSync(path.join(bundleDir, 'audio.bin'))).toBe(true)
    expect(fs.existsSync(path.join(bundleDir, 'render.json'))).toBe(true)

    const store2 = new SessionStore(path.join(tmp, 'sessions-2'))
    const imported = store2.importSessionBundle(bundleDir)
    expect(imported.snapshot.recording.audio).toEqual({
      kind: 'uploaded',
      sha256: audioSha,
    })
    expect(fs.readFileSync(imported.audioPath)).toEqual(audioBytes)

    // Bundle render.json recipe is automatically applied when CLI flags are omitted,
    // while explicit CLI flags override it cleanly
    const recipe = readBundleRenderRecipe(bundleDir)
    expect(recipe).toEqual({
      recipeVersion: 1,
      resolution: '4k',
      fps: 60,
      scope: { kind: 'full' },
      encoder: 'libx264',
    })
    expect(resolveOutputSettingsWithRecipe({ recipe })).toEqual({
      resolution: '4k',
      fps: 60,
      scope: { kind: 'full' },
      encoder: 'libx264',
      filenameLabel: undefined,
    })
    expect(
      resolveOutputSettingsWithRecipe({
        recipe,
        cliResolution: '1080p',
        cliFps: '30',
        cliScope: 'm2-m8',
        cliEncoder: 'hevc_videotoolbox',
      })
    ).toEqual({
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'measures', firstMeasure: 2, lastMeasure: 8 },
      encoder: 'hevc_videotoolbox',
      filenameLabel: undefined,
    })

    // Exporting to a non-empty bundle directory must fail without touching the existing bundle
    expect(() => store1.exportSessionBundle(sealed.sessionId, bundleDir)).toThrow(/not empty/i)
    expect(fs.existsSync(path.join(bundleDir, 'audio.bin'))).toBe(true)

    // Tampering with display.musicxml inside the bundle must fail import
    fs.writeFileSync(path.join(bundleDir, 'display.musicxml'), '<tampered/>')
    expect(() => store2.importSessionBundle(bundleDir)).toThrow(/SHA-256 mismatch/i)
  })

  it('serves built dist assets, works catalog, and worker-token-gated render endpoints on 127.0.0.1:0', async () => {
    const tmp = makeTempDir('fermata-standalone-')
    const webRoot = path.join(tmp, 'web')
    const distDir = path.join(webRoot, 'dist')
    const workDir = path.join(webRoot, 'public', 'works', 'demo-sym')
    fs.mkdirSync(distDir, { recursive: true })
    fs.mkdirSync(workDir, { recursive: true })
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>ok</body></html>')
    fs.writeFileSync(
      path.join(workDir, 'work.json'),
      JSON.stringify({
        workId: 'demo-sym',
        title: 'Demo Symphony',
        composer: 'Tester',
        movements: [{ id: 'm1', index: 1, title: 'I. Allegro' }],
      })
    )

    const xml = '<score-partwise version="3.1"/>'
    const sessions = new SessionStore(path.join(tmp, 'sessions'))
    const sealed = sessions.sealFromLocalFiles({
      snapshot: makeSnapshot(xml),
      displayXml: xml,
    })

    const server = await startStandaloneRenderServer({ webRoot, distDir, sessions })
    try {
      expect(server.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(server.rendererBuildId).toBe(computeRendererBuildId(distDir))

      const indexRes = await fetch(`${server.origin}/`)
      expect(indexRes.status).toBe(200)
      expect(await indexRes.text()).toContain('ok')

      const worksRes = await fetch(`${server.origin}/api/works`)
      expect(worksRes.status).toBe(200)
      const worksJson = (await worksRes.json()) as { works: Array<{ workId: string }> }
      expect(worksJson.works.map((w) => w.workId)).toEqual(['demo-sym'])

      const workFileRes = await fetch(`${server.origin}/works/demo-sym/work.json`)
      expect(workFileRes.status).toBe(200)

      // Unauthenticated render hydration must be rejected with 403
      const unauth = await fetch(`${server.origin}/api/export/render/${sealed.sessionId}`)
      expect(unauth.status).toBe(403)

      const token = mintWorkerCapability(server.security, sealed.sessionId)
      const snapRes = await fetch(`${server.origin}/api/export/render/${sealed.sessionId}`, {
        headers: { 'X-Fermata-Worker-Token': token },
      })
      expect(snapRes.status).toBe(200)
      const snapBody = (await snapRes.json()) as RenderSessionSnapshot
      expect(snapBody.schemaVersion).toBe(4)

      const scoreRes = await fetch(`${server.origin}/api/export/render/${sealed.sessionId}/score`, {
        headers: { 'X-Fermata-Worker-Token': token },
      })
      expect(scoreRes.status).toBe(200)
      expect(await scoreRes.text()).toBe(xml)

      revokeWorkerCapability(server.security, token)
      const revoked = await fetch(`${server.origin}/api/export/render/${sealed.sessionId}`, {
        headers: { 'X-Fermata-Worker-Token': token },
      })
      expect(revoked.status).toBe(403)
    } finally {
      await server.close()
    }
  })

  it('persists CLI run state atomically, derives report.json, and enforces exclusive state lock', () => {
    const tmp = makeTempDir('fermata-cli-state-')
    const lock = acquireCliStateLock(tmp)
    try {
      expect(() => acquireCliStateLock(tmp)).toThrow(/already owned/i)
      const runId = buildCliRunId()
      const paths = getCliRunPaths(tmp, runId)
      ensureCliRunDirs(paths)
      const jobId = buildCliItemJobId(runId, 0)
      const state: CliRunState = {
        stateVersion: CLI_RUN_STATE_VERSION,
        runId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        outDir: path.join(tmp, 'out'),
        outputMode: 'split',
        resolution: '1080p',
        fps: 30,
        encoder: 'libx264',
        scope: { kind: 'full' },
        continueOnError: false,
        items: [
          {
            itemId: 'item-0',
            jobId,
            label: 'Test · I',
            chapterTitle: 'I. Allegro',
            prepSpec: {
              locale: 'zh-CN',
              presetId: 'condensed-commentary',
              scope: { kind: 'measures', firstMeasure: 1, lastMeasure: 8 },
              recordingLabel: 'Abbado',
              chapterTitleOverride: 'I. Allegro',
            },
            status: 'pending',
          },
        ],
      }
      saveCliRunState(paths, state)
      const loaded = loadCliRunState(paths)
      expect(loaded.runId).toBe(runId)
      expect(loaded.items[0].jobId).toBe(jobId)
      expect(loaded.items[0].prepSpec.locale).toBe('zh-CN')
      expect(loaded.items[0].prepSpec.presetId).toBe('condensed-commentary')
      expect(loaded.items[0].prepSpec.chapterTitleOverride).toBe('I. Allegro')
      expect(fs.existsSync(paths.reportPath)).toBe(true)

      // Multi-recording batch filenames never collide across item indices
      const fn0 = buildExportFilename({
        workTitle: 'Mahler 2 · I',
        scope: { kind: 'full' },
        resolution: '4k',
        fps: 60,
        jobId: buildCliItemJobId(runId, 0),
      })
      const fn1 = buildExportFilename({
        workTitle: 'Mahler 2 · I',
        scope: { kind: 'full' },
        resolution: '4k',
        fps: 60,
        jobId: buildCliItemJobId(runId, 1),
      })
      expect(fn0).not.toBe(fn1)
    } finally {
      lock.release()
    }

    // Sealing a session never sweeps unloaded retained sessions older than 30 min
    const sesDir = path.join(tmp, 'sessions-gc-guard')
    const storeA = new SessionStore(sesDir)
    const xml = '<score-partwise version="3.1"/>'
    const retained = storeA.sealFromLocalFiles({ snapshot: makeSnapshot(xml), displayXml: xml })
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000)
    fs.utimesSync(retained.dir, oldTime, oldTime)
    const storeB = new SessionStore(sesDir)
    storeB.sealFromLocalFiles({ snapshot: makeSnapshot(xml), displayXml: xml })
    expect(fs.existsSync(retained.dir)).toBe(true)
    expect(storeB.loadSealed(retained.sessionId, { verifyDisk: true })).not.toBeNull()
  })

  it.runIf(HAS_FFMPEG)(
    'reconciles publishing-crash items cleanly to completed without triggering no-overwrite failure',
    async () => {
      const tmp = makeTempDir('fermata-reconcile-')
      const outDir = path.join(tmp, 'out')
      fs.mkdirSync(outDir, { recursive: true })
      const runId = buildCliRunId()
      const runPaths = getCliRunPaths(path.join(tmp, 'state'), runId)
      ensureCliRunDirs(runPaths)

      // Produce a real tiny valid MP4 on disk simulating a crash right after publishMp4Atomically
      const mp4Path = path.join(outDir, 'published.mp4')
      const gen = spawnSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=white:s=1920x1080:r=30:d=0.5',
          '-f',
          'lavfi',
          '-i',
          'anullsrc=r=48000:cl=stereo:d=0.5',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-frames:v',
          '15',
          '-c:a',
          'aac',
          '-ar',
          '48000',
          '-ac',
          '2',
          '-shortest',
          mp4Path,
        ],
        { timeout: 15_000 }
      )
      expect(gen.status).toBe(0)
      const stat = fs.statSync(mp4Path)
      const realSha = crypto.createHash('sha256').update(fs.readFileSync(mp4Path)).digest('hex')

      // Mismatched staged SHA-256 must reject reconciliation without marking completed
      const mismatchState: CliRunState = {
        stateVersion: CLI_RUN_STATE_VERSION,
        runId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        outDir,
        outputMode: 'split',
        resolution: '1080p',
        fps: 30,
        encoder: 'libx264',
        scope: { kind: 'full' },
        continueOnError: false,
        items: [
          {
            itemId: 'item-mismatch',
            jobId: buildCliItemJobId(runId, 0),
            label: 'Test',
            chapterTitle: 'I',
            prepSpec: { locale: 'en', presetId: 'concert-score', scope: { kind: 'full' } },
            status: 'publishing',
            pendingArtifact: {
              filename: 'published.mp4',
              path: mp4Path,
              bytes: stat.size,
              sha256: 'f'.repeat(64),
              durationSec: 0.5,
            },
          },
        ],
      }
      await expect(
        reconcilePendingPublications({ state: mismatchState, runPaths })
      ).rejects.toThrow(/SHA-256 mismatch/i)
      expect(mismatchState.items[0].status).toBe('publishing')

      const state: CliRunState = {
        stateVersion: CLI_RUN_STATE_VERSION,
        runId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        outDir,
        outputMode: 'split',
        resolution: '1080p',
        fps: 30,
        encoder: 'libx264',
        scope: { kind: 'full' },
        continueOnError: false,
        items: [
          {
            itemId: 'item-0',
            jobId: buildCliItemJobId(runId, 0),
            label: 'Test',
            chapterTitle: 'I',
            prepSpec: { locale: 'en', presetId: 'concert-score', scope: { kind: 'full' } },
            status: 'publishing',
            pendingArtifact: {
              filename: 'published.mp4',
              path: mp4Path,
              bytes: stat.size,
              sha256: realSha,
              durationSec: 0.5,
            },
          },
          {
            itemId: 'item-1',
            jobId: buildCliItemJobId(runId, 1),
            label: 'Missing',
            chapterTitle: 'II',
            prepSpec: { locale: 'en', presetId: 'concert-score', scope: { kind: 'full' } },
            status: 'publishing',
            pendingArtifact: {
              filename: 'never-published.mp4',
              path: path.join(outDir, 'never-published.mp4'),
              bytes: 1234,
              sha256: '0'.repeat(64),
              durationSec: 0.5,
            },
          },
        ],
      }
      saveCliRunState(runPaths, state)

      const changed = await reconcilePendingPublications({ state, runPaths })
      expect(changed).toBe(true)
      expect(state.items[0].status).toBe('completed')
      expect(state.items[0].artifact?.bytes).toBe(stat.size)
      expect(state.items[0].artifact?.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(state.items[1].status).toBe('interrupted')
      expect(state.items[1].pendingArtifact).toBeUndefined()
    },
    20_000
  )

  it('expands work movements strictly, formats YouTube timestamps, and escapes FFMETADATA values', () => {
    const tmp = makeTempDir('fermata-batch-expand-')
    const webRoot = path.join(tmp, 'web')
    const workDir = path.join(webRoot, 'public', 'works', 'sym9')
    fs.mkdirSync(workDir, { recursive: true })
    fs.writeFileSync(
      path.join(workDir, 'work.json'),
      JSON.stringify({
        workId: 'sym9',
        title: 'Symphony No. 9',
        composer: 'Beethoven',
        movements: [
          { id: 'm1', index: 1, title: 'I. Allegro' },
          { id: 'm2', index: 2, title: 'II. Molto vivace' },
        ],
      })
    )

    const all = expandWorkMovementsToBatchItems({
      webRoot,
      workId: 'sym9',
      movementsSpec: 'all',
    })
    expect(all.items.map((i) => i.movementId)).toEqual(['m1', 'm2'])

    expect(() =>
      expandWorkMovementsToBatchItems({
        webRoot,
        workId: 'sym9',
        movementsSpec: 'm1,nonexistent',
      })
    ).toThrow(/Movement "nonexistent" not found/)

    // Passing --audio-dir with missing movement audio must fail loudly instead of silently rendering silence
    const audioDir = path.join(tmp, 'audio')
    fs.mkdirSync(audioDir, { recursive: true })
    fs.writeFileSync(path.join(audioDir, '01 - Allegro.flac'), 'wrong-name')
    expect(() =>
      expandWorkMovementsToBatchItems({
        webRoot,
        workId: 'sym9',
        movementsSpec: 'm1',
        audioDir,
      })
    ).toThrow(/No audio file matching "m1\./)

    fs.writeFileSync(path.join(audioDir, 'm1.flac'), 'ok')
    const matched = expandWorkMovementsToBatchItems({
      webRoot,
      workId: 'sym9',
      movementsSpec: 'm1',
      audioDir,
    })
    expect(matched.items[0].audioPath).toBe(path.join(audioDir, 'm1.flac'))

    expect(formatYoutubeTimestamp(0)).toBe('00:00')
    expect(formatYoutubeTimestamp(125.9)).toBe('02:05')
    expect(formatYoutubeTimestamp(3661)).toBe('1:01:01')
    expect(escapeFfmetadataValue('I. Allegro = #1; Fast\\Vivace')).toBe(
      'I. Allegro \\= \\#1\\; Fast\\\\Vivace'
    )
  })

  it.runIf(HAS_FFMPEG)(
    'synthesizes a 2-movement chaptered full-work MP4 directly from video chunks with continuous AAC audio and Unicode chapters',
    async () => {
      const makeSolidPng = (r: number, g: number, b: number): Buffer => {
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

      const makeMonoWav44100 = (durationSec: number): Buffer => {
        const sr = 44_100
        const samples = Math.round(durationSec * sr)
        const dataBytes = samples * 2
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
        for (let i = 0; i < samples; i++) {
          const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 8000)
          buf.writeInt16LE(val, 44 + i * 2)
        }
        return buf
      }

      const buildSimplePlan = (scoreFrames: number, introFrames = 0): FramePlan => {
        const fps = 30
        const frameCount = introFrames + scoreFrames
        return {
          startSec: 0,
          endSec: scoreFrames / fps,
          fps,
          introFrames,
          scoreFrames,
          outroFrames: 0,
          introFadeOutFrames: 0,
          outroFadeInFrames: 0,
          frameCount,
          viewportWidth: 1920,
          viewportHeight: 1080,
          deviceScaleFactor: 1,
          outputWidth: 1920,
          outputHeight: 1080,
          introAudioSamples: introFrames * 1600,
          sourceAudioSamples: scoreFrames * 1600,
          outputAudioSamples: frameCount * 1600,
          outputDurationSec: frameCount / fps,
        }
      }

      const tmp = makeTempDir('fermata-chapter-synth-')
      const cpStore = new CheckpointStore(path.join(tmp, 'checkpoints'))
      const ac = new AbortController()

      const encodeMovement = async (jobId: string, plan: FramePlan, png: Buffer) => {
        const chunks = partitionFramePlan(plan, { singleChunkMaxSec: 10 })
        await cpStore.prepareOrLoadAsync({ jobId, renderFingerprint: `fp-${jobId}`, plan, encoder: 'libx264', chunks })
        for (const chunk of chunks) {
          const tmpPath = cpStore.chunkTempPath(jobId, chunk.index)
          const pipe = startFfmpegChunkPipe({ plan, chunk, encoder: 'libx264', outputChunkTmpPath: tmpPath })
          for (let f = 0; f < chunk.frameCount; f++) {
            await pipe.writeFrame(png, ac.signal)
          }
          await pipe.finish(ac.signal, 30_000)
          const probe = await ffprobeVideoChunk(tmpPath, 1920, 1080, chunk.frameCount, plan.fps)
          expect(probe.ok, probe.ok ? '' : probe.message).toBe(true)
          cpStore.commitChunk({
            jobId,
            chunk,
            tmpFilePath: tmpPath,
            codecSignature: probe.ok ? probe.codecSignature : undefined,
          })
        }
        return cpStore.listCommittedChunks(jobId)
      }

      // Movement 1: 0.5s title + 1.5s mono 44.1kHz audio = 60 frames (2.0s)
      // Movement 2: 1.5s silent = 45 frames (1.5s) -> Total 105 frames (3.5s)
      const plan1 = buildSimplePlan(45, 15)
      const plan2 = buildSimplePlan(45, 0)
      const wav1 = path.join(tmp, 'm1-mono-44100.wav')
      fs.writeFileSync(wav1, makeMonoWav44100(2.0))

      const chunks1 = await encodeMovement('exp_synth_m1_001', plan1, makeSolidPng(245, 240, 230))
      const chunks2 = await encodeMovement('exp_synth_m2_002', plan2, makeSolidPng(230, 236, 244))

      const outMp4 = path.join(tmp, 'full-work.mp4')
      const synth = await synthesizeChapteredWorkMp4({
        assemblyDir: path.join(tmp, 'assembly'),
        fps: 30,
        title: '测试交响曲',
        artist: 'Mahler',
        movements: [
          { chapterTitle: 'I. 第一乐章 · 快板', plan: plan1, audioPath: wav1, chunks: chunks1 },
          { chapterTitle: 'II. 第二乐章 = 行板', plan: plan2, audioPath: null, chunks: chunks2 },
        ],
        outputPartPath: outMp4,
        signal: ac.signal,
      })

      expect(synth.totalFrames).toBe(105)
      expect(synth.chapters.map((c) => c.youtubeTimestamp)).toEqual(['00:00', '00:02'])

      const mp4Ok = await ffprobeOutputMp4(outMp4, 1920, 1080, synth.totalDurationSec, {
        expectedFrameCount: 105,
        expectedFps: 30,
        verifyTimestamps: true,
        allowChapters: true,
      })
      expect(mp4Ok.ok, mp4Ok.ok ? '' : mp4Ok.message).toBe(true)

      const chOk = await ffprobeChapters(outMp4)
      expect(chOk.ok, chOk.ok ? '' : chOk.message).toBe(true)
      if (chOk.ok) {
        expect(chOk.chapters).toHaveLength(2)
        expect(chOk.chapters[0].title).toBe('I. 第一乐章 · 快板')
        expect(chOk.chapters[1].title).toBe('II. 第二乐章 = 行板')
        expect(chOk.chapters[0].startSec).toBeCloseTo(0, 2)
        expect(chOk.chapters[1].startSec).toBeCloseTo(2.0, 2)
      }
    },
    30_000
  )

  it('builds staged EncoderSpec argv for all backends (including VAAPI pre-input device & hwupload) and resolves auto once', () => {
    const linuxList = listCandidateEncodersForPlatform(
      'libx264 h264_nvenc h264_qsv h264_vaapi libx265 hevc_nvenc h264_videotoolbox',
      'linux'
    )
    expect(linuxList).toEqual([
      'libx264',
      'h264_nvenc',
      'h264_qsv',
      'h264_vaapi',
      'libx265',
      'hevc_nvenc',
    ])

    const vaapiProbe = buildEncoderProbeArgs('h264_vaapi', '1080p', 60)
    const devIdx = vaapiProbe.indexOf('-vaapi_device')
    const inputIdx = vaapiProbe.indexOf('-i')
    expect(devIdx).toBeGreaterThan(-1)
    expect(devIdx).toBeLessThan(inputIdx)
    expect(vaapiProbe).toContain(
      'scale=flags=lanczos+accurate_rnd+full_chroma_int:out_color_matrix=bt709:out_range=tv,format=nv12,hwupload'
    )
    expect(vaapiProbe).not.toContain('-pix_fmt')

    // 1080p supersampled plan (2x Retina capture -> 1920x1080 Lanczos downscale)
    const supersampled1080Plan: FramePlan = {
      startSec: 0,
      endSec: 1,
      fps: 60,
      introFrames: 0,
      scoreFrames: 60,
      outroFrames: 0,
      introFadeOutFrames: 0,
      outroFadeInFrames: 0,
      frameCount: 60,
      viewportWidth: 1920,
      viewportHeight: 1080,
      deviceScaleFactor: 2,
      outputWidth: 1920,
      outputHeight: 1080,
      introAudioSamples: 0,
      sourceAudioSamples: 48_000,
      outputAudioSamples: 48_000,
      outputDurationSec: 1,
    }
    const x264Supersampled = buildFfmpegVideoOnlyChunkArgs({
      plan: supersampled1080Plan,
      chunk: { index: 0, startFrame: 0, endFrame: 60, frameCount: 60, startSec: 0, durationSec: 1 },
      encoder: 'libx264',
      outputChunkTmpPath: '/tmp/c0.mp4.tmp',
    })
    expect(x264Supersampled).toContain(
      'scale=1920:1080:flags=lanczos+accurate_rnd+full_chroma_int:out_color_matrix=bt709:out_range=tv,format=yuv420p'
    )
    expect(computeWorkerBudget('1080p', 2)).toEqual(computeWorkerBudget('4k', 2))

    const hevcPlan: FramePlan = {
      startSec: 0,
      endSec: 1,
      fps: 30,
      introFrames: 0,
      scoreFrames: 30,
      outroFrames: 0,
      introFadeOutFrames: 0,
      outroFadeInFrames: 0,
      frameCount: 30,
      viewportWidth: 1920,
      viewportHeight: 1080,
      deviceScaleFactor: 1,
      outputWidth: 1920,
      outputHeight: 1080,
      introAudioSamples: 0,
      sourceAudioSamples: 48_000,
      outputAudioSamples: 48_000,
      outputDurationSec: 1,
    }
    const x265Chunk = buildFfmpegVideoOnlyChunkArgs({
      plan: hevcPlan,
      chunk: { index: 0, startFrame: 0, endFrame: 30, frameCount: 30, startSec: 0, durationSec: 1 },
      encoder: 'libx265',
      outputChunkTmpPath: '/tmp/c0.mp4.tmp',
    })
    expect(x265Chunk).toContain('-tag:v')
    expect(x265Chunk).toContain('hvc1')
    expect(x265Chunk).toContain('main')

    expect(resolveConcreteEncoder('auto', ['libx264', 'h264_videotoolbox', 'hevc_videotoolbox'])).toBe(
      'h264_videotoolbox'
    )
    expect(resolveConcreteEncoder('auto', ['libx264', 'libx265'])).toBe('libx264')
    expect(() => resolveConcreteEncoder('hevc_nvenc', ['libx264'])).toThrow(/not available/i)
  })

  it.runIf(HAS_FFMPEG)(
    'encodes and stream-copy concatenates 2 HEVC chunks with hvc1 tag and passes codec-aware ffprobe validation',
    async () => {
      const hevcCandidates: Array<'hevc_videotoolbox' | 'libx265'> =
        process.platform === 'darwin' ? ['hevc_videotoolbox', 'libx265'] : ['libx265']

      let tested = 0
      for (const enc of hevcCandidates) {
        const probe = await probeEncoderRuntime(enc, { resolution: '1080p', fps: 30 })
        if (!probe.ok) continue
        tested++

        const spec = getEncoderSpec(enc)
        const tmp = makeTempDir(`fermata-hevc-${enc}-`)
        const cpStore = new CheckpointStore(path.join(tmp, 'checkpoints'))
        const plan: FramePlan = {
          startSec: 0,
          endSec: 1.0,
          fps: 30,
          introFrames: 0,
          scoreFrames: 30,
          outroFrames: 0,
          introFadeOutFrames: 0,
          outroFadeInFrames: 0,
          frameCount: 30,
          viewportWidth: 1920,
          viewportHeight: 1080,
          deviceScaleFactor: 1,
          outputWidth: 1920,
          outputHeight: 1080,
          introAudioSamples: 0,
          sourceAudioSamples: 48_000,
          outputAudioSamples: 48_000,
          outputDurationSec: 1.0,
        }
        const chunks = partitionFramePlan(plan, {
          singleChunkMaxSec: 0.2,
          targetChunkSec: 0.5,
          minFramesPerChunk: 10,
        })
        expect(chunks).toHaveLength(2)

        const w = 1920
        const h = 1080
        const row = Buffer.alloc(1 + w * 3)
        row.fill(240, 1)
        const raw = Buffer.concat(Array.from({ length: h }, () => row))
        const idat = zlib.deflateSync(raw, { level: 1 })
        const crcTable = new Uint32Array(256)
        for (let n = 0; n < 256; n++) {
          let c = n
          for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
          crcTable[n] = c >>> 0
        }
        const mkChunk = (type: string, data: Buffer) => {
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
        const png = Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          mkChunk('IHDR', ihdr),
          mkChunk('IDAT', idat),
          mkChunk('IEND', Buffer.alloc(0)),
        ])

        const jobId = `exp_hevc_${enc.slice(0, 6)}_01`
        await cpStore.prepareOrLoadAsync({ jobId, renderFingerprint: `fp-${enc}`, plan, encoder: enc, chunks })
        const ac = new AbortController()
        const sigs: string[] = []
        for (const c of chunks) {
          const tmpPath = cpStore.chunkTempPath(jobId, c.index)
          const pipe = startFfmpegChunkPipe({ plan, chunk: c, encoder: enc, outputChunkTmpPath: tmpPath })
          for (let f = 0; f < c.frameCount; f++) await pipe.writeFrame(png, ac.signal)
          await pipe.finish(ac.signal, 30_000)
          const cProbe = await ffprobeVideoChunk(
            tmpPath,
            1920,
            1080,
            c.frameCount,
            plan.fps,
            spec.codec,
            spec.mp4Tag
          )
          expect(cProbe.ok, cProbe.ok ? '' : `${enc}: ${cProbe.message}`).toBe(true)
          if (cProbe.ok) sigs.push(cProbe.codecSignature)
          cpStore.commitChunk({
            jobId,
            chunk: c,
            tmpFilePath: tmpPath,
            codecSignature: cProbe.ok ? cProbe.codecSignature : undefined,
          })
        }
        expect(sigs[0]).toBe(sigs[1])

        const outMp4 = path.join(tmp, `out-${enc}.mp4`)
        const concatPath = cpStore.writeConcatList(jobId, chunks, plan.fps)
        await muxChunksWithAudio({
          plan,
          concatListPath: concatPath,
          audioPath: null,
          outputPartPath: outMp4,
          encoder: enc,
          signal: ac.signal,
        })

        const outProbe = await ffprobeOutputMp4(outMp4, 1920, 1080, plan.outputDurationSec, {
          expectedFrameCount: 30,
          expectedFps: 30,
          verifyTimestamps: true,
          expectedCodec: spec.codec,
          expectedTag: spec.mp4Tag,
        })
        expect(outProbe.ok, outProbe.ok ? '' : `${enc}: ${outProbe.message}`).toBe(true)
      }
      const encList = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], {
        encoding: 'utf-8',
        timeout: 3000,
      }).stdout
      if (/\blibx265\b|\bhevc_videotoolbox\b/.test(encList ?? '')) {
        expect(tested).toBeGreaterThan(0)
      }
    },
    45_000
  )

  it('validates manifest boundaries, isolates work asset roots, and rejects non-string editorial card fields', () => {
    const tmp = makeTempDir('fermata-boundaries-')
    const badManifest = path.join(tmp, 'bad-fps.json')
    fs.writeFileSync(
      badManifest,
      JSON.stringify({ fps: 24, items: [{ workId: 'w', movementId: 'm1' }] })
    )
    expect(() => loadBatchManifest(badManifest)).toThrow(/Invalid manifest fps/i)
    expect(() =>
      resolveOutputSettingsWithRecipe({ recipe: { fps: 24 as unknown as 30 } })
    ).toThrow(/Invalid --fps/i)
    // Explicit CLI override supersedes an invalid top-level manifest field and validates the effective setting
    const mfWithOverride = loadBatchManifest(badManifest, { fps: true })
    expect(
      resolveOutputSettingsWithRecipe({
        cliFps: '30',
        recipe: {
          resolution: mfWithOverride.resolution,
          fps: mfWithOverride.fps,
          scope: mfWithOverride.scope,
          encoder: mfWithOverride.encoder,
        },
      }).fps
    ).toBe(30)

    // Selected external work root must never fall through to a bundled work sharing the same ID
    const webRoot = path.join(tmp, 'web')
    const bundledWork = path.join(webRoot, 'public', 'works', 'shared-sym')
    const externalWorks = path.join(tmp, 'ext-works')
    const externalWork = path.join(externalWorks, 'shared-sym')
    fs.mkdirSync(bundledWork, { recursive: true })
    fs.mkdirSync(externalWork, { recursive: true })
    fs.writeFileSync(path.join(bundledWork, 'work.json'), '{}')
    fs.writeFileSync(path.join(bundledWork, 'bundled-only.xml'), '<score/>')
    fs.writeFileSync(path.join(externalWork, 'work.json'), '{}')

    const prevExt = process.env.FERMATA_WORKS_DIR
    process.env.FERMATA_WORKS_DIR = externalWorks
    try {
      expect(resolveSafeWorkAssetFile(webRoot, 'shared-sym/work.json')).toBe(
        fs.realpathSync(path.join(externalWork, 'work.json'))
      )
      expect(resolveSafeWorkAssetFile(webRoot, 'shared-sym/bundled-only.xml')).toBeNull()
    } finally {
      if (prevExt === undefined) delete process.env.FERMATA_WORKS_DIR
      else process.env.FERMATA_WORKS_DIR = prevExt
    }

    const xml = '<score-partwise version="3.1"/>'
    const badCardSnap = {
      ...makeSnapshot(xml),
      editorial: { titleCard: { durationSec: 2, composer: { bad: true } } },
    }
    expect(validateRenderSessionSnapshot(badCardSnap).ok).toBe(false)
  })
})

describe('cover export', () => {
  it('reads declared translations and shared labels without score or audio', () => {
    const webRoot = makeTempDir('fermata-cover-')
    const work = path.join(webRoot, 'public/works/demo')
    const write = (file: string, data: unknown) => {
      const target = path.join(work, file)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, JSON.stringify(data))
    }
    const manifest = {
      title: 'Work', composer: 'Composer', movements: ['m1', 'm2'].map((id) => ({
        id, title: id, paths: { alignment: 'alignments/demo.alignment.json' },
      })),
    }
    write('work.json', manifest)
    write('i18n/zh-CN.json', { title: '作品', composer: '作曲家 / Alias' })
    write('movements/m1/i18n/zh-CN.json', { movement: { title: '第一乐章' } })
    const source = { workId: 'demo', locale: 'zh-CN' as const }
    expect(resolveWorkCoverCard(webRoot, source)).toEqual({
      scope: 'work', workTitle: 'Work', composer: 'Composer',
    })
    write('work.json', { ...manifest, locales: ['zh-CN'] })
    const first = { ...source, movementId: 'm1' }
    write('movements/m1/alignments/demo.alignment.json', { label: 'Demo Clock (Allegro)' })
    expect(resolveWorkCoverCard(webRoot, first).recordingCredit).toBeUndefined()
    write('movements/m1/alignments/test.override.json', { label: 'Override' })
    write('movements/m1/alignments/test.json', { label: ' A ' })
    expect(resolveWorkCoverCard(webRoot, source).recordingCredit).toBeUndefined()
    expect(resolveWorkCoverCard(webRoot, first)).toEqual({
      scope: 'movement', composer: '作曲家', workTitle: '作品', movementTitle: '第一乐章', recordingCredit: 'A',
    })
    write('movements/m2/alignments/test.json', { label: 'A' })
    expect(resolveWorkCoverCard(webRoot, source).recordingCredit).toBe('A')
    expect(resolveWorkCoverCard(webRoot, { ...source, recordingCredit: '' }).recordingCredit).toBeUndefined()
    write('movements/m2/alignments/test.json', { label: 'B' })
    expect(resolveWorkCoverCard(webRoot, source).recordingCredit).toBeUndefined()
    write('movements/m1/alignments/second.json', { label: 'A' })
    expect(resolveWorkCoverCard(webRoot, first).recordingCredit).toBeUndefined()
    expect(resolveWorkCoverCard(webRoot, { ...first, recordingCredit: 'Manual' }).recordingCredit).toBe('Manual')
    expect(() => resolveWorkCoverCard(webRoot, { ...source, movementId: 'm3' })).toThrow(/m3/)
  })

  it('generates a standalone 4K cover without session hydration or video probes', async () => {
    const webRoot = makeTempDir('fermata-cover-only-')
    const workDir = path.join(webRoot, 'public/works/demo')
    fs.mkdirSync(workDir, { recursive: true })
    fs.writeFileSync(path.join(workDir, 'work.json'), JSON.stringify({
      composer: 'Composer', title: 'Work', movements: [{ id: 'm1', title: 'Movement' }],
    }))
    fs.mkdirSync(path.join(webRoot, 'dist'))
    fs.writeFileSync(path.join(webRoot, 'dist/index.html'), '<html></html>')
    const browser = vi.spyOn(capabilities, 'discoverBrowser').mockResolvedValue({
      available: true, executablePath: 'chrome',
    })
    const preflight = vi.spyOn(capabilities, 'preflightExport')
    const capture = vi.spyOn(driver, 'captureCoverPagePng').mockImplementation(async ({ origin, deviceScaleFactor }) => {
      expect(deviceScaleFactor).toBe(2)
      expect((await fetch(`${origin}/?cover=1`)).status).toBe(200)
      expect((await fetch(`${origin}/api/export/render/test`)).status).toBe(404)
      return Buffer.from('png')
    })
    try {
      const result = await generateStandaloneCover({
        webRoot, workId: 'demo', movementId: 'm1', locale: 'en', resolution: '4k', outDir: webRoot,
      })
      expect(preflight).not.toHaveBeenCalled()
      expect(result).toMatchObject({
        filename: 'demo_m1_4k.cover.png', width: 3840, height: 2160, bytes: 3, scope: 'movement',
      })
      expect(fs.readFileSync(result.path, 'utf8')).toBe('png')
    } finally {
      capture.mockRestore()
      preflight.mockRestore()
      browser.mockRestore()
    }
  })

  it('atomically replaces the sibling and rejects conflicting flags', async () => {
    const dir = makeTempDir('fermata-cover-write-')
    const target = path.join(dir, deriveCoverFilename('work.v2.MP4'))
    fs.writeFileSync(target, 'old')
    expect(writeCoverPngAtomically(target, Buffer.from('new'))).toEqual({
      filename: 'work.v2.cover.png', path: target, bytes: 3,
    })
    expect(fs.readdirSync(dir)).toEqual(['work.v2.cover.png'])
    expect(fs.readFileSync(target, 'utf8')).toBe('new')
    for (const command of ['render', 'batch']) {
      await expect(runCliMain([command, '--cover', '--no-cover'])).rejects.toThrow(/--cover with --no-cover/)
    }
    await expect(runCliMain(['cover', '--work', 'demo', '--output', 'demo.mp4'])).rejects.toThrow(/png/)
  })
})

it('resumes a verified MP4 with frozen cover text, tolerates capture failure and repairs a missing PNG', async () => {
  const webRoot = makeTempDir('fermata-cover-resume-')
  const stateDir = path.join(webRoot, 'state')
  const runId = buildCliRunId()
  const paths = getCliRunPaths(stateDir, runId)
  ensureCliRunDirs(paths)
  fs.mkdirSync(path.join(webRoot, 'dist'))
  fs.writeFileSync(path.join(webRoot, 'dist/index.html'), '<html></html>')
  const mp4 = path.join(webRoot, 'work.mp4')
  fs.writeFileSync(mp4, 'video')
  const card = { scope: 'work' as const, workTitle: 'Frozen title' }
  const params = {
    webRoot, stateDir, resumeRunId: runId, resolution: '4k', fps: 30, encoder: 'libx264',
    scope: { kind: 'full' }, locale: 'en', presetId: 'concert-score', log: vi.fn(),
  } as const
  saveCliRunState(paths, {
    stateVersion: 3, runId, createdAt: '', updatedAt: '', outDir: webRoot,
    resolution: '4k', fps: 30, encoder: 'libx264', scope: { kind: 'full' },
    outputMode: 'chaptered', items: [], continueOnError: false,
    workOutput: {
      status: 'completed', generateCover: true, coverCard: card,
      artifact: {
        filename: 'work.mp4', path: mp4, bytes: 5, durationSec: 1,
        sha256: crypto.createHash('sha256').update('video').digest('hex'),
        chapters: [], chaptersText: '', chaptersFilename: '',
      },
    },
  })
  const preflight = vi.spyOn(capabilities, 'preflightExport').mockResolvedValue({
    available: true, ffmpeg: { encoders: ['libx264'] },
    browser: { available: true, executablePath: 'chrome' },
  } as Awaited<ReturnType<typeof capabilities.preflightExport>>)
  const capture = vi.spyOn(driver, 'captureCoverPagePng')
    .mockRejectedValueOnce(new Error('capture failed'))
    .mockResolvedValue(Buffer.from('png'))
  try {
    const failed = await runCliBatchOrSingle(params)
    expect(failed.workOutput?.status).toBe('completed')
    expect(failed.workOutput?.artifact?.coverWarning).toBe('capture failed')
    const repaired = await runCliBatchOrSingle(params)
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ card, deviceScaleFactor: 2 }))
    expect(repaired.workOutput?.artifact?.coverWarning).toBeUndefined()
    expect(repaired.workOutput?.artifact?.cover?.filename).toBe('work.cover.png')
    await runCliBatchOrSingle(params)
    expect(capture).toHaveBeenCalledTimes(2)
    fs.unlinkSync(deriveCoverFilename(mp4))
    await runCliBatchOrSingle(params)
    expect(capture).toHaveBeenCalledTimes(3)
    expect(fs.readFileSync(mp4, 'utf8')).toBe('video')
  } finally {
    preflight.mockRestore()
    capture.mockRestore()
  }
})

it.each(['Custom', undefined])('respects split cover scope and frozen credit with override %s', async (credit) => {
  const webRoot = makeTempDir('fermata-split-cover-')
  fs.mkdirSync(path.join(webRoot, 'dist'))
  fs.writeFileSync(path.join(webRoot, 'dist/index.html'), '<html></html>')
  const sessions = new SessionStore(path.join(webRoot, 'sessions'))
  const displayXml = '<score-partwise version="3.1"/>'
  const snapshot = makeSnapshot(displayXml)
  if (credit === undefined) {
    snapshot.editorial = resolveEditorialSettings({
      bundle: { ...snapshot.movement, work: { ...snapshot.movement.work, movements: [] } },
      recordingLabel: snapshot.recording.label,
      editorial: { titleCard: { durationSec: 2, recordingCredit: '' } },
    })
    expect(snapshot.editorial?.titleCard).not.toHaveProperty('recordingCredit')
  }
  const sealed = sessions.sealFromLocalFiles({ snapshot, displayXml })
  const bundleDir = path.join(webRoot, 'bundle')
  sessions.exportSessionBundle(sealed.sessionId, bundleDir)
  const preflight = vi.spyOn(capabilities, 'preflightExport').mockResolvedValue({
    available: true, ffmpeg: { encoders: ['libx264'] },
    browser: { available: true, executablePath: 'chrome' },
  } as Awaited<ReturnType<typeof capabilities.preflightExport>>)
  const capture = vi.spyOn(driver, 'captureCoverPagePng').mockResolvedValue(Buffer.from('png'))
  const render = vi.spyOn(worker, 'runExportWorker').mockImplementation(async ({ filename, session }) => {
    expect(session.snapshot.editorial).toEqual(snapshot.editorial)
    return {
      ok: true, kind: 'published', sha256: 'hash', artifact: { filename, bytes: 1, durationSec: 12 },
      progress: { totalFrames: 1, submittedFrames: 1, percentage: 100 },
    }
  })
  try {
    for (const coverOverride of [undefined, true, false]) {
      const state = await runCliBatchOrSingle({
        webRoot, stateDir: path.join(webRoot, 'state'), outDir: path.join(webRoot, 'out'),
        resolution: '1080p', fps: 30, encoder: 'libx264', scope: { kind: 'full' },
        locale: 'en', presetId: 'concert-score', log: vi.fn(), coverOverride,
        editorialFlags: { titleCard: false, outroCard: false, recordingCredit: credit },
        items: [{ bundleDir }, { bundleDir, scope: { kind: 'preview', startSec: 0 } }],
      })
      expect(state.items.map((item) => item.generateCover)).toEqual([coverOverride ?? true, coverOverride ?? false])
      for (const item of state.items) {
        expect(Boolean(item.artifact?.cover)).toBe(item.generateCover)
        if (item.generateCover) {
          expect(item.coverCard).toMatchObject({ scope: 'movement', movementTitle: 'I. Allegro' })
          expect(item.coverCard?.recordingCredit).toBe(credit)
        }
      }
    }
    expect(capture).toHaveBeenCalledTimes(3)
  } finally {
    preflight.mockRestore()
    capture.mockRestore()
    render.mockRestore()
  }
})
