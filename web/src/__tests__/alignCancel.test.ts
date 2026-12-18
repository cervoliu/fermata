import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { alignmentFilePath, ensureCacheDirs, getCachePaths } from '../../server/alignCache'
import { createAlignJobManager } from '../../server/alignJobManager'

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
    expect(h.manager.serializeJob(cancelled!).status).toBe('cancelled')
    expect(h.manager.serializeJob(cancelled!).queuePosition).toBeUndefined()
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
    expect(h.manager.serializeJob(cancelled!).status).toBe('cancelled')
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
})
