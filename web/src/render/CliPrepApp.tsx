import React, { useEffect } from 'react'
import type { MovementBundle } from '../core/types'
import {
  applyLocaleOverlay,
  loadLocaleOverlays,
  loadMovementBundle,
  normalizeAlignmentPoints,
} from '../core/workLoader'
import type {
  ExportEditorialSettings,
  FermataCliPrepBridge,
} from '../export/contracts'
import { resolveNamedPreset } from '../export/presets'
import {
  buildRenderSessionSnapshotFromPrepared,
  sha256Bytes,
  type PreparedRecording,
} from '../export/snapshot'

/**
 * Minimal headless preparation surface (`/?cliPrep=1`) so the standalone CLI executes the exact
 * browser-native MusicXML normalization (`resolveDisplayMusicXml`), locale overlay, and snapshot
 * builder without reimplementing DOMParser/XMLSerializer in Node.
 */
export const CliPrepApp: React.FC = () => {
  useEffect(() => {
    let loadedBundle: MovementBundle | null = null

    const bridge: FermataCliPrepBridge = {
      inspectMovement: async (input) => {
        const base = await loadMovementBundle(input.workBaseUrl, input.movementId, {
          strictMovement: true,
        })
        // Compute study XML SHA-256 BEFORE full-score resolution & locale overlay (exact alignCache key)
        const studyBytes = new TextEncoder().encode(base.musicXml)
        const studyXmlSha256 = await sha256Bytes(studyBytes)

        const overlays = await loadLocaleOverlays(
          input.workBaseUrl,
          base.movementId,
          input.locale,
          base.work.locales
        )
        const localized = applyLocaleOverlay(base, overlays.work, overlays.movement)
        loadedBundle = localized

        return {
          workId: localized.work.workId,
          workTitle: localized.work.title,
          movementId: localized.movementId,
          movementTitle: localized.title,
          studyXmlSha256,
          defaultDurationSec: localized.defaultAlignment.durationSec,
          defaultLabel: localized.defaultAlignment.label,
          hasFullScore: Boolean(localized.fullScoreUrl),
        }
      },

      buildSession: async (input) => {
        if (!loadedBundle) {
          throw new Error('inspectMovement() must be called before buildSession().')
        }
        const preset = resolveNamedPreset(input.presetId)
        const mode = input.modeOverride ?? preset.mode
        const requestedEdition = input.editionOverride ?? preset.preferredEdition
        const scrollFraming =
          mode === 'scroll'
            ? (input.scrollFramingOverride ?? preset.visualSettings.scrollFraming)
            : 'fit-peak'
        const condensationTransition =
          input.condensationOverride ?? preset.visualSettings.condensationTransition

        let recording: PreparedRecording
        if (input.recordingOverride) {
          const rec = input.recordingOverride
          const normalizedPoints = normalizeAlignmentPoints(
            rec.points,
            loadedBundle.meter,
            rec.durationSec,
            undefined,
            rec.segments
          )
          recording = {
            id: rec.id,
            label: rec.label,
            durationSec: rec.durationSec,
            alignment: normalizedPoints,
            ...(rec.segments && rec.segments.length > 0 ? { segments: rec.segments } : {}),
            globalDelayMs: rec.globalDelayMs,
            audio: { kind: 'uploaded', sha256: rec.audioSha256.toLowerCase() },
            syncState: rec.syncState ?? 'synced',
          }
        } else {
          recording = {
            id: loadedBundle.defaultAlignment.recordingId || 'demo',
            label: loadedBundle.defaultAlignment.label,
            durationSec: loadedBundle.defaultAlignment.durationSec,
            alignment: loadedBundle.defaultAlignment.points,
            ...(loadedBundle.defaultAlignment.segments && loadedBundle.defaultAlignment.segments.length > 0
              ? { segments: loadedBundle.defaultAlignment.segments }
              : {}),
            globalDelayMs: loadedBundle.defaultAlignment.globalDelayMs ?? 0,
            audio: { kind: 'silence' },
            syncState: 'bundled',
          }
        }

        const editorial: ExportEditorialSettings | undefined = {
          presetId: input.presetId,
          ...input.editorial,
        }

        const built = await buildRenderSessionSnapshotFromPrepared({
          bundle: loadedBundle,
          locale: input.locale,
          mode,
          requestedEdition,
          recording,
          visualSettings: preset.visualSettings,
          condensationTransition,
          scrollFraming,
          editorial,
        })

        return {
          snapshot: built.snapshot,
          displayXml: built.displayXml,
          resolvedEdition: built.snapshot.score.edition,
          resolvedMode: built.snapshot.score.mode,
        }
      },
    }

    window.__fermataPrep = bridge
    return () => {
      if (window.__fermataPrep === bridge) {
        delete window.__fermataPrep
      }
      loadedBundle = null
    }
  }, [])

  return (
    <div
      data-fermata-cli-prep
      className="flex h-screen w-screen items-center justify-center bg-[var(--fm-paper)] text-xs text-[var(--fm-ink-muted)]"
    >
      Fermata CLI Preparation Ready
    </div>
  )
}
