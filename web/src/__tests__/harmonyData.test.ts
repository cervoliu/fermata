import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MeterSpec, MovementBundle, Translate } from '../core/types'
import { applyLocaleOverlay, loadMovementBundle } from '../core/workLoader'
import { getHarmony, harmonyScoreLabels } from '../plugins/harmony/harmonyData'
import { PLUGINS } from '../plugins/registry'

// 4/4 with a one-beat pickup (m.0) and bars 1–4: m.1 starts at tick 480, the movement ends at 8160.
const meter: MeterSpec = {
  numerator: 4,
  denominator: 4,
  totalMeasures: 4,
  irregularBars: [{ m: 0, ticks: 480 }],
}

const harmonyFile = {
  keyAreas: [
    { at: { m: 0 }, key: 'E♭ major' },
    { at: { m: 3 }, key: 'C minor' },
  ],
  markers: [
    { at: { m: 2, beat: 3 }, kind: 'HC' },
    { at: { m: 3 }, kind: 'V-pedal', end: { m: 4, beat: 3 } },
    { at: { m: 4, beat: 3 }, kind: 'PAC' },
  ],
}

function stubWork(enabledPlugins: string[]) {
  const mvtBase = '/works/w/movements/m1'
  const files: Record<string, unknown> = {
    '/works/w/work.json': {
      workId: 'w',
      title: 'Work',
      composer: 'C',
      locales: ['en'],
      movements: [
        {
          id: 'm1',
          title: 'I',
          meter,
          enabledPlugins,
          paths: {
            score: 'score/full.mxl',
            condensedScore: 'score/condensed.musicxml',
            form: 'guide/form.json',
            alignment: 'alignments/demo.alignment.json',
            harmony: 'guide/harmony.json',
          },
        },
      ],
    },
    [`${mvtBase}/guide/form.json`]: { sections: [] },
    [`${mvtBase}/alignments/demo.alignment.json`]: {
      recordingId: 'demo',
      label: 'Demo',
      durationSec: 10,
      points: [
        { tick: 0, timeSec: 0 },
        { tick: 8160, timeSec: 10 },
      ],
    },
    [`${mvtBase}/guide/harmony.json`]: harmonyFile,
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('.musicxml')) return new Response('<score-partwise/>')
      return url in files ? Response.json(files[url]) : new Response(null, { status: 404 })
    })
  )
}

describe('harmony plugin data', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('loads guide/harmony.json into ticks, each key area ending where the next starts', async () => {
    stubWork(['score-verovio', 'harmony'])
    const bundle = await loadMovementBundle('/works/w', 'm1', PLUGINS)
    expect(getHarmony(bundle)).toEqual({
      keyAreas: [
        { key: 'E♭ major', tickStart: 0, tickEnd: 4320 },
        { key: 'C minor', tickStart: 4320, tickEnd: 8160 },
      ],
      markers: [
        { kind: 'HC', tick: 3360 },
        { kind: 'V-pedal', tick: 4320, tickEnd: 7200 },
        { kind: 'PAC', tick: 7200 },
      ],
    })
  })

  it('stays empty when the movement does not enable the plugin', async () => {
    stubWork(['score-verovio'])
    const bundle = await loadMovementBundle('/works/w', 'm1', PLUGINS)
    expect(bundle.plugins.harmony).toBeUndefined()
    expect(getHarmony(bundle)).toEqual({ keyAreas: [], markers: [] })
  })

  it('passes through a locale overlay unchanged (no free text)', async () => {
    stubWork(['harmony'])
    const bundle = await loadMovementBundle('/works/w', 'm1', PLUGINS)
    const out = applyLocaleOverlay(bundle, null, { movement: { title: '第一乐章' } }, PLUGINS)
    expect(out.plugins.harmony).toBe(bundle.plugins.harmony)
  })
})

describe('harmony score labels', () => {
  const t = ((key: string, p?: Record<string, string>) =>
    key === 'harmony.keyMinor' ? `${p!.tonicLower} 小调` : `${p!.tonic} 大调`) as unknown as Translate
  const bundle = {
    form: [
      { id: 'A1', shortLabel: 'A1 开篇牧歌', tickStart: 0 },
      { id: 'B1', shortLabel: 'B1 阿尔卑斯', tickStart: 4320 },
    ],
    plugins: {
      harmony: {
        keyAreas: [
          { key: 'E♭ major', tickStart: 0, tickEnd: 2400 },
          { key: 'C minor', tickStart: 2400, tickEnd: 8160 },
        ],
        markers: [
          { kind: 'HC', tick: 3360 },
          { kind: 'V-pedal', tick: 4320, tickEnd: 7200 },
        ],
      },
    },
  } as unknown as MovementBundle

  it('labels section starts with the key in force, other key changes alone, and markers by their tags', () => {
    expect(harmonyScoreLabels(bundle, t)).toEqual([
      { tick: 0, text: 'A1  E♭ 大调', kind: 'section' },
      { tick: 4320, text: 'B1  c 小调', kind: 'section' },
      { tick: 2400, text: 'c 小调', kind: 'key' },
      { tick: 3360, text: 'HC', kind: 'mark' },
      { tick: 4320, tickEnd: 7200, text: 'V ped.', kind: 'mark' },
    ])
  })

  it('has nothing to label without harmony data', () => {
    expect(harmonyScoreLabels({ ...bundle, plugins: {} } as MovementBundle, t)).toEqual([])
  })
})
