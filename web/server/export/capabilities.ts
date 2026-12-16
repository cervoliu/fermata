import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ExportEncoder, ExportHealth } from '../../src/export/contracts'
import { resolveExportPaths } from './outputStore'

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

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

function resolveInPath(binName: string): string | null {
  const pathEnv = process.env.PATH ?? ''
  const sep = process.platform === 'win32' ? ';' : ':'
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue
    const candidate = path.join(dir, binName)
    if (isExecutableFile(candidate)) return candidate
  }
  return null
}

function findPlaywrightCachedChromium(): string | null {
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
    if (!fs.existsSync(root)) continue
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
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
        if (isExecutableFile(c)) return c
      }
    }
  }
  return null
}

function readBrowserVersion(executablePath: string): string | undefined {
  if (process.platform === 'win32') return undefined
  try {
    const out = execFileSync(executablePath, ['--version'], {
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf-8').trim()
    return out || undefined
  } catch {
    return undefined
  }
}

export function discoverBrowser(): DiscoveredBrowser {
  // 1. Explicit env override
  const envPath = process.env.FERMATA_BROWSER_PATH?.trim()
  if (envPath && isExecutableFile(envPath)) {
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
      version: readBrowserVersion(envPath),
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
            { path: resolveInPath('google-chrome'), name: 'chrome' },
            { path: resolveInPath('google-chrome-stable'), name: 'chrome' },
            { path: resolveInPath('microsoft-edge'), name: 'msedge' },
            { path: resolveInPath('chromium'), name: 'chromium' },
            { path: resolveInPath('chromium-browser'), name: 'chromium' },
          ]

  for (const cand of installedCandidates) {
    if (cand.path && isExecutableFile(cand.path)) {
      return {
        available: true,
        executablePath: cand.path,
        name: cand.name,
        source: 'installed',
        version: readBrowserVersion(cand.path),
      }
    }
  }

  // 3. Playwright local cache (never downloads)
  const cached = findPlaywrightCachedChromium()
  if (cached) {
    return {
      available: true,
      executablePath: cached,
      name: 'chromium',
      source: 'cache',
      version: readBrowserVersion(cached),
    }
  }

  return { available: false }
}

export function probeFfmpegCapabilities(): {
  available: boolean
  ffprobeAvailable: boolean
  encoders: ExportEncoder[]
} {
  let available = false
  let ffprobeAvailable = false
  const encoders: ExportEncoder[] = []

  try {
    const out = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], {
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf-8')
    available = true
    if (/\blibx264\b/.test(out)) encoders.push('libx264')
    if (process.platform === 'darwin' && /\bh264_videotoolbox\b/.test(out)) {
      encoders.push('h264_videotoolbox')
    }
  } catch {
    available = false
  }

  try {
    execFileSync('ffprobe', ['-version'], {
      timeout: 5000,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    ffprobeAvailable = true
  } catch {
    ffprobeAvailable = false
  }

  return { available, ffprobeAvailable, encoders }
}

export function getFreeDiskBytes(dirPath: string): number | undefined {
  try {
    const statfs = fs.statfsSync(dirPath)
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

export function probeExportHealth(webRoot: string): {
  health: ExportHealth
  browser: DiscoveredBrowser
} {
  const node = isNodeSupportedForExport()
  const browser = discoverBrowser()
  const ffmpeg = probeFfmpegCapabilities()
  const problems: Array<{ code: string; message: string }> = []

  if (!node.supported) {
    problems.push({
      code: 'NODE_UNSUPPORTED',
      message: `Node.js 22+ is required for background video export (current: ${node.version}).`,
    })
  }
  if (!browser.available) {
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
    const paths = resolveExportPaths(webRoot)
    displayDirectory = paths.displayDirectory
    fs.mkdirSync(paths.exportsDir, { recursive: true })
    fs.accessSync(paths.exportsDir, fs.constants.W_OK)
    writable = true
    freeBytes = getFreeDiskBytes(paths.exportsDir)
  } catch (err) {
    writable = false
    problems.push({
      code: 'OUTPUT_NOT_WRITABLE',
      message: err instanceof Error ? err.message : 'Export output directory is not writable.',
    })
  }

  const available =
    node.supported &&
    browser.available &&
    ffmpeg.available &&
    ffmpeg.ffprobeAvailable &&
    ffmpeg.encoders.length > 0 &&
    writable

  const health: ExportHealth = {
    available,
    node,
    browser: {
      available: browser.available,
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
    limits: { ...EXPORT_LIMITS },
    problems,
  }

  return { health, browser }
}
