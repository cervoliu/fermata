// @vitest-environment node
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import type { IncomingMessage } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { validateHeaderValue } from 'node:http'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { probeExportHealth } from '../../server/export/capabilities'
import { buildFfmpegArgs } from '../../server/export/ffmpeg'
import { acquireExportStoreLock, JobStore } from '../../server/export/jobStore'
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
import { validateExportRequest, validateRenderSessionSnapshot } from '../../server/export/validation'
import {
  isExportApiUrl,
  isRequestTargetingProtectedExportDir,
  resolveLoopbackOriginFromAddress,
} from '../../server/exportPlugin'
import {
  createLocalSecurityContext,
  isAuthorizedLocalRequest,
  mintWorkerCapability,
  revokeWorkerCapability,
  verifyCsrfRequest,
  verifyWorkerCapability,
} from '../../server/localRequest'
import type { ExportJob, FramePlan } from '../export/contracts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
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

describe('server/localRequest security boundary', () => {
  it('enforces loopback, exact host port, same-origin, CSRF, and worker capability tokens', () => {
    const ctx = createLocalSecurityContext(() => 5173)

    expect(isAuthorizedLocalRequest(mockReq({}), ctx).ok).toBe(true)
    expect(isAuthorizedLocalRequest(mockReq({ remoteAddress: '10.0.0.5' }), ctx).ok).toBe(false)
    expect(isAuthorizedLocalRequest(mockReq({ host: 'evil.local:5173' }), ctx).ok).toBe(false)
    expect(isAuthorizedLocalRequest(mockReq({ host: 'localhost:9999' }), ctx).ok).toBe(false)
    expect(
      isAuthorizedLocalRequest(
        mockReq({ host: 'localhost:5173', origin: 'http://evil.com' }),
        ctx
      ).ok
    ).toBe(false)
    expect(
      isAuthorizedLocalRequest(
        mockReq({ host: 'localhost:5173', origin: 'http://localhost:5173' }),
        ctx
      ).ok
    ).toBe(true)

    // CSRF requires both matching cookie and header
    expect(verifyCsrfRequest(mockReq({}), ctx).ok).toBe(false)
    expect(
      verifyCsrfRequest(
        mockReq({
          headers: {
            'x-fermata-csrf': ctx.csrfSecret,
            cookie: `fermata_export_csrf=${ctx.csrfSecret}`,
          },
        }),
        ctx
      ).ok
    ).toBe(true)

    // Worker capability token is session-bound and revocable
    const tok = mintWorkerCapability(ctx, 'ses_abc123456789')
    expect(
      verifyWorkerCapability(
        mockReq({ headers: { 'x-fermata-worker-token': tok } }),
        ctx,
        'ses_abc123456789'
      ).ok
    ).toBe(true)
    expect(
      verifyWorkerCapability(
        mockReq({ headers: { 'x-fermata-worker-token': tok } }),
        ctx,
        'ses_other_session'
      ).ok
    ).toBe(false)
    revokeWorkerCapability(ctx, tok)
    expect(
      verifyWorkerCapability(
        mockReq({ headers: { 'x-fermata-worker-token': tok } }),
        ctx,
        'ses_abc123456789'
      ).ok
    ).toBe(false)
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
    expect(fn).not.toContain('/')
    expect(fn).not.toContain('\\')
    expect(fn).not.toContain(':')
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

    // Refuses overwrite
    const part2 = path.join(dir, '.job2.mp4.part')
    fs.writeFileSync(part2, 'new-mp4')
    expect(() => publishMp4Atomically(part2, final)).toThrow()

    // Resolves valid artifact, rejects traversal & symlink escape
    expect(resolveSafeArtifactPath(dir, 'render.mp4')).toBe(fs.realpathSync(final))
    expect(resolveSafeArtifactPath(dir, '../escape.mp4')).toBeNull()

    const secret = path.join(outside, 'secret.mp4')
    fs.writeFileSync(secret, 'secret')
    const link = path.join(dir, 'link.mp4')
    fs.symlinkSync(secret, link)
    expect(resolveSafeArtifactPath(dir, 'link.mp4')).toBeNull()
  })

  it('rejects FERMATA_EXPORTS_DIR overlapping web/public', () => {
    const repo = makeTempDir('fermata-repo-')
    const webRoot = path.join(repo, 'web')
    fs.mkdirSync(path.join(webRoot, 'public'), { recursive: true })
    const prev = process.env.FERMATA_EXPORTS_DIR
    try {
      process.env.FERMATA_EXPORTS_DIR = path.join(webRoot, 'public', 'exports')
      expect(() => resolveExportPaths(webRoot)).toThrow(/web\/public/)
    } finally {
      if (prev === undefined) delete process.env.FERMATA_EXPORTS_DIR
      else process.env.FERMATA_EXPORTS_DIR = prev
    }
  })
})

describe('server/export/jobStore recovery & validation & ffmpeg args', () => {
  it('marks in-flight jobs interrupted on restart and keeps valid completed artifacts', () => {
    const root = makeTempDir('fermata-jobs-')
    const jobsDir = path.join(root, 'jobs')
    const exportsDir = path.join(root, 'exports')
    fs.mkdirSync(exportsDir, { recursive: true })
    const mp4 = path.join(exportsDir, 'done.mp4')
    fs.writeFileSync(mp4, 'mp4-bytes')

    const store = new JobStore(jobsDir, exportsDir)
    const baseProgress = { totalFrames: 300, capturedFrames: 100, submittedFrames: 100, percentage: 33 }
    const runningJob: ExportJob = {
      id: 'exp_running_1',
      status: 'rendering',
      resolution: '1080p',
      fps: 30,
      encoder: 'libx264',
      scope: { kind: 'full' },
      workTitle: 'Test Work',
      recordingLabel: 'Test Audio',
      createdAt: '2026-12-16T00:00:00.000Z',
      progress: baseProgress,
    }
    const doneJob: ExportJob = {
      ...runningJob,
      id: 'exp_done_1',
      status: 'completed',
      createdAt: '2026-12-16T00:01:00.000Z',
      artifact: {
        filename: 'done.mp4',
        bytes: 9,
        durationSec: 10,
        downloadUrl: '/api/export/jobs/exp_done_1/download',
      },
    }
    store.saveAtomic(runningJob)
    store.saveAtomic(doneJob)

    const recovered = store.loadAndRecover()
    const rRun = recovered.find((j) => j.id === 'exp_running_1')
    const rDone = recovered.find((j) => j.id === 'exp_done_1')
    expect(rRun?.status).toBe('interrupted')
    expect(rRun?.error?.code).toBe('SERVER_INTERRUPTED')
    expect(rDone?.status).toBe('completed')
    expect(rDone?.artifact?.filename).toBe('done.mp4')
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

    // Malicious embedded ID inside a valid-named JSON file
    fs.writeFileSync(
      path.join(jobsDir, 'exp_malicious_1.json'),
      JSON.stringify({ id: '../../escape', status: 'rendering', createdAt: '2026-12-16T00:00:00.000Z' })
    )
    // Legitimate interrupted job
    fs.writeFileSync(
      path.join(jobsDir, 'exp_interrupted_1.json'),
      JSON.stringify({
        id: 'exp_interrupted_1',
        status: 'rendering',
        resolution: '1080p',
        fps: 30,
        encoder: 'libx264',
        scope: { kind: 'full' },
        workTitle: 'T',
        recordingLabel: 'R',
        createdAt: '2026-12-16T00:00:00.000Z',
        progress: { totalFrames: 10, capturedFrames: 1, submittedFrames: 1, percentage: 10 },
      })
    )

    const store = new JobStore(jobsDir, exportsDir)
    const recovered = store.loadAndRecover()
    expect(recovered.map((j) => j.id)).toEqual(['exp_interrupted_1'])
    expect(fs.existsSync(userPart)).toBe(true)
    expect(fs.existsSync(fermataPart)).toBe(false)
    expect(fs.existsSync(path.join(root, 'escape.json'))).toBe(false)
  })

  it('produces valid RFC 5987 Content-Disposition headers for Chinese filenames and resolves IPv6/IPv4 loopback origins', () => {
    const header = buildContentDisposition('马勒第二交响曲_full_1080p60_abc123.mp4')
    expect(() => validateHeaderValue('Content-Disposition', header)).not.toThrow()
    expect(header).toContain("filename*=UTF-8''")

    expect(
      resolveLoopbackOriginFromAddress({ address: '::1', family: 'IPv6', port: 5173 }, 5173)
    ).toBe('http://[::1]:5173')
    expect(
      resolveLoopbackOriginFromAddress({ address: '127.0.0.1', family: 'IPv4', port: 5199 }, 5173)
    ).toBe('http://127.0.0.1:5199')
    expect(
      resolveLoopbackOriginFromAddress({ address: '::', family: 'IPv6', port: 5173 }, 5173)
    ).toBe('http://localhost:5173')
  })

  it('refuses public DELETE on sealed sessions while allowing internal cleanup', () => {
    const root = makeTempDir('fermata-ses-')
    const store = new SessionStore(root)
    const rec = store.create({
      schemaVersion: 1,
      locale: 'en',
      movement: {
        work: { workId: 'w', title: 'W', composer: 'C' },
        movementId: 'm1',
        title: 'M1',
        tempoMarking: '',
        keySignature: 'C',
        timeSignature: '4/4',
        meter: { numerator: 4, denominator: 4, pickupBeats: 0, totalMeasures: 1 },
        enabledPlugins: [],
        scoreMeasureOffset: 0,
        partLabels: {},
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
        xmlSha256: 'a'.repeat(64),
        xmlBytes: 10,
        normalizedForDisplay: true,
      },
      recording: {
        id: 'r',
        label: 'R',
        durationSec: 10,
        alignment: [
          { tick: 0, m: 1, beat: 1, timeSec: 0 },
          { tick: 1920, m: 1, beat: 4, timeSec: 10 },
        ],
        globalDelayMs: 0,
        audioKind: 'silence',
      },
      settings: {
        scrollMode: 'scroll',
        scoreEditionByMode: { scroll: 'study', paged: 'study' },
        adaptiveCondense: true,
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
      },
      createdAt: new Date().toISOString(),
    })
    fs.writeFileSync(rec.scorePath, '<score-partwise/>')
    rec.hasScore = true
    expect(store.seal(rec.sessionId).ok).toBe(true)
    const delRes = store.deleteUnsealed(rec.sessionId)
    expect(delRes.ok).toBe(false)
    if (!delRes.ok) expect(delRes.status).toBe(409)
    expect(store.deleteInternal(rec.sessionId)).toBe(true)
  })

  it('builds authoritative ffmpeg argv for real audio and silence fallback without -shortest', () => {
    const plan: FramePlan = {
      startSec: 5,
      endSec: 15,
      fps: 60,
      frameCount: 600,
      viewportWidth: 1920,
      viewportHeight: 1080,
      deviceScaleFactor: 1,
      outputWidth: 1920,
      outputHeight: 1080,
      sourceAudioSamples: 480_000,
      outputAudioSamples: 480_000,
      outputDurationSec: 10,
    }
    const realArgs = buildFfmpegArgs({
      plan,
      encoder: 'libx264',
      audioPath: '/tmp/audio.flac',
      outputPartPath: '/tmp/out.mp4.part',
    })
    expect(realArgs).toContain('image2pipe')
    expect(realArgs).toContain('-protocol_whitelist')
    expect(realArgs).toContain('libx264')
    expect(realArgs).toContain('+faststart')
    expect(realArgs).not.toContain('-shortest')

    const silentArgs = buildFfmpegArgs({
      plan,
      encoder: 'h264_videotoolbox',
      audioPath: null,
      outputPartPath: '/tmp/out.mp4.part',
    })
    expect(silentArgs).toContain('anullsrc=r=48000:cl=stereo')
    expect(silentArgs).toContain('h264_videotoolbox')
    expect(silentArgs).not.toContain('-shortest')
  })

  it('rejects malformed snapshot and export requests', () => {
    expect(validateRenderSessionSnapshot({ schemaVersion: 2 }).ok).toBe(false)
    expect(
      validateExportRequest({
        schemaVersion: 1,
        sessionId: '../bad',
        resolution: '1080p',
        fps: 60,
        encoder: 'libx264',
        scope: { kind: 'full' },
        idempotencyKey: 'key-1234',
      }).ok
    ).toBe(false)
  })

  it('reports unavailable with load diagnostic when optional playwright-core fails to import', async () => {
    const tmp = makeTempDir('fermata-exp-test-')
    const webRoot = path.join(tmp, 'web')
    fs.mkdirSync(webRoot, { recursive: true })
    const { health } = await probeExportHealth(webRoot, {
      checkPlaywright: async () => ({ ok: false, reason: 'Cannot find package playwright-core' }),
    })
    expect(health.available).toBe(false)
    expect(health.browser.available).toBe(false)
    expect(
      health.problems.some(
        (p) => p.message.includes('playwright-core') && p.message.includes('Cannot find package')
      )
    ).toBe(true)
  })

  it('resolveExportPathsAsync rejects symlink overlaps asynchronously', async () => {
    const tmp = makeTempDir('fermata-exp-test-')
    const webRoot = path.join(tmp, 'web')
    const srcDir = path.join(webRoot, 'src')
    const symDir = path.join(tmp, 'sym-to-src')
    fs.mkdirSync(srcDir, { recursive: true })
    fs.symlinkSync(srcDir, symDir)
    const prev = process.env.FERMATA_EXPORTS_DIR
    process.env.FERMATA_EXPORTS_DIR = symDir
    try {
      await expect(resolveExportPathsAsync(webRoot)).rejects.toThrow(/must not overlap web\/src/i)
    } finally {
      if (prev === undefined) delete process.env.FERMATA_EXPORTS_DIR
      else process.env.FERMATA_EXPORTS_DIR = prev
    }
  })

  it('enforces exclusive export store ownership under multi-process fresh and stale-lock contention', async () => {
    const execFileAsync = promisify(execFile)
    const esbuild = await import('esbuild')
    const tmp = makeTempDir('fermata-exp-test-')
    const jobStoreEntry = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../server/export/jobStore.ts')
    const bundledJobStore = path.join(tmp, 'jobStore.bundle.mjs')
    await esbuild.build({
      entryPoints: [jobStoreEntry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: bundledJobStore,
    })

    const runContentionWave = async (stateDir: string, workers: number) => {
      // Each OS process races to acquire the lock, holds it briefly while alive so losers see a live PID, then exits
      const script = `
        import { acquireExportStoreLock } from ${JSON.stringify(`file://${bundledJobStore}`)};
        const res = acquireExportStoreLock(${JSON.stringify(stateDir)});
        if (res.ok) {
          process.stdout.write('WON\\n');
          setTimeout(() => { res.lock.release(); process.exit(0); }, 250);
        } else {
          process.stdout.write('LOST\\n');
          process.exit(0);
        }
      `
      const runs = Array.from({ length: workers }, () =>
        execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
          timeout: 10_000,
        })
      )
      const results = await Promise.all(runs)
      const wins = results.filter((r) => r.stdout.trim() === 'WON').length
      const losses = results.filter((r) => r.stdout.trim() === 'LOST').length
      return { wins, losses }
    }

    // 1. Fresh-directory concurrent contention: strictly 1 winner
    const freshDir = path.join(tmp, 'fresh')
    const freshRes = await runContentionWave(freshDir, 6)
    expect(freshRes.wins).toBe(1)
    expect(freshRes.losses).toBe(5)

    // 2. Stale-lock concurrent reclamation: strictly 1 winner, no double-unlink of new winner
    const staleDir = path.join(tmp, 'stale')
    fs.mkdirSync(staleDir, { recursive: true })
    fs.writeFileSync(
      path.join(staleDir, 'export.lock'),
      JSON.stringify({ pid: 999_999_999, token: 'dead_owner', startedAt: new Date().toISOString() })
    )
    const staleRes = await runContentionWave(staleDir, 6)
    expect(staleRes.wins).toBe(1)
    expect(staleRes.losses).toBe(5)

    // 3. Paused live reclaimer: Process A pauses inside onReclaimChecked with an aged reclaim lock
    //    (backdated 60s), while Process B contends concurrently -> B must NOT evict A's live lock
    const pausedDir = path.join(tmp, 'paused')
    fs.mkdirSync(pausedDir, { recursive: true })
    fs.writeFileSync(
      path.join(pausedDir, 'export.lock'),
      JSON.stringify({ pid: 999_999_999, token: 'dead_owner', startedAt: new Date().toISOString() })
    )
    const readyFlag = path.join(pausedDir, 'reclaimer-paused.flag')
    const scriptA = `
      import fs from 'node:fs';
      import path from 'node:path';
      import { acquireExportStoreLock } from ${JSON.stringify(`file://${bundledJobStore}`)};
      const res = acquireExportStoreLock(${JSON.stringify(pausedDir)}, {
        onReclaimChecked: () => {
          const reclaimPath = path.join(${JSON.stringify(pausedDir)}, 'export.lock.reclaim');
          const past = new Date(Date.now() - 60_000);
          fs.utimesSync(reclaimPath, past, past);
          fs.writeFileSync(${JSON.stringify(readyFlag)}, '1');
          const until = Date.now() + 300;
          while (Date.now() < until) { /* synchronous pause while holding reclaim lock */ }
        },
      });
      process.stdout.write(res.ok ? 'WON\\n' : 'LOST\\n');
      if (res.ok) setTimeout(() => { res.lock.release(); process.exit(0); }, 150);
    `
    const procA = execFileAsync(process.execPath, ['--input-type=module', '-e', scriptA], {
      timeout: 10_000,
    })
    // Wait until Process A is paused inside onReclaimChecked with backdated reclaim lock
    const waitStart = Date.now()
    while (!fs.existsSync(readyFlag) && Date.now() - waitStart < 5000) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(fs.existsSync(readyFlag)).toBe(true)

    const scriptB = `
      import { acquireExportStoreLock } from ${JSON.stringify(`file://${bundledJobStore}`)};
      const res = acquireExportStoreLock(${JSON.stringify(pausedDir)});
      process.stdout.write(res.ok ? 'WON\\n' : 'LOST\\n');
      if (res.ok) res.lock.release();
    `
    const [resA, resB] = await Promise.all([
      procA,
      execFileAsync(process.execPath, ['--input-type=module', '-e', scriptB], { timeout: 10_000 }),
    ])
    expect(resA.stdout.trim()).toBe('WON')
    expect(resB.stdout.trim()).toBe('LOST')

    // 4. Stale reclaim lock present: all concurrent challengers fail closed without unlinking either lock
    const staleReclaimDir = path.join(tmp, 'stale-reclaim')
    fs.mkdirSync(staleReclaimDir, { recursive: true })
    const deadLockJson = JSON.stringify({
      pid: 999_999_999,
      token: 'dead_owner',
      startedAt: new Date().toISOString(),
    })
    const deadReclaimJson = JSON.stringify({
      pid: 999_999_998,
      token: 'dead_reclaimer',
      startedAt: new Date().toISOString(),
    })
    fs.writeFileSync(path.join(staleReclaimDir, 'export.lock'), deadLockJson)
    fs.writeFileSync(path.join(staleReclaimDir, 'export.lock.reclaim'), deadReclaimJson)
    const failClosedRes = await runContentionWave(staleReclaimDir, 6)
    expect(failClosedRes.wins).toBe(0)
    expect(failClosedRes.losses).toBe(6)
    expect(fs.readFileSync(path.join(staleReclaimDir, 'export.lock'), 'utf-8')).toBe(deadLockJson)
    expect(fs.readFileSync(path.join(staleReclaimDir, 'export.lock.reclaim'), 'utf-8')).toBe(
      deadReclaimJson
    )

    // 5. Missing-lock window: previous owner releases export.lock before reclaimer A rechecks;
    //    A pauses before publish while B wins fast-path export.lock -> A must NOT unlink B's lock
    const missingWinDir = path.join(tmp, 'missing-window')
    fs.mkdirSync(missingWinDir, { recursive: true })
    fs.writeFileSync(path.join(missingWinDir, 'export.lock'), deadLockJson)
    const missingReadyFlag = path.join(missingWinDir, 'missing-paused.flag')
    const bWonFlag = path.join(missingWinDir, 'b-won.flag')
    const missingScriptA = `
      import fs from 'node:fs';
      import path from 'node:path';
      import { acquireExportStoreLock } from ${JSON.stringify(`file://${bundledJobStore}`)};
      const res = acquireExportStoreLock(${JSON.stringify(missingWinDir)}, {
        onReclaimAcquired: () => {
          // Simulate prior live owner releasing export.lock right before A rechecks
          try { fs.unlinkSync(path.join(${JSON.stringify(missingWinDir)}, 'export.lock')); } catch {}
        },
        onReclaimChecked: () => {
          fs.writeFileSync(${JSON.stringify(missingReadyFlag)}, '1');
          const deadline = Date.now() + 2000;
          while (!fs.existsSync(${JSON.stringify(bWonFlag)}) && Date.now() < deadline) {
            // Wait until Process B has acquired export.lock via fast path
          }
        },
      });
      process.stdout.write(res.ok ? 'WON\\n' : 'LOST\\n');
      if (res.ok) res.lock.release();
    `
    const missingProcA = execFileAsync(process.execPath, ['--input-type=module', '-e', missingScriptA], {
      timeout: 10_000,
    })
    const waitMissStart = Date.now()
    while (!fs.existsSync(missingReadyFlag) && Date.now() - waitMissStart < 5000) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(fs.existsSync(missingReadyFlag)).toBe(true)

    const missingScriptB = `
      import fs from 'node:fs';
      import path from 'node:path';
      import { acquireExportStoreLock } from ${JSON.stringify(`file://${bundledJobStore}`)};
      const res = acquireExportStoreLock(${JSON.stringify(missingWinDir)});
      if (res.ok) {
        fs.writeFileSync(${JSON.stringify(bWonFlag)}, '1');
        // Stay alive until after A resumes and finishes, then verify our lock is still intact
        setTimeout(() => {
          const lockRaw = fs.readFileSync(path.join(${JSON.stringify(missingWinDir)}, 'export.lock'), 'utf-8');
          const lockObj = JSON.parse(lockRaw);
          process.stdout.write(lockObj.token === res.lock.token ? 'WON_INTACT\\n' : 'CORRUPTED\\n');
          res.lock.release();
          process.exit(0);
        }, 250);
      } else {
        process.stdout.write('LOST\\n');
        process.exit(0);
      }
    `
    const [missA, missB] = await Promise.all([
      missingProcA,
      execFileAsync(process.execPath, ['--input-type=module', '-e', missingScriptB], {
        timeout: 10_000,
      }),
    ])
    expect(missA.stdout.trim()).toBe('LOST')
    expect(missB.stdout.trim()).toBe('WON_INTACT')

    // 6. Unreadable export.lock (non-ENOENT read error such as EACCES): must fail closed without unlinking
    const unreadableDir = path.join(tmp, 'unreadable-lock')
    fs.mkdirSync(unreadableDir, { recursive: true })
    const unreadableLockPath = path.join(unreadableDir, 'export.lock')
    const livePayload = JSON.stringify({
      pid: process.pid,
      token: 'other_user_live',
      startedAt: new Date().toISOString(),
    })
    fs.writeFileSync(unreadableLockPath, livePayload)
    const origReadFileSync = fs.readFileSync.bind(fs)
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((
      p: fs.PathOrFileDescriptor,
      opts?: Parameters<typeof fs.readFileSync>[1]
    ) => {
      if (typeof p === 'string' && path.resolve(p) === path.resolve(unreadableLockPath)) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      }
      return origReadFileSync(p, opts as never)
    }) as typeof fs.readFileSync)
    try {
      const res = acquireExportStoreLock(unreadableDir)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.message).toMatch(/Cannot read existing export store lock|EACCES/i)
      }
    } finally {
      readSpy.mockRestore()
    }
    // Original lockfile remains completely intact and was never unlinked
    expect(fs.readFileSync(unreadableLockPath, 'utf-8')).toBe(livePayload)
  })

  it('reconciles a pre-persisted published MP4 into completed even when recovery save fails', () => {
    const tmp = makeTempDir('fermata-exp-test-')
    const jobsDir = path.join(tmp, 'jobs')
    const exportsDir = path.join(tmp, 'exports')
    fs.mkdirSync(exportsDir, { recursive: true })

    const publishedFile = 'symphony_full_1080p30_abc123.mp4'
    fs.writeFileSync(path.join(exportsDir, publishedFile), Buffer.from('mp4-bytes-12345'))

    const store = new JobStore(jobsDir, exportsDir)
    store.saveAtomic({
      id: 'exp_reconcile_1',
      status: 'finalizing',
      createdAt: '2026-12-16T00:00:00.000Z',
      workTitle: 'Symphony',
      movementTitle: 'I',
      resolution: '1080p',
      fps: 30,
      encoder: 'libx264',
      scope: { kind: 'full' },
      progress: { totalFrames: 60, capturedFrames: 60, submittedFrames: 60, percentage: 99 },
      artifact: {
        filename: publishedFile,
        bytes: 15,
        durationSec: 2,
        downloadUrl: '/api/export/jobs/exp_reconcile_1/download',
      },
    })

    // Simulate persistent write failure during restart recovery (e.g. full/read-only jobsDir)
    const saveSpy = vi.spyOn(store, 'saveAtomic').mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device')
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const recovered = store.loadAndRecover()
      expect(recovered).toHaveLength(1)
      expect(recovered[0].status).toBe('completed')
      expect(recovered[0].artifact?.filename).toBe(publishedFile)
      expect(recovered[0].progress.percentage).toBe(100)
    } finally {
      saveSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  it('blocks runtime Vite /@fs/ and relative requests targeting active export directories', () => {
    const tmp = makeTempDir('fermata-exp-test-')
    const webRoot = path.join(tmp, 'web')
    const exportsDir = path.join(tmp, 'custom-exports')
    const stateDir = path.join(tmp, '.fermata-export-state')
    fs.mkdirSync(webRoot, { recursive: true })
    fs.mkdirSync(exportsDir, { recursive: true })
    fs.mkdirSync(stateDir, { recursive: true })
    const roots = [exportsDir, stateDir]

    expect(
      isRequestTargetingProtectedExportDir(`/@fs/${exportsDir}/video.mp4`, webRoot, roots)
    ).toBe(true)
    expect(
      isRequestTargetingProtectedExportDir('/../custom-exports/video.mp4', webRoot, roots)
    ).toBe(true)
    expect(isExportApiUrl('/api/export/jobs/exp_1/download')).toBe(true)
    expect(isExportApiUrl('/api/%65xport-files/video.mp4')).toBe(false)
    expect(
      isRequestTargetingProtectedExportDir('/src/App.tsx', webRoot, roots)
    ).toBe(false)

    // Encoded URL targeting a symlink-recovered directory under web/api/export-files must be blocked
    const apiExportFiles = path.join(webRoot, 'api', 'export-files')
    const symRecovered = path.join(tmp, 'recovered-link')
    fs.mkdirSync(apiExportFiles, { recursive: true })
    fs.symlinkSync(apiExportFiles, symRecovered)
    const recoveredRoots = [symRecovered, fs.realpathSync(symRecovered)]
    expect(isExportApiUrl('/api/%65xport-files/video.mp4')).toBe(false)
    expect(
      isRequestTargetingProtectedExportDir('/api/%65xport-files/video.mp4', webRoot, recoveredRoots)
    ).toBe(true)
    expect(
      isRequestTargetingProtectedExportDir('/api/export-files/video.mp4', webRoot, recoveredRoots)
    ).toBe(true)
  })
})
