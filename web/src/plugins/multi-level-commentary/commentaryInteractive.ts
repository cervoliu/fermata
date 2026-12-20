import { createContext, useContext } from 'react'

export interface CommentaryInteractiveOverride {
  /** Occurrence key this override applies to, or `'*'` to adopt the active occurrence on mount. */
  readonly occKey: string
  readonly mode: 'show' | 'hide'
}

export interface CommentaryLiveStatus {
  readonly occKey: string
  readonly visible: boolean
}

export interface CommentaryInteractiveContextValue {
  readonly override: CommentaryInteractiveOverride | null
  readonly setOverride: (next: CommentaryInteractiveOverride | null) => void
  readonly reportStatus: (status: CommentaryLiveStatus) => void
}

export const CommentaryInteractiveContext =
  createContext<CommentaryInteractiveContextValue | null>(null)

export function useCommentaryInteractive(): CommentaryInteractiveContextValue | null {
  return useContext(CommentaryInteractiveContext)
}
