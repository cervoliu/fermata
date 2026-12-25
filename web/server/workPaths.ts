import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { MeterSpec } from '../src/core/types'
import { expandHome, readEnvLocalValue } from './envLocal'

const SAFE_ID_RE = /^[a-z0-9_-]{1,64}$/i

export const WORK_AUDIO_MIME_TYPES: Record<string, string> = {
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.aac': 'audio/aac',
}

export const WORK_ASSET_MIME_TYPES: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.musicxml': 'application/xml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.mxl': 'application/vnd.recordare.musicxml',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  ...WORK_AUDIO_MIME_TYPES,
}

const fileShaCache = new Map<string, { mtimeMs: number; size: number; sha256: string }>()

export function isSafeWorkId(id: string): boolean {
  return SAFE_ID_RE.test(id)
}

export function isReservedRecordingStem(stem: string): boolean {
  const lower = stem.toLowerCase()
  return lower.endsWith('.override') || lower.endsWith('.alignment')
}

export function isSafeWorkAudioFileName(fileName: string): boolean {
  if (!fileName || fileName.length > 255) return false
  if (fileName.startsWith('.') || fileName.startsWith('_')) return false
  if (
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('\0') ||
    fileName.includes('..')
  ) {
    return false
  }
  const ext = path.extname(fileName).toLowerCase()
  if (!Object.prototype.hasOwnProperty.call(WORK_AUDIO_MIME_TYPES, ext)) return false
  const stem = fileName.slice(0, -ext.length)
  return stem.length > 0 && !stem.startsWith('.') && !isReservedRecordingStem(stem)
}

export function getAudioFileStem(fileName: string): string {
  const ext = path.extname(fileName)
  return fileName.slice(0, -ext.length)
}

export async function sha256WorkFileCached(
  filePath: string
): Promise<{ sha256: string; size: number }> {
  const stat = fs.statSync(filePath)
  const cached = fileShaCache.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return { sha256: cached.sha256, size: stat.size }
  }
  const sha256 = await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('data', (chunk: Buffer) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
  fileShaCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, sha256 })
  return { sha256, size: stat.size }
}

export function resolveExternalWorksDir(webRoot: string): string | null {
  const raw = process.env.FERMATA_WORKS_DIR ?? readEnvLocalValue(webRoot, 'FERMATA_WORKS_DIR')
  if (!raw) return null
  const resolved = path.resolve(expandHome(raw))
  return fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() ? resolved : null
}

function isInsideDir(targetPath: string, rootDir: string): boolean {
  const normTarget = path.resolve(targetPath)
  const normRoot = path.resolve(rootDir)
  return normTarget === normRoot || normTarget.startsWith(normRoot + path.sep)
}

export function getCanonicalBundledWorkRoots(webRoot: string): string[] {
  const out: string[] = []
  for (const raw of [
    path.resolve(webRoot, 'public', 'works'),
    path.resolve(webRoot, 'dist', 'works'),
  ]) {
    out.push(raw)
    try {
      const real = fs.realpathSync(raw)
      if (real !== raw) out.push(real)
    } catch {
      // Directory may not exist
    }
  }
  return out
}

export function resolveSafeExternalWorkFile(externalDir: string, relPath: string): string | null {
  const firstSeg = relPath.split('/')[0]
  if (!firstSeg || !SAFE_ID_RE.test(firstSeg)) {
    return null
  }
  const workRoot = path.resolve(externalDir, firstSeg)
  if (!workRoot.startsWith(externalDir + path.sep) || !fs.existsSync(workRoot)) {
    return null
  }
  const target = path.resolve(externalDir, relPath)
  try {
    const workRootStat = fs.lstatSync(workRoot)
    if (workRootStat.isSymbolicLink() || !workRootStat.isDirectory()) return null
    const realWorkRoot = fs.realpathSync(workRoot)
    const lstat = fs.lstatSync(target)
    if (lstat.isSymbolicLink() || !lstat.isFile()) return null
    const realTarget = fs.realpathSync(target)
    if (!realTarget.startsWith(realWorkRoot + path.sep)) return null
    return realTarget
  } catch {
    return null
  }
}

export function resolveWorkDir(webRoot: string, workId: string): string | null {
  if (!SAFE_ID_RE.test(workId)) return null
  const roots: string[] = []
  const external = resolveExternalWorksDir(webRoot)
  if (external) roots.push(external)
  roots.push(path.resolve(webRoot, 'public', 'works'))
  roots.push(path.resolve(webRoot, 'dist', 'works'))

  for (const root of roots) {
    const candidate = path.resolve(root, workId)
    if (
      candidate.startsWith(root + path.sep) &&
      fs.existsSync(path.join(candidate, 'work.json'))
    ) {
      return candidate
    }
  }
  return null
}

/**
 * Verify that `workDir` is a non-symlink directory strictly inside `FERMATA_WORKS_DIR`
 * and strictly outside bundled `public/works` and `dist/works`.
 */
export function resolveWritableExternalWorkDir(webRoot: string, workId: string): string | null {
  const externalDir = resolveExternalWorksDir(webRoot)
  if (!externalDir) return null
  const workDir = resolveWorkDir(webRoot, workId)
  if (!workDir) return null
  try {
    const realExternal = fs.realpathSync(externalDir)
    const workStat = fs.lstatSync(workDir)
    if (workStat.isSymbolicLink() || !workStat.isDirectory()) return null
    const realWork = fs.realpathSync(workDir)
    if (!realWork.startsWith(realExternal + path.sep)) return null
    for (const bundledRoot of getCanonicalBundledWorkRoots(webRoot)) {
      if (isInsideDir(realWork, bundledRoot)) return null
    }
    return realWork
  } catch {
    return null
  }
}

export function resolveSafeWorkAssetFile(webRoot: string, relPath: string): string | null {
  const firstSeg = relPath.split('/')[0]
  if (!firstSeg || !SAFE_ID_RE.test(firstSeg)) {
    return null
  }
  // Select the single authoritative work root once (external > public/works > dist/works)
  // and never fall through to another root when an asset is absent in the selected work.
  const workDir = resolveWorkDir(webRoot, firstSeg)
  if (!workDir) {
    return null
  }
  return resolveSafeExternalWorkFile(path.dirname(workDir), relPath)
}

export function resolveSafeWorkAudioFile(
  webRoot: string,
  workId: string,
  movementId: string,
  fileName: string
): string | null {
  if (!isSafeWorkId(workId) || !isSafeWorkId(movementId) || !isSafeWorkAudioFileName(fileName)) {
    return null
  }
  const workDir = resolveWorkDir(webRoot, workId)
  if (!workDir) return null
  try {
    const realWork = fs.realpathSync(workDir)
    const audioDir = path.join(realWork, 'movements', movementId, 'audio')
    const dirStat = fs.lstatSync(audioDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null
    const realAudioDir = fs.realpathSync(audioDir)
    if (!realAudioDir.startsWith(realWork + path.sep)) return null
    const target = path.resolve(realAudioDir, fileName)
    if (path.dirname(target) !== realAudioDir) return null
    const fileStat = fs.lstatSync(target)
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null
    const realTarget = fs.realpathSync(target)
    if (path.dirname(realTarget) !== realAudioDir) return null
    return realTarget
  } catch {
    return null
  }
}

export function classifyWorkRelativePath(
  relInsideWork: string
): 'public' | 'private-audio' | 'forbidden' {
  const segments = relInsideWork
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s.length > 0 && s !== '.')
  if (segments.includes('..')) return 'forbidden'
  if (segments[0] === 'sources') return 'forbidden'
  if (segments[0] === 'movements' && segments[2] === 'audio') return 'private-audio'
  if (
    segments[0] === 'movements' &&
    segments[2] === 'alignments' &&
    segments.length === 4 &&
    segments[3].toLowerCase().endsWith('.override.json')
  ) {
    return 'forbidden'
  }
  return 'public'
}

export function extractWorkPathFromRequestPathname(
  rawPathname: string,
  webRoot: string
): { kind: 'works-route' | 'bundled-alias'; relPath: string; rootDir?: string } | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    return null
  }
  const normalized = decoded.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  const matchPrefix = (p: string) => {
    if (p.startsWith('/works/')) {
      return { kind: 'works-route' as const, relPath: p.slice('/works/'.length) }
    }
    if (p.startsWith('/public/works/')) {
      return {
        kind: 'bundled-alias' as const,
        relPath: p.slice('/public/works/'.length),
        rootDir: path.resolve(webRoot, 'public', 'works'),
      }
    }
    if (p.startsWith('/dist/works/')) {
      return {
        kind: 'bundled-alias' as const,
        relPath: p.slice('/dist/works/'.length),
        rootDir: path.resolve(webRoot, 'dist', 'works'),
      }
    }
    return null
  }
  const direct = matchPrefix(normalized)
  if (direct && !direct.relPath.startsWith('.')) return direct
  const collapsed = path.posix.normalize(normalized)
  const afterCollapse = matchPrefix(collapsed)
  if (afterCollapse) return afterCollapse
  if (direct) return direct
  if (normalized.startsWith('/@fs/')) {
    const fsPath = path.resolve(normalized.slice('/@fs'.length))
    const roots = [...getCanonicalBundledWorkRoots(webRoot)]
    const externalDir = resolveExternalWorksDir(webRoot)
    if (externalDir) {
      roots.push(path.resolve(externalDir))
      try {
        const realExt = fs.realpathSync(externalDir)
        if (!roots.includes(realExt)) roots.push(realExt)
      } catch {
        // ignore
      }
    }
    for (const root of roots) {
      if (fsPath.startsWith(root + path.sep)) {
        return {
          kind: 'bundled-alias',
          relPath: path.relative(root, fsPath).replace(/\\/g, '/'),
          rootDir: root,
        }
      }
    }
  }
  return null
}

export function readMovementManifestPaths(
  workDir: string,
  movementId: string
): { scoreRelPath: string; alignmentRelPath?: string; meter?: MeterSpec } | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(workDir, 'work.json'), 'utf-8')) as {
      movements?: Array<{
        id?: string
        meter?: MeterSpec
        paths?: { score?: string; alignment?: string }
      }>
    }
    const mvt = manifest.movements?.find((m) => m.id === movementId)
    if (!mvt?.paths?.score || typeof mvt.paths.score !== 'string') return null
    return {
      scoreRelPath: mvt.paths.score,
      ...(typeof mvt.paths.alignment === 'string' && mvt.paths.alignment
        ? { alignmentRelPath: mvt.paths.alignment }
        : {}),
      ...(mvt.meter ? { meter: mvt.meter } : {}),
    }
  } catch {
    return null
  }
}

export async function resolveCanonicalMovementStudyScore(
  webRoot: string,
  workId: string,
  movementId: string
): Promise<{ filePath: string; sha256: string } | null> {
  if (!isSafeWorkId(workId) || !isSafeWorkId(movementId)) return null
  const workDir = resolveWorkDir(webRoot, workId)
  if (!workDir) return null
  const paths = readMovementManifestPaths(workDir, movementId)
  if (!paths) return null
  const safeScorePath = resolveSafeExternalWorkFile(
    path.dirname(workDir),
    `${workId}/movements/${movementId}/${paths.scoreRelPath}`
  )
  if (!safeScorePath) return null
  try {
    const { sha256 } = await sha256WorkFileCached(safeScorePath)
    return { filePath: safeScorePath, sha256 }
  } catch {
    return null
  }
}
