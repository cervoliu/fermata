import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { alignmentFilePath, ensureCacheDirs, getCachePaths } from '../../server/alignCache'
import { createAlignJobManager } from '../../server/alignJobManager'
import { fermataAlignPlugin } from '../../server/alignPlugin'

class FakeChildProcess extends EventEmitter {
  pid: number
  stderr = new PassThrough()
  stdout = new PassThrough()
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  killed = false
  directKills: Array<NodeJS.Signals | number | undefined> = []

  constructor(pid: number) {
    super()
    this.pid = pid
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true
    this.directKills.push(signal)
    return true
  }

  finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code
    this.signalCode = signal
    this.emit('exit', code, signal)
    this.emit('close', code, signal)
  }
}

const tempDirs: string[] = []

function makeHarness(opts?: { sigkillGraceMs?: number }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fermata-align-cancel-'))
  tempDirs.push(root)
  const webRoot = path.join(root, 'web')
  const pipelineDir = path.join(root, 'pipeline')
  const cachePaths = getCachePaths(path.join(pipelineDir, 'cache'))
  ensureCacheDirs(cachePaths)
  const instanceTmpDir = path.join(cachePaths.tmpDir, 'run_test')
  fs.mkdirSync(webRoot, { recursive: true })
  fs.mkdirSync(instanceTmpDir, { recursive: true })

  const spawned: Array<{ child: FakeChildProcess; args: readonly string[] }> = []
  const killedSignals: Array<{ pid: number; signal: NodeJS.Signals }> = []
  let nextPid = 41000

  const publishWorkAlignment = vi.fn(async () => ({
    state: 'ready' as const,
    alignment: {
      schemaVersion: 2,
      recordingId: 'rec',
      label: 'Rec',
      durationSec: 100,
      globalDelayMs: 0,
      points: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 1920, m: 2, beat: 1, timeSec: 4 },
      ],
    },
    hasOverride: false,
    baseSha256: 'a'.repeat(64),
  }))

  const manager = createAlignJobManager({
    webRoot,
    pipelineDir,
    cachePaths,
    instanceTmpDir,
    sigkillGraceMs: opts?.sigkillGraceMs ?? 50,
    spawnProcess: (_cmd, args) => {
      const child = new FakeChildProcess(nextPid++)
      spawned.push({ child, args })
      return child as unknown as ChildProcess
    },
    killProcess: (pid, signal) => {
      killedSignals.push({ pid, signal })
    },
    publishWorkAlignment,
  })

  const makeTempFile = (name: string, contents = 'dummy'): string => {
    const filePath = path.join(instanceTmpDir, name)
    fs.writeFileSync(filePath, contents, 'utf-8')
    return filePath
  }

  return {
    root,
    cachePaths,
    instanceTmpDir,
    manager,
    spawned,
    killedSignals,
    publishWorkAlignment,
    makeTempFile,
  }
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('alignJobManager cancellation', () => {
  it('cancels a queued job cleanly, unlinks temp files, clears dedup key, and leaves running job intact', () => {
    const h = makeHarness()

    const audioA = h.makeTempFile('a.flac')
    const scoreA = h.makeTempFile('a.musicxml')
    const audioB = h.makeTempFile('b.flac')
    const scoreB = h.makeTempFile('b.musicxml')

    const jobA = h.manager.enqueue({
      jobId: 'job_a',
      dedupKey: 'cache:aaaaaaaaaaaaaaaaaaaaaaaa',
      destination: { kind: 'cache', cacheKey: 'aaaaaaaaaaaaaaaaaaaaaaaa' },
      recordingIdArg: 'rec-a',
      scorePath: scoreA,
      cleanupScore: true,
      audioPath: audioA,
      cleanupAudio: true,
      label: 'Rec A',
      repeatMode: 'auto',
    })
    const jobB = h.manager.enqueue({
      jobId: 'job_b',
      dedupKey: 'cache:bbbbbbbbbbbbbbbbbbbbbbbb',
      destination: { kind: 'cache', cacheKey: 'bbbbbbbbbbbbbbbbbbbbbbbb' },
      recordingIdArg: 'rec-b',
      scorePath: scoreB,
      cleanupScore: true,
      audioPath: audioB,
      cleanupAudio: true,
      label: 'Rec B',
      repeatMode: 'auto',
    })

    expect(jobA?.status).toBe('running')
    expect(jobB?.status).toBe('queued')
    expect(h.manager.serializeJob(jobB!).queuePosition).toBe(1)

    const cancelled = h.manager.cancelJob('job_b')
    expect(cancelled?.status).toBe('cancelled')
    expect(cancelled?.queuePosition).toBeUndefined()
    expect(h.manager.serializeJob(h.manager.getJob('job_b')!).status).toBe('cancelled')
    expect(h.manager.getActiveJobId('cache:bbbbbbbbbbbbbbbbbbbbbbbb')).toBeUndefined()
    expect(fs.existsSync(audioB)).toBe(false)
    expect(fs.existsSync(scoreB)).toBe(false)

    // Running job A must remain running and untouched
    expect(h.manager.getJob('job_a')?.status).toBe('running')
    expect(fs.existsSync(audioA)).toBe(true)
    expect(h.spawned).toHaveLength(1)

    // Unknown job returns null
    expect(h.manager.cancelJob('job_missing')).toBeNull()
  })

  it('cancels a running job via process group SIGTERM -> SIGKILL fallback, cleans up, never publishes output, and pumps next queued job', async () => {
    vi.useFakeTimers()
    const h = makeHarness({ sigkillGraceMs: 50 })

    const audioA = h.makeTempFile('long_symphony.flac')
    const scoreA = h.makeTempFile('m1.study.musicxml')
    const audioB = h.makeTempFile('short_mvt.flac')
    const scoreB = h.makeTempFile('m1_b.study.musicxml')

    const jobA = h.manager.enqueue({
      jobId: 'job_running_work',
      dedupKey: 'work:mahler9/m1/long_symphony',
      destination: {
        kind: 'work',
        ref: { workId: 'mahler9', movementId: 'm1', fileName: 'long_symphony.flac' },
      },
      recordingIdArg: 'long_symphony',
      scorePath: scoreA,
      cleanupScore: true,
      audioPath: audioA,
      cleanupAudio: true,
      label: 'Full Symphony (Accident)',
      repeatMode: 'auto',
    })
    const jobB = h.manager.enqueue({
      jobId: 'job_next_cache',
      dedupKey: 'cache:cccccccccccccccccccccccc',
      destination: { kind: 'cache', cacheKey: 'cccccccccccccccccccccccc' },
      recordingIdArg: 'rec-c',
      scorePath: scoreB,
      cleanupScore: true,
      audioPath: audioB,
      cleanupAudio: true,
      label: 'Movement 1',
      repeatMode: 'auto',
    })

    expect(jobA?.status).toBe('running')
    expect(jobB?.status).toBe('queued')
    expect(h.spawned).toHaveLength(1)
    const childA = h.spawned[0].child
    const tmpOutA = path.join(h.instanceTmpDir, 'job_running_work.alignment.json')

    // Cancel running job A
    const cancelled = h.manager.cancelJob('job_running_work')
    expect(cancelled?.status).toBe('cancelled')
    expect(h.manager.serializeJob(h.manager.getJob('job_running_work')!).status).toBe('cancelled')
    expect(h.manager.getActiveJobId('work:mahler9/m1/long_symphony')).toBeUndefined()
    expect(fs.existsSync(audioA)).toBe(false)
    expect(fs.existsSync(scoreA)).toBe(false)

    // Process group SIGTERM sent on POSIX (-pid)
    if (process.platform !== 'win32') {
      expect(h.killedSignals).toEqual([{ pid: -childA.pid, signal: 'SIGTERM' }])
    }

    // Next job waits until dying child exits so two Python processes never overlap
    expect(h.spawned).toHaveLength(1)

    // Simulate child ignoring SIGTERM -> SIGKILL fires after grace period
    await vi.advanceTimersByTimeAsync(60)
    if (process.platform !== 'win32') {
      expect(h.killedSignals).toEqual([
        { pid: -childA.pid, signal: 'SIGTERM' },
        { pid: -childA.pid, signal: 'SIGKILL' },
      ])
    }

    // Even if the process managed to flush an output file right before exiting with code 0,
    // cancelled job must NEVER publish a work alignment or revert to done
    fs.writeFileSync(tmpOutA, JSON.stringify({ schemaVersion: 2, points: [] }), 'utf-8')
    childA.finish(0)

    expect(h.publishWorkAlignment).not.toHaveBeenCalled()
    expect(fs.existsSync(tmpOutA)).toBe(false)
    expect(h.manager.getJob('job_running_work')?.status).toBe('cancelled')

    // Queue automatically pumps to job B once child A closes
    expect(h.spawned).toHaveLength(2)
    expect(h.manager.getJob('job_next_cache')?.status).toBe('running')

    // Idempotent second cancel on already-cancelled job returns cancelled cleanly
    expect(h.manager.cancelJob('job_running_work')?.status).toBe('cancelled')
  })

  it('never writes cache alignment file if a cache-owned running job is cancelled right before close', () => {
    const h = makeHarness()
    const cacheKey = 'dddddddddddddddddddddddd'
    const audio = h.makeTempFile('c.flac')
    const score = h.makeTempFile('c.musicxml')

    h.manager.enqueue({
      jobId: 'job_cache_race',
      dedupKey: `cache:${cacheKey}`,
      destination: { kind: 'cache', cacheKey },
      recordingIdArg: 'rec-d',
      scorePath: score,
      cleanupScore: true,
      audioPath: audio,
      cleanupAudio: true,
      label: 'Race Test',
      repeatMode: 'auto',
    })

    const child = h.spawned[0].child
    const tmpOut = path.join(h.instanceTmpDir, 'job_cache_race.alignment.json')
    fs.writeFileSync(tmpOut, JSON.stringify({ schemaVersion: 2, points: [] }), 'utf-8')

    h.manager.cancelJob('job_cache_race')
    child.finish(0)

    expect(fs.existsSync(alignmentFilePath(h.cachePaths, cacheKey))).toBe(false)
    expect(h.manager.getJob('job_cache_race')?.status).toBe('cancelled')
  })

  it('keeps SIGKILL escalation armed when leader exits but descendant still holds stdio open', async () => {
    vi.useFakeTimers()
    const h = makeHarness({ sigkillGraceMs: 40 })
    const audio = h.makeTempFile('desc.flac')
    const score = h.makeTempFile('desc.musicxml')

    h.manager.enqueue({
      jobId: 'job_descendant',
      dedupKey: 'cache:eeeeeeeeeeeeeeeeeeeeeeee',
      destination: { kind: 'cache', cacheKey: 'eeeeeeeeeeeeeeeeeeeeeeee' },
      recordingIdArg: 'rec-e',
      scorePath: score,
      cleanupScore: true,
      audioPath: audio,
      cleanupAudio: true,
      label: 'Descendant Test',
      repeatMode: 'auto',
    })

    const child = h.spawned[0].child
    h.manager.cancelJob('job_descendant')

    // Leader (`uv`) exits on SIGTERM, but descendant (`python`) keeps pipe open so `close` has NOT fired
    child.exitCode = 0
    child.emit('exit', 0, null)

    await vi.advanceTimersByTimeAsync(50)
    if (process.platform !== 'win32') {
      expect(h.killedSignals).toEqual([
        { pid: -child.pid, signal: 'SIGTERM' },
        { pid: -child.pid, signal: 'SIGKILL' },
      ])
    }

    child.emit('close', null, 'SIGKILL')
  })

  it('treats active work publication as an atomic commit phase so cancelled status is never falsely returned', async () => {
    const h = makeHarness()
    let resolvePublish!: (value: Awaited<ReturnType<typeof h.publishWorkAlignment>>) => void
    h.publishWorkAlignment.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePublish = resolve
        })
    )

    const audio = h.makeTempFile('pub.flac')
    const score = h.makeTempFile('pub.musicxml')
    h.manager.enqueue({
      jobId: 'job_pub_commit',
      dedupKey: 'work:m9/m1/pub',
      destination: { kind: 'work', ref: { workId: 'm9', movementId: 'm1', fileName: 'pub.flac' } },
      recordingIdArg: 'pub',
      scorePath: score,
      cleanupScore: true,
      audioPath: audio,
      cleanupAudio: true,
      label: 'Pub Test',
      repeatMode: 'auto',
    })

    const child = h.spawned[0].child
    const tmpOut = path.join(h.instanceTmpDir, 'job_pub_commit.alignment.json')
    fs.writeFileSync(tmpOut, JSON.stringify({ schemaVersion: 2, points: [] }), 'utf-8')
    child.finish(0)

    // Cancel arrives while createWorkAlignmentBase is mid-commit
    const midCancel = h.manager.cancelJob('job_pub_commit')
    expect(midCancel?.status).toBe('running')

    resolvePublish({
      state: 'ready',
      alignment: {
        schemaVersion: 2,
        recordingId: 'pub',
        label: 'Pub Test',
        durationSec: 100,
        globalDelayMs: 0,
        points: [
          { tick: 0, m: 1, beat: 1, timeSec: 0 },
          { tick: 1920, m: 2, beat: 1, timeSec: 4 },
        ],
      },
      hasOverride: false,
      baseSha256: 'f'.repeat(64),
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(h.manager.getJob('job_pub_commit')?.status).toBe('done')
  })

  it('detaches individual consumers of a deduplicated job and only kills when the last consumer cancels', () => {
    const h = makeHarness()
    const audio = h.makeTempFile('shared.flac')
    const score = h.makeTempFile('shared.musicxml')

    const job = h.manager.enqueue({
      jobId: 'job_shared',
      dedupKey: 'cache:ffffffffffffffffffffffff',
      destination: { kind: 'cache', cacheKey: 'ffffffffffffffffffffffff' },
      recordingIdArg: 'rec-shared',
      scorePath: score,
      cleanupScore: true,
      audioPath: audio,
      cleanupAudio: true,
      label: 'Shared Rec',
      repeatMode: 'auto',
      clientId: 'cli_tab_1',
    })!
    h.manager.attachSubscriber(job, 'cli_tab_2')

    // First consumer cancels -> detached only, underlying job keeps running
    const firstCancel = h.manager.cancelJob('job_shared', { clientId: 'cli_tab_1' })
    expect(firstCancel?.status).toBe('cancelled')
    expect(firstCancel?.detached).toBe(true)
    expect(h.manager.getJob('job_shared')?.status).toBe('running')
    expect(h.killedSignals).toHaveLength(0)

    // Late status poll from the already-detached consumer must NOT resurrect its subscription
    h.manager.attachSubscriber(job, 'cli_tab_1')
    expect(job.subscribers.has('cli_tab_1')).toBe(false)

    // Last consumer cancels -> terminates underlying job
    const lastCancel = h.manager.cancelJob('job_shared', { clientId: 'cli_tab_2' })
    expect(lastCancel?.status).toBe('cancelled')
    expect(lastCancel?.detached).toBeUndefined()
    expect(h.manager.getJob('job_shared')?.status).toBe('cancelled')
    if (process.platform !== 'win32') {
      expect(h.killedSignals).toEqual([{ pid: -h.spawned[0].child.pid, signal: 'SIGTERM' }])
    }
  })

  it('prevents enqueueing an in-flight request that was already cancelled via requestId', () => {
    const h = makeHarness()
    const audio = h.makeTempFile('inflight.flac')
    const score = h.makeTempFile('inflight.musicxml')

    const preCancel = h.manager.cancelByRequestId('req_in_flight_1', { clientId: 'cli_1' })
    expect(preCancel.status).toBe('cancelled')
    expect(h.manager.isRequestCancelled('req_in_flight_1')).toBe(true)

    const job = h.manager.enqueue({
      jobId: 'job_late',
      dedupKey: 'cache:111111111111111111111111',
      destination: { kind: 'cache', cacheKey: '111111111111111111111111' },
      recordingIdArg: 'rec-late',
      scorePath: score,
      cleanupScore: true,
      audioPath: audio,
      cleanupAudio: true,
      label: 'Late',
      repeatMode: 'auto',
      clientId: 'cli_1',
      requestId: 'req_in_flight_1',
    })

    expect(job?.status).toBe('cancelled')
    expect(h.spawned).toHaveLength(0)
    expect(fs.existsSync(audio)).toBe(false)
    expect(fs.existsSync(score)).toBe(false)
  })

  it('detaches an unmounting UI subscriber without killing background alignment, and allows explicit cancel after returning', () => {
    const h = makeHarness()
    const audio = h.makeTempFile('mahler9_m1.flac')
    const score = h.makeTempFile('mahler9_m1.musicxml')

    const job = h.manager.enqueue({
      jobId: 'job_bg_nav',
      dedupKey: 'work:mahler9/m1/mahler9_m1',
      destination: {
        kind: 'work',
        ref: { workId: 'mahler9', movementId: 'm1', fileName: 'mahler9_m1.flac' },
      },
      recordingIdArg: 'mahler9_m1',
      scorePath: score,
      cleanupScore: true,
      audioPath: audio,
      cleanupAudio: true,
      label: 'Mahler 9 Mvt 1',
      repeatMode: 'auto',
      clientId: 'cli_visit_1',
    })!

    // User switches away to another movement -> unmount detaches cli_visit_1
    const detached = h.manager.detachJob('job_bg_nav', { clientId: 'cli_visit_1' })
    expect(detached?.status).toBe('running')
    expect(h.manager.getJob('job_bg_nav')?.status).toBe('running')
    expect(job.subscribers.size).toBe(0)
    expect(h.killedSignals).toHaveLength(0)

    // Late poll from visit 1 must not re-add cli_visit_1
    h.manager.attachSubscriber(job, 'cli_visit_1')
    expect(job.subscribers.size).toBe(0)

    // User returns to Mvt 1 -> attaches cli_visit_2 and explicitly clicks Cancel
    h.manager.attachSubscriber(job, 'cli_visit_2')
    expect(job.subscribers.has('cli_visit_2')).toBe(true)

    const cancelled = h.manager.cancelJob('job_bg_nav', { clientId: 'cli_visit_2' })
    expect(cancelled?.status).toBe('cancelled')
    expect(cancelled?.detached).toBeUndefined()
    expect(h.manager.getJob('job_bg_nav')?.status).toBe('cancelled')
    if (process.platform !== 'win32') {
      expect(h.killedSignals).toEqual([{ pid: -h.spawned[0].child.pid, signal: 'SIGTERM' }])
    }
  })
})

describe('alignPlugin HTTP middleware end-to-end submission & cancellation', () => {
  it('enqueues a completed audio upload body (does not confuse post-EOF req.destroyed with disconnect) and cancels via HTTP', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fermata-align-http-'))
    tempDirs.push(root)
    const webRoot = path.join(root, 'web')
    fs.mkdirSync(webRoot, { recursive: true })

    const spawned: FakeChildProcess[] = []
    const killed: Array<{ pid: number; signal: NodeJS.Signals }> = []
    let nextPid = 52000

    const plugin = fermataAlignPlugin({
      spawnProcess: () => {
        const child = new FakeChildProcess(nextPid++)
        spawned.push(child)
        return child as unknown as ChildProcess
      },
      killProcess: (pid, signal) => {
        killed.push({ pid, signal })
      },
      sigkillGraceMs: 50,
    })

    let middleware!: (
      req: http.IncomingMessage,
      res: http.ServerResponse,
      next: () => void
    ) => void
    const httpServer = http.createServer((req, res) => {
      middleware(req, res, () => {
        res.statusCode = 404
        res.end('not found')
      })
    })
    const configure = plugin.configureServer
    if (typeof configure === 'function') {
      configure({
        config: { root: webRoot },
        httpServer,
        middlewares: {
          use: (fn: typeof middleware) => {
            middleware = fn
          },
        },
      } as never)
    }

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const addr = httpServer.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      const scoreXml = '<score-partwise version="3.1"/>'
      const scoreRes = await fetch(`${baseUrl}/api/align/score`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/xml' },
        body: scoreXml,
      })
      expect(scoreRes.status).toBe(200)
      const { scoreSha256 } = (await scoreRes.json()) as { scoreSha256: string }

      const audioBuf = Buffer.from('fake-flac-bytes-for-http-test')
      const audioSha256 = crypto.createHash('sha256').update(audioBuf).digest('hex')

      const submitRes = await fetch(
        `${baseUrl}/api/align/jobs?scoreSha=${scoreSha256}&audioSha=${audioSha256}&fileName=m1.flac&label=M1&clientId=cli_http_1&requestId=req_http_1`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: audioBuf,
        }
      )
      expect(submitRes.status).toBe(202)
      const submitted = (await submitRes.json()) as { jobId: string; status: string }
      expect(submitted.status).toBe('running')
      expect(submitted.jobId).toMatch(/^job_/)
      expect(spawned).toHaveLength(1)

      // Detach (e.g. movement switch) must leave the job running in the background
      const detachRes = await fetch(
        `${baseUrl}/api/align/jobs/${encodeURIComponent(submitted.jobId)}/detach?clientId=cli_http_1`,
        { method: 'POST' }
      )
      expect(detachRes.status).toBe(200)
      const afterDetach = (await detachRes.json()) as { status: string }
      expect(afterDetach.status).toBe('running')
      expect(killed).toHaveLength(0)

      // Returning view re-attaches via poll and then explicitly cancels
      const reattachRes = await fetch(
        `${baseUrl}/api/align/jobs/${encodeURIComponent(submitted.jobId)}?clientId=cli_http_2`
      )
      expect(reattachRes.status).toBe(200)
      expect(((await reattachRes.json()) as { status: string }).status).toBe('running')

      const cancelRes = await fetch(
        `${baseUrl}/api/align/jobs/${encodeURIComponent(submitted.jobId)}/cancel?clientId=cli_http_2`,
        { method: 'POST' }
      )
      expect(cancelRes.status).toBe(200)
      const cancelled = (await cancelRes.json()) as { status: string }
      expect(cancelled.status).toBe('cancelled')

      const getRes = await fetch(`${baseUrl}/api/align/jobs/${encodeURIComponent(submitted.jobId)}`)
      expect(getRes.status).toBe(200)
      const polled = (await getRes.json()) as { status: string }
      expect(polled.status).toBe('cancelled')

      spawned[0].finish(null, 'SIGTERM')
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    }
  })
})
