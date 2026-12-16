import React, { createContext, useContext, useLayoutEffect, useState } from 'react'
import type { CaptureCoordinator } from './CaptureCoordinator'

const CaptureContext = createContext<CaptureCoordinator | null>(null)

export function useCaptureCoordinator(): CaptureCoordinator | null {
  return useContext(CaptureContext)
}

export const CaptureProvider: React.FC<{
  coordinator: CaptureCoordinator
  children: React.ReactNode
}> = ({ coordinator, children }) => {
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

  return <CaptureContext.Provider value={coordinator}>{children}</CaptureContext.Provider>
}
