import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { ExportFps, ExportResolution, ExportScope } from '../../src/export/contracts'
import { expandHome, readEnvLocalValue, readEnvLocalValueAsync } from '../envLocal'
import { resolveExternalWorksDir } from '../worksPlugin'

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
export const FERMATA_STAGING_PREFIX = '.fermata-tmp-'

export interface ExportPaths {
  exportsDir: string
  displayDirectory: string
  stateDir: string
  jobsDir: string
  sessionsDir: string
  checkpointsDir: string
}

/**
 * Resolve symlinks on the deepest existing ancestor so overlap checks cannot be bypassed via symlinks.
 */
export function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  const suffixParts: string[] = []
  let cur = resolved
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur)
    if (parent === cur) return resolved
    suffixParts.unshift(path.basename(cur))
    cur = parent
  }
  try {
    const realBase = fs.realpathSync(cur)
    return suffixParts.length > 0 ? path.join(realBase, ...suffixParts) : realBase
  } catch {
    return resolved
  }
}

async function canonicalizePathAsync(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath)
  const suffixParts: string[] = []
  let cur = resolved
  while (true) {
    try {
      const realBase = await fsp.realpath(cur)
      return suffixParts.length > 0 ? path.join(realBase, ...suffixParts) : realBase
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return resolved
      suffixParts.unshift(path.basename(cur))
      cur = parent
    }
  }
}

function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function validateAndBuildExportPaths(params: {
  rawOverride: string | null
  exportsDir: string
  publicDir: string
  webSrcDir: string
  webDistDir: string
  realExternalWorks: string | null
  stateDir: string
  realRepoRoot: string
}): ExportPaths {
  const {
    rawOverride,
    exportsDir,
    publicDir,
    webSrcDir,
    webDistDir,
    realExternalWorks,
    stateDir,
    realRepoRoot,
  } = params

  if (isSameOrInside(exportsDir, publicDir) || isSameOrInside(publicDir, exportsDir)) {
    throw new Error('FERMATA_EXPORTS_DIR must not overlap web/public.')
  }
  if (isSameOrInside(exportsDir, webSrcDir) || isSameOrInside(webSrcDir, exportsDir)) {
    throw new Error('FERMATA_EXPORTS_DIR must not overlap web/src.')
  }
  if (isSameOrInside(exportsDir, webDistDir) || isSameOrInside(webDistDir, exportsDir)) {
    throw new Error('FERMATA_EXPORTS_DIR must not overlap web/dist.')
  }
  if (
    realExternalWorks &&
    (isSameOrInside(exportsDir, realExternalWorks) || isSameOrInside(realExternalWorks, exportsDir))
  ) {
    throw new Error('FERMATA_EXPORTS_DIR must not overlap FERMATA_WORKS_DIR.')
  }

  const displayDirectory = rawOverride
    ? exportsDir
    : path.relative(realRepoRoot, exportsDir) || 'recordings/exports'

  return {
    exportsDir,
    displayDirectory,
    stateDir,
    jobsDir: path.join(stateDir, 'jobs'),
    sessionsDir: path.join(stateDir, 'sessions'),
    checkpointsDir: path.join(stateDir, 'checkpoints'),
  }
}

export function resolveExportPaths(webRoot: string): ExportPaths {
  const repoRoot = path.resolve(webRoot, '..')
  const rawOverride = process.env.FERMATA_EXPORTS_DIR ?? readEnvLocalValue(webRoot, 'FERMATA_EXPORTS_DIR')
  const exportsDir = canonicalizePath(
    rawOverride ? expandHome(rawOverride) : path.resolve(repoRoot, 'recordings', 'exports')
  )
  const externalWorks = resolveExternalWorksDir(webRoot)

  return validateAndBuildExportPaths({
    rawOverride,
    exportsDir,
    publicDir: canonicalizePath(path.resolve(webRoot, 'public')),
    webSrcDir: canonicalizePath(path.resolve(webRoot, 'src')),
    webDistDir: canonicalizePath(path.resolve(webRoot, 'dist')),
    realExternalWorks: externalWorks ? canonicalizePath(externalWorks) : null,
    stateDir: canonicalizePath(path.resolve(repoRoot, '.fermata-export-state')),
    realRepoRoot: canonicalizePath(repoRoot),
  })
}

async function resolveExternalWorksDirAsync(webRoot: string): Promise<string | null> {
  const raw =
    process.env.FERMATA_WORKS_DIR ?? (await readEnvLocalValueAsync(webRoot, 'FERMATA_WORKS_DIR'))
  if (!raw) return null
  const resolved = path.resolve(expandHome(raw))
  try {
    const stat = await fsp.stat(resolved)
    return stat.isDirectory() ? resolved : null
  } catch {
    return null
  }
}

/**
 * Asynchronous counterpart to `resolveExportPaths` for request-time health/admission probes,
 * keeping all `.env.local` reads, `stat`, and `realpath` calls off Vite's event loop.
 */
export async function resolveExportPathsAsync(webRoot: string): Promise<ExportPaths> {
  const repoRoot = path.resolve(webRoot, '..')
  const rawOverride =
    process.env.FERMATA_EXPORTS_DIR ?? (await readEnvLocalValueAsync(webRoot, 'FERMATA_EXPORTS_DIR'))
  const externalWorks = await resolveExternalWorksDirAsync(webRoot)

  const [exportsDir, publicDir, webSrcDir, webDistDir, realExternalWorks, stateDir, realRepoRoot] =
    await Promise.all([
      canonicalizePathAsync(
        rawOverride ? expandHome(rawOverride) : path.resolve(repoRoot, 'recordings', 'exports')
      ),
      canonicalizePathAsync(path.resolve(webRoot, 'public')),
      canonicalizePathAsync(path.resolve(webRoot, 'src')),
      canonicalizePathAsync(path.resolve(webRoot, 'dist')),
      externalWorks ? canonicalizePathAsync(externalWorks) : Promise.resolve(null),
      canonicalizePathAsync(path.resolve(repoRoot, '.fermata-export-state')),
      canonicalizePathAsync(repoRoot),
    ])

  return validateAndBuildExportPaths({
    rawOverride,
    exportsDir,
    publicDir,
    webSrcDir,
    webDistDir,
    realExternalWorks,
    stateDir,
    realRepoRoot,
  })
}

export function ensureExportDirs(paths: ExportPaths): void {
  fs.mkdirSync(paths.exportsDir, { recursive: true })
  fs.mkdirSync(paths.jobsDir, { recursive: true })
  fs.mkdirSync(paths.sessionsDir, { recursive: true })
  fs.mkdirSync(paths.checkpointsDir, { recursive: true })
}

export function sanitizeSlugSegment(raw: string, fallback: string, maxLen = 48): string {
  const stripped = raw
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^[.\-_]+|[.\-_]+$/g, '')
    .slice(0, maxLen)
  if (!stripped || stripped === '.' || stripped === '..' || WINDOWS_RESERVED_RE.test(stripped)) {
    return fallback
  }
  return stripped
}

export function buildExportFilename(params: {
  workTitle: string
  filenameLabel?: string
  scope: ExportScope
  resolution: ExportResolution
  fps: ExportFps
  jobId: string
  scopeTagOverride?: string
}): string {
  const baseTitle = sanitizeSlugSegment(params.filenameLabel || params.workTitle, 'fermata-score', 52)
  const scopeTag =
    params.scopeTagOverride ??
    (params.scope.kind === 'full'
      ? 'full'
      : params.scope.kind === 'preview'
        ? `preview-${Math.floor(params.scope.startSec)}s`
        : `m${params.scope.firstMeasure}-${params.scope.lastMeasure}`)
  const rawId = sanitizeSlugSegment(params.jobId.replace(/^exp_/, ''), 'render', 48)
  // Preserve full run + item suffix (e.g. mxqq2us8_b2677d6a_i000) without lossy prefix truncation
  const shortId =
    rawId.length <= 28 ? rawId : `${rawId.slice(0, 14)}-${rawId.slice(-13)}`
  return `${baseTitle}_${scopeTag}_${params.resolution}${params.fps}_${shortId}.mp4`
}

export function buildContentDisposition(filename: string): string {
  const asciiSafe =
    filename
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\;]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+(?=\.mp4$)/, 'fermata-export') || 'fermata-export.mp4'
  const fallback = asciiSafe.endsWith('.mp4') ? asciiSafe : `${asciiSafe}.mp4`
  const encodedUtf8 = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  )
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodedUtf8}`
}

export function getStagingPartPath(exportsDir: string, jobId: string): string {
  const safeId = sanitizeSlugSegment(jobId, 'job', 48)
  return path.join(exportsDir, `${FERMATA_STAGING_PREFIX}${safeId}.mp4.part`)
}

export function removeStagingPartForJob(exportsDir: string, jobId: string): void {
  const partPath = getStagingPartPath(exportsDir, jobId)
  try {
    if (fs.existsSync(partPath)) {
      fs.unlinkSync(partPath)
    }
  } catch {
    // ignore cleanup failure
  }
}

export function isValidExportFilename(filename: unknown): filename is string {
  return (
    typeof filename === 'string' &&
    filename.length > 0 &&
    filename !== '.' &&
    filename !== '..' &&
    !/[/\\\u0000-\u001f\u007f]/.test(filename) &&
    filename.toLowerCase().endsWith('.mp4')
  )
}

export function publishMp4Atomically(partPath: string, finalPath: string): void {
  const resolvedPart = path.resolve(partPath)
  const resolvedFinal = path.resolve(finalPath)
  const finalName = path.basename(resolvedFinal)
  if (!isValidExportFilename(finalName)) {
    throw new Error(`Invalid export artifact filename: ${finalName}`)
  }
  if (path.dirname(resolvedFinal) !== path.dirname(resolvedPart)) {
    throw new Error('Refusing to publish export artifact outside staging directory.')
  }
  if (fs.existsSync(resolvedFinal)) {
    throw new Error(`Refusing to overwrite existing export artifact: ${finalName}`)
  }
  try {
    fs.linkSync(resolvedPart, resolvedFinal)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOSYS') {
      fs.copyFileSync(resolvedPart, resolvedFinal, fs.constants.COPYFILE_EXCL)
    } else {
      throw err
    }
  }
  try {
    fs.unlinkSync(resolvedPart)
  } catch {
    // Best-effort staging cleanup after atomic publication
  }
}

export function isValidChaptersFilename(filename: unknown): filename is string {
  return (
    typeof filename === 'string' &&
    filename.length > 0 &&
    filename !== '.' &&
    filename !== '..' &&
    !/[/\\\u0000-\u001f\u007f]/.test(filename) &&
    filename.toLowerCase().endsWith('.chapters.txt')
  )
}

export function resolveSafeChaptersPath(exportsDir: string, filename: string): string | null {
  if (!isValidChaptersFilename(filename)) {
    return null
  }
  const candidate = path.resolve(exportsDir, filename)
  try {
    const realRoot = fs.realpathSync(exportsDir)
    const realTarget = fs.realpathSync(candidate)
    if (!realTarget.startsWith(realRoot + path.sep)) return null
    const stat = fs.lstatSync(candidate)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    return realTarget
  } catch {
    return null
  }
}

export function resolveSafeArtifactPath(exportsDir: string, filename: string): string | null {
  if (!isValidExportFilename(filename)) {
    return null
  }
  const candidate = path.resolve(exportsDir, filename)
  try {
    const realRoot = fs.realpathSync(exportsDir)
    const realTarget = fs.realpathSync(candidate)
    if (!realTarget.startsWith(realRoot + path.sep)) return null
    const stat = fs.lstatSync(candidate)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    return realTarget
  } catch {
    return null
  }
}
