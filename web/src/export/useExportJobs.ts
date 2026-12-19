import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppUIState, MovementBundle, RecordingSlot } from '../core/types'
import type { LocaleCode } from '../i18n/types'
import {
  isExportJobActive,
  isExportJobRunning,
  type ExportEditorialSettings,
  type ExportEncoder,
  type ExportFps,
  type ExportHealth,
  type ExportJob,
  type ExportJobStatus,
  type ExportResolution,
  type ExportScope,
  type ScrollFramingMode,
} from './contracts'
import {
  cancelExportJob,
  deleteUnsealedSession,
  discardExportJob,
  fetchExportHealth,
  listExportJobs,
  resumeExportJob,
  submitExportJob,
  submitWorkExportJob,
  type SubmitUploadStage,
} from './exportClient'
import { buildRenderSessionSnapshot } from './snapshot'
import {
  prepareAndUploadWorkSessions,
  type WorkExportPreflight,
} from './workExportPrep'

export type ExportSubmitStage = 'preparing' | SubmitUploadStage | null

export interface StartExportArgs {
  bundle: MovementBundle
  ui: AppUIState
  locale: LocaleCode
  activeRecording: RecordingSlot
  resolution: ExportResolution
  supersample?: boolean
  fps: ExportFps
  encoder: ExportEncoder
  scope: ExportScope
  filenameLabel?: string
  workers?: number
  scrollFraming?: ScrollFramingMode
  editorial?: ExportEditorialSettings
}

export interface StartWorkExportArgs {
  bundle: MovementBundle
  workBaseUrl: string
  ui: AppUIState
  locale: LocaleCode
  activeRecording: RecordingSlot
  preflight: WorkExportPreflight
  resolution: ExportResolution
  supersample?: boolean
  fps: ExportFps
  encoder: ExportEncoder
  filenameLabel?: string
  workers?: number
  scrollFraming?: ScrollFramingMode
  workEditorial?: ExportEditorialSettings
}

export function useExportJobs(enabled = true) {
  const [health, setHealth] = useState<ExportHealth | null>(null)
  const [healthLoading, setHealthLoading] = useState(enabled)
  const [jobs, setJobs] = useState<ExportJob[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [uploadStage, setUploadStage] = useState<ExportSubmitStage>(null)
  const [uploadMovementProgress, setUploadMovementProgress] = useState<{
    index: number
    total: number
  } | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [recentCompletedId, setRecentCompletedId] = useState<string | null>(null)

  const prevStatusesRef = useRef<Map<string, ExportJobStatus>>(new Map())
  const mutationEpochRef = useRef(0)
  const nextFetchSeqRef = useRef(0)
  const appliedFetchSeqRef = useRef(0)

  const applyJobList = useCallback((nextJobs: ExportJob[]) => {
    const prev = prevStatusesRef.current
    for (const job of nextJobs) {
      const oldStatus = prev.get(job.id)
      if (oldStatus && isExportJobActive(oldStatus) && job.status === 'completed') {
        setRecentCompletedId(job.id)
      }
      prev.set(job.id, job.status)
    }
    setJobs(nextJobs)
  }, [])

  const fetchAndApplyJobs = useCallback(
    async (isCancelled?: () => boolean) => {
      const mutationEpoch = mutationEpochRef.current
      const fetchSeq = ++nextFetchSeqRef.current
      const next = await listExportJobs()
      if (
        next !== null &&
        mutationEpochRef.current === mutationEpoch &&
        fetchSeq > appliedFetchSeqRef.current &&
        !isCancelled?.()
      ) {
        appliedFetchSeqRef.current = fetchSeq
        applyJobList(next)
      }
    },
    [applyJobList]
  )

  const refreshJobs = useCallback(async () => {
    if (!enabled) return
    await fetchAndApplyJobs()
  }, [enabled, fetchAndApplyJobs])

  const refreshHealth = useCallback(async () => {
    if (!enabled) return
    setHealthLoading(true)
    try {
      const h = await fetchExportHealth()
      setHealth(h)
      if (h) {
        await fetchAndApplyJobs()
      }
    } finally {
      setHealthLoading(false)
    }
  }, [enabled, fetchAndApplyJobs])

  useEffect(() => {
    if (!enabled) return
    void refreshHealth()
  }, [enabled, refreshHealth])

  // Prefer the actively rendering/preparing job over queued jobs for the Studio Bar indicator
  const activeJob = useMemo(
    () =>
      jobs.find((j) => isExportJobRunning(j.status)) ??
      jobs.find((j) => isExportJobActive(j.status)) ??
      null,
    [jobs]
  )
  const hasActive = activeJob !== null
  const hasRunning = activeJob !== null && isExportJobRunning(activeJob.status)

  useEffect(() => {
    if (!enabled || !hasActive) return
    let cancelled = false
    let timer: number | null = null
    const intervalMs = hasRunning ? 800 : 2500

    const scheduleNext = () => {
      if (cancelled) return
      timer = window.setTimeout(() => {
        timer = null
        void fetchAndApplyJobs(() => cancelled).finally(() => {
          scheduleNext()
        })
      }, intervalMs)
    }

    scheduleNext()

    return () => {
      cancelled = true
      if (timer !== null) {
        window.clearTimeout(timer)
      }
    }
  }, [enabled, hasActive, hasRunning, fetchAndApplyJobs])

  const startExport = useCallback(
    async (args: StartExportArgs): Promise<ExportJob | null> => {
      setSubmitting(true)
      setSubmitError(null)
      setUploadStage('preparing')
      setUploadMovementProgress(null)
      try {
        const built = await buildRenderSessionSnapshot({
          bundle: args.bundle,
          ui: args.ui,
          locale: args.locale,
          activeRecording: args.activeRecording,
          scrollFraming: args.scrollFraming,
          editorial: args.editorial,
        })
        const created = await submitExportJob({
          snapshot: built.snapshot,
          displayXml: built.displayXml,
          audioFile: built.audioFile,
          workAudioRef: built.workAudioRef,
          resolution: args.resolution,
          supersample: args.supersample,
          fps: args.fps,
          encoder: args.encoder,
          scope: args.scope,
          filenameLabel: args.filenameLabel,
          workers: args.workers,
          onUploadStage: (stage) => setUploadStage(stage),
        })
        mutationEpochRef.current += 1
        prevStatusesRef.current.set(created.id, created.status)
        setJobs((prev) => [created, ...prev.filter((j) => j.id !== created.id)])
        return created
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : String(err))
        return null
      } finally {
        setSubmitting(false)
        setUploadStage(null)
        setUploadMovementProgress(null)
      }
    },
    []
  )

  const startWorkExport = useCallback(
    async (args: StartWorkExportArgs): Promise<ExportJob | null> => {
      setSubmitting(true)
      setSubmitError(null)
      setUploadStage('preparing')
      setUploadMovementProgress({ index: 1, total: args.preflight.movements.length })
      let uploadedSessionIds: string[] = []
      try {
        const prepared = await prepareAndUploadWorkSessions({
          activeBundle: args.bundle,
          workBaseUrl: args.workBaseUrl,
          ui: args.ui,
          locale: args.locale,
          activeRecording: args.activeRecording,
          preflight: args.preflight,
          scrollFraming: args.scrollFraming,
          workEditorial: args.workEditorial,
          onProgress: ({ movementIndex, totalMovements, stage }) => {
            setUploadMovementProgress({ index: movementIndex, total: totalMovements })
            setUploadStage(stage)
          },
        })
        uploadedSessionIds = prepared.uploadedSessionIds

        const created = await submitWorkExportJob({
          workId: args.preflight.workId,
          workTitle: prepared.workTitle,
          artist: prepared.artist,
          movements: prepared.members,
          resolution: args.resolution,
          supersample: args.supersample,
          fps: args.fps,
          encoder: args.encoder,
          filenameLabel: args.filenameLabel,
          workers: args.workers,
          onUploadStage: (stage) => setUploadStage(stage),
        })
        uploadedSessionIds = [] // now sealed & owned by server
        mutationEpochRef.current += 1
        prevStatusesRef.current.set(created.id, created.status)
        setJobs((prev) => [created, ...prev.filter((j) => j.id !== created.id)])
        return created
      } catch (err) {
        if (uploadedSessionIds.length > 0) {
          await Promise.all(uploadedSessionIds.map((id) => deleteUnsealedSession(id)))
        }
        setSubmitError(err instanceof Error ? err.message : String(err))
        return null
      } finally {
        setSubmitting(false)
        setUploadStage(null)
        setUploadMovementProgress(null)
      }
    },
    []
  )

  const cancelJob = useCallback(async (jobId: string) => {
    try {
      const updated = await cancelExportJob(jobId)
      mutationEpochRef.current += 1
      prevStatusesRef.current.set(updated.id, updated.status)
      setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)))
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const resumeJob = useCallback(
    async (jobId: string) => {
      setSubmitError(null)
      try {
        const updated = await resumeExportJob(jobId)
        mutationEpochRef.current += 1
        prevStatusesRef.current.set(updated.id, updated.status)
        setJobs((prev) =>
          prev.some((j) => j.id === updated.id)
            ? prev.map((j) => (j.id === updated.id ? updated : j))
            : [updated, ...prev]
        )
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : String(err))
        void fetchAndApplyJobs()
      }
    },
    [fetchAndApplyJobs]
  )

  const discardJob = useCallback(
    async (jobId: string) => {
      setSubmitError(null)
      try {
        const updated = await discardExportJob(jobId)
        mutationEpochRef.current += 1
        prevStatusesRef.current.set(updated.id, updated.status)
        setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)))
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : String(err))
        void fetchAndApplyJobs()
      }
    },
    [fetchAndApplyJobs]
  )

  const clearRecentCompleted = useCallback(() => {
    setRecentCompletedId(null)
  }, [])

  const clearSubmitError = useCallback(() => {
    setSubmitError(null)
  }, [])

  return {
    health,
    healthLoading,
    jobs,
    activeJob,
    recentCompleted: recentCompletedId !== null,
    submitting,
    uploadStage,
    uploadMovementProgress,
    submitError,
    refreshHealth,
    refreshJobs,
    startExport,
    startWorkExport,
    cancelJob,
    resumeJob,
    discardJob,
    clearRecentCompleted,
    clearSubmitError,
  }
}

export type UseExportJobsState = ReturnType<typeof useExportJobs>
