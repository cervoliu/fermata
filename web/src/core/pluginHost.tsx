import { createContext, useContext, useRef } from 'react'
import type { DirectorCueSet, ScoreAnnotationLayer, StaffRef } from './types'

/** One directed shot: the staves on screen over `[perfTickStart, perfTickEnd)`. */
export interface FramedShot {
  readonly perfTickStart: number
  readonly perfTickEnd: number
  readonly staves: ReadonlySet<StaffRef>
}

/**
 * Which staves the score currently frames, published by the score view whenever a directed plan
 * lands (null: no directed plan, every staff counts as framed). Read synchronously per frame.
 */
export class FramingStore {
  private shots: readonly FramedShot[] | null = null
  private readonly listeners = new Set<() => void>()

  set(shots: readonly FramedShot[] | null): void {
    this.shots = shots
    for (const fn of this.listeners) fn()
  }

  framedAt(perfTick: number): ReadonlySet<StaffRef> | null {
    if (!this.shots) return null
    return this.shots.find((s) => perfTick >= s.perfTickStart && perfTick < s.perfTickEnd)?.staves ?? null
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
}

/** What enabled plugins hand to the score (ink layers, director cues), and what the score hands back (framing). */
export interface PluginHostValue {
  readonly scoreLayers: readonly ScoreAnnotationLayer[]
  readonly directorCueSets: readonly DirectorCueSet[]
  readonly framing: FramingStore
}

const EMPTY: PluginHostValue = { scoreLayers: [], directorCueSets: [], framing: new FramingStore() }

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
