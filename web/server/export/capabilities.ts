import { execFile } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  ExportEncoder,
  ExportFps,
  ExportHealth,
  ExportResolution,
} from '../../src/export/contracts'
import { buildFfmpegVideoOnlyChunkArgs } from './ffmpeg'
import { resolveExportPathsAsync } from './outputStore'

const execFileAsync = promisify(execFile)

export const EXPORT_LIMITS = {
  maxAudioBytes: 512 * 1024 * 1024, // 512 MiB
  maxScoreBytes: 32 * 1024 * 1024, // 32 MiB
  maxSnapshotBytes: 32 * 1024 * 1024, // 32 MiB
  maxQueuedJobs: 8,
} as const

export interface DiscoveredBrowser {
  available: boolean
  executablePath?: string
  name?: 'chrome' | 'msedge' | 'chromium'
  source?: 'installed' | 'cache' | 'configured'
  version?: string
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(filePath)
    if (!stat.isFile()) return false
    if (process.platform !== 'win32') {
      await fsp.access(filePath, fs.constants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

async function resolveInPath(binName: string): Promise<string | null> {
  const pathEnv = process.env.PATH ?? ''
  const sep = process.platform === 'win32' ? ';' : ':'
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue
    const candidate = path.join(dir, binName)
    if (await isExecutableFile(candidate)) return candidate
  }
  return null
}

async function findPlaywrightCachedChromium(): Promise<string | null> {
  const roots: string[] = []
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) {
    roots.push(process.env.PLAYWRIGHT_BROWSERS_PATH)
  }
  if (process.platform === 'darwin') {
    roots.push(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'))
  } else if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      roots.push(path.join(process.env.LOCALAPPDATA, 'ms-playwright'))
    }
  } else {
    roots.push(path.join(os.homedir(), '.cache', 'ms-playwright'))
  }

  for (const root of roots) {
    let entries: fs.Dirent[]
    try {
      entries = await fsp.readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    // Prefer full chromium over headless shell, newest revision first
    const dirs = entries
      .filter((e) => e.isDirectory() && e.name.startsWith('chromium'))
      .map((e) => e.name)
      .sort((a, b) => {
        const aShell = a.includes('headless_shell') ? 1 : 0
        const bShell = b.includes('headless_shell') ? 1 : 0
        if (aShell !== bShell) return aShell - bShell
        return b.localeCompare(a)
      })

    for (const d of dirs) {
      const base = path.join(root, d)
      const candidates =
        process.platform === 'darwin'
          ? [
              path.join(base, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
              path.join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
              path.join(base, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
              path.join(base, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
              path.join(base, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
            ]
          : process.platform === 'win32'
            ? [
                path.join(base, 'chrome-win', 'chrome.exe'),
                path.join(base, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
              ]
            : [
                path.join(base, 'chrome-linux', 'chrome'),
                path.join(base, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
              ]
      for (const c of candidates) {
        if (await isExecutableFile(c)) return c
      }
    }
  }
  return null
}

async function readBrowserVersion(executablePath: string): Promise<string | undefined> {
  if (process.platform === 'win32') return undefined
  try {
    const { stdout } = await execFileAsync(executablePath, ['--version'], {
      timeout: 3000,
    })
    const out = String(stdout).trim()
    return out || undefined
  } catch {
    return undefined
  }
}

let playwrightLoadVerified = false

export async function checkPlaywrightCoreLoadable(): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (playwrightLoadVerified) return { ok: true }
  try {
    const pw = await import('playwright-core')
    if (typeof pw?.chromium?.launch !== 'function') {
      return { ok: false, reason: 'playwright-core loaded without chromium.launch export' }
    }
    playwrightLoadVerified = true
    return { ok: true }
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function discoverBrowser(): Promise<DiscoveredBrowser> {
  // 1. Explicit env override
  const envPath = process.env.FERMATA_BROWSER_PATH?.trim()
  if (envPath && (await isExecutableFile(envPath))) {
    const lower = envPath.toLowerCase()
    const name: 'chrome' | 'msedge' | 'chromium' = lower.includes('edge')
      ? 'msedge'
      : lower.includes('chromium')
        ? 'chromium'
        : 'chrome'
    return {
      available: true,
      executablePath: envPath,
      name,
      source: 'configured',
      version: await readBrowserVersion(envPath),
    }
  }

  // 2. Installed Chrome -> Edge -> Chromium
  const installedCandidates: Array<{ path: string | null; name: 'chrome' | 'msedge' | 'chromium' }> =
    process.platform === 'darwin'
      ? [
          { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', name: 'chrome' },
          { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', name: 'msedge' },
          { path: '/Applications/Chromium.app/Contents/MacOS/Chromium', name: 'chromium' },
        ]
      : process.platform === 'win32'
        ? [
            { path: path.join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'chrome' },
            { path: path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'chrome' },
            { path: path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'chrome' },
            { path: path.join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'msedge' },
            { path: path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'msedge' },
          ]
        : [
            { path: await resolveInPath('google-chrome'), name: 'chrome' },
            { path: await resolveInPath('google-chrome-stable'), name: 'chrome' },
            { path: await resolveInPath('microsoft-edge'), name: 'msedge' },
            { path: await resolveInPath('chromium'), name: 'chromium' },
            { path: await resolveInPath('chromium-browser'), name: 'chromium' },
          ]

  for (const cand of installedCandidates) {
    if (cand.path && (await isExecutableFile(cand.path))) {
      return {
        available: true,
        executablePath: cand.path,
        name: cand.name,
        source: 'installed',
        version: await readBrowserVersion(cand.path),
      }
    }
  }

  // 3. Playwright local cache (never downloads)
  const cached = await findPlaywrightCachedChromium()
  if (cached) {
    return {
      available: true,
      executablePath: cached,
      name: 'chromium',
      source: 'cache',
      version: await readBrowserVersion(cached),
    }
  }

  return { available: false }
}

const ENCODER_PROBE_TIMEOUT_MS = 8_000
const encoderProbeSuccessCache = new Set<string>()
const inflightEncoderProbes = new Map<string, Promise<{ ok: boolean; reason?: string }>>()

export function resetEncoderProbeCacheForTests(): void {
  encoderProbeSuccessCache.clear()
  inflightEncoderProbes.clear()
}

export function buildEncoderProbeArgs(
  encoder: ExportEncoder,
  resolution: ExportResolution = '1080p',
  fps: ExportFps = 60
): string[] {
  const is4k = resolution === '4k'
  const width = is4k ? 3840 : 1920
  const height = is4k ? 2160 : 1080
  const frameCount = 2
  const durationSec = frameCount / fps
  const audioSamples = Math.round(durationSec * 48_000)

  // Share the exact production chunk encoder flags (cfr, timescale, gop, bf=0, profile=high,
  // bt709 scale/tags, mp4 mux) from buildFfmpegVideoOnlyChunkArgs so probes catch any runtime
  // mismatch before launching a render pool.
  const prodArgs = buildFfmpegVideoOnlyChunkArgs({
    plan: {
      startSec: 0,
      endSec: durationSec,
      fps,
      introFrames: 0,
      scoreFrames: frameCount,
      outroFrames: 0,
      introFadeOutFrames: 0,
      outroFadeInFrames: 0,
      frameCount,
      viewportWidth: 1920,
      viewportHeight: 1080,
      deviceScaleFactor: is4k ? 2 : 1,
      outputWidth: width,
      outputHeight: height,
      introAudioSamples: 0,
      sourceAudioSamples: audioSamples,
      outputAudioSamples: audioSamples,
      outputDurationSec: durationSec,
    },
    chunk: {
      index: 0,
      startFrame: 0,
      endFrame: frameCount,
      frameCount,
      startSec: 0,
      durationSec,
    },
    encoder,
    outputChunkTmpPath: 'pipe:1',
  })
  const anIdx = prodArgs.indexOf('-an')
  const sharedEncodeArgs = anIdx >= 0 ? prodArgs.slice(anIdx, -1) : prodArgs.slice(0, -1)

  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=white:s=${width}x${height}:r=${fps}:d=0.1`,
    ...sharedEncodeArgs,
    '-movflags',
    'frag_keyframe+empty_moov',
    'pipe:1',
  ]
}

export async function probeEncoderRuntime(
  encoder: ExportEncoder,
  opts?: { resolution?: ExportResolution; fps?: ExportFps }
): Promise<{ ok: boolean; reason?: string }> {
  const resolution: ExportResolution = opts?.resolution ?? '1080p'
  const fps: ExportFps = opts?.fps ?? 60
  const cacheKey = `${encoder}:${resolution}:${fps}`

  if (encoderProbeSuccessCache.has(cacheKey)) {
    return { ok: true }
  }

  let pending = inflightEncoderProbes.get(cacheKey)
  if (!pending) {
    const promise = execFileAsync('ffmpeg', buildEncoderProbeArgs(encoder, resolution, fps), {
      timeout: ENCODER_PROBE_TIMEOUT_MS,
      encoding: 'buffer',
      maxBuffer: 4 * 1024 * 1024,
    })
      .then(({ stdout }) => {
        if (!stdout || stdout.length === 0) {
          return {
            ok: false,
            reason: `ffmpeg runtime probe for ${encoder} produced empty output`,
          }
        }
        encoderProbeSuccessCache.add(cacheKey)
        return { ok: true }
      })
      .catch((err: unknown) => {
        const stderr =
          err && typeof err === 'object' && 'stderr' in err && err.stderr != null
            ? Buffer.isBuffer(err.stderr)
              ? err.stderr.toString('utf-8').trim()
              : String(err.stderr).trim()
            : ''
        const reason = stderr || (err instanceof Error ? err.message : String(err))
        return { ok: false, reason }
      })
      .finally(() => {
        if (inflightEncoderProbes.get(cacheKey) === promise) {
          inflightEncoderProbes.delete(cacheKey)
        }
      })
    pending = promise
    inflightEncoderProbes.set(cacheKey, pending)
  }
  const result = await pending
  return { ...result }
}

export async function probeFfmpegCapabilities(): Promise<{
  available: boolean
  ffprobeAvailable: boolean
  encoders: ExportEncoder[]
}> {
  let available = false
  let ffprobeAvailable = false
  const encoders: ExportEncoder[] = []

  const [ffmpegRes, ffprobeRes] = await Promise.all([
    execFileAsync('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 5000 }).catch(() => null),
    execFileAsync('ffprobe', ['-version'], { timeout: 5000 }).catch(() => null),
  ])

  if (ffmpegRes) {
    const out = String(ffmpegRes.stdout)
    available = true
    const candidates: ExportEncoder[] = []
    if (/\blibx264\b/.test(out)) candidates.push('libx264')
    if (process.platform === 'darwin' && /\bh264_videotoolbox\b/.test(out)) {
      candidates.push('h264_videotoolbox')
    }
    if (candidates.length > 0) {
      const probed = await Promise.all(
        candidates.map(async (encoder) => ({
          encoder,
          result: await probeEncoderRuntime(encoder),
        }))
      )
      for (const { encoder, result } of probed) {
        if (result.ok) {
          encoders.push(encoder)
        }
      }
    }
  }
  ffprobeAvailable = ffprobeRes !== null

  return { available, ffprobeAvailable, encoders }
}

export async function getFreeDiskBytes(dirPath: string): Promise<number | undefined> {
  try {
    const statfs = await fsp.statfs(dirPath)
    return Number(statfs.bavail) * Number(statfs.bsize)
  } catch {
    return undefined
  }
}

export function isNodeSupportedForExport(): { version: string; supported: boolean } {
  const version = process.versions.node
  const major = Number.parseInt(version.split('.')[0] ?? '0', 10)
  return { version, supported: Number.isFinite(major) && major >= 22 }
}

export function computeWorkerBudget(resolution: '1080p' | '4k' = '1080p'): {
  defaultWorkers: number
  maxWorkers: number
} {
  const cpus = Math.max(1, os.cpus().length)
  const maxWorkers = Math.min(8, Math.max(1, cpus - 1))
  const cpuDefault = Math.min(4, Math.max(1, Math.floor((cpus - 1) / 2)))
  const perWorkerBytes =
    resolution === '4k' ? 4.0 * 1024 * 1024 * 1024 : 1.5 * 1024 * 1024 * 1024
  const ramCap = Math.max(1, Math.floor(os.totalmem() / perWorkerBytes))
  let defaultWorkers = Math.min(maxWorkers, cpuDefault, ramCap)

  const envRaw = process.env.FERMATA_EXPORT_WORKERS?.trim()
  if (envRaw) {
    const parsed = Number.parseInt(envRaw, 10)
    if (Number.isInteger(parsed) && parsed >= 1) {
      defaultWorkers = Math.min(maxWorkers, parsed)
    }
  }

  return { defaultWorkers, maxWorkers }
}

export interface ProbeExportHealthResult {
  health: ExportHealth
  browser: DiscoveredBrowser
}

const inflightHealthProbes = new Map<string, Promise<ProbeExportHealthResult>>()

async function runExportHealthProbe(
  webRoot: string,
  checkPlaywright: () => Promise<{ ok: true } | { ok: false; reason: string }>
): Promise<ProbeExportHealthResult> {
  const node = isNodeSupportedForExport()
  const [playwrightCheck, browser, ffmpeg] = await Promise.all([
    checkPlaywright(),
    discoverBrowser(),
    probeFfmpegCapabilities(),
  ])
  const problems: Array<{ code: string; message: string }> = []

  if (!node.supported) {
    problems.push({
      code: 'NODE_UNSUPPORTED',
      message: `Node.js 22+ is required for background video export (current: ${node.version}).`,
    })
  }
  if (!playwrightCheck.ok) {
    problems.push({
      code: 'BROWSER_NOT_FOUND',
      message: `Optional dependency "playwright-core" failed to load (${playwrightCheck.reason}). Run \`npm install\` in web/ (without --omit=optional) to enable background video export.`,
    })
  } else if (!browser.available) {
    problems.push({
      code: 'BROWSER_NOT_FOUND',
      message:
        'No Chromium-based browser found. Install Google Chrome, Edge, Chromium, or set FERMATA_BROWSER_PATH.',
    })
  }
  if (!ffmpeg.available) {
    problems.push({
      code: 'FFMPEG_NOT_FOUND',
      message: 'ffmpeg not found in PATH. Install ffmpeg (e.g. brew install ffmpeg).',
    })
  } else if (!ffmpeg.ffprobeAvailable) {
    problems.push({
      code: 'FFPROBE_NOT_FOUND',
      message: 'ffprobe not found in PATH alongside ffmpeg.',
    })
  } else if (ffmpeg.encoders.length === 0) {
    problems.push({
      code: 'ENCODER_UNAVAILABLE',
      message: 'ffmpeg lacks H.264 encoder support (libx264 or h264_videotoolbox).',
    })
  }

  let writable = false
  let displayDirectory = 'recordings/exports'
  let freeBytes: number | undefined

  try {
    const paths = await resolveExportPathsAsync(webRoot)
    displayDirectory = paths.displayDirectory
    await fsp.mkdir(paths.exportsDir, { recursive: true })
    await fsp.access(paths.exportsDir, fs.constants.W_OK)
    writable = true
    freeBytes = await getFreeDiskBytes(paths.exportsDir)
  } catch (err) {
    writable = false
    problems.push({
      code: 'OUTPUT_NOT_WRITABLE',
      message: err instanceof Error ? err.message : 'Export output directory is not writable.',
    })
  }

  const browserReady = playwrightCheck.ok && browser.available
  const available =
    node.supported &&
    browserReady &&
    ffmpeg.available &&
    ffmpeg.ffprobeAvailable &&
    ffmpeg.encoders.length > 0 &&
    writable

  const workers = computeWorkerBudget('1080p')

  const health: ExportHealth = {
    available,
    node,
    browser: {
      available: browserReady,
      name: browser.name,
      source: browser.source,
      version: browser.version,
    },
    ffmpeg,
    output: {
      writable,
      displayDirectory,
      freeBytes,
    },
    workers,
    limits: { ...EXPORT_LIMITS },
    problems,
  }

  return { health, browser }
}

/**
 * Probe host export capabilities asynchronously off the Node event loop.
 * Concurrent calls for the same `webRoot` share a single in-flight probe.
 */
export function probeExportHealth(
  webRoot: string,
  opts?: { checkPlaywright?: () => Promise<{ ok: true } | { ok: false; reason: string }> }
): Promise<ProbeExportHealthResult> {
  if (opts?.checkPlaywright) {
    return runExportHealthProbe(webRoot, opts.checkPlaywright)
  }
  const key = path.resolve(webRoot)
  let shared = inflightHealthProbes.get(key)
  if (!shared) {
    shared = runExportHealthProbe(webRoot, checkPlaywrightCoreLoadable).finally(() => {
      if (inflightHealthProbes.get(key) === shared) {
        inflightHealthProbes.delete(key)
      }
    })
    inflightHealthProbes.set(key, shared)
  }
  return shared.then((res) => ({
    browser: { ...res.browser },
    health: {
      ...res.health,
      node: { ...res.health.node },
      browser: { ...res.health.browser },
      ffmpeg: { ...res.health.ffmpeg, encoders: [...res.health.ffmpeg.encoders] },
      output: { ...res.health.output },
      ...(res.health.workers ? { workers: { ...res.health.workers } } : {}),
      limits: { ...res.health.limits },
      problems: res.health.problems.map((p) => ({ ...p })),
    },
  }))
}
