import { execFile, spawn, type ChildProcess } from 'node:child_process'
import type { Readable } from 'node:stream'
import { promisify } from 'node:util'
import type { ExportEncoder, FramePlan } from '../../src/export/contracts'
import { computeCanonicalAudioBounds, type FrameChunk } from '../../src/export/framePlan'

const execFileAsync = promisify(execFile)

export interface FfmpegPipeOptions {
  plan: FramePlan
  encoder: ExportEncoder
  audioPath: string | null
  outputPartPath: string
  onEncodedFrames?: (frames: number) => void
}

export interface FfmpegChunkPipeOptions {
  plan: FramePlan
  chunk: FrameChunk
  encoder: ExportEncoder
  outputChunkTmpPath: string
  onEncodedFrames?: (frames: number) => void
}

export interface MuxChunksOptions {
  plan: FramePlan
  concatListPath: string
  audioPath: string | null
  outputPartPath: string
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

function videoToolboxBitrate(plan: FramePlan): string {
  if (plan.outputWidth >= 3840) {
    return plan.fps >= 60 ? '55M' : '35M'
  }
  return plan.fps >= 60 ? '18M' : '12M'
}

export function buildCanonicalAudioFilter(
  plan: Pick<FramePlan, 'startSec' | 'sourceAudioSamples' | 'outputAudioSamples'>,
  hasAudio: boolean
): string {
  const bounds = computeCanonicalAudioBounds(plan)
  if (hasAudio) {
    return `aresample=48000,atrim=start_sample=${bounds.startSample}:end_sample=${bounds.endSample},asetpts=N/SR/TB,apad=whole_len=${bounds.outputSamples},atrim=end_sample=${bounds.outputSamples}`
  }
  return `atrim=end_sample=${bounds.outputSamples},asetpts=N/SR/TB`
}

export function buildFfmpegArgs(opts: FfmpegPipeOptions): string[] {
  const { plan, encoder, audioPath, outputPartPath } = opts

  const args: string[] = [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'warning',
    '-progress',
    'pipe:3',
    '-nostats',
    '-y',
    '-f',
    'image2pipe',
    '-framerate',
    String(plan.fps),
    '-c:v',
    'png',
    '-i',
    'pipe:0',
  ]

  if (audioPath) {
    args.push('-protocol_whitelist', 'file', '-i', audioPath)
  } else {
    args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo')
  }

  args.push('-map', '0:v:0', '-map', '1:a:0')
  args.push('-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p')
  args.push('-af', buildCanonicalAudioFilter(plan, Boolean(audioPath)))

  if (encoder === 'h264_videotoolbox') {
    args.push(
      '-c:v',
      'h264_videotoolbox',
      '-b:v',
      videoToolboxBitrate(plan),
      '-pix_fmt',
      'yuv420p',
      '-fps_mode',
      'cfr',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-color_range',
      'tv'
    )
  } else {
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '16',
      '-fps_mode',
      'cfr',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-color_range',
      'tv'
    )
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
    outputPartPath
  )

  return args
}

export function buildFfmpegVideoOnlyChunkArgs(opts: FfmpegChunkPipeOptions): string[] {
  const { plan, chunk, encoder, outputChunkTmpPath } = opts
  const gopSize = plan.fps * 2
  const timescale = plan.fps * 1000

  const args: string[] = [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'warning',
    '-progress',
    'pipe:3',
    '-nostats',
    '-y',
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
    'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p',
  ]

  if (encoder === 'h264_videotoolbox') {
    args.push(
      '-c:v',
      'h264_videotoolbox',
      '-b:v',
      videoToolboxBitrate(plan),
      '-allow_sw',
      '1'
    )
  } else {
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '16',
      '-x264-params',
      'open-gop=0:scenecut=0'
    )
  }

  args.push(
    '-profile:v',
    'high',
    '-bf',
    '0',
    '-g',
    String(gopSize),
    '-pix_fmt',
    'yuv420p',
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
    outputChunkTmpPath
  )

  return args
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

export function startFfmpegPipe(opts: FfmpegPipeOptions): FfmpegPipeHandle {
  return spawnFfmpegPipe(buildFfmpegArgs(opts), opts.onEncodedFrames)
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

  args.push(
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c:v',
    'copy',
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

export function muxChunksWithAudio(opts: MuxChunksOptions): Promise<void> {
  const { signal, timeoutMs = 300_000 } = opts
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }

  const args = buildMuxChunksArgs(opts)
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
          `ffmpeg concat mux timed out after ${timeoutMs}ms: ${stderrTail.slice(-600)}`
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
            `ffmpeg concat mux exited with code ${code} (signal=${sig}): ${stderrTail.slice(-600)}`
          )
        )
      }
    })
  })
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
