import { spawn, type ChildProcess } from 'node:child_process'
import type { Readable } from 'node:stream'
import type { ExportEncoder, FramePlan } from '../../src/export/contracts'

export interface FfmpegPipeOptions {
  plan: FramePlan
  encoder: ExportEncoder
  audioPath: string | null
  outputPartPath: string
  onEncodedFrames?: (frames: number) => void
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

export function buildFfmpegArgs(opts: FfmpegPipeOptions): string[] {
  const { plan, encoder, audioPath, outputPartPath } = opts
  const spanSec = Math.max(0.01, plan.endSec - plan.startSec)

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
    args.push(
      '-protocol_whitelist',
      'file',
      '-ss',
      plan.startSec.toFixed(6),
      '-t',
      spanSec.toFixed(6),
      '-i',
      audioPath
    )
  } else {
    args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo')
  }

  args.push('-map', '0:v:0', '-map', '1:a:0')
  args.push('-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p')

  if (audioPath) {
    args.push(
      '-af',
      `aresample=48000,atrim=end_sample=${plan.sourceAudioSamples},asetpts=N/SR/TB,apad=whole_len=${plan.outputAudioSamples},atrim=end_sample=${plan.outputAudioSamples}`
    )
  } else {
    args.push(
      '-af',
      `atrim=end_sample=${plan.outputAudioSamples},asetpts=N/SR/TB`
    )
  }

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

export function startFfmpegPipe(opts: FfmpegPipeOptions): FfmpegPipeHandle {
  const args = buildFfmpegArgs(opts)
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
  if (progressStream && opts.onEncodedFrames) {
    let progressBuf = ''
    progressStream.on('data', (chunk: Buffer) => {
      progressBuf += chunk.toString('utf-8')
      const lines = progressBuf.split(/\r?\n/)
      progressBuf = lines.pop() ?? ''
      for (const line of lines) {
        if (line.startsWith('frame=')) {
          const n = Number.parseInt(line.slice(6).trim(), 10)
          if (Number.isFinite(n) && n >= 0) {
            opts.onEncodedFrames?.(n)
          }
        }
      }
    })
  }

  child.stdin?.on('error', (err) => {
    if (!spawnError) {
      spawnError = err
    }
  })

  child.on('error', (err) => {
    spawnError = err
    exited = true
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
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        abort()
        reject(new Error(`ffmpeg finalize timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      const onAbort = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        abort()
        reject(new DOMException('Aborted', 'AbortError'))
      }

      const onExit = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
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
      }

      signal.addEventListener('abort', onAbort, { once: true })
      exitListeners.add(onExit)

      try {
        child.stdin?.end()
      } catch (err) {
        onExit()
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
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
