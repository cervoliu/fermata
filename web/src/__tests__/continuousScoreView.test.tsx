import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { buildPerformanceTimeline, perfTickToScorePosition } from '../core/performanceTimeline'
import type { AppUIState, MeasureSegment, MovementBundle } from '../core/types'
import { useFermata } from '../core/context'
import { ContinuousScoreView } from '../plugins/score-verovio/ContinuousScoreView'
import { MotifTracker } from '../plugins/motifs/MotifTracker'
import { buildContinuousScoreProjection } from '../plugins/score-verovio/continuousScoreProjection'
import { engraveContinuousScore } from '../plugins/score-verovio/verovioToolkit'

vi.mock('../core/context', () => {
  const useFermata = vi.fn()
  return {
    useFermata,
    usePlaybackSelector: <T,>(select: (f: unknown) => T) => select(useFermata().controller.getFrame()),
  }
})
vi.mock('../i18n/context', () => ({ useLocale: () => ({ t: (key: string) => key }) }))

const meter = { numerator: 4, denominator: 4, totalMeasures: 2 }
const musicXml = `<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
  <part id="P1">${[1, 2].map(m => `<measure number="${m}">
    <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
    <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><type>whole</type></note>
  </measure>`).join('')}</part></score-partwise>`
const taken: MeasureSegment[] = [[1, 2], [1, 2]]

it('unfolds fit-peak, seeks pass two and rejects incompatible frames during recording switches', async () => {
  // Warm real Verovio results so React act can flush the engraving promises synchronously.
  for (const segments of [taken, undefined]) {
    const p = buildContinuousScoreProjection({ musicXml, meter, segments })
    await engraveContinuousScore(p.musicXml, p.meter)
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1200)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600)
  const host = document.createElement('div')
  const root = createRoot(host)
  let timeline = buildPerformanceTimeline(meter, taken)
  const position = (tick: number) => ({
    ...perfTickToScorePosition(tick, meter, timeline), isPlaying: false, timeSec: 0,
  })
  let frame = position(0)
  let publish: (next: typeof frame) => void = () => {}
  const seekPerfTick = vi.fn()
  const onEngraveError = vi.fn()
  let recording: { id: string; segments?: MeasureSegment[] } = { id: 'taken', segments: taken }
  vi.mocked(useFermata).mockReturnValue({
    controller: {
      getFrame: () => frame, getTimeline: () => timeline, isDeterministic: () => false,
      subscribe: (fn: typeof publish) => { publish = fn; return () => { publish = () => {} } },
    },
    actions: { getActiveRecording: () => recording, seekPerfTick },
  } as unknown as ReturnType<typeof useFermata>)
  const bundle = { work: { workId: 'test' }, movementId: '1', meter, defaultAlignment: { segments: taken }, motifs: [] } as unknown as MovementBundle
  const render = () => act(async () => {
    const ui = {
      scrollFraming: 'overview',
      overviewStaffPx: null,
      activeRecordingId: recording.id,
      recordings: [recording],
    } as AppUIState
    root.render(<ContinuousScoreView {...{ bundle, ui, musicXml, onEngraveError }} active />)
  })
  const badge = () => host.querySelector('.fm-playhead-badge')?.textContent
  const stage = () => host.querySelector('.fm-score-stage')!
  try {
    await render()
    const firstStage = stage()
    expect(firstStage, host.textContent ?? '').toBeTruthy()
    const pointer = (type: string, clientX: number) =>
      firstStage.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX }))
    pointer('pointerdown', 10000)
    pointer('pointerup', 10000)
    expect(seekPerfTick).toHaveBeenLastCalledWith(3 * 1920)
    pointer('pointerdown', 800)
    pointer('pointermove', -10000)
    expect(badge()).toBe('2 · ②')
    pointer('pointercancel', -10000)
    expect(seekPerfTick.mock.calls.at(-1)?.[0]).toBeGreaterThan(3 * 1920)

    // Same duration, different order. A total-ticks-only guard would accept this frame.
    timeline = buildPerformanceTimeline(meter, [[2, 2], [1, 2], [1, 1]])
    publish(position(0))
    expect(badge()).toBe('1')

    recording = { id: 'skipped' }
    timeline = buildPerformanceTimeline(meter)
    frame = position(1920)
    publish(frame)
    expect(badge()).toBe('1')
    await render()
    expect(stage()).not.toBe(firstStage)
    expect(badge()).toBe('2')
    const skippedStage = stage()
    recording = { id: 'taken', segments: taken }
    timeline = buildPerformanceTimeline(meter, taken)
    frame = position(3840)
    await render()
    expect(stage()).not.toBe(skippedStage)
    expect(badge()).toBe('1 · ②')
    // Unrelated React rerender must never overwrite the imperatively owned pass-2 badge text
    await render()
    expect(badge()).toBe('1 · ②')

    recording = { id: 'invalid', segments: [[1, 3]] }
    await render()
    expect(host.textContent).toContain('Invalid performance segments')
    expect(stage()).toBeNull()
    expect(onEngraveError).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
}, 15000)

it('seeks the next performed motif and wraps after pass two', async () => {
  const p = buildContinuousScoreProjection({ musicXml, meter, segments: taken })
  await engraveContinuousScore(p.musicXml, p.meter)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const host = document.createElement('div')
  const root = createRoot(host)
  const seekPerfTick = vi.fn()
  const setActiveMotifId = vi.fn()
  const recording = { id: 'taken', segments: taken }
  let perfTick = 480
  const bundle = {
    work: { workId: 'test' }, movementId: '1', musicXml, meter,
    plugins: { motifs: { motifs: [{ id: 'theme', code: 'M1', name: 'Theme', color: '#2b7a9b', description: 'Theme', occurrences: [{ id: 'theme-1', start: { m: 1, beat: 2 }, tickStart: 480, tickEnd: 960, target: { families: ['strings_high'] } }] }] } },
  } as unknown as MovementBundle
  const ui = {
    scrollFraming: 'overview', overviewStaffPx: null, scrollMode: 'scroll', mode: 'workbench', activeMotifId: null,
    activeRecordingId: 'taken', recordings: [{ ...recording, alignment: [{ tick: 0, timeSec: 0 }, { tick: 7680, timeSec: 16 }] }],
  } as unknown as AppUIState
  vi.mocked(useFermata).mockReturnValue({
    bundle,
    ui,
    controller: {
      getFrame: () => ({ perfTick, m: 1, scoreTick: 480 }),
      getTimeline: () => buildPerformanceTimeline(meter, taken),
      isDeterministic: () => false, subscribe: () => () => {},
    },
    actions: {
      getActiveRecording: () => recording,
      seekPerfTick,
      setActiveMotifId,
      reportScoreShellBridge: vi.fn(),
    },
  } as unknown as ReturnType<typeof useFermata>)
  try {
    await act(async () => root.render(<MotifTracker bundle={bundle} ui={ui} />))
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-motif-tracker-item]'))
    expect(buttons.length).toBe(1)
    // Single click toggles motif isolation
    buttons[0].click()
    expect(setActiveMotifId).toHaveBeenLastCalledWith('theme')
    // Double click seeks next performed motif and wraps after pass two
    buttons[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(seekPerfTick).toHaveBeenLastCalledWith(3840 + 480)
    perfTick = 3840 + 480
    buttons[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(seekPerfTick).toHaveBeenLastCalledWith(480)
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})
