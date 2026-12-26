import type { AppUIState, MovementBundle, RecordingSlot, RenderFrame } from '../core/types'
import type { ExportPresetId, ExportVisualSettings } from '../export/contracts'
import { EXPORT_PRESET_IDS, resolveNamedPreset } from '../export/presets'

/** Seconds of lead-in before the snapshot time in the repro preview (preview scopes are 15 s long). */
const REPRO_LEAD_IN_SEC = 5

export interface WorkbenchSnapshotInput {
  bundle: MovementBundle
  ui: AppUIState
  frame: RenderFrame
  recording: RecordingSlot | undefined
  locale: string
  viewport: { width: number; height: number }
  /** Size of the score host the director plans for, when a scroll view is mounted. */
  scoreArea: { width: number; height: number } | null
  origin: string
}

/** Stem of a work recording, as `fermata-export --recording` and the `rec` URL param accept it. */
export function recordingStem(slot: RecordingSlot | undefined): string | null {
  const fileName = slot?.workAudioRef?.fileName
  return fileName ? fileName.replace(/\.[^.]+$/, '') : null
}

/** Visual settings of `ui` that differ from a named preset (mode/edition/framing excluded: they map to CLI flags). */
function presetDiffs(ui: AppUIState, presetId: ExportPresetId): string[] {
  const { visualSettings } = resolveNamedPreset(presetId)
  const diffs: string[] = []
  for (const key of Object.keys(visualSettings) as (keyof ExportVisualSettings)[]) {
    if (key === 'scrollFraming') continue
    if (ui[key] !== visualSettings[key]) diffs.push(`${key} ${String(ui[key])}`)
  }
  return diffs
}

/**
 * Plain-text snapshot of what the workbench shows at the current frame, for pasting to an agent:
 * position (time, bar/beat, pass, tick), recording and alignment, view, the nearest export preset
 * with a `fermata-export` command that renders the same moment, and a link that reopens it here.
 */
export function buildWorkbenchSnapshot(input: WorkbenchSnapshotInput): string {
  const { bundle, ui, frame, recording, locale, viewport, scoreArea, origin } = input
  const workId = bundle.work.workId
  const mvt = bundle.movementId
  const stem = recordingStem(recording)
  const t = frame.timeSec
  const mode = ui.scrollMode
  const edition = ui.scoreEditionByMode[mode]

  const recordingLine = stem
    ? `recording ${stem} (alignment: ${recording?.hasOverride ? 'override' : (recording?.syncState ?? 'bundled')}` +
      `${ui.globalDelayMs ? `, delay ${ui.globalDelayMs} ms` : ''})`
    : 'recording none (silent demo clock)'

  const ranked = EXPORT_PRESET_IDS.map((id) => {
    const preset = resolveNamedPreset(id)
    const flags = [
      preset.mode !== mode ? `--mode ${mode}` : '',
      preset.preferredEdition !== edition ? `--edition ${edition}` : '',
      preset.visualSettings.scrollFraming !== ui.scrollFraming ? `--framing ${ui.scrollFraming}` : '',
    ].filter(Boolean)
    return { id, flags, diffs: presetDiffs(ui, id) }
  }).sort((a, b) => a.flags.length + a.diffs.length - (b.flags.length + b.diffs.length))
  const nearest = ranked[0]

  const repro = [
    'node web/dist-cli/fermata-export.mjs render',
    `--work ${workId} --movement ${mvt}`,
    stem ? `--recording ${stem}` : '--silent',
    `--preset ${nearest.id}`,
    ...nearest.flags,
    `--locale ${locale}`,
    `--scope preview:${Math.max(0, t - REPRO_LEAD_IN_SEC).toFixed(1)}`,
  ].join(' ')

  const link = new URL('/', origin)
  link.searchParams.set('work', workId)
  link.searchParams.set('mvt', mvt)
  if (stem) link.searchParams.set('rec', stem)
  link.searchParams.set('t', t.toFixed(3))

  const area = scoreArea ? `, score area ${scoreArea.width}x${scoreArea.height}` : ''
  const view =
    ui.mode === 'broadcast'
      ? `broadcast (export stage 1920x1080${area})`
      : `workbench ${viewport.width}x${viewport.height}${area} (not the export stage)`

  return [
    'fermata snapshot',
    `work ${workId} · movement ${mvt} · ${recordingLine}`,
    `t ${t.toFixed(3)} s · m.${frame.m} beat ${frame.beat.toFixed(2)} · pass ${frame.passIndex} · perfTick ${Math.round(frame.perfTick)}`,
    `view ${view} · ${mode} · ${edition} · ${ui.scrollFraming} · locale ${locale}`,
    `preset ${nearest.id}${nearest.diffs.length ? ` (differs: ${nearest.diffs.join(', ')})` : ''}`,
    `repro  ${repro}`,
    `open   ${link.toString()}`,
  ].join('\n')
}
