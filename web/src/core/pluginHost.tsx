import { createContext, useContext, useRef } from 'react'
import type { DirectorCueSet, ScoreAnnotationLayer, ScoreMargin } from './types'

/** What enabled plugins hand to the score: ink layers, director cues and margin marks, in `enabledPlugins` order. */
export interface PluginHostValue {
  readonly scoreLayers: readonly ScoreAnnotationLayer[]
  readonly directorCueSets: readonly DirectorCueSet[]
  readonly scoreMargins: readonly ScoreMargin[]
}

const EMPTY: PluginHostValue = { scoreLayers: [], directorCueSets: [], scoreMargins: [] }

export const PluginHostContext = createContext<PluginHostValue>(EMPTY)

export function usePluginHost(): PluginHostValue {
  return useContext(PluginHostContext)
}

/** Keep the previous array while its elements are identical, so identity-keyed caches stay warm. */
export function useStableArray<T>(next: readonly T[]): readonly T[] {
  const ref = useRef(next)
  const prev = ref.current
  if (prev !== next && (prev.length !== next.length || prev.some((v, i) => v !== next[i]))) ref.current = next
  return ref.current
}
