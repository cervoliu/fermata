import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { isScoreEdition, SCORE_EDITIONS, type ScoreEdition, type ScoreScrollMode } from '../../src/core/types'
import {
  isKnownExportEncoder,
  type ExportEncoderChoice,
  type ExportFps,
  type ExportPresetId,
  type ExportResolution,
  type ExportScope,
  type ScrollFramingMode,
} from '../../src/export/contracts'
import type { LocaleCode } from '../../src/i18n/types'
import {
  expandWorkMovementsToBatchItems,
  loadBatchManifest,
  runCliBatchOrSingle,
  type BatchItemSpec,
  type BatchOutputSpec,
  type EditorialFlagOverrides,
} from '../export/batchRunner'
import {
  readBundleRenderRecipe,
  type PortableRenderRecipe,
} from '../export/sessionStore'
import { generateStandaloneCover } from '../export/cover'
import { discoverMovementRecordings } from '../workAlignment'
import { getAudioFileStem } from '../workPaths'
import { listWorksCatalog } from '../worksPlugin'

/**
 * Resolve `web/` root relative to this module's location (`dist-cli/fermata-export.mjs` or `server/cli/fermata-export.ts`),
 * completely independent of `process.cwd()`.
 */
export function resolveWebRootFromCliModule(moduleUrl = import.meta.url): string {
  const selfDir = path.dirname(fileURLToPath(moduleUrl))
  if (path.basename(selfDir) === 'dist-cli') {
    return path.resolve(selfDir, '..')
  }
  return path.resolve(selfDir, '..', '..')
}

function parseScopeFlag(raw: string | undefined): ExportScope {
  if (!raw || raw === 'full') return { kind: 'full' }
  const previewMatch = /^preview(?::(\d+(?:\.\d+)?))?$/i.exec(raw)
  if (previewMatch) {
    return { kind: 'preview', startSec: previewMatch[1] ? Number(previewMatch[1]) : 0 }
  }
  const mMatch = /^m?(\d+)-m?(\d+)$/i.exec(raw)
  if (mMatch) {
    return { kind: 'measures', firstMeasure: Number(mMatch[1]), lastMeasure: Number(mMatch[2]) }
  }
  throw new Error(`Invalid --scope "${raw}". Expected "full", "preview[:sec]", or "m1-m16".`)
}

export function parseEditorialFlagOverrides(
  values: Record<string, string | boolean | undefined>
): EditorialFlagOverrides | undefined {
  const noCards = values['no-cards'] === true
  const wantTitle = values['title-card'] === true
  const noTitle = values['no-title-card'] === true
  const wantOutro = values['outro-card'] === true
  const noOutro = values['no-outro-card'] === true

  if (wantTitle && (noTitle || noCards)) {
    throw new Error('Cannot combine --title-card with --no-title-card or --no-cards.')
  }
  if (wantOutro && (noOutro || noCards)) {
    throw new Error('Cannot combine --outro-card with --no-outro-card or --no-cards.')
  }

  const titleCard = wantTitle ? true : noTitle || noCards ? false : undefined
  const outroCard = wantOutro ? true : noOutro || noCards ? false : undefined

  const titleDurationSec =
    typeof values['title-duration'] === 'string'
      ? Number(values['title-duration'])
      : undefined
  if (titleDurationSec !== undefined && (!Number.isFinite(titleDurationSec) || titleDurationSec < 0.5 || titleDurationSec > 15)) {
    throw new Error(`Invalid --title-duration "${String(values['title-duration'])}". Expected 0.5–15 seconds.`)
  }
  const outroDurationSec =
    typeof values['outro-duration'] === 'string'
      ? Number(values['outro-duration'])
      : undefined
  if (outroDurationSec !== undefined && (!Number.isFinite(outroDurationSec) || outroDurationSec < 0.5 || outroDurationSec > 15)) {
    throw new Error(`Invalid --outro-duration "${String(values['outro-duration'])}". Expected 0.5–15 seconds.`)
  }

  const attribution =
    typeof values.attribution === 'string' && values.attribution.trim()
      ? values.attribution.trim()
      : undefined
  const recordingCredit =
    typeof values['recording-credit'] === 'string'
      ? values['recording-credit'].trim()
      : undefined

  if (
    titleCard === undefined &&
    outroCard === undefined &&
    titleDurationSec === undefined &&
    outroDurationSec === undefined &&
    attribution === undefined &&
    recordingCredit === undefined
  ) {
    return undefined
  }

  return {
    ...(titleCard !== undefined ? { titleCard } : {}),
    ...(outroCard !== undefined ? { outroCard } : {}),
    ...(titleDurationSec !== undefined ? { titleDurationSec } : {}),
    ...(outroDurationSec !== undefined ? { outroDurationSec } : {}),
    ...(attribution !== undefined ? { attribution } : {}),
    ...(recordingCredit !== undefined ? { recordingCredit } : {}),
  }
}

function formatHelp(): string {
  return [
    'Usage:',
    '  fermata-export cover --work <id> [--movement <mvt>] [--locale <locale>] [--recording-credit <text>] [--resolution 1080p|4k] [--out-dir <dir>] [--output <file.png>] [--json]',
    '  fermata-export inspect [--work <workId>]',
    '  fermata-export batch --work <workId> --movements <all|m1,m2> [--recording <stem|auto> | --audio-dir <dir> | --silent] [--output <full.mp4> | --split-movements]',
    '  fermata-export batch --manifest <batch.json> [options]',
    '  fermata-export render --work <workId> --movement <mvtId> [--recording <stem|auto> | --silent] [options]',
    '  fermata-export render --bundle <dir> [options]',
    '  fermata-export resume --run <runId> [--state-dir <dir>]',
    '',
    'Default behavior:',
    '  - `batch --work <id> --movements <all|m1,m2>` exports ONE chaptered full-work MP4 (+ .chapters.txt for YouTube/Bilibili)',
    '    with work-level title & outro cards (no cards between movements; continuous attacca 48 kHz audio).',
    '  - Pass `--split-movements` to export separate per-movement MP4 files instead.',
    '  - Full exports enable title + outro cards by default; preview/measure scopes disable cards by default.',
    '',
    'Options:',
    '  --work <id>            Work ID from bundled or FERMATA_WORKS_DIR catalog',
    '  --movement <id>        Exact movement ID inside work.json (render or cover)',
    '  --movements <list>     Comma-separated movement IDs or "all" (batch mode)',
    '  --recording <stem|auto> Select recording from movements/<mvt>/audio/ (default: "auto", requiring exactly 1 aligned recording)',
    '  --silent               Explicitly export using the silent demo clock instead of a real recording',
    '  --manifest <file>      Batch manifest JSON file (batch mode)',
    '  --audio-dir <dir>      Legacy external directory of <movementId>.{flac,wav,mp3,m4a} files (batch shorthand)',
    '  --output <file>        Chaptered work MP4 or standalone cover PNG',
    '  --split-movements      Export independent per-movement MP4s instead of a single chaptered MP4',
    '  --continue-on-error    Continue remaining split batch items when one fails',
    '  --bundle <dir>         Render directly from a portable session directory',
    '  --save-bundle <dir>    Export prepared sealed session as a portable directory',
    '  --audio <file>         Explicit external recording audio file (FLAC/WAV/MP3/M4A)',
    '  --alignment <file>     Explicit alignment JSON (otherwise reads work alignments/<stem>.json + .override.json)',
    '  --label <text>         Recording label override',
    '  --recording-credit <t> Title, outro and cover credit override (empty string suppresses credit)',
    '  --locale <code>        Locale code (default: en)',
    '  --preset <id>          concert-score | condensed-commentary | clean-paged (default: concert-score)',
    '  --edition <ed>         condensed | full | expanded (full = one staff per instrument, expanded = one per player)',
    '  --mode <mode>          scroll | paged',
    '  --framing <mode>       overview | directed',
    '  --scope <spec>         full | preview[:startSec] | m1-m16 (default: full)',
    '  --resolution <res>     1080p | 4k (default: 1080p)',
    '  --supersample          Render 1080p at 2x Retina DPR and Lanczos-downscale (slower, 4K memory budget)',
    '  --fps <fps>            30 | 60 (default: 60)',
    '  --encoder <enc>        libx264 | h264_videotoolbox | libx265 | hevc_videotoolbox | ...',
    '  --workers <n>          Parallel Chromium/FFmpeg worker count',
    '  --title-card           Force Urtext title card ON',
    '  --no-title-card        Disable title card',
    '  --outro-card           Force Urtext outro card ON',
    '  --no-outro-card        Disable outro card',
    '  --cover / --no-cover  Write a sibling .cover.png (default for full exports, independent of --no-cards)',
    '  --no-cards             Disable both title and outro cards',
    '  --title-duration <sec> Title card duration in seconds (0.5–15, default 3.0)',
    '  --outro-duration <sec> Outro card duration in seconds (0.5–15, default 2.5)',
    '  --attribution <text>   Quiet score-playback credit stamp',
    '  --out-dir <dir>        Output MP4 directory (default: recordings/exports)',
    '  --state-dir <dir>      CLI state root (default: .fermata-export-cli)',
    '  --dist-dir <dir>       Built web/dist directory override',
    '  --works-dir <dir>      External FERMATA_WORKS_DIR override',
    '  --run <runId>          Run ID to resume',
    '  --json                 Emit machine-readable JSON summary to stdout',
  ].join('\n')
}

function parseEncoderChoice(raw: string): ExportEncoderChoice {
  if (raw === 'auto') return 'auto'
  if (isKnownExportEncoder(raw)) return raw
  throw new Error(`Unsupported encoder: ${raw}`)
}

function parseResolutionFlag(raw: string): ExportResolution {
  if (raw === '1080p' || raw === '4k') return raw
  throw new Error(`Invalid --resolution "${raw}". Expected "1080p" or "4k".`)
}

function parseFpsFlag(raw: string): ExportFps {
  if (raw === '30') return 30
  if (raw === '60') return 60
  throw new Error(`Invalid --fps "${raw}". Expected "30" or "60".`)
}

function validateScopeValue(scope: unknown): ExportScope {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
    throw new Error('Invalid export scope object.')
  }
  const s = scope as Record<string, unknown>
  if (s.kind === 'full') return { kind: 'full' }
  if (s.kind === 'preview') {
    if (typeof s.startSec === 'number' && Number.isFinite(s.startSec) && s.startSec >= 0) {
      return { kind: 'preview', startSec: s.startSec }
    }
    throw new Error('Invalid preview scope startSec.')
  }
  if (s.kind === 'measures') {
    if (
      typeof s.firstMeasure === 'number' &&
      Number.isInteger(s.firstMeasure) &&
      typeof s.lastMeasure === 'number' &&
      Number.isInteger(s.lastMeasure) &&
      s.firstMeasure <= s.lastMeasure
    ) {
      return { kind: 'measures', firstMeasure: s.firstMeasure, lastMeasure: s.lastMeasure }
    }
    throw new Error('Invalid measures scope bounds.')
  }
  throw new Error(`Unsupported scope kind: ${String(s.kind)}`)
}

/**
 * Resolve and validate output settings with strict precedence:
 * explicit CLI flag > portable bundle `render.json` (or manifest default) > CLI fallback default.
 */
export function resolveOutputSettingsWithRecipe(params: {
  cliResolution?: string
  cliFps?: string
  cliScope?: string
  cliEncoder?: string
  recipe?: Partial<Pick<PortableRenderRecipe, 'resolution' | 'fps' | 'scope' | 'encoder' | 'filenameLabel'>>
}): {
  resolution: ExportResolution
  fps: ExportFps
  scope: ExportScope
  encoder: ExportEncoderChoice
  filenameLabel?: string
} {
  const { cliResolution, cliFps, cliScope, cliEncoder, recipe } = params
  const resolution: ExportResolution = cliResolution
    ? parseResolutionFlag(cliResolution)
    : recipe?.resolution !== undefined
      ? parseResolutionFlag(String(recipe.resolution))
      : '1080p'
  const fps: ExportFps = cliFps
    ? parseFpsFlag(cliFps)
    : recipe?.fps !== undefined
      ? parseFpsFlag(String(recipe.fps))
      : 60
  const scope: ExportScope = cliScope
    ? parseScopeFlag(cliScope)
    : recipe?.scope !== undefined
      ? validateScopeValue(recipe.scope)
      : { kind: 'full' }
  const encoder: ExportEncoderChoice = cliEncoder
    ? parseEncoderChoice(cliEncoder)
    : recipe?.encoder !== undefined
      ? parseEncoderChoice(String(recipe.encoder))
      : 'libx264'
  return {
    resolution,
    fps,
    scope,
    encoder,
    filenameLabel: recipe?.filenameLabel,
  }
}

export async function runCliMain(argv: string[]): Promise<number> {
  const [command, ...rest] = argv
  if (!command || command === '-h' || command === '--help') {
    process.stdout.write(`${formatHelp()}\n`)
    return 0
  }

  const { values } = parseArgs({
    args: rest,
    options: {
      work: { type: 'string' },
      movement: { type: 'string' },
      movements: { type: 'string' },
      recording: { type: 'string' },
      silent: { type: 'boolean', default: false },
      manifest: { type: 'string' },
      'audio-dir': { type: 'string' },
      output: { type: 'string' },
      'split-movements': { type: 'boolean', default: false },
      'continue-on-error': { type: 'boolean', default: false },
      bundle: { type: 'string' },
      'save-bundle': { type: 'string' },
      audio: { type: 'string' },
      alignment: { type: 'string' },
      label: { type: 'string' },
      'recording-credit': { type: 'string' },
      locale: { type: 'string', default: 'en' },
      preset: { type: 'string', default: 'concert-score' },
      edition: { type: 'string' },
      mode: { type: 'string' },
      framing: { type: 'string' },
      scope: { type: 'string' },
      resolution: { type: 'string' },
      supersample: { type: 'boolean', default: false },
      fps: { type: 'string' },
      encoder: { type: 'string' },
      workers: { type: 'string' },
      'title-card': { type: 'boolean' },
      'no-title-card': { type: 'boolean' },
      'outro-card': { type: 'boolean' },
      'no-outro-card': { type: 'boolean' },
      cover: { type: 'boolean' },
      'no-cover': { type: 'boolean' },
      'no-cards': { type: 'boolean' },
      'title-duration': { type: 'string' },
      'outro-duration': { type: 'string' },
      attribution: { type: 'string' },
      'out-dir': { type: 'string' },
      'state-dir': { type: 'string' },
      'dist-dir': { type: 'string' },
      'works-dir': { type: 'string' },
      run: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  })

  if (values.help) {
    process.stdout.write(`${formatHelp()}\n`)
    return 0
  }

  if (values['works-dir']) {
    process.env.FERMATA_WORKS_DIR = path.resolve(values['works-dir'])
  }

  const webRoot = resolveWebRootFromCliModule()
  const presetRaw = values.preset
  if (
    presetRaw !== undefined &&
    presetRaw !== 'concert-score' &&
    presetRaw !== 'condensed-commentary' &&
    presetRaw !== 'clean-paged'
  ) {
    throw new Error(`Invalid --preset "${presetRaw}" (expected concert-score | condensed-commentary | clean-paged).`)
  }
  const presetId: ExportPresetId =
    presetRaw === 'condensed-commentary' || presetRaw === 'clean-paged' ? presetRaw : 'concert-score'

  if (values.edition !== undefined && !isScoreEdition(values.edition)) {
    throw new Error(`Invalid --edition "${values.edition}" (expected ${SCORE_EDITIONS.join(' | ')}).`)
  }
  const editionOverride: ScoreEdition | undefined = values.edition
  if (values.mode !== undefined && values.mode !== 'scroll' && values.mode !== 'paged') {
    throw new Error(`Invalid --mode "${values.mode}" (expected scroll | paged).`)
  }
  const modeOverride: ScoreScrollMode | undefined = values.mode
  if (values.framing !== undefined && values.framing !== 'overview' && values.framing !== 'directed') {
    throw new Error(`Invalid --framing "${values.framing}" (expected overview | directed).`)
  }
  const scrollFramingOverride: ScrollFramingMode | undefined = values.framing

  let parsedWorkers: number | undefined
  if (values.workers !== undefined) {
    const w = Number(values.workers)
    if (!Number.isInteger(w) || w < 1) {
      throw new Error(`Invalid --workers "${values.workers}" (expected positive integer).`)
    }
    parsedWorkers = w
  }

  const resolveOutputFlagPaths = (rawOutput: string | undefined, explicitOutDir: string | undefined) => {
    if (!rawOutput) return { filename: undefined, outDir: explicitOutDir }
    const base = path.basename(rawOutput)
    if (!base) throw new Error(`Invalid --output "${rawOutput}".`)
    if (base !== rawOutput) {
      const resolvedDir = path.dirname(path.resolve(rawOutput))
      if (explicitOutDir && path.resolve(explicitOutDir) !== resolvedDir) {
        throw new Error('Cannot combine --out-dir with a directory path in --output; pass a bare filename to --output or omit --out-dir.')
      }
      return { filename: base, outDir: resolvedDir }
    }
    return { filename: base, outDir: explicitOutDir }
  }

  if (values.cover && values['no-cover']) throw new Error('Cannot combine --cover with --no-cover.')
  const coverOverride = values['no-cover'] ? false : values.cover

  if (command === 'cover') {
    if (!values.work) throw new Error('cover requires --work <id>.')
    const { filename, outDir } = resolveOutputFlagPaths(values.output, values['out-dir'])
    const result = await generateStandaloneCover({
      webRoot,
      workId: values.work,
      movementId: values.movement,
      locale: values.locale as LocaleCode,
      recordingCredit: values['recording-credit'],
      resolution: parseResolutionFlag(values.resolution ?? '1080p'),
      outDir,
      output: filename,
    })
    process.stdout.write(`${values.json ? JSON.stringify(result, null, 2) : result.path}\n`)
    return 0
  }

  const ac = new AbortController()
  const onSig = () => {
    process.stderr.write(
      '\n[fermata-export] Signal received — aborting gracefully and preserving checkpoints…\n'
    )
    ac.abort()
  }
  process.once('SIGINT', onSig)
  process.once('SIGTERM', onSig)

  try {
    if (command === 'inspect') {
      const catalog = listWorksCatalog(webRoot)
      const selectedWorks = values.work
        ? catalog.works.filter((w) => w.workId === values.work)
        : catalog.works
      if (values.work && selectedWorks.length === 0) {
        throw new Error(
          `Work "${values.work}" not found in bundled or FERMATA_WORKS_DIR catalog (available: ${catalog.works.map((w) => w.workId).join(', ') || 'none'}).`
        )
      }
      const works = await Promise.all(
        selectedWorks.map(async (w) => ({
          workId: w.workId,
          title: w.title,
          composer: w.composer,
          source: w.source,
          movements: await Promise.all(
            w.movements.map(async (m) => {
              const disc = await discoverMovementRecordings(webRoot, w.workId, m.id)
              return {
                id: m.id,
                index: m.index,
                title: m.title,
                recordings: disc.recordings.map((r) => ({
                  stem: getAudioFileStem(r.fileName),
                  fileName: r.fileName,
                  label: r.label,
                  aligned: Boolean(r.alignment && r.baseSha256 && !r.warning),
                  hasOverride: Boolean(r.hasOverride),
                  ...(r.alignment ? { durationSec: r.alignment.durationSec } : {}),
                  ...(r.warning ? { warning: r.warning } : {}),
                })),
                warnings: disc.warnings,
              }
            })
          ),
        }))
      )
      const report = { externalWorksDir: catalog.externalWorksDir, works }
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
      return 0
    }

    if (command === 'resume') {
      if (!values.run) throw new Error('resume requires --run <runId>')
      const defaults = resolveOutputSettingsWithRecipe({
        cliResolution: values.resolution,
        cliFps: values.fps,
        cliScope: values.scope,
        cliEncoder: values.encoder,
      })
      const state = await runCliBatchOrSingle({
        webRoot,
        distDir: values['dist-dir'],
        stateDir: values['state-dir'],
        resolution: defaults.resolution,
        fps: defaults.fps,
        encoder: defaults.encoder,
        scope: defaults.scope,
        locale: (values.locale || 'en') as LocaleCode,
        presetId,
        resumeRunId: values.run,
        signal: ac.signal,
      })
      if (values.json) process.stdout.write(`${JSON.stringify(state, null, 2)}\n`)
      return 0
    }

    if (command === 'render') {
      if (!values.bundle && (!values.work || !values.movement)) {
        throw new Error('render requires --bundle <dir> or both --work <id> and --movement <id>.')
      }
      if (values.silent && (values.recording || values.audio)) {
        throw new Error('render cannot combine --silent with --recording or --audio.')
      }
      if (values.recording && values.audio) {
        throw new Error('render cannot combine --recording with --audio.')
      }
      if (values.output) {
        throw new Error('render does not accept --output; use --out-dir or run batch --output <file.mp4>.')
      }
      const bundleRecipe = values.bundle ? readBundleRenderRecipe(values.bundle) : undefined
      const resolvedOut = resolveOutputSettingsWithRecipe({
        cliResolution: values.resolution,
        cliFps: values.fps,
        cliScope: values.scope,
        cliEncoder: values.encoder,
        recipe: bundleRecipe,
      })
      const item: BatchItemSpec = {
        id: values.movement || 'item-0',
        workId: values.work,
        movementId: values.movement,
        bundleDir: values.bundle,
        saveBundleDir: values['save-bundle'],
        audioPath: values.audio,
        recording: values.recording,
        silent: values.silent || undefined,
        alignmentPath: values.alignment,
        recordingLabel: values.label,
        filenameLabel: resolvedOut.filenameLabel,
        scope: resolvedOut.scope,
        editionOverride,
        modeOverride,
        scrollFramingOverride,
      }
      const editorialFlags = parseEditorialFlagOverrides(values)
      const state = await runCliBatchOrSingle({
        webRoot,
        distDir: values['dist-dir'],
        stateDir: values['state-dir'],
        outDir: values['out-dir'],
        resolution: resolvedOut.resolution,
        supersample: values.supersample || undefined,
        fps: resolvedOut.fps,
        encoder: resolvedOut.encoder,
        scope: resolvedOut.scope,
        workers: parsedWorkers,
        locale: (values.locale || 'en') as LocaleCode,
        presetId,
        editorialFlags,
        coverOverride,
        output: { kind: 'split' },
        items: [item],
        signal: ac.signal,
      })
      if (values.json) process.stdout.write(`${JSON.stringify(state, null, 2)}\n`)
      return 0
    }

    if (command === 'batch') {
      if (values['split-movements'] && values.output) {
        throw new Error('batch cannot combine --split-movements with --output.')
      }
      const editorialFlags = parseEditorialFlagOverrides(values)

      if (values.manifest) {
        const mf = loadBatchManifest(values.manifest, {
          resolution: Boolean(values.resolution),
          fps: Boolean(values.fps),
          encoder: Boolean(values.encoder),
          scope: Boolean(values.scope),
        })
        const resolvedOut = resolveOutputSettingsWithRecipe({
          cliResolution: values.resolution,
          cliFps: values.fps,
          cliScope: values.scope,
          cliEncoder: values.encoder,
          recipe: {
            resolution: mf.resolution,
            fps: mf.fps,
            scope: mf.scope,
            encoder: mf.encoder,
          },
        })
        const mfOut = resolveOutputFlagPaths(values.output, values['out-dir'])
        let explicitOutput: BatchOutputSpec | undefined = mf.output
        if (values['split-movements']) {
          explicitOutput = { kind: 'split' }
        } else if (mfOut.filename) {
          explicitOutput = {
            ...(mf.output?.kind === 'chaptered' ? mf.output : {}),
            kind: 'chaptered',
            filename: mfOut.filename,
          }
        }
        const state = await runCliBatchOrSingle({
          webRoot,
          distDir: values['dist-dir'],
          stateDir: values['state-dir'],
          outDir: mfOut.outDir ?? mf.outDir,
          resolution: resolvedOut.resolution,
          supersample: values.supersample || mf.supersample || undefined,
          fps: resolvedOut.fps,
          encoder: resolvedOut.encoder,
          scope: resolvedOut.scope,
          scopeOverride: values.scope ? parseScopeFlag(values.scope) : undefined,
          workers: parsedWorkers ?? mf.workers,
          locale: mf.locale ?? ((values.locale || 'en') as LocaleCode),
          presetId: mf.presetId ?? presetId,
          editorial: mf.editorial,
          editorialFlags,
          coverOverride,
          output: explicitOutput,
          continueOnError: values['continue-on-error'] || mf.continueOnError,
          items: mf.items,
          signal: ac.signal,
        })
        if (values.json) process.stdout.write(`${JSON.stringify(state, null, 2)}\n`)
        return 0
      }

      if (!values.work || !values.movements) {
        throw new Error('batch requires either --manifest <batch.json> or --work <id> --movements <all|m1,m2>.')
      }
      if (values.silent && (values.recording || values['audio-dir'])) {
        throw new Error('batch cannot combine --silent with --recording or --audio-dir.')
      }
      if (values.recording && values['audio-dir']) {
        throw new Error('batch cannot combine --recording with --audio-dir.')
      }
      const resolvedOut = resolveOutputSettingsWithRecipe({
        cliResolution: values.resolution,
        cliFps: values.fps,
        cliScope: values.scope,
        cliEncoder: values.encoder,
      })
      const expanded = expandWorkMovementsToBatchItems({
        webRoot,
        workId: values.work,
        movementsSpec: values.movements,
        audioDir: values['audio-dir'],
      })
      const items = expanded.items.map((it) => ({
        ...it,
        ...(values.recording ? { recording: values.recording } : {}),
        ...(values.silent ? { silent: true } : {}),
        editionOverride,
        modeOverride,
        scrollFramingOverride,
      }))
      const batchOut = resolveOutputFlagPaths(values.output, values['out-dir'])
      const outputSpec: BatchOutputSpec | undefined = values['split-movements']
        ? { kind: 'split' }
        : batchOut.filename
          ? {
              kind: 'chaptered',
              filename: batchOut.filename,
              ...(values['recording-credit'] !== undefined
                ? { recordingCredit: values['recording-credit'] }
                : {}),
            }
          : resolvedOut.scope.kind === 'full'
            ? {
                kind: 'chaptered',
                ...(values['recording-credit'] !== undefined
                  ? { recordingCredit: values['recording-credit'] }
                  : {}),
              }
            : { kind: 'split' }

      const state = await runCliBatchOrSingle({
        webRoot,
        distDir: values['dist-dir'],
        stateDir: values['state-dir'],
        outDir: batchOut.outDir,
        resolution: resolvedOut.resolution,
        supersample: values.supersample || undefined,
        fps: resolvedOut.fps,
        encoder: resolvedOut.encoder,
        scope: resolvedOut.scope,
        workers: parsedWorkers,
        locale: (values.locale || 'en') as LocaleCode,
        presetId,
        editorialFlags,
        coverOverride,
        output: outputSpec,
        continueOnError: values['continue-on-error'],
        items,
        signal: ac.signal,
      })
      if (values.json) process.stdout.write(`${JSON.stringify(state, null, 2)}\n`)
      return 0
    }

    throw new Error(`Unknown command "${command}". Run \`fermata-export --help\`.`)
  } finally {
    process.off('SIGINT', onSig)
    process.off('SIGTERM', onSig)
  }
}

function isDirectCliExecution(moduleUrl: string): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  const selfPath = fileURLToPath(moduleUrl)
  try {
    return fs.realpathSync(entry) === fs.realpathSync(selfPath)
  } catch {
    return path.resolve(entry) === path.resolve(selfPath)
  }
}

if (isDirectCliExecution(import.meta.url)) {
  runCliMain(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      process.stderr.write(
        `[fermata-export] Error: ${err instanceof Error ? err.message : String(err)}\n`
      )
      process.exitCode = 1
    })
}
