import { createHash, webcrypto } from 'node:crypto'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { useFermata } from '../core/context'
import { buildPerformanceTimeline, perfTickToScorePosition } from '../core/performanceTimeline'
import type { AppUIState, MovementBundle } from '../core/types'
import { PluginHostContext } from '../core/pluginHost'
import { motifPlugin } from '../plugins/motifs/motifPlugin'
import { ScoreVerovioPlugin } from '../plugins/score-verovio/ScoreVerovioPlugin'
import * as director from '../plugins/score-verovio/directorPlanner'
import { prepareScoreRoster } from '../plugins/score-verovio/motifNoteBindings'
import { engraveContinuousScore } from '../plugins/score-verovio/verovioToolkit'

vi.mock('../core/context', () => ({ useFermata: vi.fn() }))
vi.mock('../i18n/context', () => ({ useLocale: () => ({ t: (key: string) => key }) }))

const meter = { numerator: 4, denominator: 4, totalMeasures: 1 }
const musicXml = `<score-partwise version="4.0">
  <part-list><score-part id="P8"><part-name>Horn</part-name></score-part></part-list>
  <part id="P8"><measure number="1">
    <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves>
      <clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>G</sign><line>2</line></clef>
    </attributes>
    <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type><staff>1</staff></note>
    <backup><duration>4</duration></backup>
    <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><voice>2</voice><type>whole</type><staff>1</staff></note>
    <backup><duration>4</duration></backup>
    <note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration><voice>3</voice><type>whole</type><staff>2</staff></note>
  </measure></part>
</score-partwise>`

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps semantic addressing when the roster cannot be verified', async () => {
  vi.stubGlobal('crypto', {})
  const { lookup, roster } = await prepareScoreRoster(musicXml, true)
  expect(lookup).toBeNull()
  expect(roster.staves.map(s => s.ref)).toEqual(['P8#1', 'P8#2'])
})

it.each(['scroll', 'paged'] as const)('binds a direction-free %s capture to the exact staff and voice only for the expanded (canonical) XML', async (scrollMode) => {
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1200)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600)
  const plan = vi.spyOn(director, 'runDirectedPlanning')
  await engraveContinuousScore(musicXml, meter)
  const expectedHash = createHash('sha256').update('P8:2:divisi:0:horn').digest('hex').slice(0, 16)
  const timeline = buildPerformanceTimeline(meter)
  const recording = { id: 'audio', durationSec: 4, alignment: [{ tick: 0, timeSec: 0 }, { tick: 1920, timeSec: 4 }] }
  vi.mocked(useFermata).mockReturnValue({
    surface: 'capture',
    controller: {
      getFrame: () => ({ ...perfTickToScorePosition(0, meter, timeline), timeSec: 0, isPlaying: false }),
      getTimeline: () => timeline, isDeterministic: () => true, subscribe: () => () => {},
    },
    actions: { getActiveRecording: () => recording, reportScoreShellBridge: vi.fn() },
  } as unknown as ReturnType<typeof useFermata>)
  const host = document.createElement('div')
  const root = createRoot(host)
  const render = async (edition: 'condensed' | 'expanded', hash = expectedHash) => {
    const bundle = {
      work: { workId: 'test' }, movementId: 'm1', musicXml, meter,
      plugins: { motifs: { staffRosterHash: hash, motifs: [{ id: 'M1', code: 'M1', name: 'Horn', color: '#4f7356', occurrences: [{
        id: 'M1-1', start: { m: 1 }, end: { m: 2 }, tickStart: 0, tickEnd: 1920,
        staves: ['P8#1'], voices: { 'P8#1': ['2'] },
        target: { instruments: ['horn'], families: ['brass'] },
      }] }] } },
    } as unknown as MovementBundle
    const ui = {
      scrollMode, scrollFraming: 'directed', showMotifOverlay: true,
      scoreEditionByMode: { scroll: edition, paged: edition },
    } as AppUIState
    plan.mockClear()
    const pluginHost = {
      scoreLayers: [motifPlugin.scoreLayer!(bundle, ui)!],
      directorCueSets: [motifPlugin.directorCues!(bundle)!],
      scoreLabels: [],
    }
    await act(async () =>
      root.render(
        <PluginHostContext.Provider value={pluginHost}>
          <ScoreVerovioPlugin {...{ bundle, ui }} />
        </PluginHostContext.Provider>
      )
    )
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
      expect(host.querySelector('.fm-note-motif')).toBeTruthy()
      if (scrollMode === 'scroll') expect(plan).toHaveBeenCalled()
    })
    return plan.mock.calls.at(-1)?.[0].model
  }
  try {
    const full = await render('expanded')
    if (scrollMode === 'scroll') {
      expect(full?.rosterHash).toBe(expectedHash)
      expect(full?.cues[0].requirementBlockSets).toEqual([[0]])
    }
    expect(host.querySelectorAll('g.note.fm-note-motif')).toHaveLength(1)
    expect(host.querySelector('g.staff[data-n="1"] g.layer[data-n="2"] g.note.fm-note-motif')).toBeTruthy()

    const condensed = await render('condensed')
    if (scrollMode === 'scroll') {
      expect(condensed?.rosterHash).toBe('')
      expect(condensed?.cues[0].requirementBlockSets).toEqual([[0, 1]])
    }
    expect(host.querySelectorAll('g.note.fm-note-motif')).toHaveLength(3)

    const stale = await render('expanded', 'aaaaaaaaaaaaaaaa')
    if (scrollMode === 'scroll') {
      expect(stale?.rosterHash).toBe(expectedHash)
      expect(stale?.cues[0].requirementBlockSets).toEqual([[0, 1]])
    }
    expect(host.querySelectorAll('g.note.fm-note-motif')).toHaveLength(3)
  } finally {
    await act(async () => root.unmount())
  }
}, 15000)
