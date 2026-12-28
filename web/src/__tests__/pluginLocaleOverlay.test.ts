import { describe, expect, it } from 'vitest'
import type { MovementBundle } from '../core/types'
import { applyLocaleOverlay } from '../core/workLoader'
import { getMotifData } from '../plugins/motifs/motifData'
import { getCommentary } from '../plugins/multi-level-commentary/commentaryData'
import { PLUGINS } from '../plugins/registry'

const base = {
  work: { workId: 'w', title: 'Work', composer: 'C', locales: ['en', 'zh-CN'], movements: [] },
  title: 'I', keySignature: 'C', partLabels: {}, form: [],
  defaultAlignment: { recordingId: 'demo', label: 'Demo', durationSec: 1, points: [] },
  plugins: {
    motifs: {
      staffRosterHash: '0123456789abcdef',
      motifs: [{ id: 'M1', code: 'M1', name: 'Theme', color: '#2b7a9b', description: 'Opening',
        occurrences: [{ id: 'M1-1', note: 'Violins', tickStart: 0, tickEnd: 960, target: { families: ['strings_high'] } }] }],
    },
    'multi-level-commentary': [{ id: 'c1', motifIds: ['M1'], beginner: { title: 'Start', body: 'Listen.' },
      advanced: { title: 'Start', body: 'Analyse.' } }],
  },
} as unknown as MovementBundle

describe('plugin locale overlays', () => {
  it('localizes each plugin slice by its data key and keeps structure', () => {
    const out = applyLocaleOverlay(base, null, {
      motifs: { M1: { name: '主题', occurrences: { 'M1-1': { note: '小提琴' } } } },
      commentary: { c1: { beginner: { title: '开始' } } },
    }, PLUGINS)
    const { motifs, staffRosterHash } = getMotifData(out)
    expect(motifs[0].name).toBe('主题')
    expect(motifs[0].description).toBe('Opening')
    expect(motifs[0].occurrences[0]).toMatchObject({ note: '小提琴', tickStart: 0, tickEnd: 960 })
    expect(staffRosterHash).toBe('0123456789abcdef')
    expect(getCommentary(out)[0].beginner).toEqual({ title: '开始', body: 'Listen.' })
  })

  it('leaves plugin data untouched without an overlay slice', () => {
    const out = applyLocaleOverlay(base, null, { movement: { title: '第一乐章' } }, PLUGINS)
    expect(out.title).toBe('第一乐章')
    expect(out.plugins.motifs).toBe(base.plugins.motifs)
  })
})
