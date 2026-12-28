import { describe, expect, it } from 'vitest'
import type { AppUIState, MovementBundle } from '../core/types'
import { resolveCaptureViews, resolveSlotViews } from '../plugins/registry'

describe('plugin registry', () => {
  it('returns slot views in enabledPlugins order and skips unknown ids', () => {
    const ids = ['form-timeline', 'no-such-plugin', 'multi-level-commentary', 'score-verovio']
    expect(resolveSlotViews(ids, 'side-right').map((v) => v.pluginId)).toEqual(['multi-level-commentary'])
    expect(resolveSlotViews(ids, 'stage-main').map((v) => v.pluginId)).toEqual(['score-verovio'])
    expect(resolveSlotViews(ids, 'stage-aux')).toEqual([])
  })

  it('collects capture views from enabled plugins only', () => {
    const ui = {} as AppUIState
    const withForm = { enabledPlugins: ['score-verovio', 'form-timeline'], form: [{}] } as unknown as MovementBundle
    expect(resolveCaptureViews(withForm, ui)).toEqual(['form-timeline'])
    expect(resolveCaptureViews({ ...withForm, form: [] }, ui)).toEqual([])
    expect(resolveCaptureViews({ ...withForm, enabledPlugins: ['score-verovio'] }, ui)).toEqual([])
  })
})
