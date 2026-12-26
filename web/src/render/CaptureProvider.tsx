import React, { createContext, useContext, useLayoutEffect, useState } from 'react'
import type { CapturePhase } from '../export/contracts'
import type { CaptureCommitPayload, CaptureCoordinator } from './CaptureCoordinator'

export interface CapturePresentationState {
  phase: CapturePhase
  overlayOpacity: number
}

const DEFAULT_PRESENTATION: CapturePresentationState = {
  phase: 'score',
  overlayOpacity: 0,
}

const CaptureContext = createContext<CaptureCoordinator | null>(null)
const CapturePresentationContext = createContext<CapturePresentationState>(DEFAULT_PRESENTATION)

export function useCaptureCoordinator(): CaptureCoordinator | null {
  return useContext(CaptureContext)
}

export function useCapturePresentation(): CapturePresentationState {
  return useContext(CapturePresentationContext)
}

export const CaptureProvider: React.FC<{
  coordinator: CaptureCoordinator
  children: React.ReactNode
}> = ({ coordinator, children }) => {
  const [commit, setCommit] = useState<CaptureCommitPayload>({
    sequence: 0,
    phase: 'score',
    overlayOpacity: 0,
  })

  useLayoutEffect(() => {
    coordinator.bindReactCommitTrigger((payload) => setCommit(payload))
    return () => {
      coordinator.bindReactCommitTrigger(null)
    }
  }, [coordinator])

  useLayoutEffect(() => {
    if (commit.sequence > 0) {
      coordinator.reportReactCommitted(commit.sequence)
    }
  }, [coordinator, commit])

  return (
    <CaptureContext.Provider value={coordinator}>
      <CapturePresentationContext.Provider
        value={{ phase: commit.phase, overlayOpacity: commit.overlayOpacity }}
      >
        {children}
      </CapturePresentationContext.Provider>
    </CaptureContext.Provider>
  )
}
