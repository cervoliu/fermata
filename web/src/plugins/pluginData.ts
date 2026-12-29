import type { MovementBundle } from '../core/types'

export function nonEmpty(val: string | undefined, fallback: string): string {
  return typeof val === 'string' && val.trim() !== '' ? val : fallback
}

/** Typed read of a plugin's compiled movement data; `empty` when the plugin is not enabled or has none. */
export function pluginData<T>(bundle: MovementBundle, pluginId: string, empty: T): T {
  return (bundle.plugins[pluginId] as T | undefined) ?? empty
}
