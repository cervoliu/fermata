import fs from 'node:fs'
import path from 'node:path'
import type { AlignmentPoint, ScoreEdition, ScoreScrollMode } from '../../src/core/types'
import type {
  CliPrepBuildInput,
  CliPrepBuildResult,
  CliPrepInspectResult,
  CondensationTransitionMode,
  ExportEditorialSettings,
  ExportPresetId,
  FermataCliPrepBridge,
  RenderSessionSnapshot,
  ScrollFramingMode,
} from '../../src/export/contracts'
import type { LocaleCode } from '../../src/i18n/types'
import {
  isValidAlignmentPoints,
  isValidGlobalDelayMs,
  isValidOverrideSegments,
  lookupCachedMovementAlignment,
} from '../alignCache'
import {
  loadEffectiveWorkAlignment,
  resolveCanonicalWorkAudioRefFromDiskPath,
} from '../workAlignment'
import { isAllowedCaptureRequestUrl } from './browserDriver'
import type { DiscoveredBrowser } from './capabilities'
import { sha256FileAsync } from './checkpointStore'
import { ffprobeAudioFile } from './validation'

export interface PrepareMovementSessionParams {
  webRoot: string
  serverOrigin: string
  browser: DiscoveredBrowser
  workId: string
  movementId: string
  locale: LocaleCode
  presetId: Exclude<ExportPresetId, 'workbench-current'>
  editionOverride?: ScoreEdition
  modeOverride?: ScoreScrollMode
  scrollFramingOverride?: ScrollFramingMode
  condensationOverride?: CondensationTransitionMode
  editorial?: ExportEditorialSettings
  audioPath?: string
  alignmentPath?: string
  recordingLabel?: string
  alignCacheRoot?: string
  signal?: AbortSignal
}

export interface PreparedCliMovementResult {
  snapshot: RenderSessionSnapshot
  displayXml: string
  resolvedEdition: ScoreEdition
  resolvedMode: ScoreScrollMode
  audioPath?: string
}

interface ParsedAlignmentFile {
  label?: string
  durationSec?: number
  globalDelayMs?: number
  points: AlignmentPoint[]
  segments?: Array<[number, number]>
}

function readExplicitAlignmentFile(filePath: string): ParsedAlignmentFile {
  const resolved = path.resolve(filePath)
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf-8')) as Record<string, unknown>
  const points = Array.isArray(raw) ? raw : raw.points
  if (!isValidAlignmentPoints(points)) {
    throw new Error(`Alignment file "${resolved}" does not contain valid monotonic alignment points.`)
  }
  const globalDelayMs =
    typeof raw.globalDelayMs === 'number' && isValidGlobalDelayMs(raw.globalDelayMs)
      ? raw.globalDelayMs
      : 0
  const durationSec =
    typeof raw.durationSec === 'number' && Number.isFinite(raw.durationSec) && raw.durationSec > 0
      ? raw.durationSec
      : undefined
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : undefined
  const rawSegs = Array.isArray(raw) ? undefined : raw.segments
  if (rawSegs !== undefined && (!isValidOverrideSegments(rawSegs) || rawSegs === null)) {
    throw new Error(`Alignment file "${resolved}" contains invalid repeat segments.`)
  }
  return {
    label,
    durationSec,
    globalDelayMs,
    points,
    ...(rawSegs ? { segments: rawSegs } : {}),
  }
}

/**
 * Two-step headless browser preparation transaction for CLI & batch runs:
 * 1. Node probes & hashes local audio (never passing audio bytes through Playwright).
 * 2. Short-lived Chromium page loads movement + locale overlays and returns raw study `musicXml` SHA-256.
 * 3. Node resolves recording alignment by single ownership:
 *    explicit `--alignment` > canonical work recording (`alignments/<stem>.json` + `.override.json`) > `pipeline/cache` (for external audio only).
 * 4. Browser runs exact `resolveDisplayMusicXml` + preset expansion + snapshot construction.
 * 5. Preparation Chromium closes immediately before any render worker launches.
 */
export async function prepareMovementSessionViaBrowser(
  params: PrepareMovementSessionParams
): Promise<PreparedCliMovementResult> {
  if (params.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  if (!params.browser.available || !params.browser.executablePath) {
    throw new Error('No compatible Chromium browser available for headless preparation.')
  }

  // Step 1: Validate & hash local audio in Node before launching Chromium
  let resolvedAudioPath: string | undefined
  let audioSha256: string | undefined
  let audioDurationSec: number | undefined
  if (params.audioPath) {
    resolvedAudioPath = path.resolve(params.audioPath)
    if (!fs.existsSync(resolvedAudioPath)) {
      throw new Error(`Audio file not found: ${resolvedAudioPath}`)
    }
    const [probe, sha] = await Promise.all([
      ffprobeAudioFile(resolvedAudioPath),
      sha256FileAsync(resolvedAudioPath, params.signal),
    ])
    if (!probe.ok) {
      throw new Error(`Invalid audio file "${resolvedAudioPath}": ${probe.message}`)
    }
    audioDurationSec = probe.durationSec
    audioSha256 = sha
  }

  const explicitAlign = params.alignmentPath
    ? readExplicitAlignmentFile(params.alignmentPath)
    : null

  const playwright = await import('playwright-core')
  const allowedOrigin = new URL(params.serverOrigin).origin

  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: params.browser.executablePath,
    chromiumSandbox: true,
    timeout: 25_000,
  })

  const onAbort = () => {
    void browser.close().catch(() => {})
  }
  params.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    if (params.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      serviceWorkers: 'block',
    })
    await context.route('**/*', async (route) => {
      const reqUrl = route.request().url()
      if (!isAllowedCaptureRequestUrl(reqUrl, allowedOrigin)) {
        await route.abort('blockedbyclient')
        return
      }
      await route.continue()
    })

    const page = await context.newPage()
    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await page.goto(`${allowedOrigin}/?cliPrep=1`, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    })
    await page.waitForFunction(
      () => Boolean((globalThis as { __fermataPrep?: FermataCliPrepBridge }).__fermataPrep),
      undefined,
      { timeout: 15_000 }
    )

    // Step 2: Inspect movement & obtain raw study XML SHA-256
    const inspected = (await page.evaluate(
      (inp) => (globalThis as { __fermataPrep?: FermataCliPrepBridge }).__fermataPrep!.inspectMovement(inp),
      {
        workBaseUrl: `/works/${encodeURIComponent(params.workId)}`,
        movementId: params.movementId,
        locale: params.locale,
      }
    )) as CliPrepInspectResult

    if (params.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }

    // Step 3: Resolve recording alignment in Node (single alignment owner: explicit > canonical work dir > pipeline/cache for ad-hoc audio)
    let recordingOverride: CliPrepBuildInput['recordingOverride']
    if (resolvedAudioPath && audioSha256 && audioDurationSec !== undefined) {
      const audioStem = path.basename(resolvedAudioPath, path.extname(resolvedAudioPath))
      if (explicitAlign) {
        recordingOverride = {
          id: `cli-${audioSha256.slice(0, 12)}`,
          label: params.recordingLabel || explicitAlign.label || audioStem,
          durationSec: audioDurationSec,
          globalDelayMs: explicitAlign.globalDelayMs ?? 0,
          audioSha256,
          points: explicitAlign.points,
          ...(explicitAlign.segments ? { segments: explicitAlign.segments } : {}),
          syncState: 'reviewed',
        }
      } else {
        const canonicalRef = resolveCanonicalWorkAudioRefFromDiskPath(
          params.webRoot,
          inspected.workId,
          inspected.movementId,
          resolvedAudioPath
        )
        if (canonicalRef) {
          // Canonical work recordings are owned exclusively by the work directory (never fall back to pipeline/cache).
          const effective = await loadEffectiveWorkAlignment(params.webRoot, canonicalRef)
          if (effective.state !== 'ready') {
            throw new Error(
              effective.state === 'conflict'
                ? `Invalid work alignment for "${canonicalRef.workId}/${canonicalRef.movementId}/${canonicalRef.fileName}": ${effective.reason}`
                : `No alignment found in work directory for "${canonicalRef.workId}/${canonicalRef.movementId}/${canonicalRef.fileName}". Align the recording in Fermata workbench or run align_audio.py first.`
            )
          }
          if (effective.warning) {
            throw new Error(
              `Cannot export "${canonicalRef.workId}/${canonicalRef.movementId}/${canonicalRef.fileName}": ${effective.warning}`
            )
          }
          recordingOverride = {
            id: effective.alignment.recordingId || audioStem,
            label: params.recordingLabel || effective.alignment.label || audioStem,
            durationSec: effective.alignment.durationSec,
            globalDelayMs: effective.alignment.globalDelayMs ?? 0,
            audioSha256,
            points: effective.alignment.points,
            ...(effective.alignment.segments ? { segments: effective.alignment.segments } : {}),
            syncState: effective.hasOverride ? 'reviewed' : 'synced',
          }
        } else {
          const cached = lookupCachedMovementAlignment({
            webRoot: params.webRoot,
            workId: inspected.workId,
            movementId: inspected.movementId,
            scoreSha256: inspected.studyXmlSha256,
            audioSha256,
            cacheRootOverride: params.alignCacheRoot,
          })
          if (!cached.hit) {
            throw new Error(
              `No cached alignment found in pipeline/cache for "${inspected.workId}/${inspected.movementId}" and "${path.basename(resolvedAudioPath)}" (cacheKey=${cached.cacheKey}). Pass --alignment <file.json> or align the recording in Fermata workbench first.`
            )
          }
          recordingOverride = {
            id: cached.alignment.recordingId || `cli-${audioSha256.slice(0, 12)}`,
            label: params.recordingLabel || cached.alignment.label || audioStem,
            durationSec: audioDurationSec,
            globalDelayMs: cached.alignment.globalDelayMs ?? 0,
            audioSha256,
            points: cached.alignment.points,
            ...(cached.alignment.segments ? { segments: cached.alignment.segments } : {}),
            syncState: cached.hasOverride ? 'reviewed' : 'synced',
          }
        }
      }
    }

    // Step 4: Normalize display MusicXML & build canonical schemaVersion 3 snapshot inside browser
    const buildInput: CliPrepBuildInput = {
      presetId: params.presetId,
      locale: params.locale,
      editionOverride: params.editionOverride,
      modeOverride: params.modeOverride,
      scrollFramingOverride: params.scrollFramingOverride,
      condensationOverride: params.condensationOverride,
      editorial: params.editorial,
      recordingOverride,
    }
    const built = (await page.evaluate(
      (inp) => (globalThis as { __fermataPrep?: FermataCliPrepBridge }).__fermataPrep!.buildSession(inp),
      buildInput
    )) as CliPrepBuildResult

    if (pageErrors.length > 0 && !built?.snapshot) {
      throw new Error(`Headless prep page error: ${pageErrors[pageErrors.length - 1]}`)
    }

    return {
      ...built,
      audioPath: resolvedAudioPath,
    }
  } finally {
    params.signal?.removeEventListener('abort', onAbort)
    await browser.close().catch(() => {})
  }
}
