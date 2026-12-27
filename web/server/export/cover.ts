import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { WorkManifest } from '../../src/core/types'
import type { CoverCardSpec, ExportResolution } from '../../src/export/contracts'
import { buildCoverCardSpec, resolveSharedWorkRecordingCredit } from '../../src/export/presets'
import type { LocaleCode, MovementLocaleOverlay, WorkLocaleOverlay } from '../../src/i18n/types'
import { isSafeWorkId, resolveSafeWorkAssetFile } from '../workPaths'
import { captureCoverPagePng } from './browserDriver'
import { discoverBrowser } from './capabilities'
import { resolveExportPaths } from './outputStore'
import { startStandaloneRenderServer } from './standaloneServer'

export function deriveCoverFilename(mp4Filename: string): string {
  return mp4Filename.replace(/\.mp4$/i, '') + '.cover.png'
}

export function writeCoverPngAtomically(targetPath: string, png: Buffer) {
  const temp = `${targetPath}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temp, png)
    fs.renameSync(temp, targetPath)
  } finally {
    fs.rmSync(temp, { force: true })
  }
  return { filename: path.basename(targetPath), path: targetPath, bytes: png.length }
}

interface CoverSource {
  workId: string
  movementId?: string
  locale: LocaleCode
  recordingCredit?: string
}

export function resolveWorkCoverCard(webRoot: string, source: CoverSource): CoverCardSpec {
  const { workId, movementId, locale, recordingCredit } = source
  const manifest = resolveSafeWorkAssetFile(webRoot, `${workId}/work.json`)
  if (!isSafeWorkId(workId) || !manifest) throw new Error(`Work "${workId}" not found.`)
  const work: WorkManifest = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  const movement = work.movements.find((m) => m.id === movementId)
  if (movementId !== undefined && (!isSafeWorkId(movementId) || !movement)) {
    throw new Error(`Movement "${movementId}" not found in work "${workId}".`)
  }

  function optionalJson<T>(relative: string): T | undefined {
    const file = resolveSafeWorkAssetFile(webRoot, `${workId}/${relative}`)
    if (!file) return
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return undefined
    }
  }

  const localized = locale !== 'en' && work.locales?.includes(locale)
  const overlay = localized ? optionalJson<WorkLocaleOverlay>(`i18n/${locale}.json`) : undefined
  const movementOverlay = localized && movement
    ? optionalJson<MovementLocaleOverlay>(`movements/${movement.id}/i18n/${locale}.json`)
    : undefined
  let credit = recordingCredit
  if (credit === undefined) {
    const workDir = path.dirname(manifest)
    const labels = (movement ? [movement] : work.movements).map((m) => {
      if (!isSafeWorkId(m.id)) return ''
      const relative = `movements/${m.id}/alignments`
      let entries: fs.Dirent[]
      try {
        const dir = fs.realpathSync(path.join(workDir, relative))
        if (!dir.startsWith(workDir + path.sep)) return ''
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return ''
      }
      const files = entries.filter((entry) => {
        const name = entry.name.toLowerCase()
        return entry.isFile() && name.endsWith('.json') &&
          name !== 'demo.alignment.json' && !name.endsWith('.override.json')
      })
      if (files.length !== 1) return ''
      const label = optionalJson<{ label?: string }>(`${relative}/${files[0].name}`)?.label
      return typeof label === 'string' ? label.trim() : ''
    })
    credit = labels.every(Boolean) ? resolveSharedWorkRecordingCredit(labels) : ''
  }
  return buildCoverCardSpec({
    work: {
      title: overlay?.title?.trim() || work.title,
      composer: overlay?.composer?.trim() || work.composer,
    },
    title: movementOverlay?.movement?.title?.trim() || movement?.title || '',
  }, movement ? 'movement' : 'work', credit)
}

export async function generateStandaloneCover(params: CoverSource & {
  webRoot: string
  resolution: ExportResolution
  outDir?: string
  output?: string
}) {
  const { webRoot, workId, movementId, resolution, output } = params
  if (output !== undefined && !/\.png$/i.test(output)) throw new Error('--output must end in .png.')
  const card = resolveWorkCoverCard(webRoot, params)
  const filename = `${workId}${movementId ? '_' + movementId : ''}_${resolution}.cover.png`
  const target = output
    ? path.resolve(params.outDir ?? '.', output)
    : path.resolve(params.outDir ?? resolveExportPaths(webRoot).exportsDir, filename)
  const browser = await discoverBrowser()
  if (!browser.executablePath) throw new Error('No compatible Chromium browser available for cover capture.')
  const server = await startStandaloneRenderServer({ webRoot })
  const deviceScaleFactor = resolution === '4k' ? 2 : 1
  try {
    const png = await captureCoverPagePng({
      browserPath: browser.executablePath, origin: server.origin, card, deviceScaleFactor,
    })
    fs.mkdirSync(path.dirname(target), { recursive: true })
    return {
      workId, movementId, scope: card.scope, resolution,
      width: 1920 * deviceScaleFactor, height: 1080 * deviceScaleFactor,
      ...writeCoverPngAtomically(target, png), card,
    }
  } finally {
    await server.close()
  }
}
