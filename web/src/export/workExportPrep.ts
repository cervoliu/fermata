import type {
  AppUIState,
  DiscoveredWorkRecording,
  MovementBundle,
  RecordingSlot,
  WorkAudioRef,
  WorkManifest,
} from '../core/types'
import {
  applyLocaleOverlay,
  fetchDiscoveredWorkRecordings,
  loadLocaleOverlays,
  loadMovementBundle,
  normalizeAlignmentPoints,
} from '../core/workLoader'
import type { LocaleCode } from '../i18n/types'
import type {
  ExportEditorialSettings,
  ScrollFramingMode,
  WorkExportMemberTarget,
} from './contracts'
import {
  deleteUnsealedSession,
  uploadRenderSession,
  type SubmitUploadStage,
} from './exportClient'
import {
  editorialForWorkMovement,
  resolveSharedWorkRecordingCredit,
} from './presets'
import {
  buildRenderSessionSnapshot,
  buildRenderSessionSnapshotFromPrepared,
  type PreparedRecording,
} from './snapshot'

export function getAudioStemFromFileName(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  return dot > 0 ? fileName.slice(0, dot) : fileName
}

export interface WorkPreflightMovement {
  movementId: string
  index: number
  title: string
  isActiveMovement: boolean
  status: 'ready' | 'ambiguous' | 'blocked'
  matchKind?: 'active' | 'exact' | 'fallback' | 'silent'
  selectedStem?: string
  selectedLabel?: string
  durationSec?: number
  discovered?: DiscoveredWorkRecording
  candidates?: DiscoveredWorkRecording[]
  reason?: string
}

export interface WorkExportPreflight {
  workId: string
  ready: boolean
  totalDurationSec: number
  hasFallback: boolean
  hasSilent: boolean
  sharedRecordingCredit: string
  movements: WorkPreflightMovement[]
}

/**
 * Preflight recording & alignment readiness across every movement of a work in manifest order.
 * Preserves the active movement's recording and calibration, matches the same stem across
 * sibling movements, discloses single-ready fallbacks, and never silently substitutes demo audio
 * when exporting a real recording.
 */
export async function preflightWorkExport(params: {
  workId: string
  movements: readonly WorkManifest['movements'][number][]
  activeMovementId: string
  activeRecording?: RecordingSlot
  selectedStemsByMovement?: Readonly<Record<string, string>>
}): Promise<WorkExportPreflight> {
  const { workId, movements, activeMovementId, activeRecording, selectedStemsByMovement = {} } = params

  const activeIsSilent = Boolean(
    !activeRecording ||
      activeRecording.isDemoClock ||
      (!activeRecording.sourceFile && !activeRecording.workAudioRef)
  )
  const activeStem = activeRecording?.workAudioRef
    ? getAudioStemFromFileName(activeRecording.workAudioRef.fileName)
    : undefined

  const discoveries = await Promise.all(
    movements.map((m) =>
      m.id === activeMovementId
        ? Promise.resolve({ recordings: [] as DiscoveredWorkRecording[], warnings: [] as string[] })
        : fetchDiscoveredWorkRecordings(workId, m.id)
    )
  )

  const results: WorkPreflightMovement[] = []
  let totalDurationSec = 0
  let hasFallback = false
  let hasSilent = false
  const resolvedLabels: string[] = []

  for (let i = 0; i < movements.length; i++) {
    const mvt = movements[i]
    if (mvt.id === activeMovementId) {
      if (!activeRecording) {
        results.push({
          movementId: mvt.id,
          index: mvt.index,
          title: mvt.title,
          isActiveMovement: true,
          status: 'blocked',
          reason: 'No active recording loaded.',
        })
        continue
      }
      if (activeRecording.syncState === 'aligning') {
        results.push({
          movementId: mvt.id,
          index: mvt.index,
          title: mvt.title,
          isActiveMovement: true,
          status: 'blocked',
          reason: 'Alignment is still in progress.',
        })
        continue
      }
      if (!activeRecording.isDemoClock && activeRecording.workAudioRef && !activeRecording.alignmentTarget) {
        results.push({
          movementId: mvt.id,
          index: mvt.index,
          title: mvt.title,
          isActiveMovement: true,
          status: 'blocked',
          reason: 'Local recording is not aligned yet.',
        })
        continue
      }
      totalDurationSec += activeRecording.durationSec
      if (activeIsSilent) hasSilent = true
      resolvedLabels.push(activeRecording.label)
      results.push({
        movementId: mvt.id,
        index: mvt.index,
        title: mvt.title,
        isActiveMovement: true,
        status: 'ready',
        matchKind: activeIsSilent ? 'silent' : 'active',
        selectedStem: activeStem,
        selectedLabel: activeRecording.label,
        durationSec: activeRecording.durationSec,
      })
      continue
    }

    const disc = discoveries[i]
    const readyRecs = disc.recordings.filter(
      (r) => Boolean(r.alignment && r.baseSha256 && !r.warning)
    )

    if (activeIsSilent && disc.recordings.length === 0) {
      hasSilent = true
      results.push({
        movementId: mvt.id,
        index: mvt.index,
        title: mvt.title,
        isActiveMovement: false,
        status: 'ready',
        matchKind: 'silent',
        selectedLabel: activeRecording?.label ?? 'Demo Clock',
      })
      continue
    }

    const desiredStem = selectedStemsByMovement[mvt.id] ?? activeStem
    const matched = desiredStem
      ? readyRecs.find((r) => getAudioStemFromFileName(r.fileName) === desiredStem)
      : undefined

    if (matched && matched.alignment) {
      totalDurationSec += matched.alignment.durationSec
      const label = matched.label || getAudioStemFromFileName(matched.fileName)
      resolvedLabels.push(label)
      results.push({
        movementId: mvt.id,
        index: mvt.index,
        title: mvt.title,
        isActiveMovement: false,
        status: 'ready',
        matchKind: 'exact',
        selectedStem: getAudioStemFromFileName(matched.fileName),
        selectedLabel: label,
        durationSec: matched.alignment.durationSec,
        discovered: matched,
        candidates: readyRecs,
      })
      continue
    }

    const only = readyRecs.length === 1 ? readyRecs[0] : undefined
    const onlyAlign = only?.alignment
    if (only && onlyAlign) {
      totalDurationSec += onlyAlign.durationSec
      const label = only.label || getAudioStemFromFileName(only.fileName)
      resolvedLabels.push(label)
      if (activeStem && getAudioStemFromFileName(only.fileName) !== activeStem) {
        hasFallback = true
      }
      results.push({
        movementId: mvt.id,
        index: mvt.index,
        title: mvt.title,
        isActiveMovement: false,
        status: 'ready',
        matchKind: activeStem ? 'fallback' : 'exact',
        selectedStem: getAudioStemFromFileName(only.fileName),
        selectedLabel: label,
        durationSec: onlyAlign.durationSec,
        discovered: only,
        candidates: readyRecs,
      })
      continue
    }

    if (readyRecs.length > 1) {
      results.push({
        movementId: mvt.id,
        index: mvt.index,
        title: mvt.title,
        isActiveMovement: false,
        status: 'ambiguous',
        candidates: readyRecs,
        reason: `Multiple aligned recordings available (${readyRecs.length}); select one.`,
      })
      continue
    }

    const reason =
      disc.recordings.length > 0
        ? disc.recordings[0].warning || 'Recording found, but alignment is missing or needs re-alignment.'
        : 'No aligned audio recording found in movements/<id>/audio/.'
    results.push({
      movementId: mvt.id,
      index: mvt.index,
      title: mvt.title,
      isActiveMovement: false,
      status: 'blocked',
      reason,
    })
  }

  const ready = results.length > 0 && results.every((r) => r.status === 'ready')
  return {
    workId,
    ready,
    totalDurationSec,
    hasFallback,
    hasSilent,
    sharedRecordingCredit: resolveSharedWorkRecordingCredit(resolvedLabels),
    movements: results,
  }
}

export interface PrepareWorkSessionsParams {
  activeBundle: MovementBundle
  workBaseUrl: string
  ui: AppUIState
  locale: LocaleCode
  activeRecording: RecordingSlot
  preflight: WorkExportPreflight
  scrollFraming?: ScrollFramingMode
  workEditorial?: ExportEditorialSettings
  onProgress?: (info: {
    movementIndex: number
    totalMovements: number
    stage: 'preparing' | Exclude<SubmitUploadStage, 'starting'>
  }) => void
  signal?: AbortSignal
}

/**
 * Load, localize, snapshot, and upload each movement session sequentially (bounded memory:
 * only one movement's full MusicXML is resident at a time). Rolls back all uploaded unsealed
 * sessions if any movement fails.
 */
export async function prepareAndUploadWorkSessions(
  params: PrepareWorkSessionsParams
): Promise<{
  members: WorkExportMemberTarget[]
  uploadedSessionIds: string[]
  workTitle: string
  artist: string
}> {
  const {
    activeBundle,
    workBaseUrl,
    ui,
    locale,
    activeRecording,
    preflight,
    scrollFraming,
    workEditorial,
    onProgress,
    signal,
  } = params

  if (!preflight.ready) {
    throw new Error('Cannot start full-work export while one or more movements are not ready.')
  }

  const total = preflight.movements.length
  const members: WorkExportMemberTarget[] = []
  const uploaded: Array<{ sessionId: string; token: string }> = []
  let localizedWorkTitle = activeBundle.work.title
  let localizedArtist = activeBundle.work.composer

  try {
    for (let i = 0; i < total; i++) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError')
      }
      const m = preflight.movements[i]
      onProgress?.({ movementIndex: i + 1, totalMovements: total, stage: 'preparing' })

      const slicedEditorial = editorialForWorkMovement(workEditorial, i, total)
      const effectiveFraming =
        scrollFraming ?? (ui.scrollMode === 'scroll' ? ui.scrollFraming : 'overview')

      if (m.isActiveMovement) {
        const built = await buildRenderSessionSnapshot({
          bundle: activeBundle,
          ui,
          locale,
          activeRecording,
          scrollFraming: effectiveFraming,
          editorial: slicedEditorial,
          signal,
        })
        localizedWorkTitle = built.snapshot.movement.work.title
        localizedArtist = built.snapshot.movement.work.composer

        const up = await uploadRenderSession({
          snapshot: built.snapshot,
          displayXml: built.displayXml,
          audioFile: built.audioFile,
          workAudioRef: built.workAudioRef,
          onUploadStage: (stage) =>
            onProgress?.({ movementIndex: i + 1, totalMovements: total, stage }),
          signal,
        })
        uploaded.push(up)
        members.push({
          movementId: m.movementId,
          sessionId: up.sessionId,
          chapterTitle: built.snapshot.movement.title,
        })
      } else {
        const base = await loadMovementBundle(workBaseUrl, m.movementId, { strictMovement: true })
        const overlays = await loadLocaleOverlays(
          workBaseUrl,
          base.movementId,
          locale,
          base.work.locales
        )
        const localized = applyLocaleOverlay(base, overlays.work, overlays.movement)

        let preparedRec: PreparedRecording
        let workAudioRef: WorkAudioRef | undefined

        const disc = m.discovered
        const align = disc?.alignment
        if (disc && align) {
          const normalizedPoints = normalizeAlignmentPoints(
            align.points,
            localized.meter,
            align.durationSec,
            undefined,
            align.segments
          )
          preparedRec = {
            id: align.recordingId || getAudioStemFromFileName(disc.fileName),
            label: disc.label || getAudioStemFromFileName(disc.fileName),
            durationSec: align.durationSec,
            alignment: normalizedPoints,
            ...(align.segments && align.segments.length > 0
              ? { segments: align.segments }
              : {}),
            globalDelayMs: align.globalDelayMs ?? 0,
            audio: { kind: 'uploaded', sha256: disc.audioSha256.toLowerCase() },
            syncState: disc.hasOverride ? 'reviewed' : 'synced',
          }
          workAudioRef = {
            workId: preflight.workId,
            movementId: m.movementId,
            fileName: disc.fileName,
          }
        } else {
          preparedRec = {
            id: localized.defaultAlignment.recordingId || 'demo',
            label: localized.defaultAlignment.label,
            durationSec: localized.defaultAlignment.durationSec,
            alignment: localized.defaultAlignment.points,
            ...(localized.defaultAlignment.segments && localized.defaultAlignment.segments.length > 0
              ? { segments: localized.defaultAlignment.segments }
              : {}),
            globalDelayMs: localized.defaultAlignment.globalDelayMs ?? 0,
            audio: { kind: 'silence' },
            syncState: 'bundled',
          }
        }

        // Clear movement-specific motif highlight when snapshotting sibling movements
        const sharedVisuals = {
          ...ui,
          activeMotifId: null,
        }
        const requestedEdition =
          ui.scoreEditionByMode[ui.scrollMode] === 'full' && localized.fullScoreUrl
            ? 'full'
            : 'study'

        const built = await buildRenderSessionSnapshotFromPrepared({
          bundle: localized,
          locale,
          mode: ui.scrollMode,
          requestedEdition,
          recording: preparedRec,
          visualSettings: sharedVisuals,
          scrollFraming: effectiveFraming,
          editorial: slicedEditorial,
          signal,
        })
        if (i === 0) {
          localizedWorkTitle = built.snapshot.movement.work.title
          localizedArtist = built.snapshot.movement.work.composer
        }

        const up = await uploadRenderSession({
          snapshot: built.snapshot,
          displayXml: built.displayXml,
          workAudioRef,
          onUploadStage: (stage) =>
            onProgress?.({ movementIndex: i + 1, totalMovements: total, stage }),
          signal,
        })
        uploaded.push(up)
        members.push({
          movementId: m.movementId,
          sessionId: up.sessionId,
          chapterTitle: built.snapshot.movement.title,
        })
      }
    }

    return {
      members,
      uploadedSessionIds: uploaded.map((u) => u.sessionId),
      workTitle: localizedWorkTitle,
      artist: localizedArtist,
    }
  } catch (err) {
    await Promise.all(uploaded.map((u) => deleteUnsealedSession(u.sessionId, u.token)))
    throw err
  }
}
