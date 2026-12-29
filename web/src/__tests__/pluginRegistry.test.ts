import { describe, expect, it } from 'vitest'
import type { AppUIState, MovementBundle } from '../core/types'
import { resolveCaptureViews, resolveSlotViews } from '../plugins/registry'

describe('plugin registry', () => {
  it('returns slot views in enabledPlugins order and skips unknown ids', () => {
    const bundle = {
      enabledPlugins: ['form-timeline', 'no-such-plugin', 'multi-level-commentary', 'score-verovio', 'vocal-lyrics'],
      plugins: { 'multi-level-commentary': [{ id: 'c1' }], 'vocal-lyrics': [] },
    } as unknown as MovementBundle
    expect(resolveSlotViews(bundle, 'side-right').map((v) => v.pluginId)).toEqual(['multi-level-commentary'])
    expect(resolveSlotViews(bundle, 'stage-main').map((v) => v.pluginId)).toEqual(['score-verovio'])
    // vocal-lyrics is enabled but has no lines, so it is inactive.
    expect(resolveSlotViews(bundle, 'stage-aux')).toEqual([])
    expect(resolveSlotViews(bundle, 'settings').map((v) => v.pluginId)).toEqual(['multi-level-commentary'])
  })

  it('collects capture views from enabled plugins only', () => {
    const ui = {} as AppUIState
    const withForm = { enabledPlugins: ['score-verovio', 'form-timeline'], form: [{}] } as unknown as MovementBundle
    expect(resolveCaptureViews(withForm, ui)).toEqual(['form-timeline'])
    expect(resolveCaptureViews({ ...withForm, form: [] }, ui)).toEqual([])
    expect(resolveCaptureViews({ ...withForm, enabledPlugins: ['score-verovio'] }, ui)).toEqual([])
  })
})
