import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SessionStore } from '../../server/export/sessionStore'
import { loadBatchManifest } from '../../server/export/batchRunner'
import { runCliMain } from '../../server/cli/fermata-export'
import {
  createWorkAlignmentBase,
  discoverMovementRecordings,
  loadEffectiveWorkAlignment,
  resetWorkAlignmentOverride,
  resolveCanonicalWorkAudioRefFromDiskPath,
  resolveWorkRecordingAudioPath,
  saveWorkAlignmentOverride,
} from '../../server/workAlignment'
import {
  classifyWorkRelativePath,
  extractWorkPathFromRequestPathname,
  isSafeWorkAudioFileName,
  resolveSafeWorkAudioFile,
  resolveWritableExternalWorkDir,
} from '../../server/workPaths'
import { serveWorkFileWithRange } from '../../server/worksPlugin'
import type { RecordingSlot } from '../core/types'
import { EXPORT_SCHEMA_VERSION, type RenderSessionSnapshot } from '../export/contracts'
import { prepareRecordingFromSlot } from '../export/snapshot'

function sha256Buf(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeMinimalWork(
  rootDir: string,
  workId: string,
  mvtId: string,
  studyXml = '<score-partwise version="4.0"/>'
): { mvtDir: string; studyScoreSha256: string } {
  const mvtDir = path.join(rootDir, workId, 'movements', mvtId)
  fs.mkdirSync(path.join(mvtDir, 'score'), { recursive: true })
  fs.mkdirSync(path.join(mvtDir, 'alignments'), { recursive: true })
  fs.mkdirSync(path.join(mvtDir, 'audio'), { recursive: true })
  fs.writeFileSync(path.join(mvtDir, 'score', 'study.musicxml'), studyXml, 'utf-8')
  fs.writeFileSync(
    path.join(rootDir, workId, 'work.json'),
    JSON.stringify({
      workId,
      title: 'Test Symphony',
      composer: 'Test Composer',
      movements: [
        {
          id: mvtId,
          index: 1,
          title: 'I. Allegro',
          meter: { numerator: 4, denominator: 4, totalMeasures: 4 },
          paths: {
            score: 'score/study.musicxml',
            alignment: 'alignments/demo.alignment.json',
          },
        },
      ],
    }),
    'utf-8'
  )
  return { mvtDir, studyScoreSha256: sha256Buf(studyXml) }
}

function makeValidAlignment(params: {
  recordingId: string
  label: string
  audioSha256: string
  scoreSha256: string
  durationSec?: number
  globalDelayMs?: number
  segments?: Array<[number, number]>
}) {
  return {
    schemaVersion: 2,
    recordingId: params.recordingId,
    label: params.label,
    durationSec: params.durationSec ?? 12,
    globalDelayMs: params.globalDelayMs ?? 0,
    ...(params.segments ? { segments: params.segments } : {}),
    inputBinding: {
      audioSha256: params.audioSha256,
      scoreSha256: params.scoreSha256,
      status: 'estimated' as const,
    },
    points: [
      { tick: 0, m: 1, beat: 1, timeSec: 0 },
      { tick: 7680, m: 5, beat: 1, timeSec: params.durationSec ?? 12 },
    ],
  }
}

function makeSnapshot(audioSha256: string | null, xmlBuf: Buffer): RenderSessionSnapshot {
  return {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    locale: 'en',
    movement: {
      work: { workId: 'test-work', title: 'Test Symphony', composer: 'Test Composer' },
      movementId: 'm1',
      title: 'I. Allegro',
      tempoMarking: 'Allegro',
      keySignature: 'C major',
      timeSignature: '4/4',
      meter: { numerator: 4, denominator: 4, totalMeasures: 4 },
      enabledPlugins: ['score-verovio'],
      scoreMeasureOffset: 0,
      partLabels: { P1: 'Violin I' },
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
      xmlSha256: sha256Buf(xmlBuf),
      xmlBytes: xmlBuf.byteLength,
      normalizedForDisplay: true,
    },
    recording: {
      id: 'abbado-1989',
      label: 'Abbado / BPO (1989)',
      durationSec: 12,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 7680, m: 5, beat: 1, timeSec: 12 },
      ],
      globalDelayMs: 0,
      audio: audioSha256 ? { kind: 'uploaded', sha256: audioSha256 } : { kind: 'silence' },
      syncState: 'bundled',
    },
    settings: {
      adaptiveCondense: false,
      commentaryLevel: 'beginner',
      activeMotifId: null,
      showMotifOverlay: true,
      sidebarOpen: true,
      sidebarWidth: 360,
      beatmapOpen: false,
      beatmapHeight: 68,
      beatmapColorBy: 'family',
      commentaryFontScale: 1,
      lyricsOpen: false,
      condensationTransition: 'smooth',
      scrollFraming: 'fit-peak',
    },
    createdAt: new Date().toISOString(),
  }
}

describe('work-bundle audio single-owner alignment, security boundaries, Range & export', () => {
  let prevWorksEnv: string | undefined
  let tmpRoot: string
  let externalWorksDir: string
  let webRoot: string

  beforeEach(() => {
    prevWorksEnv = process.env.FERMATA_WORKS_DIR
    tmpRoot = makeTempDir('fermata-work-audio-')
    externalWorksDir = path.join(tmpRoot, 'external-works')
    webRoot = path.join(tmpRoot, 'web')
    fs.mkdirSync(externalWorksDir, { recursive: true })
    fs.mkdirSync(path.join(webRoot, 'public', 'works'), { recursive: true })
    process.env.FERMATA_WORKS_DIR = externalWorksDir
  })

  afterEach(() => {
    if (prevWorksEnv === undefined) {
      delete process.env.FERMATA_WORKS_DIR
    } else {
      process.env.FERMATA_WORKS_DIR = prevWorksEnv
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('validates safe filenames and reserves .override/.alignment stems', () => {
    expect(isSafeWorkAudioFileName('abbado-bpo-1989.m4a')).toBe(true)
    expect(isSafeWorkAudioFileName('karajan_1964.FLAC')).toBe(true)
    expect(isSafeWorkAudioFileName('mvt1.wav')).toBe(true)
    expect(isSafeWorkAudioFileName('karajan.override.flac')).toBe(false)
    expect(isSafeWorkAudioFileName('karajan.alignment.flac')).toBe(false)
    expect(isSafeWorkAudioFileName('.hidden.m4a')).toBe(false)
    expect(isSafeWorkAudioFileName('_raw.flac')).toBe(false)
    expect(isSafeWorkAudioFileName('../escape.m4a')).toBe(false)
    expect(isSafeWorkAudioFileName('notes.json')).toBe(false)
  })

  it('enforces private-asset boundaries across encoded paths, bundled aliases, and overrides', () => {
    expect(classifyWorkRelativePath('sources/master.flac')).toBe('forbidden')
    expect(classifyWorkRelativePath('movements/m1/alignments/abbado.override.json')).toBe('forbidden')
    expect(classifyWorkRelativePath('movements/m1/audio/abbado.m4a')).toBe('private-audio')
    expect(classifyWorkRelativePath('movements/m1/score/study.musicxml')).toBe('public')
    expect(classifyWorkRelativePath('../secret.flac')).toBe('forbidden')

    expect(
      extractWorkPathFromRequestPathname('/%77orks/brahms-sym3/sources/master.flac', webRoot)
    ).toEqual({
      kind: 'works-route',
      relPath: 'brahms-sym3/sources/master.flac',
    })
    expect(
      extractWorkPathFromRequestPathname(
        '/public/works/brahms-sym3/movements/m1/audio/a.wav',
        webRoot
      )
    ).toMatchObject({
      kind: 'bundled-alias',
      relPath: 'brahms-sym3/movements/m1/audio/a.wav',
    })
  })

  it('supports immutable base -> calibrate override -> Reset with byte-for-byte base preservation and repeat-segment restoration', async () => {
    const { mvtDir, studyScoreSha256 } = writeMinimalWork(externalWorksDir, 'brahms-sym3', 'm1')
    const audioBytes = Buffer.from('ABBADO-M1-AUDIO-BYTES')
    const audioSha = sha256Buf(audioBytes)
    const audioPath = path.join(mvtDir, 'audio', 'abbado.m4a')
    fs.writeFileSync(audioPath, audioBytes)

    const ref = { workId: 'brahms-sym3', movementId: 'm1', fileName: 'abbado.m4a' }
    const basePayload = makeValidAlignment({
      recordingId: 'abbado',
      label: 'Abbado / BPO (1989)',
      audioSha256: audioSha,
      scoreSha256: studyScoreSha256,
      segments: [
        [1, 2],
        [1, 4],
      ],
    })

    // Calibration before base exists must fail with conflict
    const earlyCal = await saveWorkAlignmentOverride(webRoot, ref, '0'.repeat(64), {
      points: basePayload.points,
      globalDelayMs: 50,
    })
    expect(earlyCal.state).toBe('conflict')

    // Create base atomically (second create-if-absent preserves original bytes)
    const created = await createWorkAlignmentBase(webRoot, ref, basePayload)
    expect(created.state).toBe('ready')
    if (created.state !== 'ready') return
    expect(created.hasOverride).toBe(false)
    const basePath = path.join(mvtDir, 'alignments', 'abbado.json')
    const originalBaseBytes = fs.readFileSync(basePath)

    // Calibrate: update delay + clear repeat segments with null
    const calibrated = await saveWorkAlignmentOverride(webRoot, ref, created.baseSha256, {
      globalDelayMs: 140,
      segments: null,
      points: [
        { tick: 0, m: 1, beat: 1, timeSec: 0.2, isPin: true },
        { tick: 7680, m: 5, beat: 1, timeSec: 12.2, isPin: true },
      ],
    })
    expect(calibrated.state).toBe('ready')
    if (calibrated.state !== 'ready') return
    expect(calibrated.hasOverride).toBe(true)
    expect(calibrated.alignment.globalDelayMs).toBe(140)
    expect(calibrated.alignment.segments).toBeUndefined()
    // Base file on disk must remain byte-for-byte untouched
    expect(fs.readFileSync(basePath)).toEqual(originalBaseBytes)

    // Discovery returns effective merged alignment inline
    const disc = await discoverMovementRecordings(webRoot, 'brahms-sym3', 'm1')
    expect(disc.warnings).toEqual([])
    expect(disc.recordings).toHaveLength(1)
    expect(disc.recordings[0].hasOverride).toBe(true)
    expect(disc.recordings[0].alignment?.globalDelayMs).toBe(140)
    expect(disc.recordings[0].baseSha256).toBe(created.baseSha256)

    // Wrong baseSha256 precondition is rejected
    const badPrecond = await saveWorkAlignmentOverride(webRoot, ref, 'f'.repeat(64), {
      globalDelayMs: 20,
      points: basePayload.points,
    })
    expect(badPrecond.state).toBe('conflict')

    // Out-of-range segments for movement meter (4 bars) are rejected before persistence
    const badSegs = await saveWorkAlignmentOverride(webRoot, ref, created.baseSha256, {
      globalDelayMs: 0,
      segments: [[1, 999]],
      points: basePayload.points,
    })
    expect(badSegs.state).toBe('conflict')

    // Symlink pointing to canonical movement audio still resolves as canonical work audio
    const symlinkAlias = path.join(tmpRoot, 'alias.m4a')
    fs.symlinkSync(audioPath, symlinkAlias)
    expect(
      resolveCanonicalWorkAudioRefFromDiskPath(webRoot, 'brahms-sym3', 'm1', symlinkAlias)
    ).toEqual(ref)

    // Reset removes override and restores original repeat segments & delay
    const reset = await resetWorkAlignmentOverride(webRoot, ref, created.baseSha256)
    expect(reset.state).toBe('ready')
    if (reset.state !== 'ready') return
    expect(reset.hasOverride).toBe(false)
    expect(reset.alignment.globalDelayMs).toBe(0)
    expect(reset.alignment.segments).toEqual([
      [1, 2],
      [1, 4],
    ])
    expect(fs.existsSync(path.join(mvtDir, 'alignments', 'abbado.override.json'))).toBe(false)
    expect(fs.readFileSync(basePath)).toEqual(originalBaseBytes)
  })

  it('rejects duplicate stems, mismatched bindings, stale overrides, and bundled work writes', async () => {
    const { mvtDir, studyScoreSha256 } = writeMinimalWork(externalWorksDir, 'brahms-sym3', 'm1')
    const flacBytes = Buffer.from('KARAJAN-FLAC')
    const wavBytes = Buffer.from('KARAJAN-WAV')
    const walterBytes = Buffer.from('WALTER-WAV')
    fs.writeFileSync(path.join(mvtDir, 'audio', 'karajan.flac'), flacBytes)
    fs.writeFileSync(path.join(mvtDir, 'audio', 'karajan.wav'), wavBytes)
    fs.writeFileSync(path.join(mvtDir, 'audio', 'walter.wav'), walterBytes)

    // Valid base for walter.wav + stale override pointing at old baseSha256
    const walterBase = makeValidAlignment({
      recordingId: 'walter',
      label: 'Walter (1960)',
      audioSha256: sha256Buf(walterBytes),
      scoreSha256: studyScoreSha256,
    })
    fs.writeFileSync(
      path.join(mvtDir, 'alignments', 'walter.json'),
      JSON.stringify(walterBase),
      'utf-8'
    )
    fs.writeFileSync(
      path.join(mvtDir, 'alignments', 'walter.override.json'),
      JSON.stringify({
        schemaVersion: 2,
        updatedAt: new Date().toISOString(),
        baseSha256: 'e'.repeat(64),
        globalDelayMs: 90,
        points: walterBase.points,
      }),
      'utf-8'
    )

    const disc = await discoverMovementRecordings(webRoot, 'brahms-sym3', 'm1')
    // Duplicate stem karajan.* must be excluded with an actionable warning
    expect(disc.warnings.some((w) => w.includes('karajan'))).toBe(true)
    expect(disc.recordings.map((r) => r.fileName)).toEqual(['walter.wav'])
    // Stale override is ignored with warning while base remains usable
    expect(disc.recordings[0].hasOverride).toBe(false)
    expect(disc.recordings[0].warning).toMatch(/stale/i)

    // Duplicate stem cannot write a base or override
    const dupRes = await loadEffectiveWorkAlignment(webRoot, {
      workId: 'brahms-sym3',
      movementId: 'm1',
      fileName: 'karajan.flac',
    })
    expect(dupRes.state).toBe('conflict')

    // Canonical disk-path identity check strictly distinguishes movement audio from external audio
    const walterPath = path.join(mvtDir, 'audio', 'walter.wav')
    expect(
      resolveCanonicalWorkAudioRefFromDiskPath(webRoot, 'brahms-sym3', 'm1', walterPath)
    ).toEqual({ workId: 'brahms-sym3', movementId: 'm1', fileName: 'walter.wav' })
    const externalCopy = path.join(tmpRoot, 'walter.wav')
    fs.writeFileSync(externalCopy, walterBytes)
    expect(
      resolveCanonicalWorkAudioRefFromDiskPath(webRoot, 'brahms-sym3', 'm1', externalCopy)
    ).toBeNull()

    // Bundled public/works is never writable even if FERMATA_WORKS_DIR is misconfigured to point at it
    const bundledRoot = path.join(webRoot, 'public', 'works')
    writeMinimalWork(bundledRoot, 'bundled-sym', 'm1')
    process.env.FERMATA_WORKS_DIR = bundledRoot
    expect(resolveWritableExternalWorkDir(webRoot, 'bundled-sym')).toBeNull()
  })

  it('flags stale base conflicts as replaceable and atomically replaces base + clears stale override when replaceExisting=true', async () => {
    const { mvtDir, studyScoreSha256 } = writeMinimalWork(externalWorksDir, 'brahms-sym3', 'm1')
    const oldAudio = Buffer.from('OLD-AUDIO-V1')
    const newAudio = Buffer.from('NEW-LOSSLESS-AUDIO-V2')
    const newAudioSha = sha256Buf(newAudio)
    const audioPath = path.join(mvtDir, 'audio', 'abbado.flac')
    fs.writeFileSync(audioPath, newAudio)

    const ref = { workId: 'brahms-sym3', movementId: 'm1', fileName: 'abbado.flac' }
    const staleBase = makeValidAlignment({
      recordingId: 'abbado',
      label: 'Old Abbado',
      audioSha256: sha256Buf(oldAudio),
      scoreSha256: studyScoreSha256,
    })
    fs.writeFileSync(path.join(mvtDir, 'alignments', 'abbado.json'), JSON.stringify(staleBase), 'utf-8')
    fs.writeFileSync(
      path.join(mvtDir, 'alignments', 'abbado.override.json'),
      JSON.stringify({
        schemaVersion: 2,
        updatedAt: new Date().toISOString(),
        baseSha256: sha256Buf(JSON.stringify(staleBase)),
        globalDelayMs: 60,
        points: staleBase.points,
      }),
      'utf-8'
    )

    // Discovery reports conflict with canRealign=true for writable external work
    const discBefore = await discoverMovementRecordings(webRoot, 'brahms-sym3', 'm1')
    expect(discBefore.recordings).toHaveLength(1)
    expect(discBefore.recordings[0].alignment).toBeUndefined()
    expect(discBefore.recordings[0].warning).toMatch(/audioSha256/i)
    expect(discBefore.recordings[0].canRealign).toBe(true)

    const freshBase = makeValidAlignment({
      recordingId: 'abbado',
      label: 'New Abbado',
      audioSha256: newAudioSha,
      scoreSha256: studyScoreSha256,
      durationSec: 15,
    })

    // Default createWorkAlignmentBase (replaceExisting=false) refuses to overwrite stale base
    const noReplace = await createWorkAlignmentBase(webRoot, ref, freshBase)
    expect(noReplace.state).toBe('conflict')

    // Explicit replaceExisting=true atomically replaces base and removes stale override
    const replaced = await createWorkAlignmentBase(webRoot, ref, freshBase, { replaceExisting: true })
    expect(replaced.state).toBe('ready')
    if (replaced.state !== 'ready') return
    expect(replaced.alignment.label).toBe('New Abbado')
    expect(replaced.alignment.durationSec).toBe(15)
    expect(replaced.hasOverride).toBe(false)
    expect(fs.existsSync(path.join(mvtDir, 'alignments', 'abbado.override.json'))).toBe(false)
  })

  it('resolves CLI --recording <stem|auto> deterministically and fails fast on ambiguity or unaligned audio', async () => {
    const { mvtDir, studyScoreSha256 } = writeMinimalWork(externalWorksDir, 'brahms-sym3', 'm1')
    const abbadoBytes = Buffer.from('ABBADO-CLI-BYTES')
    const karajanBytes = Buffer.from('KARAJAN-CLI-BYTES')
    const unalignedBytes = Buffer.from('WALTER-UNALIGNED-BYTES')

    const abbadoPath = path.join(mvtDir, 'audio', 'abbado-bpo.m4a')
    const karajanPath = path.join(mvtDir, 'audio', 'karajan-1964.flac')
    const walterPath = path.join(mvtDir, 'audio', 'walter-1960.wav')
    fs.writeFileSync(abbadoPath, abbadoBytes)
    fs.writeFileSync(walterPath, unalignedBytes)

    // With 0 aligned recordings, --recording auto and unaligned stem both fail loudly
    await expect(
      resolveWorkRecordingAudioPath({
        webRoot,
        workId: 'brahms-sym3',
        movementId: 'm1',
        recording: 'auto',
      })
    ).rejects.toThrow(/No ready aligned recording/i)
    await expect(
      resolveWorkRecordingAudioPath({
        webRoot,
        workId: 'brahms-sym3',
        movementId: 'm1',
        recording: 'walter-1960',
      })
    ).rejects.toThrow(/no alignment base/i)

    // Create 1 aligned recording -> both --recording auto and --recording abbado-bpo succeed
    await createWorkAlignmentBase(
      webRoot,
      { workId: 'brahms-sym3', movementId: 'm1', fileName: 'abbado-bpo.m4a' },
      makeValidAlignment({
        recordingId: 'abbado-bpo',
        label: 'Abbado / BPO',
        audioSha256: sha256Buf(abbadoBytes),
        scoreSha256: studyScoreSha256,
      })
    )
    const autoOne = await resolveWorkRecordingAudioPath({
      webRoot,
      workId: 'brahms-sym3',
      movementId: 'm1',
      recording: 'auto',
    })
    expect(autoOne.audioPath).toBe(fs.realpathSync(abbadoPath))
    expect(autoOne.stem).toBe('abbado-bpo')

    // Add a 2nd aligned recording -> --recording auto fails fast with ambiguity listing stems; explicit stem succeeds
    fs.writeFileSync(karajanPath, karajanBytes)
    await createWorkAlignmentBase(
      webRoot,
      { workId: 'brahms-sym3', movementId: 'm1', fileName: 'karajan-1964.flac' },
      makeValidAlignment({
        recordingId: 'karajan-1964',
        label: 'Karajan / BPO',
        audioSha256: sha256Buf(karajanBytes),
        scoreSha256: studyScoreSha256,
      })
    )
    await expect(
      resolveWorkRecordingAudioPath({
        webRoot,
        workId: 'brahms-sym3',
        movementId: 'm1',
        recording: 'auto',
      })
    ).rejects.toThrow(/Ambiguous --recording auto.*abbado-bpo.*karajan-1964/i)

    const explicit = await resolveWorkRecordingAudioPath({
      webRoot,
      workId: 'brahms-sym3',
      movementId: 'm1',
      recording: 'karajan-1964',
    })
    expect(explicit.audioPath).toBe(fs.realpathSync(karajanPath))

    // Unknown stem lists available stems
    await expect(
      resolveWorkRecordingAudioPath({
        webRoot,
        workId: 'brahms-sym3',
        movementId: 'm1',
        recording: 'bernstein',
      })
    ).rejects.toThrow(/not found.*abbado-bpo.*karajan-1964/i)

    // CLI rejects combining --silent with --recording/--audio/--audio-dir, and manifest inherits silent/recording cleanly
    await expect(
      runCliMain(['render', '--work', 'brahms-sym3', '--movement', 'm1', '--silent', '--recording', 'abbado-bpo'])
    ).rejects.toThrow(/cannot combine --silent/i)
    await expect(
      runCliMain(['batch', '--work', 'brahms-sym3', '--movements', 'all', '--silent', '--audio-dir', tmpRoot])
    ).rejects.toThrow(/cannot combine --silent/i)

    const manifestPath = path.join(tmpRoot, 'batch.json')
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        silent: true,
        items: [
          { workId: 'brahms-sym3', movementId: 'm1' },
          { workId: 'brahms-sym3', movementId: 'm2', recording: 'abbado-bpo' },
        ],
      }),
      'utf-8'
    )
    const mf = loadBatchManifest(manifestPath)
    expect(mf.items[0].silent).toBe(true)
    expect(mf.items[0].recording).toBeUndefined()
    expect(mf.items[1].silent).toBeUndefined()
    expect(mf.items[1].recording).toBe('abbado-bpo')
  })

  it('serves audio files with HTTP 200, 206 Range slices, HEAD, and 416 out-of-range', async () => {
    const filePath = path.join(tmpRoot, 'sample.m4a')
    const payload = Buffer.from('0123456789ABCDEF')
    fs.writeFileSync(filePath, payload)

    const server = http.createServer((req, res) => {
      serveWorkFileWithRange(req, res, filePath, (req.method ?? 'GET').toUpperCase())
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const fullRes = await fetch(`${baseUrl}/sample.m4a`)
      expect(fullRes.status).toBe(200)
      expect(fullRes.headers.get('content-type')).toBe('audio/mp4')
      expect(fullRes.headers.get('accept-ranges')).toBe('bytes')
      expect(await fullRes.text()).toBe('0123456789ABCDEF')

      const headRes = await fetch(`${baseUrl}/sample.m4a`, { method: 'HEAD' })
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('content-length')).toBe(String(payload.length))
      expect(await headRes.text()).toBe('')

      const sliceRes = await fetch(`${baseUrl}/sample.m4a`, {
        headers: { Range: 'bytes=4-9' },
      })
      expect(sliceRes.status).toBe(206)
      expect(sliceRes.headers.get('content-range')).toBe('bytes 4-9/16')
      expect(await sliceRes.text()).toBe('456789')

      const suffixRes = await fetch(`${baseUrl}/sample.m4a`, {
        headers: { Range: 'bytes=-4' },
      })
      expect(suffixRes.status).toBe(206)
      expect(await suffixRes.text()).toBe('CDEF')

      const invalidRes = await fetch(`${baseUrl}/sample.m4a`, {
        headers: { Range: 'bytes=99-120' },
      })
      expect(invalidRes.status).toBe(416)
      expect(invalidRes.headers.get('content-range')).toBe('bytes */16')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('prepares workAudioRef slots without File handles and attaches local audio into SessionStore via CoW', async () => {
    const { mvtDir } = writeMinimalWork(externalWorksDir, 'brahms-sym3', 'm1')
    const audioBytes = Buffer.from('WORK-BUNDLED-LOCAL-AUDIO-BYTES')
    const audioSha = sha256Buf(audioBytes)
    const audioPath = path.join(mvtDir, 'audio', 'abbado-1989.m4a')
    fs.writeFileSync(audioPath, audioBytes)

    // Symlinked audio file is rejected
    const outsideFile = path.join(tmpRoot, 'outside.m4a')
    fs.writeFileSync(outsideFile, 'outside')
    fs.symlinkSync(outsideFile, path.join(mvtDir, 'audio', 'linked.m4a'))
    expect(resolveSafeWorkAudioFile(webRoot, 'brahms-sym3', 'm1', 'linked.m4a')).toBeNull()

    const slot: RecordingSlot = {
      id: 'work:brahms-sym3:m1:abbado-1989.m4a',
      label: 'Abbado / BPO (1989)',
      fileName: 'abbado-1989.m4a',
      objectUrl: '/works/brahms-sym3/movements/m1/audio/abbado-1989.m4a',
      workAudioRef: { workId: 'brahms-sym3', movementId: 'm1', fileName: 'abbado-1989.m4a' },
      audioSha256: audioSha,
      durationSec: 12,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 7680, m: 5, beat: 1, timeSec: 12 },
      ],
      globalDelayMs: 0,
      isDemoClock: false,
      syncState: 'bundled',
    }

    const prepared = await prepareRecordingFromSlot(slot)
    expect(prepared.audioFile).toBeUndefined()
    expect(prepared.workAudioRef).toEqual(slot.workAudioRef)
    expect(prepared.recording.audio).toEqual({ kind: 'uploaded', sha256: audioSha })

    const sessions = new SessionStore(path.join(tmpRoot, 'sessions'))
    const xmlBuf = Buffer.from('<score-partwise/>', 'utf-8')
    const rec = sessions.create(makeSnapshot(audioSha, xmlBuf))
    fs.writeFileSync(rec.scorePath, xmlBuf)
    rec.hasScore = true

    const attached = sessions.attachLocalAudio(rec.sessionId, audioPath)
    expect(attached).toEqual({ ok: true, bytes: audioBytes.length, sha256: audioSha })
    expect(sessions.seal(rec.sessionId).ok).toBe(true)
    expect(fs.readFileSync(rec.audioPath)).toEqual(audioBytes)

    // Mismatch SHA is rejected
    const badRec = sessions.create(makeSnapshot('0'.repeat(64), xmlBuf))
    expect(sessions.attachLocalAudio(badRec.sessionId, audioPath)).toMatchObject({
      ok: false,
      status: 422,
    })

    // Silence session rejects attachment
    const silentRec = sessions.create(makeSnapshot(null, xmlBuf))
    expect(sessions.attachLocalAudio(silentRec.sessionId, audioPath)).toMatchObject({
      ok: false,
      status: 409,
    })
  })
})
