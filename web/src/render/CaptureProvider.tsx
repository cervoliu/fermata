import React, { createContext, useContext, useLayoutEffect, useState } from 'react'
import type { CaptureSettings } from '../export/contracts'
import type { CaptureCoordinator } from './CaptureCoordinator'

const CaptureContext = createContext<CaptureCoordinator | null>(null)
const CaptureSettingsContext = createContext<CaptureSettings | null>(null)

export function useCaptureCoordinator(): CaptureCoordinator | null {
  return useContext(CaptureContext)
}

export function useCaptureSettings(): CaptureSettings | null {
  return useContext(CaptureSettingsContext)
}

export const CaptureProvider: React.FC<{
  coordinator: CaptureCoordinator
  settings?: CaptureSettings
  children: React.ReactNode
}> = ({ coordinator, settings = null, children }) => {
  const [commitSeq, setCommitSeq] = useState(0)

  useLayoutEffect(() => {
    coordinator.bindReactCommitTrigger((seq) => setCommitSeq(seq))
    return () => {
      coordinator.bindReactCommitTrigger(null)
    }
  }, [coordinator])

  useLayoutEffect(() => {
    if (commitSeq > 0) {
      coordinator.reportReactCommitted(commitSeq)
    }
  }, [coordinator, commitSeq])

  return (
    <CaptureContext.Provider value={coordinator}>
      <CaptureSettingsContext.Provider value={settings}>
        {children}
      </CaptureSettingsContext.Provider>
    </CaptureContext.Provider>
  )
}
