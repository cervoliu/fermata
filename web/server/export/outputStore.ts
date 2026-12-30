import fs from 'node:fs'
import path from 'node:path'
import type { ExportFps, ExportResolution, ExportScope } from '../../src/export/contracts'
import { expandHome, readEnvLocalValue } from '../envLocal'
import { resolveExternalWorksDir } from '../worksPlugin'

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const FERMATA_STAGING_PREFIX = '.fermata-tmp-'

/**
 * Resolve symlinks on the deepest existing ancestor so overlap checks cannot be bypassed via symlinks.
 */
function canonicalizePath(targetPath: string): string {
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

function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function resolveExportPaths(webRoot: string) {
  const repoRoot = path.resolve(webRoot, '..')
  const rawOverride = process.env.FERMATA_EXPORTS_DIR ?? readEnvLocalValue(webRoot, 'FERMATA_EXPORTS_DIR')
  const exportsDir = canonicalizePath(
    rawOverride ? expandHome(rawOverride) : path.resolve(repoRoot, 'recordings', 'exports')
  )
  const externalWorks = resolveExternalWorksDir(webRoot)

  const publicDir = canonicalizePath(path.resolve(webRoot, 'public'))
  const webSrcDir = canonicalizePath(path.resolve(webRoot, 'src'))
  const webDistDir = canonicalizePath(path.resolve(webRoot, 'dist'))
  const realExternalWorks = externalWorks ? canonicalizePath(externalWorks) : null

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

  return {
    exportsDir,
    stateDir: canonicalizePath(path.resolve(repoRoot, '.fermata-export-state')),
  }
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

export function getStagingPartPath(exportsDir: string, jobId: string): string {
  const safeId = sanitizeSlugSegment(jobId, 'job', 48)
  return path.join(exportsDir, `${FERMATA_STAGING_PREFIX}${safeId}.mp4.part`)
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
