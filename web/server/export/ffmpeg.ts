import { execFile, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { promisify } from 'node:util'
import {
  checkChapterPlatformWarnings,
  chaptersFilenameForMp4,
  formatChaptersText,
  formatYoutubeTimestamp,
  normalizeChapterTitle,
} from '../../src/export/chapters'
import {
  EXPORT_AUDIO_SAMPLE_RATE,
  type ExportEncoder,
  type ExportFps,
  type FramePlan,
} from '../../src/export/contracts'
import { computeCanonicalAudioBounds, type FrameChunk } from '../../src/export/framePlan'
import { getEncoderSpec } from './encoders'

export { formatYoutubeTimestamp }

const execFileAsync = promisify(execFile)

interface FfmpegChunkPipeOptions {
  plan: FramePlan
  chunk: FrameChunk
  encoder: ExportEncoder
  outputChunkTmpPath: string
  workerCount?: number
  onEncodedFrames?: (frames: number) => void
}

interface MuxChunksOptions {
  plan: FramePlan
  concatListPath: string
  audioPath: string | null
  outputPartPath: string
  encoder?: ExportEncoder
  signal: AbortSignal
  timeoutMs?: number
}

export interface FfmpegPipeHandle {
  writeFrame(pngBuffer: Buffer, signal: AbortSignal, writeTimeoutMs?: number): Promise<void>
  finish(signal: AbortSignal, timeoutMs?: number): Promise<void>
  abort(): void
  abortAndWait(timeoutMs?: number): Promise<void>
  getStderrTail(): string
}

export function buildCanonicalAudioFilter(
  plan: Pick<FramePlan, 'startSec' | 'introAudioSamples' | 'sourceAudioSamples' | 'outputAudioSamples'>,
  hasAudio: boolean
): string {
  const bounds = computeCanonicalAudioBounds(plan)
  if (hasAudio) {
    const parts = [
      'aresample=48000',
      'aformat=sample_fmts=fltp:channel_layouts=stereo',
      `atrim=start_sample=${bounds.startSample}:end_sample=${bounds.endSample}`,
      'asetpts=N/SR/TB',
    ]
    if (bounds.introSamples > 0) {
      // Explicit per-channel sample delay (after stereo normalization) works across all FFmpeg versions
      parts.push(`adelay=${bounds.introSamples}S|${bounds.introSamples}S`)
    }
    parts.push(
      `apad=whole_len=${bounds.outputSamples}`,
      `atrim=end_sample=${bounds.outputSamples}`,
      'asetpts=N/SR/TB'
    )
    return parts.join(',')
  }
  return `atrim=end_sample=${bounds.outputSamples},asetpts=N/SR/TB`
}

/**
 * Unpadded 48 kHz stereo PCM extraction for one movement inside a chaptered work synthesis.
 * Preserves exact sample continuity across interior attacca movement boundaries (zero inter-movement silence).
 */
export function buildRawWorkMovementAudioFilter(
  plan: Pick<FramePlan, 'startSec' | 'sourceAudioSamples'>,
  hasAudio: boolean
): string {
  const startSample = Math.max(0, Math.round(plan.startSec * EXPORT_AUDIO_SAMPLE_RATE))
  const sourceSamples = Math.max(1, Math.round(plan.sourceAudioSamples))
  const endSample = startSample + sourceSamples
  if (hasAudio) {
    return [
      'aresample=48000',
      'aformat=sample_fmts=fltp:channel_layouts=stereo',
      `atrim=start_sample=${startSample}:end_sample=${endSample}`,
      `apad=whole_len=${sourceSamples}`,
      'asetpts=N/SR/TB',
    ].join(',')
  }
  return `atrim=end_sample=${sourceSamples},asetpts=N/SR/TB`
}

export function buildFfmpegVideoOnlyChunkArgs(opts: FfmpegChunkPipeOptions): string[] {
  const { plan, chunk, encoder, outputChunkTmpPath, workerCount = 1 } = opts
  const spec = getEncoderSpec(encoder)
  const gopSize = plan.fps * 2
  const timescale = plan.fps * 1000

  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'warning',
    '-progress',
    'pipe:3',
    '-nostats',
    '-y',
    ...spec.buildDeviceArgs(),
    '-f',
    'image2pipe',
    '-framerate',
    String(plan.fps),
    '-c:v',
    'png',
    '-i',
    'pipe:0',
    '-an',
    '-vf',
    spec.buildVideoFilter(plan),
    ...spec.buildCodecArgs(plan),
    ...(!spec.hardware && workerCount > 1
      ? ['-threads', String(Math.max(2, Math.floor(os.cpus().length / (workerCount * 1.5))))]
      : []),
    '-g',
    String(gopSize),
    '-fps_mode',
    'cfr',
    '-video_track_timescale',
    String(timescale),
    '-frames:v',
    String(chunk.frameCount),
    '-colorspace',
    'bt709',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-color_range',
    'tv',
    '-f',
    'mp4',
    outputChunkTmpPath,
  ]
}

function spawnFfmpegPipe(
  args: string[],
  onEncodedFrames?: (frames: number) => void
): FfmpegPipeHandle {
  const child: ChildProcess = spawn('ffmpeg', args, {
    shell: false,
    stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
  })

  let stderrTail = ''
  let exited = false
  let exitCode: number | null = null
  let exitSignal: NodeJS.Signals | null = null
  let spawnError: Error | null = null
  let killTimer: NodeJS.Timeout | null = null

  const exitListeners = new Set<() => void>()
  const notifyExit = () => {
    for (const fn of exitListeners) fn()
    exitListeners.clear()
  }

  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf-8')).slice(-8000)
  })

  const progressStream = child.stdio[3] as Readable | null | undefined
  if (progressStream) {
    if (onEncodedFrames) {
      let progressBuf = ''
      progressStream.on('data', (chunk: Buffer) => {
        progressBuf += chunk.toString('utf-8')
        const lines = progressBuf.split(/\r?\n/)
        progressBuf = lines.pop() ?? ''
        for (const line of lines) {
          if (line.startsWith('frame=')) {
            const n = Number.parseInt(line.slice(6).trim(), 10)
            if (Number.isFinite(n) && n >= 0) {
              onEncodedFrames(n)
            }
          }
        }
      })
    } else {
      progressStream.resume()
    }
  }

  child.stdin?.on('error', (err) => {
    if (!spawnError) {
      spawnError = err
    }
  })

  child.on('error', (err) => {
    spawnError = err
    exited = true
    if (killTimer) {
      clearTimeout(killTimer)
      killTimer = null
    }
    notifyExit()
  })

  child.on('close', (code, sig) => {
    exited = true
    exitCode = code
    exitSignal = sig
    if (killTimer) {
      clearTimeout(killTimer)
      killTimer = null
    }
    notifyExit()
  })

  const abort = () => {
    try {
      child.stdin?.destroy()
    } catch {
      // ignore
    }
    if (!exited && !child.killed) {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (!exited) {
            try {
              child.kill('SIGKILL')
            } catch {
              // ignore
            }
          }
        }, 3000)
      }
    }
  }

  const writeFrame = (
    pngBuffer: Buffer,
    signal: AbortSignal,
    writeTimeoutMs = 30_000
  ): Promise<void> => {
    if (signal.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'))
    }
    if (spawnError) {
      return Promise.reject(spawnError)
    }
    if (exited) {
      return Promise.reject(
        new Error(
          `ffmpeg exited early (code=${exitCode}, signal=${exitSignal}): ${stderrTail.slice(-400)}`
        )
      )
    }
    const stdin = child.stdin
    if (!stdin || stdin.destroyed) {
      return Promise.reject(new Error('ffmpeg stdin is closed'))
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        stdin.off('drain', onDrain)
        stdin.off('error', onErr)
        signal.removeEventListener('abort', onAbort)
        exitListeners.delete(onExit)
      }
      const finishOk = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const finishErr = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      const onDrain = () => finishOk()
      const onErr = (err: Error) => finishErr(err)
      const onAbort = () => finishErr(new DOMException('Aborted', 'AbortError'))
      const onExit = () =>
        finishErr(
          new Error(
            `ffmpeg terminated while writing frame (code=${exitCode}, signal=${exitSignal}): ${stderrTail.slice(-400)}`
          )
        )

      signal.addEventListener('abort', onAbort, { once: true })
      exitListeners.add(onExit)
      stdin.once('error', onErr)

      const ok = stdin.write(pngBuffer)
      if (ok) {
        finishOk()
      } else {
        timer = setTimeout(() => {
          abort()
          finishErr(new Error(`ffmpeg stdin backpressure timed out after ${writeTimeoutMs}ms`))
        }, writeTimeoutMs)
        stdin.once('drain', onDrain)
      }
    })
  }

  const finish = (signal: AbortSignal, timeoutMs = 120_000): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        abort()
        reject(new DOMException('Aborted', 'AbortError'))
        return
      }
      if (exited) {
        if (spawnError) {
          reject(spawnError)
        } else if (exitCode === 0) {
          resolve()
        } else {
          reject(
            new Error(
              `ffmpeg exited with code ${exitCode} (signal=${exitSignal}): ${stderrTail.slice(-600)}`
            )
          )
        }
        return
      }

      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        exitListeners.delete(onExit)
      }
      const settleOk = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const settleErr = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }

      const timer = setTimeout(() => {
        abort()
        settleErr(new Error(`ffmpeg finalize timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      const onAbort = () => {
        abort()
        settleErr(new DOMException('Aborted', 'AbortError'))
      }

      const onExit = () => {
        if (spawnError) {
          settleErr(spawnError)
        } else if (exitCode === 0) {
          settleOk()
        } else {
          settleErr(
            new Error(
              `ffmpeg exited with code ${exitCode} (signal=${exitSignal}): ${stderrTail.slice(-600)}`
            )
          )
        }
      }

      signal.addEventListener('abort', onAbort, { once: true })
      exitListeners.add(onExit)

      try {
        child.stdin?.end()
      } catch (err) {
        abort()
        settleErr(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  const abortAndWait = (timeoutMs = 5000): Promise<void> => {
    if (exited) return Promise.resolve()
    abort()
    return new Promise<void>((resolve) => {
      if (exited) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        exitListeners.delete(onDone)
        if (!exited) {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }
        resolve()
      }, timeoutMs)
      const onDone = () => {
        clearTimeout(timer)
        resolve()
      }
      exitListeners.add(onDone)
    })
  }

  return {
    writeFrame,
    finish,
    abort,
    abortAndWait,
    getStderrTail: () => stderrTail,
  }
}

export function startFfmpegChunkPipe(opts: FfmpegChunkPipeOptions): FfmpegPipeHandle {
  return spawnFfmpegPipe(buildFfmpegVideoOnlyChunkArgs(opts), opts.onEncodedFrames)
}

export function buildMuxChunksArgs(
  opts: Omit<MuxChunksOptions, 'signal' | 'timeoutMs'>
): string[] {
  const { plan, concatListPath, audioPath, outputPartPath } = opts
  const args: string[] = [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'warning',
    '-y',
    '-f',
    'concat',
    '-safe',
    '1',
    '-protocol_whitelist',
    'file',
    '-i',
    concatListPath,
  ]

  if (audioPath) {
    args.push('-protocol_whitelist', 'file', '-i', audioPath)
  } else {
    args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo')
  }

  const mp4Tag = opts.encoder ? getEncoderSpec(opts.encoder).mp4Tag : undefined
  args.push(
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-map_chapters',
    '-1',
    '-map_metadata',
    '-1',
    '-c:v',
    'copy',
    ...(mp4Tag ? ['-tag:v', mp4Tag] : []),
    '-af',
    buildCanonicalAudioFilter(plan, Boolean(audioPath)),
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    outputPartPath
  )

  return args
}

function runFfmpegCommand(
  args: string[],
  signal: AbortSignal,
  timeoutMs: number,
  label: string
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }

  const child: ChildProcess = spawn('ffmpeg', args, {
    shell: false,
    stdio: ['ignore', 'ignore', 'pipe'],
  })

  return new Promise<void>((resolve, reject) => {
    let stderrTail = ''
    let exited = false
    let settled = false
    let pendingErr: Error | null = null
    let killTimer: NodeJS.Timeout | null = null
    let waitExitTimer: NodeJS.Timeout | null = null

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf-8')).slice(-8000)
    })

    const clearKillTimers = () => {
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
      if (waitExitTimer) {
        clearTimeout(waitExitTimer)
        waitExitTimer = null
      }
    }

    const cleanup = () => {
      clearTimeout(timer)
      clearKillTimers()
      signal.removeEventListener('abort', onAbort)
    }

    const settleOk = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }

    const settleErr = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const terminateAndWait = (err: Error) => {
      if (settled) return
      if (!pendingErr) {
        pendingErr = err
      }
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (exited) {
        settleErr(pendingErr)
        return
      }
      if (!child.killed) {
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null
          if (!exited) {
            try {
              child.kill('SIGKILL')
            } catch {
              // ignore
            }
          }
        }, 3000)
      }
      if (!waitExitTimer) {
        waitExitTimer = setTimeout(() => {
          waitExitTimer = null
          if (!exited) {
            try {
              child.kill('SIGKILL')
            } catch {
              // ignore
            }
          }
          settleErr(pendingErr!)
        }, 5000)
      }
    }

    const timer = setTimeout(() => {
      terminateAndWait(
        new Error(
          `ffmpeg ${label} timed out after ${timeoutMs}ms: ${stderrTail.slice(-600)}`
        )
      )
    }, timeoutMs)

    const onAbort = () => {
      terminateAndWait(new DOMException('Aborted', 'AbortError'))
    }

    signal.addEventListener('abort', onAbort, { once: true })

    child.on('error', (err) => {
      exited = true
      settleErr(pendingErr ?? err)
    })

    child.on('close', (code, sig) => {
      exited = true
      if (pendingErr) {
        settleErr(pendingErr)
        return
      }
      if (code === 0) {
        settleOk()
      } else {
        settleErr(
          new Error(
            `ffmpeg ${label} exited with code ${code} (signal=${sig}): ${stderrTail.slice(-600)}`
          )
        )
      }
    })
  })
}

export function muxChunksWithAudio(opts: MuxChunksOptions): Promise<void> {
  return runFfmpegCommand(
    buildMuxChunksArgs(opts),
    opts.signal,
    opts.timeoutMs ?? 300_000,
    'concat mux'
  )
}

let cachedFfmpegVersion: Promise<string> | null = null

export function getFfmpegVersion(): Promise<string> {
  if (!cachedFfmpegVersion) {
    cachedFfmpegVersion = execFileAsync('ffmpeg', ['-version'], { timeout: 5_000 })
      .then(({ stdout }) => {
        const firstLine = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0)
        return firstLine || 'unknown'
      })
      .catch(() => 'unknown')
  }
  return cachedFfmpegVersion
}

export function escapeFfmetadataValue(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/=/g, '\\=')
    .replace(/;/g, '\\;')
    .replace(/#/g, '\\#')
    .replace(/\r?\n/g, '\\\n')
}

export interface ChapteredWorkMovementInput {
  chapterTitle: string
  plan: FramePlan
  audioPath: string | null
  chunks: Array<{ path: string; frameCount: number; codecSignature?: string }>
}

interface SynthesizeChapteredWorkOptions {
  assemblyDir: string
  fps: ExportFps
  title: string
  artist?: string
  album?: string
  movements: readonly ChapteredWorkMovementInput[]
  outputPartPath: string
  videoTag?: string
  signal: AbortSignal
  timeoutMs?: number
}

interface SynthesizedChapterInfo {
  title: string
  startFrame: number
  endFrame: number
  startSec: number
  endSec: number
  youtubeTimestamp: string
}

interface SynthesizedChapteredWorkResult {
  totalFrames: number
  totalDurationSec: number
  chapters: SynthesizedChapterInfo[]
  chaptersText: string
  chapterWarnings: string[]
}

/**
 * Atomically write the UTF-8 `<video>.chapters.txt` sidecar beside the published MP4
 * for one-click paste into YouTube descriptions or Bilibili chapter lists.
 */
export function writeChaptersSidecarAtomic(
  mp4Path: string,
  chaptersText: string
): { filename: string; path: string } {
  const resolvedMp4 = path.resolve(mp4Path)
  const dir = path.dirname(resolvedMp4)
  const filename = chaptersFilenameForMp4(path.basename(resolvedMp4))
  const finalPath = path.join(dir, filename)
  const tmpPath = path.join(dir, `.${filename}.${process.pid}.${Date.now()}.tmp`)
  fs.writeFileSync(tmpPath, `${chaptersText.trimEnd()}\n`, 'utf-8')
  fs.renameSync(tmpPath, finalPath)
  return { filename, path: finalPath }
}

/**
 * Synthesize a full-work chaptered MP4 directly from validated video-only checkpoint chunks
 * (`-c:v copy` with cumulative frame-derived concat durations) + a SINGLE continuous 48 kHz
 * unpadded PCM->AAC audio encode across all movements (zero interior silence, zero AAC priming
 * seams, zero cumulative drift — sample-exact for attacca movements) + exact frame-indexed
 * FFMETADATA1 chapters.
 */
export async function synthesizeChapteredWorkMp4(
  opts: SynthesizeChapteredWorkOptions
): Promise<SynthesizedChapteredWorkResult> {
  if (opts.signal.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  if (opts.movements.length === 0) {
    throw new Error('Cannot synthesize chaptered work with 0 movements.')
  }

  // Verify uniform fps, codecSignature, and work-level card invariants before stream-copy concat
  let referenceSig: string | undefined
  for (let m = 0; m < opts.movements.length; m++) {
    const mov = opts.movements[m]
    if (mov.plan.fps !== opts.fps) {
      throw new Error(`Movement ${m} fps (${mov.plan.fps}) does not match batch fps (${opts.fps}).`)
    }
    if (m > 0 && mov.plan.introFrames > 0) {
      throw new Error(
        `Movement ${m} ("${mov.chapterTitle}") must not have a per-movement title card in chaptered work synthesis.`
      )
    }
    if (m < opts.movements.length - 1 && mov.plan.outroFrames > 0) {
      throw new Error(
        `Movement ${m} ("${mov.chapterTitle}") must not have a per-movement outro card in chaptered work synthesis.`
      )
    }
    for (const chunk of mov.chunks) {
      if (chunk.codecSignature) {
        if (referenceSig === undefined) {
          referenceSig = chunk.codecSignature
        } else if (chunk.codecSignature !== referenceSig) {
          throw new Error(
            `Movement ${m} chunk codec signature "${chunk.codecSignature}" diverged from "${referenceSig}".`
          )
        }
      }
    }
  }

  const assemblyDir = path.resolve(opts.assemblyDir)
  fs.rmSync(assemblyDir, { recursive: true, force: true })
  fs.mkdirSync(assemblyDir, { recursive: true })

  // Stage ASCII relative chunk links inside assemblyDir so `-f concat -safe 1` works for any Unicode work/path
  const concatLines: string[] = ['ffconcat version 1.0']
  const chapters: SynthesizedChapterInfo[] = []
  let segCounter = 0
  let cumFrames = 0
  let prevBoundarySec = 0

  for (let m = 0; m < opts.movements.length; m++) {
    const mov = opts.movements[m]
    const startFrame = cumFrames
    let movChunkFrames = 0
    for (const chunk of mov.chunks) {
      const segName = `seg-${String(segCounter++).padStart(5, '0')}.mp4`
      const linkPath = path.join(assemblyDir, segName)
      try {
        fs.linkSync(chunk.path, linkPath)
      } catch {
        fs.copyFileSync(chunk.path, linkPath)
      }
      cumFrames += chunk.frameCount
      movChunkFrames += chunk.frameCount
      const nextBoundarySec = Number((cumFrames / opts.fps).toFixed(9))
      const dur = nextBoundarySec - prevBoundarySec
      prevBoundarySec = nextBoundarySec
      concatLines.push(`file '${segName}'`, `duration ${dur.toFixed(9)}`)
    }
    if (movChunkFrames !== mov.plan.frameCount) {
      throw new Error(
        `Movement "${mov.chapterTitle}" chunk frame sum (${movChunkFrames}) != planned frameCount (${mov.plan.frameCount}).`
      )
    }
    const endFrame = cumFrames
    const startSec = startFrame / opts.fps
    const endSec = endFrame / opts.fps
    chapters.push({
      title: normalizeChapterTitle(mov.chapterTitle, `Part ${m + 1}`),
      startFrame,
      endFrame,
      startSec,
      endSec,
      youtubeTimestamp: formatYoutubeTimestamp(startSec),
    })
  }

  const concatListPath = path.join(assemblyDir, 'concat.txt')
  fs.writeFileSync(concatListPath, `${concatLines.join('\n')}\n`, 'utf-8')

  const metaLines: string[] = [';FFMETADATA1', `title=${escapeFfmetadataValue(opts.title)}`]
  if (opts.artist) metaLines.push(`artist=${escapeFfmetadataValue(opts.artist)}`)
  if (opts.album) metaLines.push(`album=${escapeFfmetadataValue(opts.album)}`)
  for (const ch of chapters) {
    metaLines.push(
      '',
      '[CHAPTER]',
      `TIMEBASE=1/${opts.fps}`,
      `START=${ch.startFrame}`,
      `END=${ch.endFrame}`,
      `title=${escapeFfmetadataValue(ch.title)}`
    )
  }
  const metaPath = path.join(assemblyDir, 'chapters.ffmetadata')
  fs.writeFileSync(metaPath, `${metaLines.join('\n')}\n`, 'utf-8')

  // Build FFmpeg invocation: input 0 = video concat, inputs 1..M = movement audio sources, input M+1 = ffmetadata
  const args: string[] = [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'warning',
    '-y',
    '-f',
    'concat',
    '-safe',
    '1',
    '-protocol_whitelist',
    'file',
    '-i',
    concatListPath,
  ]

  const filterChains: string[] = []
  const audioLabels: string[] = []
  for (let i = 0; i < opts.movements.length; i++) {
    const mov = opts.movements[i]
    const inputIdx = i + 1
    if (mov.audioPath) {
      args.push('-protocol_whitelist', 'file', '-i', mov.audioPath)
    } else {
      args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo')
    }
    const chain = buildRawWorkMovementAudioFilter(mov.plan, Boolean(mov.audioPath))
    const label = `[a${i}]`
    filterChains.push(`[${inputIdx}:a:0]${chain}${label}`)
    audioLabels.push(label)
  }

  const metaInputIdx = opts.movements.length + 1
  args.push('-protocol_whitelist', 'file', '-f', 'ffmetadata', '-i', metaPath)

  const samplesPerFrame = EXPORT_AUDIO_SAMPLE_RATE / opts.fps
  const totalOutputSamples = cumFrames * samplesPerFrame
  const introSamples = Math.max(0, Math.round(opts.movements[0].plan.introAudioSamples))

  // Apply title silence ONCE at work start and final frame-alignment / outro padding ONCE at work end
  const tailFilters: string[] = []
  if (introSamples > 0) {
    tailFilters.push(`adelay=${introSamples}S|${introSamples}S`)
  }
  tailFilters.push(
    `apad=whole_len=${totalOutputSamples}`,
    `atrim=end_sample=${totalOutputSamples}`,
    'asetpts=N/SR/TB'
  )

  const filterComplex =
    opts.movements.length === 1
      ? `${filterChains[0]};[a0]${tailFilters.join(',')}[aout]`
      : `${filterChains.join(';')};${audioLabels.join('')}concat=n=${opts.movements.length}:v=0:a=1,${tailFilters.join(',')}[aout]`

  args.push(
    '-filter_complex',
    filterComplex,
    '-map',
    '0:v:0',
    '-map',
    '[aout]',
    '-map_metadata',
    String(metaInputIdx),
    '-map_chapters',
    String(metaInputIdx),
    '-c:v',
    'copy'
  )
  if (opts.videoTag) {
    args.push('-tag:v', opts.videoTag)
  }
  args.push(
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    opts.outputPartPath
  )

  await runFfmpegCommand(args, opts.signal, opts.timeoutMs ?? 600_000, 'chaptered full-work synthesis')

  const chapterSummaries = chapters.map((c) => ({
    title: c.title,
    startSec: Number(c.startSec.toFixed(3)),
    endSec: Number(c.endSec.toFixed(3)),
    youtubeTimestamp: c.youtubeTimestamp,
  }))
  const chaptersText = formatChaptersText(chapterSummaries)
  const chapterWarnings = checkChapterPlatformWarnings(chapterSummaries)

  return {
    totalFrames: cumFrames,
    totalDurationSec: cumFrames / opts.fps,
    chapters,
    chaptersText,
    chapterWarnings,
  }
}
