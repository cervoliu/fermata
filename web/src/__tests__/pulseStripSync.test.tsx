import { createHash, webcrypto } from 'node:crypto'
import { act, Profiler, useLayoutEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FermataContext, type FermataActions } from '../core/context'
import { normalizeFullScoreMusicXml } from '../core/fullScoreNormalizer'
import { buildPerformanceTimeline } from '../core/performanceTimeline'
import { PlaybackController } from '../core/playbackController'
import * as scoreResources from '../core/scoreResources'
import { BEATMAP_HEIGHT_MIN } from '../core/types'
import type {
  AppUIState, MeasureSegment, MeterSpec, MovementBundle, OrchestralFamilyId, PulseStripFrameSnapshot,
  PulseStripSceneSnapshot, RecordingSlot, ScoreShellBridge,
} from '../core/types'
import { LocaleProvider } from '../i18n/context'
import { BeatMapPlugin } from '../plugins/orchestra-beatmap/BeatMapPlugin'
import * as pulseModel from '../plugins/orchestra-beatmap/pulseStripModel'
import * as pulseCanvas from '../plugins/orchestra-beatmap/pulseStripCanvas'
import { drawFollow, drawOverview, prepareStrip, projectMotifs, type PulseCanvas } from '../plugins/orchestra-beatmap/pulseStripCanvas'
import {
  buildPulseEvents, buildPulseScene, buildXmlOverviewScene, createPulseStripHub, describePart, visiblePulseRows,
} from '../plugins/orchestra-beatmap/pulseStripModel'
import { ContinuousScoreView } from '../plugins/score-verovio/ContinuousScoreView'
import { buildContinuousScoreProjection } from '../plugins/score-verovio/continuousScoreProjection'
import * as directorClient from '../plugins/score-verovio/directorClient'
import { planDirectedPresentation } from '../plugins/score-verovio/directorPlanner'
import * as motifBindings from '../plugins/score-verovio/motifNoteBindings'
import * as passageModel from '../plugins/score-verovio/occurrencePassageModel'
import { ScoreVerovioPlugin } from '../plugins/score-verovio/ScoreVerovioPlugin'
import {
  buildOccurrencePassageModel, NOTE_FLAG_PIZZ, NOTE_FLAG_TIE_STOP, NOTE_FLAG_TREMOLO, NOTE_FLAG_UNPITCHED,
} from '../plugins/score-verovio/occurrencePassageModel'
import {
  buildDefaultMeasureInkTable, computePlayheadXForScale, createPlacementSolver,
} from '../plugins/score-verovio/placementSolver'
import * as scrollCamera from '../plugins/score-verovio/scrollCamera'
import * as staffGutter from '../plugins/score-verovio/staffGutter'
import * as trajectory from '../plugins/score-verovio/trajectorySampler'
import { engraveContinuousScore } from '../plugins/score-verovio/verovioToolkit'
import { CaptureCoordinator } from '../render/CaptureCoordinator'
import { CaptureProvider } from '../render/CaptureProvider'

// A Profiler cannot detect redundant state dispatches when React bails out.
// Wrap only the distinctive marking values used by the ruler fixture.
const rulerSetter = vi.hoisted(() => vi.fn())
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  return {
    ...react,
    useState(initial: unknown) {
      const [value, set] = react.useState(initial)
      if (typeof value !== 'string' || !value.startsWith('Ruler ')) return [value, set]
      return [value, (next: unknown) => {
        rulerSetter(next)
        set(next)
      }]
    },
  }
})

const camera = scrollCamera.createPchipScrollCamera([
  { tick: 0, x: 0, mNum: 1 }, { tick: 480, x: 180, mNum: 1 },
  { tick: 960, x: 330, mNum: 1 }, { tick: 3840, x: 1130, mNum: 2 },
])

function makeScene(): PulseStripSceneSnapshot {
  const blocks = ['Flute', 'Trumpet in B♭', 'Timpani', 'Cymbals', 'Horn', 'Trumpet II', 'Piano']
    .map((label, blockIdx) => ({
      label, blockIdx, startStaff: blockIdx, endStaff: blockIdx === 6 ? 7 : blockIdx,
      partId: 'P' + blockIdx, canonicalRef: 'P' + blockIdx, ...describePart(label), isUnpitched: blockIdx === 3,
    }))
  // Part-major input, tied trumpet across three notes, followed by a distinct 1-tick attack.
  const endpoint = { explicitPass: false }
  const events = buildPulseEvents({
    count: 10,
    seq: new Uint32Array(10),
    blockIdx: Uint16Array.of(0, 1, 1, 1, 1, 2, 3, 4, 5, 6),
    onsetTick: Int32Array.of(0, 480, 720, 960, 1200, 480, 480, 480, 480, 480),
    offTick: Int32Array.of(1920, 720, 960, 1200, 1201, 504, 481, 600, 530, 540),
    concertMidi: Int16Array.of(76, 60, 60, 60, 60, 46, -1, 58, 63, 51),
    dynamicLevel: Float32Array.of(-1, 7, 7, 7, 7, 4, 5, 3, 5, 3),
    flags: Uint8Array.of(0, 0, NOTE_FLAG_TIE_STOP, NOTE_FLAG_TIE_STOP | NOTE_FLAG_TREMOLO,
      0, 0, NOTE_FLAG_UNPITCHED, 0, 0, NOTE_FLAG_PIZZ),
  }, blocks, tick => tick / 240, camera.xAtTick, new Map([
    [1, { key: 'trumpet', start: endpoint }],
    [2, { key: 'trumpet', start: endpoint, stop: endpoint }],
    [3, { key: 'trumpet', stop: endpoint }],
  ]))
  return {
    sceneKey: 'fixture', sourceMusicXml: musicXml, edition: 'full', rosterHash: 'aaaaaaaabbbbbbbb',
    staffRefs: ['P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6#1', 'P6#2'],
    staffCount: 8, blockCount: blocks.length, totalPerfTicks: 3840,
    durationSec: 16, blocks, events, tickAtWorldX: camera.tickAtX, worldXAtTick: camera.xAtTick,
  }
}

function frame(timeSec: number): PulseStripFrameSnapshot {
  const scale = 1.25
  const playheadX = 276.25
  const tx = playheadX - camera.xAtTick(timeSec * 240) * scale
  return {
    revision: 3, timeSec, perfTick: timeSec * 240, scrollFraming: 'directed', isTerminal: false,
    scale, tx, playheadX, hostW: 1200, gutterWidth: 192,
    visWorldLeft: (192 - tx) / scale, visWorldRight: (1200 - tx) / scale,
    staffOpacity: Float32Array.of(0.5, 0.499, 0, 0, 0.1, 0, 0, 1),
  }
}

const palette = {
  families: [], laneCode: (id: string) => id, motifs: { all: [], byFamily: new Map() }, motifColors: new Map(),
  colorByMotif: false, activeMotifId: null,
}

function canvasContext() {
  return {
    fillStyle: '', globalAlpha: 1,
    save: vi.fn(), restore: vi.fn(), translate: vi.fn(), scale: vi.fn(), setTransform: vi.fn(),
    fillRect: vi.fn(), fillText: vi.fn(), measureText: (s: string) => ({ width: s.length * 5 }),
    beginPath: vi.fn(), rect: vi.fn(), roundRect: vi.fn(), clip: vi.fn(), arc: vi.fn(),
    moveTo: vi.fn(), fill: vi.fn(), stroke: vi.fn(),
  }
}

describe('co-axial pulse events', () => {
  it('never infers a tie start from matching pitches and a stop flag without XML', () => {
    const events = buildPulseEvents({
      count: 2, blockIdx: new Uint16Array(2), seq: new Uint32Array(2),
      onsetTick: Int32Array.of(0, 480), offTick: Int32Array.of(480, 960),
      concertMidi: Int16Array.of(60, 60), dynamicLevel: new Float32Array(2),
      flags: Uint8Array.of(0, NOTE_FLAG_TIE_STOP),
    }, makeScene().blocks, t => t / 240, camera.xAtTick)
    expect([...events.onsetTick]).toEqual([0, 480])
    expect([...events.offTick]).toEqual([480, 960])
    expect(events.voices).toEqual(['1', '1'])
  })

  it('bounds actual index and endpoint reads with a drone crossing 10,000 short attacks', () => {
    const scene = makeScene()
    const count = 10_001
    const events = buildPulseEvents({
      count, blockIdx: new Uint16Array(count), seq: new Uint32Array(count),
      onsetTick: Int32Array.from({ length: count }, (_, i) => i * 2),
      offTick: Int32Array.from({ length: count }, (_, i) => i ? i * 2 + 1 : count * 2),
      concertMidi: new Int16Array(count), dynamicLevel: new Float32Array(count), flags: new Uint8Array(count),
    }, scene.blocks, t => t / 240, t => t)
    let checks = 0
    const track = <T extends Float64Array | Uint32Array>(array: T) => new Proxy(array, {
      get(target, property) {
        if (typeof property === 'string' && /^\d+$/.test(property)) checks++
        return Reflect.get(target, property)
      },
    })
    scene.events = {
      ...events, worldXStart: track(events.worldXStart), worldXEnd: track(events.worldXEnd),
      maxEndIndex: events.maxEndIndex.map(track),
    }
    const stats = drawFollow(null, prepareStrip(scene, palette, []), scene,
      { ...frame(1), visWorldLeft: 19_997, visWorldRight: 19_998 }, 1200, 40)
    expect(stats.visibleExpandedCount).toBe(3) // drone, left release, right attack
    expect(checks).toBeGreaterThan(0)
    expect(checks).toBeLessThan(100)
    expect(visiblePulseRows(events, 19_997, 19_998)).toEqual([0, 9998, 9999])
    expect(visiblePulseRows(events, -2, -1)).toEqual([])
    expect(visiblePulseRows(events, 0, Infinity)).toEqual(Array.from({ length: count }, (_, i) => i))
  })

  it('preserves sight-reading lead and exact attack-to-release coverage in performance order', () => {
    const scene = makeScene()
    const e = scene.events
    expect(e.count).toBe(8)
    expect([...e.onsetTick]).toEqual([0, 480, 480, 480, 480, 480, 480, 1200])
    expect([e.onsetSec[1], e.offSec[1], e.offTick[1], e.offTick[7]]).toEqual([2, 5, 1200, 1201])
    expect(e.flags[1] & NOTE_FLAG_TREMOLO).toBeTruthy()
    expect(e.worldXEnd[1]).toBe(camera.xAtTick(1200))
    expect(e.concertMidi[3]).toBe(-1)
    expect([...e.worldXStart]).toEqual([...e.worldXStart].sort((a, b) => a - b))
    const f = frame(1.5)
    const world = scene.worldXAtTick(f.perfTick)
    expect(f.tx + world * f.scale).toBeCloseTo(f.playheadX, 4)
    const ctx = canvasContext()
    drawFollow(ctx as unknown as CanvasRenderingContext2D, prepareStrip(scene, palette, []), scene, f, 1200, 40)
    const attack = ctx.roundRect.mock.calls.find(([x]) => x > f.gutterWidth)!
    expect(attack[0] - f.playheadX).toBeCloseTo((e.worldXStart[1] - world) * f.scale, 4)
    expect(ctx.roundRect.mock.calls.some(([x, , w]) => x > f.gutterWidth && w === 3.5)).toBe(true)
    expect(ctx.arc).toHaveBeenCalled()
    expect(ctx.fillRect.mock.calls.filter(([, , w]) => w === 1.8)).toHaveLength(3)
  })

  it.each([28, 39, 40])('keeps brass desks and centered onsets inside a five-lane %ipx strip', height => {
    const scene = makeScene()
    const blocks = [...scene.blocks, { ...scene.blocks[0], blockIdx: scene.blockCount, familyId: 'vocal' as const }]
    const full = { ...scene, blocks, blockCount: blocks.length }
    const strip = prepareStrip(full, palette, [])
    expect(strip.lanes).toHaveLength(5)
    const laneH = height / strip.lanes.length
    const ctx = canvasContext()
    const f = frame(1.5)
    drawFollow(ctx as unknown as CanvasRenderingContext2D, strip, full, f, 1200, height)
    const center = (strip.laneIndex.get('brass')! + 0.5) * laneH
    const desks = ctx.roundRect.mock.calls.filter(([x, y, , h]) =>
      x > f.gutterWidth && Math.abs(y + h / 2 - center) < laneH / 2)
    const centers = desks.map(([, y, , h]) => y + h / 2)
    const offset = Math.min(1.6, laneH * 0.22)
    expect(Math.min(...centers)).toBeCloseTo(center - offset)
    expect(Math.max(...centers)).toBeCloseTo(center + offset)
    const ticks = ctx.fillRect.mock.calls.filter(([, y, w, h]) =>
      (w === 1.5 || w === 1.8) && Math.abs(y + h / 2 - center) < laneH / 2)
    expect(ticks).toHaveLength(centers.length)
    ticks.forEach(([, y, , h], i) => expect(y + h / 2).toBeCloseTo(centers[i], 12))
    for (const [, y, , h] of desks) {
      expect(y).toBeGreaterThanOrEqual(center - laneH / 2)
      expect(y + h).toBeLessThanOrEqual(center + laneH / 2)
      expect(h).toBeCloseTo(laneH * 0.54)
    }
    for (const [, y, , h] of ticks) {
      expect(y).toBeGreaterThanOrEqual(center - laneH / 2 + 0.1 - 1e-10)
      expect(y + h).toBeLessThanOrEqual(center + laneH / 2 - 0.1 + 1e-10)
    }
  })

  it('uses the keys code only for a known keyboard-only harp and keys lane', () => {
    const scene = makeScene()
    const code = (labels: string[]) => {
      const blocks = scene.blocks.map((block, i) => {
        const label = labels[i % labels.length]
        return { ...block, label, ...describePart(label) }
      })
      return prepareStrip({ ...scene, blocks }, palette, []).lanes[0].code
    }
    expect(code(['Piano', 'Celesta', 'Organ'])).toBe('keys')
    expect(code(['Harp'])).toBe('harp_keys')
    expect(code(['Harp', 'Piano'])).toBe('harp_keys')
    expect(prepareStrip(null, { ...palette, families: [{ id: 'harp_keys', label: 'Harp', color: '#123456' }] },
      []).lanes[0].code).toBe('harp_keys')
  })

  it('keeps ranked capsules and onset marks inside all eight lanes at minimum height', () => {
    const scene = makeScene()
    const blocks = [...scene.blocks]
    for (const familyId of ['vocal', 'strings_high', 'strings_low', 'ensemble'] as const) {
      blocks.push({ ...blocks[0], familyId, blockIdx: blocks.length })
    }
    const full = { ...scene, blocks, blockCount: blocks.length }
    const strip = prepareStrip(full, palette, [])
    expect(strip.lanes).toHaveLength(8)
    const laneH = BEATMAP_HEIGHT_MIN / strip.lanes.length
    const ctx = canvasContext()
    const f = frame(1.5)
    drawFollow(ctx as unknown as CanvasRenderingContext2D, strip, full, f, 1200, BEATMAP_HEIGHT_MIN)
    expect(ctx.fillRect.mock.calls.filter(([x, , w]) => x === 10 && w === 5)).toHaveLength(8)
    const codes = strip.lanes.map(lane => lane.code)
    expect(ctx.fillText.mock.calls.some(([label]) => codes.includes(label))).toBe(false)
    const bars = ctx.roundRect.mock.calls.filter(([x]) => x >= f.gutterWidth)
    const ticks = ctx.fillRect.mock.calls.filter(([, , w]) => w === 1.8 || w === 1.5)
    expect(bars.length).toBeGreaterThan(0)
    expect(ticks.length).toBeGreaterThan(0)
    for (const [, y, , h] of [...bars, ...ticks]) {
      const top = Math.floor((y + h / 2) / laneH) * laneH
      expect(h).toBeLessThanOrEqual(laneH - 0.4)
      expect(y).toBeGreaterThanOrEqual(top)
      expect(y + h).toBeLessThanOrEqual(top + laneH)
    }
  })

  it('separates whispered and folded staves, deduplicates alerts and excludes final releases', () => {
    const scene = makeScene()
    const strip = prepareStrip(scene, palette, [])
    expect(strip.lanes.map(l => l.id)).toEqual(['woodwinds', 'brass', 'percussion', 'harp_keys'])
    const at = (time: number, override = {}) => drawFollow(null, strip, scene, { ...frame(time), ...override }, 1200, 40)
    expect(at(0.699).activeFoldedTags).toEqual([])
    const warning = at(0.7)
    expect(warning.visibleExpandedCount).toBe(1)
    expect(warning.visibleFoldedCount).toBe(7)
    expect(warning.renderedFoldedBlockIds).toEqual([1, 2, 3, 4, 5, 6])
    expect(warning.activeFoldedTags).toEqual(['Trp', 'Hn', 'Timp', 'Cym', 'Pno'])
    expect(at(2).activeFoldedTags).toContain('Cym')
    expect(at(481 / 240).activeFoldedTags).not.toContain('Cym')
    expect(at(2.1).activeFoldedTags).not.toContain('Timp')
    expect(at(1201 / 240).activeFoldedTags).toEqual([])
    expect(at(2, { isTerminal: true }).activeFoldedTags).toEqual([])
    const outside = at(1, { visWorldLeft: 700, visWorldRight: 702 })
    expect(outside.visibleFoldedCount).toBe(0)
    expect(outside.activeFoldedTags).toContain('Cym')
    // Sustained flute and tied trumpet started left of the viewport.
    const left = at(4, { visWorldLeft: 330, visWorldRight: 331 })
    expect([left.visibleExpandedCount, left.visibleFoldedCount]).toEqual([1, 1])
  })

  it('recognizes specific percussion and compound instrument names before generic families', () => {
    const names = ['Bass Drum', 'Snare Drum', 'Tam-tam', 'Tambourine', 'Glockenspiel', 'Xylophone',
      'Triangle', 'Becken', 'Pauken', 'Bass Clarinet', 'English Horn', 'Contrabassoon',
      'Violin II', 'Double Bass', 'Bass', 'Trompeten in F']
    expect(names.map(name => describePart(name).shortTag)).toEqual([
      'B.Dr', 'S.Dr', 'Tam', 'Tamb', 'Glock', 'Xyl', 'Tri', 'Cym', 'Timp', 'B.Cl', 'E.Hn',
      'Cbsn', 'Vln II', 'Cb', 'Bass', 'Trp',
    ])
  })

  it.each([
    ['flute1', 'Fl', 'woodwinds'],
    ['flute12', 'Fl', 'woodwinds'],
    ['fluteall', 'Fl', 'woodwinds'],
    ['oboe12', 'Ob', 'woodwinds'],
    ['clarinet1', 'Cl', 'woodwinds'],
    ['bassclarinet', 'B.Cl', 'woodwinds'],
    ['englishhorn', 'E.Hn', 'woodwinds'],
    ['bassoon12', 'Bsn', 'woodwinds'],
    ['contrabassoon1', 'Cbsn', 'woodwinds'],
    ['doublebassoon', 'Cbsn', 'woodwinds'],
    ['horn12', 'Hn', 'brass'],
    ['horn34', 'Hn', 'brass'],
    ['Trompa en Fa I / II', 'Hn', 'brass'],
    ['Trompeta en Si♭ I / II', 'Trp', 'brass'],
    ['trumpet12', 'Trp', 'brass'],
    ['trombone12', 'Trb', 'brass'],
    ['basstrombone', 'Trb', 'brass'],
    ['bassdrum', 'B.Dr', 'percussion'],
    ['snaredrum', 'S.Dr', 'percussion'],
    ['sidedrum', 'S.Dr', 'percussion'],
    ['tamtam', 'Tam', 'percussion'],
    ['violin1', 'Vln I', 'strings_high'],
    ['Violín', 'Vln I', 'strings_high'],
    ['violin2', 'Vln II', 'strings_high'],
    ['2violin', 'Vln II', 'strings_high'],
    ['Zweite Violinen.', 'Vln II', 'strings_high'],
    ['Erste Violinen.', 'Vln I', 'strings_high'],
    ['Geigen zweiten', 'Vln II', 'strings_high'],
    ['Violini secondi', 'Vln II', 'strings_high'],
    ['Seconds Violons', 'Vln II', 'strings_high'],
    ['Violons deuxièmes', 'Vln II', 'strings_high'],
    ['Violoncelli secondi', 'Vc', 'strings_low'],
    ['viola1', 'Vla', 'strings_low'],
    ['viola2', 'Vla', 'strings_low'],
    ['violoncello1', 'Vc', 'strings_low'],
    ['violoncello2', 'Vc', 'strings_low'],
    ['violoncello12', 'Vc', 'strings_low'],
    ['doublebass', 'Cb', 'strings_low'],
    ['doublebass1', 'Cb', 'strings_low'],
    ['doublebass2', 'Cb', 'strings_low'],
    ['contrabass', 'Cb', 'strings_low'],
  ])('classifies compact MusicXML label %s with missing or generic sound', (label, shortTag, familyId) => {
    for (const sound of ['', 'strings.group']) {
      expect(describePart(label, sound)).toMatchObject({ shortTag, familyId })
    }
  })

  it('resolves nested and active motifs once, with no span reads during follow frames', () => {
    const scene = makeScene()
    const occurrence = {
      id: 'entry', tickStart: 0, tickEnd: 1200, start: { m: 1 }, end: { m: 2 },
      target: { families: ['brass' as const] },
    }
    const outer = { id: 'outer', color: '#abc123', tickStart: 0, tickEnd: 1200, occurrence }
    const spans = [
      { ...outer, id: 'active', color: '#456789', tickStart: 1199 },
      ...Array.from({ length: 470 }, (_, i) => ({ ...outer, id: 'expired', tickStart: i, tickEnd: i + 1 })),
      outer,
    ]
    const strip = prepareStrip(scene, {
      ...palette, motifs: { all: spans, byFamily: new Map([['brass', spans]]) },
      colorByMotif: true, activeMotifId: 'active',
    }, [])
    expect(strip.motifMatch).toBeInstanceOf(Int16Array)
    expect(strip.colors[strip.motifMatch[1]].id).toBe('active')
    expect(strip.colors[strip.motifMatch[4]].id).toBe('outer')
    expect(strip.motifMatch[7]).toBe(-1) // attack at the exclusive end
    for (const row of strip.layout) {
      row.motifs = new Proxy(row.motifs, { get() { throw new Error('frame read a motif span') } })
    }
    const ctx = { ...canvasContext(), fillStyle: '' }
    const fills: string[] = []
    ctx.fill.mockImplementation(() => fills.push(ctx.fillStyle))
    for (const time of [2, 1, 2]) {
      drawFollow(ctx as unknown as CanvasRenderingContext2D, strip, scene, frame(time), 1200, 40)
    }
    expect(fills.filter(color => color === '#456789')).toHaveLength(3)
  })

  it('ignores stale or unverifiable physical staves and falls back to the semantic instrument', () => {
    const scene = makeScene()
    const motifs = projectMotifs([{
      id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
      occurrences: [{
        id: 'entry', tickStart: 480, tickEnd: 960, start: { m: 1, beat: 2 }, end: { m: 1, beat: 3 },
        target: { families: ['brass'], instruments: ['horn'] }, staves: ['P1'],
      }],
    }], buildPerformanceTimeline(meter))
    const matchedBlocks = (score: PulseStripSceneSnapshot, motifStaffRosterHash?: string) => {
      const strip = prepareStrip(score, { ...palette, motifs, motifStaffRosterHash, colorByMotif: true }, [])
      return [...score.events.blockIdx].filter((_, i) => strip.motifMatch[i] >= 0)
    }
    expect(matchedBlocks(scene, 'ccccccccdddddddd')).toEqual([4])
    expect(matchedBlocks(scene)).toEqual([4])
    expect(matchedBlocks({ ...scene, rosterHash: undefined }, scene.rosterHash)).toEqual([4])
    expect(matchedBlocks({ ...scene, edition: 'study' }, scene.rosterHash)).toEqual([4])
    expect(matchedBlocks(scene, scene.rosterHash)).toEqual([1])
  })

  it('projects verified motif colors onto repeated passes and isolates physical staves within a lane', () => {
    const scene = makeScene()
    const timeline = buildPerformanceTimeline(meter, [[1, 2], [1, 2]])
    const motifs = projectMotifs([{
      id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
      occurrences: [{
        id: 'entry', tickStart: 480, tickEnd: 960, start: { m: 1, beat: 2 }, end: { m: 1, beat: 3 },
        target: { families: ['brass'] }, staves: ['P1'],
      }],
    }], timeline)
    const strip = prepareStrip(scene, {
      ...palette, motifs, motifStaffRosterHash: scene.rosterHash, activeMotifId: 'A', colorByMotif: true,
    }, [])
    expect(strip.layout[1].motifs.map(m => m.tickStart)).toEqual([480, 4320])
    expect(strip.layout[5].motifs).toEqual([])
    const ctx = { ...canvasContext(), fillStyle: '', globalAlpha: 1 }
    const fills: [string, number][] = []
    ctx.fill.mockImplementation(() => fills.push([ctx.fillStyle, ctx.globalAlpha]))
    drawFollow(ctx as unknown as CanvasRenderingContext2D, strip, scene, frame(2), 1200, 40)
    expect(fills.filter(([color]) => color === '#754c78')).toEqual([['#754c78', 0.92]])
    expect(fills.some(([color, alpha]) => color !== '#754c78' && alpha < 0.3)).toBe(true)
  })
})

const meter = { numerator: 4, denominator: 4, totalMeasures: 2 }
const recording: RecordingSlot = {
  id: 'demo', label: 'Demo', durationSec: 16, globalDelayMs: 0, isDemoClock: true,
  alignment: [{ tick: 0, m: 1, beat: 1, timeSec: 0 }, { tick: 3840, m: 2, beat: 4, timeSec: 16 }],
}
const musicXml = `<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list>
  <part id="P1">${[1, 2].map(m => `<measure number="${m}">
    <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
    <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><type>whole</type></note>
  </measure>`).join('')}</part></score-partwise>`
const bundle = {
  meter, musicXml, movementId: '1', work: { workId: 'test' }, title: 'Test',
  defaultAlignment: { points: recording.alignment, durationSec: 16 },
  motifs: [], beatmapFamilies: [], beatmapEvents: [], form: [], commentary: [],
} as unknown as MovementBundle
const ui = {
  mode: 'workbench', scrollMode: 'scroll', scrollFraming: 'overview', overviewStaffPx: null,
  scoreEditionByMode: { scroll: 'study', paged: 'study' }, activeRecordingId: 'demo',
  recordings: [recording], beatmapHeight: 40, beatmapColorBy: 'family', activeMotifId: null,
} as AppUIState

function scoreScene(xml: string, segments?: readonly MeasureSegment[], staves = 1, sourceMeter: MeterSpec = meter,
  rosterHash = '1234567890abcdef') {
  const projection = buildContinuousScoreProjection({ musicXml: xml, meter: sourceMeter, segments })
  const staffGeoms = Array.from({ length: staves }, (_, staffIdx) => ({
    label: 'Piano', staffIdx, topY: 0, centerY: 360, bottomY: 720, height: 720, lineCount: 5,
  }))
  const model = buildOccurrencePassageModel({
    projection, meter: sourceMeter, staffGeoms, measureGeoms: [],
    inkTable: buildDefaultMeasureInkTable(staffGeoms, projection.occurrences.length),
    alignment: recording.alignment, durationSec: 16, globalDelayMs: 0, rosterHash,
  })
  return buildPulseScene(model, camera, 'full', 'fixture', xml, sourceMeter)
}

it('matches verified P1 on trumpet12 even when the authored family is ensemble', () => {
  const scene = scoreScene(musicXml.replace('Trumpet', 'trumpet12'))
  expect(scene.blocks[0]).toMatchObject({ partId: 'P1', familyId: 'brass' })
  const motifs = projectMotifs([{
    id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
    occurrences: [{
      id: 'entry', tickStart: 0, tickEnd: 1920, start: { m: 1 }, end: { m: 2 },
      target: { families: ['ensemble'] }, staves: ['P1'],
    }],
  }], buildPerformanceTimeline(meter))
  const match = (motifStaffRosterHash?: string) => {
    const strip = prepareStrip(scene, { ...palette, motifs, motifStaffRosterHash, colorByMotif: true }, [])
    return strip.colors[strip.motifMatch[0]]?.id
  }
  expect(match()).toBeUndefined()
  expect(match(scene.rosterHash)).toBe('A')
})

it.each([
  ['Scroll', 2], ['Scroll', 1], ['Paged', 1],
] as const)('highlights verified trumpet12 only on ensemble in %s Overview with Horn in m.%i', (mode, hornBar) => {
  const whole = '<note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration></note>'
  const rest = '<note><rest/><duration>4</duration></note>'
  const xml = `<score-partwise>
    <part-list><score-part id="P1"><part-name>trumpet12</part-name></score-part>
      <score-part id="P2"><part-name>Horn</part-name></score-part></part-list>
    <part id="P1"><measure number="1"><attributes><divisions>1</divisions></attributes>${whole}</measure>
      <measure number="2">${rest}</measure></part>
    <part id="P2"><measure number="1"><attributes><divisions>1</divisions></attributes>${hornBar === 1 ? whole : rest}</measure>
      <measure number="2">${hornBar === 2 ? whole : rest}</measure></part></score-partwise>`
  const scene = mode === 'Scroll' ? scoreScene(xml, undefined, 2)
    : buildXmlOverviewScene(xml, meter, undefined, 'full', '1234567890abcdef')
  expect(scene.blocks.map(block => block.familyId)).toEqual(['brass', 'brass'])
  const motifs = projectMotifs([{
    id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
    occurrences: [{
      id: 'entry', tickStart: 0, tickEnd: 1920, start: { m: 1 }, end: { m: 2 },
      target: { families: ['ensemble'] }, staves: ['P1'],
    }],
  }], buildPerformanceTimeline(meter))
  const strip = prepareStrip(scene, {
    ...palette, motifs, motifStaffRosterHash: scene.rosterHash, colorByMotif: true,
  }, [
    { familyId: 'ensemble', mStart: 1, mEnd: 1, tickStart: 0, tickEnd: 1920, intensity: 1, articulation: 'legato' },
    { familyId: 'brass', mStart: hornBar, mEnd: hornBar, tickStart: (hornBar - 1) * 1920, tickEnd: hornBar * 1920,
      intensity: 1, articulation: 'legato' },
  ])
  const ctx = canvasContext()
  const highlights: number[][] = []
  ctx.fill.mockImplementation(() => {
    if (ctx.fillStyle !== '#754c78') return
    const [x, y, w, h] = ctx.roundRect.mock.lastCall!
    highlights.push([x, x + w, y + h / 2])
  })
  drawOverview(ctx as unknown as CanvasRenderingContext2D, strip, scene, 1200, 40, 92, 3840)
  expect(highlights).toEqual([[92, 646, 30]])
  expect(strip.verifiedSpans![strip.laneIndex.get('brass')!]).toEqual([])
})

it.each(['Scroll', 'Paged'])('highlights each family of a verified multi-family motif in %s Overview', mode => {
  const families: OrchestralFamilyId[] = ['woodwinds', 'brass', 'strings_high', 'strings_low']
  expect(multiFamilyHighlights(mode, ['Flute', 'Horn', 'Violin', 'Cello'], families)).toEqual(families)
})

it.each(['Scroll', 'Paged'])('highlights both authored lanes for verified trumpet12 and Horn in %s Overview', mode => {
  expect(multiFamilyHighlights(mode, ['trumpet12', 'Horn'], ['ensemble', 'brass'])).toEqual(['ensemble', 'brass'])
})

it.each(['Scroll', 'Paged'])('keeps verified Flûte and Flute on separate authored lanes in %s Overview', mode => {
  const families: OrchestralFamilyId[] = ['ensemble', 'woodwinds']
  expect(multiFamilyHighlights(mode, ['Flûte', 'Flute'], families)).toEqual(families)
})

it.each([
  ['Flûte', 'ensemble'], ['Flöten', 'ensemble'], ['Flügelhorn', 'ensemble'], ['trumpet12', 'ensemble'],
  ['Flute', 'woodwinds'], ['Flöte', 'woodwinds'], ['Horn', 'brass'], ['Hörner', 'brass'],
  ['éFlute', 'ensemble'], ['Flute²', 'ensemble'], ['Flute_', 'ensemble'], ['Flute\u0301', 'woodwinds'],
  ['éwoodwinds', 'ensemble'], ['woodwinds', 'woodwinds'], ['English Horn', 'woodwinds'],
  ['𐐀Horn', 'ensemble'], ['Flute𝟡', 'ensemble'], ['VİOLİN 2', 'strings_high'], ['Vıolın 2', 'strings_high'],
  ['English\u0085Horn', 'woodwinds'], ['English\ufeffHorn', 'brass'],
] as const)('matches xcheck_cards.classify_part for the authored label %s', (label, family) => {
  expect(multiFamilyHighlights('Paged', [label], [...pulseModel.FAMILY_ORDER])).toEqual([family])
})

it.each(['Scroll', 'Paged'])('uses Horn for authored lanes but displays Hn. alongside trumpet12 in %s Overview', mode => {
  const horn = {
    label: 'Hn.',
    xml: `<part-name/><part-abbreviation>Hn.</part-abbreviation>
      <score-instrument id="P2-I1"><instrument-name>Horn</instrument-name></score-instrument>`,
  }
  expect(multiFamilyHighlights(mode, ['trumpet12', horn], ['ensemble', 'brass'])).toEqual(['ensemble', 'brass'])
})

it.each(['Scroll', 'Paged'])('resolves an unnamed Horn and highlights both verified families in %s Overview', mode => {
  const instrument = '<score-instrument id="P2-I1"><instrument-name>Horn</instrument-name></score-instrument>'
  for (const [metadata, label] of [
    [instrument, 'Horn'], ['<part-abbreviation>Hn.</part-abbreviation>' + instrument, 'Hn.'],
  ]) {
    const families: OrchestralFamilyId[] = ['woodwinds', 'brass']
    expect(multiFamilyHighlights(mode, ['Flute', { label, xml: '<part-name/>' + metadata }], families)).toEqual(families)
  }
})

function multiFamilyHighlights(
  mode: string, parts: (string | { label: string, xml: string })[], families: OrchestralFamilyId[],
) {
  const staves = parts.map((_, i) => `P${i + 1}`)
  const xml = `<score-partwise>
    <part-list>${parts.map((part, i) =>
      `<score-part id="${staves[i]}">${typeof part === 'string' ? `<part-name>${part}</part-name>` : part.xml}</score-part>`
    ).join('')}</part-list>
    ${staves.map(id => `<part id="${id}">
      <measure number="1"><attributes><divisions>1</divisions></attributes>
        <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration></note></measure>
      <measure number="2"><note><rest/><duration>4</duration></note></measure>
    </part>`).join('')}</score-partwise>`
  const roster = pulseModel.extractCanonicalSourceRoster(xml)
  const hash = createHash('sha256').update(roster.canonicalText).digest('hex').slice(0, 16)
  const scene = mode === 'Scroll' ? scoreScene(xml, undefined, staves.length, meter, hash)
    : buildXmlOverviewScene(xml, meter, undefined, 'full', hash)
  expect(scene.blocks.map(block => block.label)).toEqual(parts.map(part => typeof part === 'string' ? part : part.label))
  const motifs = projectMotifs([{
    id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
    occurrences: [{
      id: 'entry', tickStart: 0, tickEnd: 1920, start: { m: 1 }, end: { m: 2 },
      target: { families }, staves,
    }],
  }], buildPerformanceTimeline(meter))
  const beatmapEvents = families.map(familyId => ({
    familyId, mStart: 1, mEnd: 1, tickStart: 0, tickEnd: 1920, intensity: 1, articulation: 'legato' as const,
  }))
  const strip = prepareStrip(scene, {
    ...palette, motifs, motifStaffRosterHash: hash, colorByMotif: true,
  }, beatmapEvents)
  expect(strip.verifiedSpans).not.toBeNull()
  const ctx = canvasContext()
  const highlights: string[] = []
  ctx.fill.mockImplementation(() => {
    if (ctx.fillStyle !== '#754c78') return
    const [, y, , h] = ctx.roundRect.mock.lastCall!
    const lane = Math.floor((y + h / 2) / (40 / strip.lanes.length))
    highlights.push(strip.lanes[lane].id)
  })
  drawOverview(ctx as unknown as CanvasRenderingContext2D, strip, scene, 1200, 40, 92, 3840)
  return highlights
}

it('prefers overlapping target families over the inferred label family per occurrence', () => {
  const scene = scoreScene(musicXml.replace('Trumpet', 'Trp12'))
  expect(scene.blocks[0].familyId).toBe('brass')
  const motifs = projectMotifs([{
    id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
    occurrences: [
      { id: 'first', tickStart: 0, tickEnd: 1920, start: { m: 1 }, end: { m: 2 },
        target: { families: ['brass'] }, staves: ['P1'] },
      { id: 'second', tickStart: 1920, tickEnd: 3840, start: { m: 2 }, end: { m: 2, beat: 5 },
        target: { families: ['ensemble', 'woodwinds'] }, staves: ['P1'] },
    ],
  }], buildPerformanceTimeline(meter))
  const options = { ...palette, motifs, motifStaffRosterHash: scene.rosterHash, colorByMotif: true }
  const strip = prepareStrip(scene, options, [
    { familyId: 'ensemble', mStart: 1, mEnd: 1, tickStart: 0, tickEnd: 1920, intensity: 1, articulation: 'legato' },
    { familyId: 'brass', mStart: 1, mEnd: 1, tickStart: 0, tickEnd: 1920, intensity: 1, articulation: 'legato' },
    { familyId: 'woodwinds', mStart: 2, mEnd: 2, tickStart: 1920, tickEnd: 3840, intensity: 1, articulation: 'legato' },
  ])
  const entries = (family: string) => strip.verifiedSpans![strip.laneIndex.get(family)!].map(s => s.occurrence.id)
  expect(entries('ensemble')).toEqual([])
  expect(entries('brass')).toEqual(['first'])
  expect(entries('woodwinds')).toEqual(['second'])
  expect(prepareStrip(scene, options, []).lanes.map(lane => lane.id)).toEqual(['brass'])
})

it('uses the first available target lane only for a verified staff match', () => {
  const scene = scoreScene(musicXml.replace('Trumpet', 'trumpet12'))
  const motifs = projectMotifs([{
    id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
    occurrences: [{
      id: 'entry', tickStart: 0, tickEnd: 1920, start: { m: 1 }, end: { m: 2 },
      target: { families: ['ensemble', 'strings_low', 'woodwinds'] }, staves: ['P1'],
    }],
  }], buildPerformanceTimeline(meter))
  const prepare = (motifStaffRosterHash?: string) => prepareStrip(scene, {
    ...palette, motifs, motifStaffRosterHash, colorByMotif: true,
  }, ['woodwinds', 'strings_low'].map(familyId => ({
    familyId, mStart: 1, mEnd: 2, tickStart: 0, tickEnd: 3840, intensity: 1, articulation: 'legato',
  })))
  expect(prepare().layout[0].lane).toBe(-1)
  const strip = prepare(scene.rosterHash)
  expect(strip.layout[0].lane).toBe(strip.laneIndex.get('strings_low'))
})

describe('MusicXML tie identity', () => {
  const c4 = '<pitch><step>C</step><octave>4</octave></pitch>'
  const note = (pitch: string, tie: string, voice: number | string = 1, duration = 4, staff = 1, instrument = '') =>
    `<note>${pitch}<duration>${duration}</duration>${tie ? `<tie type="${tie}"/>` : ''}
      ${instrument ? `<instrument id="${instrument}"/>` : ''}
      <voice>${voice}</voice><staff>${staff}</staff></note>`
  function spans(first: string, second: string, staves = 1, segments?: readonly MeasureSegment[]) {
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Piano</part-name>
        <midi-instrument id="I1"><midi-program>1</midi-program></midi-instrument>
      </score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions><staves>${staves}</staves></attributes>
        ${first}</measure><measure number="2">${second}</measure></part></score-partwise>`
    const scene = scoreScene(xml, segments, staves)
    const paged = buildXmlOverviewScene(xml, meter, segments, 'full')
    expect(paged.events.onsetTick).toEqual(scene.events.onsetTick)
    expect(paged.events.offTick).toEqual(scene.events.offTick)
    expect(scene.rosterHash).toBe('1234567890abcdef')
    expect(scene.blockCount).toBe(1)
    return Array.from(scene.events.onsetTick, (on, i) => [on, scene.events.offTick[i]])
  }

  it.each([c4, '<unpitched/>'])('joins %s half notes inside the last bar of each pass', pitch => {
    const second = note(pitch, 'start', 1, 2) + note(pitch, 'stop', 1, 2)
    expect(spans(note('<rest/>', ''), second, 1, [[1, 2], [1, 2]])).toEqual([[1920, 3840], [5760, 7680]])
  })

  it.each([
    ['tie', '1', '1'],
    ['tie', '1', '1, 2'],
    ['tie', '1, 2', '1'],
    ['tied', '1', '1'],
  ])('filters %s start (%s) and stop (%s) by pass in Follow and Overview', (tag, start, stop) => {
    const whole = (type: string, passes: string) => {
      const endpoint = `<${tag} type="${type}" time-only="${passes}"/>`
      const tie = tag === 'tie' ? endpoint : `<notations>${endpoint}</notations>`
      return `<note>${c4}<duration>4</duration>${tie}</note>`
    }
    expect(spans(whole('start', start), whole('stop', stop), 1, [[1, 2], [1, 2]])).toEqual([
      [0, 3840], [3840, 5760], [5760, 7680],
    ])
  })

  it.each([
    ['time-only="1"', 'time-only="2"'], ['time-only="1"', ''], ['', 'time-only="2"'],
  ])('joins a repeat-boundary tie with start %s and stop %s in Follow and Overview', (start, stop) => {
    const first = `<note>${c4}<duration>4</duration><tie type="stop" ${stop}/></note>`
    const second = `<note>${c4}<duration>4</duration><tie type="start" ${start}/></note>`
    expect(spans(first, second, 1, [[1, 2], [1, 2]])).toEqual([
      [0, 1920], [1920, 5760], [5760, 7680],
    ])
  })

  it.each([
    ['time-only="1"', 'time-only="2"', [[1920, 5760]]],
    ['time-only="1"', '', [[0, 1920], [1920, 5760]]],
    ['', 'time-only="2"', [[1920, 5760], [5760, 7680]]],
  ] as const)('joins repeat-boundary ties with note qualifiers %s and %s in Follow and Overview', (start, stop, expected) => {
    const first = `<note ${stop}>${c4}<duration>4</duration><tie type="stop"/></note>`
    const second = `<note ${start}>${c4}<duration>4</duration><tie type="start"/></note>`
    expect(spans(first, second, 1, [[1, 2], [1, 2]])).toEqual(expected)
  })

  it('keeps unqualified repeat-boundary attacks separate in Follow and Overview', () => {
    expect(spans(note(c4, 'stop'), note(c4, 'start'), 1, [[1, 2], [1, 2]])).toEqual([
      [0, 1920], [1920, 3840], [3840, 5760], [5760, 7680],
    ])
  })

  it('skips a first-pass-only note without moving the next beat in Follow and Overview', () => {
    const first = `<note time-only="1">${c4}<duration>1</duration></note>
      <note time-only="1, 2">${c4}<duration>3</duration></note>`
    expect(spans(first, note('<rest/>', ''), 1, [[1, 2], [1, 2]])).toEqual([
      [0, 480], [480, 1920], [4320, 5760],
    ])
  })

  it.each([true, false])('keeps pass 3 across alternate endings in Follow and Overview (brackets = %s)', brackets => {
    const ending = (pass: number) => brackets
      ? `<barline location="left"><ending number="${pass}" type="start"/></barline>${note(c4, '')}
         <barline location="right"><ending number="${pass}" type="stop"/></barline>`
      : note(c4, '')
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions></attributes>
        <note time-only="3">${c4}<duration>4</duration></note></measure>
        <measure number="2">${ending(1)}</measure><measure number="3">${ending(2)}</measure>
        <measure number="4">${ending(3)}</measure>
      </part></score-partwise>`
    const sourceMeter = { ...meter, totalMeasures: 4 }
    const segments = [[1, 2], [1, 1], [3, 3], [1, 1], [4, 4]] as const
    for (const { events } of [scoreScene(xml, segments, 1, sourceMeter), buildXmlOverviewScene(xml, sourceMeter, segments)]) {
      expect([...events.onsetTick]).toEqual([1920, 5760, 7680, 9600])
    }
  })

  it('counts the 1, 3 / 2 / 4 endings as four passes for notes and tie endpoints in Follow and Overview', () => {
    const ending = (number: string, body: string) =>
      `<barline location="left"><ending number="${number}" type="start"/></barline>${body}
       <barline location="right"><ending number="${number}" type="stop"/></barline>`
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions></attributes>
        <note time-only="3">${c4}<duration>2</duration><tie type="start" time-only="3"/></note>
        <note time-only="3">${c4}<duration>2</duration><tie type="stop" time-only="3"/></note>
      </measure>
      <measure number="2">${ending('1, 3', `<note time-only="3">${c4}<duration>4</duration></note>`)}</measure>
      <measure number="3">${ending('2', note(c4, ''))}</measure>
      <measure number="4">${ending('4', note(c4, ''))}</measure></part></score-partwise>`
    const sourceMeter = { ...meter, totalMeasures: 4 }
    const segments = [[1, 2], [1, 1], [3, 3], [1, 2], [1, 1], [4, 4]] as const
    for (const { events } of [scoreScene(xml, segments, 1, sourceMeter), buildXmlOverviewScene(xml, sourceMeter, segments)]) {
      expect([...events.onsetTick]).toEqual([5760, 7680, 9600, 13440])
      expect([...events.offTick]).toEqual([7680, 9600, 11520, 15360])
    }
  })

  it.each([
    { segments: [[1, 3], [2, 2], [4, 5], [2, 3], [2, 2], [4, 5]] as const, second: 15360 },
    // Jump straight from the second ending. Only the upcoming 3 -> 2 distinguishes this from a third volta.
    { segments: [[1, 3], [2, 2], [4, 4], [2, 3], [2, 2], [4, 5]] as const, second: 13440 },
  ])('restarts a shared-start inner repeat after its second ending in Follow and Overview ($second)', ({ segments, second }) => {
    const rest = note('<rest/>', '')
    const ending = (pass: number) => `<barline location="left"><ending number="${pass}" type="start"/></barline>
      ${rest}<barline location="right"><ending number="${pass}" type="stop"/></barline>`
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions></attributes>${rest}</measure>
        <measure number="2"><note time-only="2">${c4}<duration>4</duration></note></measure>
        <measure number="3">${ending(1)}</measure><measure number="4">${ending(2)}</measure>
        <measure number="5">${rest}</measure>
      </part></score-partwise>`
    const sourceMeter = { ...meter, totalMeasures: 5 }
    for (const { events } of [scoreScene(xml, segments, 1, sourceMeter), buildXmlOverviewScene(xml, sourceMeter, segments)]) {
      expect([...events.onsetTick]).toEqual([5760, second])
    }
  })

  const sharedStart = [[1, 2], [1, 4], [1, 2], [1, 4]] as const
  it.each([
    { segments: [[1, 3], [2, 4], [1, 3], [2, 4]] as const, beats: [4, 4, 4, 4], onsets: [5760, 17280] },
    { segments: sharedStart, beats: [4, 4, 4, 4], onsets: [5760, 17280] },
    { segments: sharedStart, beats: [1, 2, 5, 5], onsets: [1920, 9600] },
  ])('restarts nested repeats in Follow and Overview ($segments, beats $beats)', ({ segments, beats, onsets }) => {
    const sourceMeter = {
      numerator: beats[0], denominator: 4, totalMeasures: beats.length,
      changes: beats.flatMap((numerator, i) =>
        i && numerator !== beats[i - 1] ? [{ m: i + 1, numerator, denominator: 4 }] : []),
    }
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list>
      <part id="P1">${beats.map((duration, i) => `<measure number="${i + 1}">
        <attributes><divisions>1</divisions><time><beats>${duration}</beats><beat-type>4</beat-type></time></attributes>
        ${i === 1 ? `<note time-only="2">${c4}<duration>${duration}</duration></note>` : note('<rest/>', '', 1, duration)}
      </measure>`).join('')}</part></score-partwise>`
    // In both arrangements the second visit to m.2 is the fourth bar of each outer pass.
    for (const { events } of [scoreScene(xml, segments, 1, sourceMeter), buildXmlOverviewScene(xml, sourceMeter, segments)]) {
      expect([...events.onsetTick]).toEqual(onsets)
    }
  })

  it.each(['tie', 'tied'])('restarts inner note and %s passes on an outer repeat in Follow and Overview', tag => {
    const endpoint = (type: string) => {
      const tie = `<${tag} type="${type}" time-only="2"/>`
      return tag === 'tie' ? tie : `<notations>${tie}</notations>`
    }
    const rest = note('<rest/>', '')
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions></attributes>${rest}</measure>
        <measure number="2">
          <note time-only="2">${c4}<duration>2</duration>${endpoint('start')}</note>
          <note time-only="2">${c4}<duration>2</duration>${endpoint('stop')}</note>
        </measure>
        <measure number="3">${rest}</measure><measure number="4">${rest}</measure>
      </part></score-partwise>`
    const sourceMeter = { ...meter, totalMeasures: 4 }
    const segments = [[1, 3], [2, 4], [1, 3], [2, 4]] as const
    for (const { events } of [scoreScene(xml, segments, 1, sourceMeter), buildXmlOverviewScene(xml, sourceMeter, segments)]) {
      expect([...events.onsetTick]).toEqual([5760, 17280])
      expect([...events.offTick]).toEqual([7680, 19200])
    }
  })

  it.each([
    { outerStart: 1, measure: 1, pass: 2, onsets: [11520] },
    { outerStart: 1, measure: 2, pass: 1, onsets: [1920, 13440] },
    { outerStart: 1, measure: 3, pass: 1, onsets: [3840, 15360] },
    // Both loops start at m.2. Its four visits must be local passes 1, 2, 1, 2.
    { outerStart: 2, measure: 2, pass: 1, onsets: [1920, 11520] },
    { outerStart: 2, measure: 2, pass: 2, onsets: [5760, 15360] },
  ] as const)('separates adjacent inner and outer voltas from m.$outerStart at m.$measure pass $pass in Follow and Overview', ({ outerStart, measure, pass, onsets }) => {
    const forward = '<barline location="left"><repeat direction="forward"/></barline>'
    const body = (m: number) => measure === m
      ? `<note time-only="${pass}">${c4}<duration>4</duration><type>whole</type></note>` : note('<rest/>', '')
    const ending = (m: number, number: number) => `<barline location="left"><ending number="${number}" type="start"/></barline>
      ${body(m)}<barline location="right"><ending number="${number}" type="stop"/>
      ${number === 1 ? '<repeat direction="backward"/>' : ''}</barline>`
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions></attributes>${outerStart === 1 ? forward : ''}${body(1)}</measure>
        <measure number="2">${forward}${body(2)}</measure>
        <measure number="3">${ending(3, 1)}</measure><measure number="4">${ending(4, 2)}</measure>
        <measure number="5">${ending(5, 1)}</measure><measure number="6">${ending(6, 2)}</measure>
      </part></score-partwise>`
    const sourceMeter = { ...meter, totalMeasures: 6 }
    const segments = [[1, 3], [2, 2], [4, 5], [outerStart, 3], [2, 2], [4, 4], [6, 6]] as const
    for (const { events } of [scoreScene(xml, segments, 1, sourceMeter), buildXmlOverviewScene(xml, sourceMeter, segments)]) {
      expect([...events.onsetTick]).toEqual(onsets)
      expect([...events.offTick]).toEqual(onsets.map(tick => tick + 1920))
    }
  })

  it('restarts inner endings while preserving the outer pass on both sides in Follow and Overview', () => {
    const secondPass = `<note time-only="2">${c4}<duration>4</duration></note>`
    const rest = note('<rest/>', '')
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions></attributes>${secondPass}</measure>
        <measure number="2">${rest}</measure>
        <measure number="3"><barline><ending number="1" type="start"/></barline>${rest}
          <barline><ending number="1" type="stop"/></barline></measure>
        <measure number="4"><barline><ending number="2, 3" type="start"/></barline>${secondPass}
          <barline><ending number="2, 3" type="discontinue"/></barline></measure>
        <measure number="5">${secondPass}</measure>
      </part></score-partwise>`
    const sourceMeter = { ...meter, totalMeasures: 5 }
    const segments = [[1, 3], [2, 2], [4, 5], [1, 3], [2, 2], [4, 5]] as const
    for (const { events } of [scoreScene(xml, segments, 1, sourceMeter), buildXmlOverviewScene(xml, sourceMeter, segments)]) {
      // Inner ending 2, outer opening 2, inner ending 2 again, outer closing 2.
      expect([...events.onsetTick]).toEqual([7680, 11520, 19200, 21120])
    }
  })

  it('keeps one attack per pass across a mid-measure divisions change in follow and paged views', () => {
    const second = note(c4, 'start', 1, 2) + '<attributes><divisions>2</divisions></attributes>' +
      note(c4, 'stop', 1, 4)
    expect(spans(note('<rest/>', ''), second, 1, [[1, 2], [1, 2]])).toEqual([[1920, 3840], [5760, 7680]])
  })

  it('preserves concert pitch, attack dynamics and continuation flags in both XML views', () => {
    const stop = note(c4, 'stop', 2, 4).replace('</note>',
      '<notations><ornaments><tremolo>3</tremolo></ornaments></notations></note>')
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Clarinet</part-name></score-part></part-list>
      <part id="P1"><measure number="1">
        <attributes><divisions>1</divisions><transpose><chromatic>-2</chromatic></transpose></attributes>
        <direction><direction-type><dynamics><ff/></dynamics></direction-type></direction>
        ${note(c4, 'start', 2, 2)}
        <attributes><divisions>2</divisions></attributes>
        <direction><direction-type><dynamics><p/></dynamics></direction-type></direction>
        ${stop}
      </measure><measure number="2">${note(c4, '', 2, 8)}</measure></part></score-partwise>`
    for (const { events } of [scoreScene(xml), buildXmlOverviewScene(xml, meter)]) {
      expect([...events.concertMidi]).toEqual([58, 58])
      expect([...events.dynamicLevel]).toEqual([7, 3])
      expect([...events.flags]).toEqual([NOTE_FLAG_TREMOLO, 0])
      expect(events.voices).toEqual(['2', '2'])
    }
  })

  it.each([0, 1])('applies beat 3 directions across backup in Follow and Overview (offset = %i)', offset => {
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Violin</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>2</divisions></attributes>
        <direction><direction-type><words>arco</words></direction-type>
          <direction-type><dynamics><mp/></dynamics></direction-type></direction>
        <forward><duration>${4 - offset}</duration></forward>
        <direction><direction-type><words>pizz. solo dolce en dehors</words></direction-type>
          <direction-type><dynamics><ff/></dynamics></direction-type><offset>${offset}</offset></direction>
        ${offset ? '<forward><duration>1</duration></forward>' : ''}
        ${note(c4, '', 1, 4)}
        <backup><duration>8</duration></backup>
        ${note(c4, '', 2, 3)}${note(c4, '', 2, 5)}
      </measure><measure number="2">${note(c4, '', 1, 8)}</measure></part></score-partwise>`
    const marked = NOTE_FLAG_PIZZ | passageModel.NOTE_FLAG_SOLO | passageModel.NOTE_FLAG_EXPRESSIVE |
      passageModel.NOTE_FLAG_PROMINENCE
    for (const { events } of [scoreScene(xml), buildXmlOverviewScene(xml, meter)]) {
      expect([...events.onsetTick]).toEqual([0, 720, 960, 1920])
      expect(events.voices).toEqual(['2', '2', '1', '1'])
      expect([...events.dynamicLevel]).toEqual([4, 4, 7, 7])
      expect([...events.flags]).toEqual([0, 0, marked, marked])
    }
  })

  it('orders directions by tick, breaking ties in XML order and carrying late changes into the next bar', () => {
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Violin</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions></attributes>
        <forward><duration>2</duration></forward>
        <direction><direction-type><words>pizz.</words></direction-type>
          <direction-type><dynamics><ff/></dynamics></direction-type></direction>
        ${note(c4, '', 1, 2)}
        <backup><duration>4</duration></backup>
        <direction><direction-type><dynamics><p/></dynamics></direction-type></direction>
        ${note(c4, '', 2, 1)}
        <direction><direction-type><words>arco</words></direction-type>
          <direction-type><dynamics><mp/></dynamics></direction-type><offset>-1</offset></direction>
        <direction><direction-type><words>arco</words></direction-type>
          <direction-type><dynamics><mf/></dynamics></direction-type><offset>2</offset></direction>
      </measure><measure number="2">${note(c4, '')}</measure></part></score-partwise>`
    for (const { events } of [scoreScene(xml), buildXmlOverviewScene(xml, meter)]) {
      expect([...events.onsetTick]).toEqual([0, 960, 1920])
      expect([...events.dynamicLevel]).toEqual([4, 7, 5])
      expect([...events.flags]).toEqual([0, NOTE_FLAG_PIZZ, 0])
    }
  })

  it('keeps a staff 1 C5 tie intact across staff 2 transposition on both passes in Follow and Overview', () => {
    const c5 = '<pitch><step>C</step><octave>5</octave></pitch>'
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions><staves>2</staves></attributes>
        ${note(c5, 'start')}
      </measure><measure number="2">
        <attributes><transpose number="2"><chromatic>-3</chromatic></transpose></attributes>
        ${note(c5, 'stop')}<backup><duration>4</duration></backup>
        ${note(c4, '', 2, 2, 2)}
        <attributes><transpose><chromatic>-2</chromatic></transpose></attributes>
        ${note(c4, '', 2, 2, 2)}
      </measure></part></score-partwise>`
    const segments: MeasureSegment[] = [[1, 2], [1, 2]]
    for (const { events } of [scoreScene(xml, segments, 2), buildXmlOverviewScene(xml, meter, segments, 'full')]) {
      const pitches = Array.from(events.staffIdx, (staff, i) =>
        [staff + 1, events.concertMidi[i], events.onsetTick[i], events.offTick[i]])
      expect(pitches).toEqual([
        [1, 72, 0, 3840], [2, 57, 1920, 2880], [2, 58, 2880, 3840],
        [1, 72, 3840, 7680], [2, 57, 5760, 6720], [2, 58, 6720, 7680],
      ])
    }
  })

  it('applies a beat 3 staff transpose after backup without splitting the beat 1 tie on either pass', () => {
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions><staves>2</staves></attributes>
        ${note(c4, 'start', 2, 4, 2)}
      </measure><measure number="2">
        ${note('<rest/>', '', 1, 2)}
        <attributes><transpose number="2"><chromatic>-3</chromatic></transpose></attributes>
        <backup><duration>2</duration></backup>
        ${note(c4, 'stop', 2, 2, 2)}${note(c4, '', 2, 2, 2)}
      </measure></part></score-partwise>`
    const segments: MeasureSegment[] = [[1, 2], [1, 2]]
    for (const { events } of [scoreScene(xml, segments, 2), buildXmlOverviewScene(xml, meter, segments, 'full')]) {
      expect(Array.from(events.concertMidi, (midi, i) => [midi, events.onsetTick[i], events.offTick[i]])).toEqual([
        [60, 0, 2880], [57, 2880, 3840], [60, 3840, 6720], [57, 6720, 7680],
      ])
    }
  })

  it('uses XML order at equal ticks and carries the latest musical change past the last attack', () => {
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions><staves>2</staves></attributes>
        ${note('<rest/>', '', 1, 2)}
        <attributes><transpose number="2"><chromatic>-3</chromatic></transpose></attributes>
        <backup><duration>2</duration></backup>
        <attributes><transpose><chromatic>-2</chromatic></transpose>
          <transpose number="2"><chromatic>-1</chromatic></transpose></attributes>
        ${note(c4, '', 2, 4, 2)}
      </measure><measure number="2">${note(c4, '', 2, 4, 2)}</measure></part></score-partwise>`
    for (const { events } of [scoreScene(xml, undefined, 2), buildXmlOverviewScene(xml, meter)]) {
      expect([...events.concertMidi]).toEqual([59, 57])
    }
  })

  it.each(['2', '&#x85;2&#x85;'])('isolates piano hand and voice %s in Follow and Overview', voice => {
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Piano</part-name>
        <midi-instrument id="I1"><midi-program>1</midi-program></midi-instrument>
      </score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions><staves>2</staves></attributes>
        ${note(c4, '', 1, 2)}${note(c4, '', 1, 1, 2)}${note(c4, '', voice, 1, 2)}
      </measure><measure number="2">${note('<rest/>', '')}</measure></part></score-partwise>`
    const scroll = scoreScene(xml, undefined, 2)
    const paged = buildXmlOverviewScene(xml, meter, undefined, 'full', scroll.rosterHash)
    for (const scene of [scroll, paged]) {
      expect(scene.blocks).toHaveLength(1)
      expect(scene.staffRefs).toEqual(['P1#1', 'P1#2'])
      expect([...scene.events.staffIdx]).toEqual([0, 1, 1])
      expect(scene.events.voices).toEqual(['1', '1', '2'])
      for (const voices of [undefined, { 'P1#2': ['2'] }]) {
        const motifs = projectMotifs([{
          id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
          occurrences: [{
            id: 'entry', tickStart: 0, tickEnd: 1920, start: { m: 1 }, end: { m: 2 },
            target: { families: ['harp_keys'] }, staves: ['P1#2'], voices,
          }],
        }], buildPerformanceTimeline(meter))
        const strip = prepareStrip(scene, {
          ...palette, motifs, motifStaffRosterHash: scroll.rosterHash, colorByMotif: true, activeMotifId: 'A',
        }, [])
        expect([...strip.motifMatch]).toEqual(voices ? [-1, -1, 0] : [-1, 0, 0])
        const ctx = canvasContext()
        const fills: [string, number][] = []
        ctx.fill.mockImplementation(() => fills.push([ctx.fillStyle, ctx.globalAlpha]))
        drawOverview(ctx as unknown as CanvasRenderingContext2D, strip, scene, 1200, 40, 92, 3840)
        expect(fills.filter(([color]) => color === '#754c78')).toHaveLength(voices ? 1 : 2)
        if (scene === scroll) {
          fills.length = 0
          drawFollow(ctx as unknown as CanvasRenderingContext2D, strip, scroll,
            { ...frame(0), staffOpacity: Float32Array.of(0, 0) }, 1200, 40)
          expect(fills.filter(([color]) => color === '#754c78')).toHaveLength(voices ? 1 : 2)
          expect(fills.some(([color, alpha]) => color !== '#754c78' && alpha < 0.3)).toBe(true)
        }
      }
    }
  })

  it.each([
    { opacity: [1, 0], folded: 1, tags: ['Pno'] },
    { opacity: [0, 1], folded: 0, tags: [] },
  ])('uses the sounding piano hand for alerts after skipping the grand clefs ($opacity)', ({ opacity, folded, tags }) => {
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions><staves>2</staves>
        <clef number="1"><sign>G</sign></clef><clef number="2"><sign>F</sign></clef>
      </attributes>${note('<rest/>', '')}</measure>
      <measure number="2"><attributes><divisions>1</divisions><staves>2</staves></attributes>
        ${note(c4, '', 1, 4, 2)}</measure></part></score-partwise>`
    const scene = scoreScene(xml, [[2, 2]], 2)
    expect(scene.blocks).toMatchObject([{ startStaff: 0, endStaff: 1 }])
    expect([...scene.events.staffIdx]).toEqual([1])
    const strip = prepareStrip(scene, palette, [])
    expect(strip.activity).toMatchObject([{ blockIdx: 0, opacityStaff: 1 }])
    const stats = drawFollow(null, strip, scene, { ...frame(0), staffOpacity: Float32Array.from(opacity) }, 1200, 40)
    expect(stats.visibleFoldedCount).toBe(folded)
    expect(stats.activeFoldedTags).toEqual(tags)
  })

  it('uses the projected trumpet opacity for both alerts and attacks after a skipped piano staff', () => {
    const xml = `<score-partwise><part-list>
      <score-part id="P1"><part-name>Piano</part-name></score-part>
      <score-part id="P2"><part-name>Trumpet</part-name></score-part></part-list>
      <part id="P1">${[2, 3, 2].map((count, i) => `<measure number="${i + 1}">
        <attributes><divisions>1</divisions><staves>${count}</staves></attributes>${note('<rest/>', '')}
      </measure>`).join('')}</part>
      <part id="P2">${[1, 2, 3].map(m => `<measure number="${m}">
        <attributes><divisions>1</divisions></attributes>${note(c4, '')}
      </measure>`).join('')}</part></score-partwise>`
    const scene = scoreScene(xml, [[1, 1], [3, 3]], 3, { ...meter, totalMeasures: 3 })
    expect(scene.staffRefs).toEqual(['P1#1', 'P1#2', 'P1#3', 'P2'])
    expect([...scene.events.staffIdx]).toEqual([3, 3])
    expect([...scene.opacityStaffIdx!]).toEqual([0, 1, 1, 2])
    const stats = drawFollow(null, prepareStrip(scene, palette, []), scene, {
      ...frame(0), visWorldRight: Infinity, staffOpacity: Float32Array.of(1, 1, 0),
    }, 1200, 40)
    expect(stats.activeFoldedTags).toEqual(['Trp'])
    expect(stats.visibleFoldedCount).toBe(2)
  })

  it('keeps the voice 1 C4 tie across a later untied voice 2 unison', () => {
    const first = note(c4, 'start') + '<backup><duration>2</duration></backup>' + note(c4, '', 2, 2)
    expect(spans(first, note(c4, 'stop'))).toEqual([[0, 3840], [960, 1920]])
  })

  it('requires an explicit start, exact boundary, same voice and same staff inside a grand block', () => {
    const separate = [[0, 1920], [1920, 3840]]
    expect(spans(note(c4, ''), note(c4, 'stop'))).toEqual(separate)
    expect(spans(note(c4, 'start', 2), note(c4, 'stop'))).toEqual(separate)
    expect(spans(note(c4, 'start', 1, 4, 2), note(c4, 'stop'), 2)).toEqual(separate)
    expect(spans(note(c4, 'start', 1, 3), note(c4, 'stop'))).toEqual([[0, 1440], [1920, 3840]])
  })

  it('distinguishes bass drum F4 and cymbal A5 despite identical unpitched MIDI sentinels', () => {
    const drum = '<unpitched><display-step>F</display-step><display-octave>4</display-octave></unpitched>'
    const cymbal = '<unpitched><display-step>A</display-step><display-octave>5</display-octave></unpitched>'
    expect(spans(note(drum, 'start'), note(cymbal, 'stop'))).toEqual([[0, 1920], [1920, 3840]])
    expect(spans(note(drum, 'start'), note(drum, 'stop'))).toEqual([[0, 3840]])
  })

  it('keeps overlapping bass drum and cymbal ties separate at the same display position', () => {
    const f4 = '<unpitched><display-step>F</display-step><display-octave>4</display-octave></unpitched>'
    const drum = (tie: string, duration: number) => note(f4, tie, 1, duration, 1, 'P1-I1')
    const cymbal = (tie: string, duration: number) => note(f4, tie, 1, duration, 1, 'P1-I2')
    const first = drum('start', 4) + '<backup><duration>2</duration></backup>' + cymbal('start', 2)
    const second = drum('stop', 1) + '<backup><duration>1</duration></backup>' + cymbal('stop', 2)
    expect(spans(first, second)).toEqual([[0, 2400], [960, 2880]])
    expect(spans(first, second, 1, [[1, 2], [1, 2]])).toEqual([
      [0, 2400], [960, 2880], [3840, 6240], [4800, 6720],
    ])
  })

  it('ties bare unpitched notes by instrument without bridging a segment jump', () => {
    const hit = (tie: string, id = 'P1-I1') => note('<unpitched/>', tie, 1, 4, 1, id)
    expect(spans(hit('start'), hit('stop'))).toEqual([[0, 3840]])
    expect(spans(hit('start'), hit('stop', 'P1-I2'))).toEqual([[0, 1920], [1920, 3840]])
    expect(spans(hit('stop'), hit('start'), 1, [[2, 2], [1, 1]])).toEqual([[0, 1920], [1920, 3840]])
  })

  it.each([
    ['unmarked', note(c4, 'stop')],
    ['tie', note(c4, 'stop').replace('type="stop"', 'type="stop" time-only="2"')],
    ['tied', note(c4, '').replace('</note>', '<notations><tied type="stop" time-only="2"/></notations></note>')],
    ['note', note(c4, 'stop').replace('<note>', '<note time-only="2">')],
  ])('ties measure 2 into the second ending (%s) in Follow and Overview', (kind, stop) => {
    const ending = kind === 'unmarked' ? stop : `<barline location="left"><ending number="2" type="start"/></barline>
      ${stop}<barline location="right"><ending number="2" type="discontinue"/></barline>`
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions></attributes>
        ${note('<rest/>', '')}</measure>
        <measure number="2">${note(c4, 'start')}</measure>
        <measure number="3">${note(c4, 'stop')}</measure>
        <measure number="4">${ending}</measure>
      </part></score-partwise>`
    const voltaMeter = { ...meter, totalMeasures: 4 }
    const segments = [[1, 3], [1, 2], [4, 4]] as const
    const follow = scoreScene(xml, segments, 1, voltaMeter)
    const overview = buildXmlOverviewScene(xml, voltaMeter, segments, 'full')
    for (const { events } of [follow, overview]) {
      expect(Array.from(events.onsetTick, (on, i) => [on, events.offTick[i]])).toEqual([
        [1920, 5760], [7680, 11520],
      ])
    }
  })

  it.each([
    ['P1', 'P2', 'note'], ['P1', 'P2', 'tie'], ['P1', 'P2', 'both'], ['P2', 'P1', 'both'],
  ])('shares the ending on %s with %s for time-only on %s in Follow and Overview', (marked, playing, kind) => {
    const rest = note('<rest/>', '')
    const stop = `<note${kind === 'tie' ? '' : ' time-only="2"'}>${c4}<duration>4</duration>
      <tie type="stop"${kind === 'note' ? '' : ' time-only="2"'}/></note>`
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Flute</part-name></score-part>
        <score-part id="P2"><part-name>Trumpet</part-name></score-part></part-list>
      ${['P1', 'P2'].map(id => `<part id="${id}">
        <measure number="1"><attributes><divisions>1</divisions></attributes>${rest}</measure>
        <measure number="2">${id === playing ? note(c4, 'start') : rest}</measure>
        <measure number="3">${id === playing ? note(c4, 'stop') : rest}</measure>
        <measure number="4">${id === marked
          ? `<barline location="left"><ending number="2" type="start"/></barline>${rest}
             <barline location="right"><ending number="2" type="discontinue"/></barline>`
          : stop}</measure>
      </part>`).join('')}</score-partwise>`
    const voltaMeter = { ...meter, totalMeasures: 4 }
    const segments = [[1, 3], [1, 2], [4, 4]] as const
    const follow = scoreScene(xml, segments, 2, voltaMeter)
    const overview = buildXmlOverviewScene(xml, voltaMeter, segments, 'full')
    for (const { blocks, events } of [follow, overview]) {
      expect(Array.from(events.onsetTick, (on, i) => [blocks[events.blockIdx[i]].partId, on, events.offTick[i]]))
        .toEqual([[playing, 1920, 5760], [playing, 7680, 11520]])
    }
  })

  it.each(['2, 3, 4', '2-4'])('carries ending %s across bars, clamps visits and clears after stop', number => {
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions></attributes>
        <barline><ending number="${number}" type="start"/></barline>${note('<rest/>', '')}</measure>
        <measure number="2"><note time-only="3, 4">${c4}<duration>4</duration></note>
          <barline><ending number="${number}" type="stop"/></barline></measure>
        <measure number="3"><note time-only="1">${c4}<duration>4</duration></note></measure>
      </part></score-partwise>`
    const sourceMeter = { ...meter, totalMeasures: 3 }
    const segments = [[1, 2], [1, 2], [1, 2], [1, 3]] as const
    for (const { events } of [scoreScene(xml, segments, 1, sourceMeter), buildXmlOverviewScene(xml, sourceMeter, segments)]) {
      expect([...events.onsetTick]).toEqual([5760, 9600, 13440, 15360])
    }
  })

  it('indexes a repeated pickup by canonical measure and caches only equivalent overview inputs', () => {
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list>
      <part id="P1"><measure number="upbeat"><attributes><divisions>2</divisions></attributes>
        ${note(c4, 'start', 1, 1)}</measure><measure number="37">${note(c4, 'stop', 1, 2)}</measure>
      </part></score-partwise>`
    const pickup = { ...meter, totalMeasures: 1, irregularBars: [{ m: 0, ticks: 240 }] }
    const passes = [[0, 1], [0, 1]] as const
    const scene = scoreScene(xml, passes, 1, pickup)
    const paged = buildXmlOverviewScene(xml, pickup, passes)
    for (const { events } of [scene, paged]) {
      expect([...events.onsetTick]).toEqual([0, 2160])
      expect([...events.offTick]).toEqual([720, 2880])
    }
    expect(buildXmlOverviewScene(xml, { ...pickup }, [...passes])).toBe(paged)
    expect(buildXmlOverviewScene(xml, pickup, passes, 'full').edition).toBe('full')
    expect(buildXmlOverviewScene(xml, pickup, passes, 'full', scene.rosterHash).rosterHash).toBe(scene.rosterHash)
    expect(buildXmlOverviewScene(xml, pickup, passes, 'full').rosterHash).toBeUndefined()
    expect(buildXmlOverviewScene(xml, pickup).events.count).toBe(1)
    expect(buildXmlOverviewScene(xml, meter).events.count).toBe(2)
    expect(buildXmlOverviewScene(xml.replace('Trumpet', 'Flute'), meter).blocks[0].familyId).toBe('woodwinds')
  })
})

describe('BeatMap score integration', () => {
  const host = document.createElement('div')
  const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts')
  let root: ReturnType<typeof createRoot>
  let controller: PlaybackController
  let ctx: ReturnType<typeof canvasContext>
  const canvas = () => host.querySelector('canvas') as PulseCanvas
  const stats = () => canvas().__fermataPulseStats!
  const toggle = () => host.querySelector<HTMLButtonElement>('[data-beatmap-mode-toggle]')
  const head = () => host.querySelector<HTMLElement>('[data-beatmap-playhead]')!
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function(this: Element) {
      return this.tagName === 'CANVAS' ? 39 : 600
    })
    ctx = canvasContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    controller = new PlaybackController(meter, recording)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    controller.dispose()
    vi.useRealTimers()
    if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts)
    else Reflect.deleteProperty(document, 'fonts')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function renderPaged(coordinator?: CaptureCoordinator) {
    const paged = { ...ui, scrollMode: 'paged' as const }
    coordinator?.configure({ edition: 'study', mode: 'paged', requiredViews: ['beatmap'] })
    const plugin = <BeatMapPlugin bundle={bundle} ui={paged} />
    act(() => root.render(<LocaleProvider fixedLocale="en">
      <FermataContext.Provider value={{ controller, bundle, ui: paged, actions: {} as FermataActions,
        catalog: [], scoreBridge: null, surface: coordinator ? 'capture' : 'interactive' }}>
        {coordinator ? <CaptureProvider coordinator={coordinator}>{plugin}</CaptureProvider> : plugin}
      </FermataContext.Provider>
    </LocaleProvider>))
  }

  it('rejects capture readiness when a 2D context is unavailable', async () => {
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null)
    const coordinator = new CaptureCoordinator()
    renderPaged(coordinator)
    const error = 'BeatMap 2D canvas context unavailable'
    expect(coordinator.getDiagnostics().lastError).toBe(error)
    expect(coordinator.getDiagnostics().pendingViews).toContain('beatmap')
    await expect(coordinator.buildBridge(controller).ready()).rejects.toThrow(error)
  })

  it.each([[0, 0], [0, 39], [522, 0]])('paints the first interactive frame after mounting at %i × %i', (w, h) => {
    const width = vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(w)
    const height = vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(h)
    renderPaged()
    expect(stats()).toBeUndefined()
    width.mockReturnValue(522)
    height.mockReturnValue(39)
    act(() => { window.__renderAt!(6) })
    expect(stats()).toMatchObject({ mode: 'overview', timeSec: 6 })
    expect(canvas().width).toBe(522 * window.devicePixelRatio)
    expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 522, 39)
  })

  it('keeps capture pending until both measured canvas dimensions are positive', () => {
    const rect = vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect')
    let resize!: () => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback }
      observe() {}
      disconnect() {}
    })
    const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(0)
    const height = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(39)
    const coordinator = new CaptureCoordinator()
    renderPaged(coordinator)
    expect(coordinator.getDiagnostics().pendingViews).toContain('beatmap')
    width.mockReturnValue(1200)
    height.mockReturnValue(0)
    resize()
    expect(coordinator.getDiagnostics().pendingViews).toContain('beatmap')
    expect(ctx.fillRect).not.toHaveBeenCalled()
    height.mockReturnValue(39)
    resize()
    expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 1200, 39)
    expect(coordinator.getDiagnostics().pendingViews).not.toContain('beatmap')
    expect(rect).not.toHaveBeenCalled()
  })

  it('reads Urtext colors once per strip and reuses them across frames', () => {
    const scene = makeScene()
    const defaults = {
      paper: '#f7f5f0', paperSubtle: '#f1eee7', paperElevated: '#fbfaf7', ink: '#1e2024',
      inkSecondary: '#545861', inkMuted: '#848890', hairline: '#e2dfd5', hairlineStrong: '#cfcbb9', accent: '#2b7a9b',
    }
    expect(prepareStrip(scene, palette, []).theme).toEqual(defaults)
    const style = document.createElement('div').style
    const overrides = Object.fromEntries(Object.keys(defaults).map((name, i) => {
      const color = '#0abc0' + i
      style.setProperty('--fm-' + name.replace(/[A-Z]/g, c => '-' + c.toLowerCase()),
        i % 2 ? color : `rgb(10, 188, ${i})`)
      return [name, color]
    }))
    const read = vi.spyOn(window, 'getComputedStyle').mockReturnValue(style)
    const strip = prepareStrip(scene, palette, [])
    expect(strip.theme).toEqual(overrides)
    const fills: string[] = []
    const textColors: string[] = []
    ctx.fillRect.mockImplementation(() => fills.push(ctx.fillStyle))
    ctx.fillText.mockImplementation(() => textColors.push(ctx.fillStyle))
    for (const time of [1.5, 2]) {
      drawFollow(ctx as unknown as CanvasRenderingContext2D, strip, scene, frame(time), 1200, 40)
    }
    expect(fills).toEqual(expect.arrayContaining([overrides.paper, overrides.paperSubtle, overrides.ink]))
    expect(textColors).toEqual(expect.arrayContaining([overrides.inkMuted, overrides.inkSecondary, overrides.ink]))
    expect(read).toHaveBeenCalledExactlyOnceWith(document.documentElement)
  })

  it('repaints the interactive overview on font completion and unsubscribes on unmount', () => {
    const fonts = new EventTarget()
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts })
    renderPaged()
    ctx.fillText.mockClear()
    fonts.dispatchEvent(new Event('loadingdone'))
    expect(ctx.fillText).toHaveBeenCalled()
    act(() => root.render(null))
    ctx.fillText.mockClear()
    fonts.dispatchEvent(new Event('loadingdone'))
    expect(ctx.fillText).not.toHaveBeenCalled()
  })

  it.each(['load', 'ready'])('repaints paged capture before readiness when fonts.%s settles last', async last => {
    vi.useFakeTimers()
    let settle!: () => void
    const pending = new Promise<void>(resolve => { settle = resolve })
    const fonts = {
      load: vi.fn(() => last === 'load' ? pending : Promise.resolve()),
      ready: last === 'ready' ? pending : Promise.resolve(),
    }
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts })
    const coordinator = new CaptureCoordinator()
    const ready = vi.spyOn(coordinator, 'reportViewReady')
    renderPaged(coordinator)
    await act(async () => {})
    expect(fonts.load).toHaveBeenCalledWith('400 14px "JetBrains Mono"')
    expect(coordinator.getDiagnostics().pendingViews).toContain('beatmap')
    expect(ctx.fillText).toHaveBeenCalled()
    ctx.fillText.mockClear()
    ctx.roundRect.mockClear()
    await act(async () => settle())
    expect(ctx.fillText).toHaveBeenCalledBefore(ready)
    expect(ctx.roundRect).toHaveBeenCalledBefore(ready)
    expect(coordinator.getDiagnostics().pendingViews).not.toContain('beatmap')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['load', 'ready'])('rejects capture at 10 seconds when fonts.%s stalls', async stalled => {
    vi.useFakeTimers()
    const pending = new Promise<never>(() => {})
    const fonts = {
      load: () => stalled === 'load' ? pending : Promise.resolve([{ status: 'loaded' }]),
      ready: stalled === 'ready' ? pending : Promise.resolve(),
    }
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts })
    const coordinator = new CaptureCoordinator()
    renderPaged(coordinator)
    const capture = coordinator.buildBridge(controller)
    const error = 'Required local capture fonts failed to settle within 10000ms'
    const rejection = expect(capture.ready()).rejects.toThrow(error)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(capture.diagnostics().pendingViews).toContain('beatmap')
    expect(capture.diagnostics().lastError).toBeUndefined()
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await rejection
    expect(vi.getTimerCount()).toBe(0)
    capture.dispose()
  })

  it('surfaces a failed font load without marking the overview ready', async () => {
    vi.useFakeTimers()
    const fonts = { load: () => Promise.reject(new Error('Mono load failed')) }
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts })
    const coordinator = new CaptureCoordinator()
    renderPaged(coordinator)
    await expect(coordinator.buildBridge(controller).ready()).rejects.toThrow(
      'Required local capture fonts failed to settle within 10000ms')
    expect(vi.getTimerCount()).toBe(0)
    expect(coordinator.getDiagnostics().pendingViews).toContain('beatmap')
  })

  it('ignores font settlement after the capture canvas unmounts', async () => {
    vi.useFakeTimers()
    let settle!: () => void
    const ready = new Promise<void>(resolve => { settle = resolve })
    Object.defineProperty(document, 'fonts', { configurable: true, value: { ready } })
    const coordinator = new CaptureCoordinator()
    renderPaged(coordinator)
    act(() => root.render(null))
    expect(vi.getTimerCount()).toBe(0)
    ctx.fillText.mockClear()
    await act(async () => settle())
    expect(ctx.fillText).not.toHaveBeenCalled()
    expect(coordinator.getDiagnostics().pendingViews).toContain('beatmap')
  })

  it('draws a cold paged overview from MusicXML when no camera or beatmap has ever mounted', () => {
    renderPaged()
    expect(stats().mode).toBe('overview')
    expect(ctx.roundRect).toHaveBeenCalled()
    const calls = ctx.roundRect.mock.calls.length
    controller.renderAtDeterministic(8)
    expect(stats().playheadX).toBe(646)
    expect(ctx.roundRect).toHaveBeenCalledTimes(calls)
  })

  function showScrollOverview(score: MovementBundle, state: AppUIState, scene: PulseStripSceneSnapshot) {
    const hub = createPulseStripHub()
    hub.setScene(scene, true)
    hub.publish({ ...frame(0), gutterWidth: 92 })
    const scrollUi = { ...state, scrollMode: 'scroll' as const }
    const scoreBridge = { displayedEdition: 'full', pulseStrip: hub.bridge } as ScoreShellBridge
    act(() => root.render(<LocaleProvider fixedLocale="en">
      <FermataContext.Provider value={{ controller, bundle: score, ui: scrollUi, actions: {} as FermataActions,
        catalog: [], scoreBridge, surface: 'interactive' }}>
        <BeatMapPlugin bundle={score} ui={scrollUi} />
      </FermataContext.Provider>
    </LocaleProvider>))
    expect(stats().mode).toBe('follow')
    act(() => toggle()!.click())
    expect(stats().mode).toBe('overview')
  }

  it.each([
    ['capture', null], ['interactive', null], ['capture', 'brass'], ['interactive', 'brass'],
    ['capture', 'ensemble'], ['interactive', 'ensemble'],
  ] as const)('matches both verified trumpet12 passes in %s with authored lane = %s', async (surface, authored) => {
    vi.stubGlobal('crypto', webcrypto)
    const xml = musicXml.replace('Trumpet', 'trumpet12')
    const hash = createHash('sha256').update('P1:1:single:0:trumpet12').digest('hex').slice(0, 16)
    const segments: MeasureSegment[] = [[1, 2], [1, 2]]
    const score: MovementBundle = {
      ...bundle, motifStaffRosterHash: hash,
      ...(surface === 'capture' ? { musicXml: xml } : { fullScoreUrl: '/full.xml' }),
      beatmapFamilies: authored === 'ensemble' ? [{ id: 'ensemble', label: 'Ensemble', color: '#6b7280' }] : [],
      beatmapEvents: authored ? [{
        mStart: 1, mEnd: 2, tickStart: 0, tickEnd: 3840, familyId: authored, intensity: 1, articulation: 'legato',
      }] : [],
      motifs: [{
        id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
        occurrences: [{
          id: 'entry', tickStart: 0, tickEnd: 1920, start: { m: 1 }, end: { m: 2 },
          target: { families: ['ensemble'] }, staves: ['P1'],
        }],
      }],
    }
    const state: AppUIState = {
      ...ui, scrollMode: 'paged', scoreEditionByMode: { scroll: 'full', paged: 'full' },
      recordings: [{ ...recording, segments }], beatmapColorBy: 'motif',
    }
    const scroll = { ...scoreScene(xml, segments), rosterHash: hash }
    const timeline = buildPerformanceTimeline(meter, segments)
    const strip = prepareStrip(scroll, {
      ...palette, motifs: projectMotifs(score.motifs, timeline), motifStaffRosterHash: hash, colorByMotif: true,
    }, [])
    const starts = [...scroll.events.onsetTick].filter((_, i) => strip.motifMatch[i] >= 0)
    expect(starts).toEqual([0, 3840])

    const coordinator = new CaptureCoordinator()
    coordinator.configure({ edition: 'full', mode: 'paged', requiredViews: ['beatmap'] })
    const ready = vi.spyOn(coordinator, 'reportViewReady')
    vi.spyOn(scoreResources, 'getCachedFullScoreXml').mockReturnValue(xml)
    let settle!: () => void
    const pending = new Promise<void>(resolve => { settle = resolve })
    const recover = pulseModel.recoverAuthoritativeRoster
    const binding = vi.spyOn(pulseModel, 'recoverAuthoritativeRoster').mockImplementation(async (...args) => {
      await pending
      return recover(...args)
    })
    const colored: number[] = []
    ctx.setTransform.mockImplementation(() => { colored.length = 0 })
    ctx.fill.mockImplementation(() => {
      if (ctx.fillStyle === '#754c78') colored.push(ctx.roundRect.mock.lastCall![0])
    })
    // Frozen capture XML lives in the base slot, which the score shell labels as study.
    const scoreBridge = { displayedEdition: surface === 'capture' ? 'study' : 'full' } as ScoreShellBridge
    const plugin = <BeatMapPlugin bundle={score} ui={state} />
    await act(async () => root.render(<LocaleProvider fixedLocale="en">
      <FermataContext.Provider value={{ controller, bundle: score, ui: state, actions: {} as FermataActions,
        catalog: [], scoreBridge, surface }}>
        {surface === 'capture' ? <CaptureProvider coordinator={coordinator}>{plugin}</CaptureProvider> : plugin}
      </FermataContext.Provider>
    </LocaleProvider>))
    expect(binding.mock.calls[0][0]).toBe(xml)
    expect(ready).not.toHaveBeenCalled()
    expect(ctx.fill).toHaveBeenCalled()
    expect(stats().mode).toBe('overview')
    expect(coordinator.getDiagnostics().pendingViews).toContain('beatmap')
    await act(async () => {
      settle()
      await Promise.all(binding.mock.results.map(result => result.value))
    })
    expect(colored).toEqual(starts.map(tick => 92 + tick * (1200 - 92) / timeline.totalPerfTicks))
    if (surface === 'capture') {
      expect(ctx.fill).toHaveBeenCalledBefore(ready)
      expect(coordinator.getDiagnostics().pendingViews).not.toContain('beatmap')
    } else {
      showScrollOverview(score, state, scroll)
      expect(colored).toEqual([92, 646])
    }
  })

  it.each(['motif', 'family'] as const)('limits authored piano highlights to verified P1#2 voice 2 in %s mode', async colorBy => {
    vi.stubGlobal('crypto', webcrypto)
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>1</divisions><staves>2</staves></attributes>
        <note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration><voice>2</voice><staff>1</staff></note>
        <note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice><staff>2</staff></note>
        <note><pitch><step>C</step><octave>3</octave></pitch><duration>2</duration><voice>2</voice><staff>2</staff></note>
      </measure><measure number="2"><note><rest/><duration>4</duration></note></measure></part></score-partwise>`
    const hash = await pulseModel.computeCanonicalRosterHash(xml)
    const prepare = vi.spyOn(pulseModel, 'recoverAuthoritativeRoster')
    const score: MovementBundle = {
      ...bundle, musicXml: xml, motifStaffRosterHash: hash,
      beatmapFamilies: [{ id: 'harp_keys', color: '#123456', label: 'Piano' }],
      beatmapEvents: [{
        mStart: 1, mEnd: 1, tickStart: 0, tickEnd: 1920, familyId: 'harp_keys', intensity: 1, articulation: 'legato',
        motifId: 'A',
      }],
      motifs: [{
        id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
        occurrences: [{
          id: 'entry', tickStart: 0, tickEnd: 1920, start: { m: 1 }, end: { m: 2 },
          target: { families: ['harp_keys'] }, staves: ['P1#2'], voices: { 'P1#2': ['2'] },
        }],
      }],
    }
    const state: AppUIState = {
      ...ui, scrollMode: 'paged', scoreEditionByMode: { scroll: 'full', paged: 'full' },
      beatmapColorBy: colorBy, activeMotifId: 'A',
    }
    const highlights: number[][] = []
    ctx.setTransform.mockImplementation(() => { highlights.length = 0 })
    ctx.fill.mockImplementation(() => {
      if (ctx.fillStyle !== (colorBy === 'motif' ? '#754c78' : '#123456') || ctx.globalAlpha < 0.5) return
      const [x, , w] = ctx.roundRect.mock.lastCall!
      highlights.push([x, x + w])
    })
    await act(async () => root.render(<LocaleProvider fixedLocale="en">
      <FermataContext.Provider value={{ controller, bundle: score, ui: state, actions: {} as FermataActions,
        catalog: [], scoreBridge: null, surface: 'interactive' }}>
        <BeatMapPlugin bundle={score} ui={state} />
      </FermataContext.Provider>
    </LocaleProvider>))
    expect(highlights).toEqual([[369, 646]])
    expect(prepare.mock.calls[0][0]).toBe(xml)
    showScrollOverview(score, state, { ...scoreScene(xml, undefined, 2), rosterHash: hash })
    expect(highlights).toEqual([[369, 646]])
  })

  it('paints the same eighth-note brass capsule on cold, post-scroll and fresh capture paged views', () => {
    const xml = `<score-partwise>
      <part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>2</divisions></attributes>
        <note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration><type>eighth</type></note>
        <note><rest/><duration>7</duration></note></measure>
        <measure number="2"><note><rest/><duration>8</duration></note></measure></part>
    </score-partwise>`
    const score = { ...bundle, musicXml: xml }
    const hub = createPulseStripHub()
    const coordinator = new CaptureCoordinator()
    coordinator.configure({ edition: 'study', mode: 'paged', requiredViews: ['beatmap'] })
    // Locale initialization may repaint. Inspect the last complete canvas layer.
    ctx.setTransform.mockImplementation(() => {
      ctx.fillText.mockClear()
      ctx.roundRect.mockClear()
    })
    const paint = (scrollMode: AppUIState['scrollMode'], capture = false) => {
      const state = { ...ui, scrollMode }
      const scoreBridge = scrollMode === 'scroll'
        ? { pulseStrip: hub.bridge, displayedEdition: 'study' } as ScoreShellBridge : null
      const plugin = <BeatMapPlugin bundle={score} ui={state} />
      act(() => root.render(<LocaleProvider fixedLocale="en">
        <FermataContext.Provider value={{ controller, bundle: score, ui: state, actions: {} as FermataActions,
          catalog: [], scoreBridge, surface: capture ? 'capture' : 'interactive' }}>
          {capture ? <CaptureProvider coordinator={coordinator}>{plugin}</CaptureProvider> : plugin}
        </FermataContext.Provider>
      </LocaleProvider>))
      return {
        label: canvas().getAttribute('aria-label'), codes: ctx.fillText.mock.calls.map(([code]) => code),
        widths: ctx.roundRect.mock.calls.map(([, , width]) => width),
      }
    }
    const cold = paint('paged')
    hub.setScene({ ...scoreScene(xml), edition: 'study' }, true)
    hub.publish(frame(0))
    paint('scroll')
    expect(stats().mode).toBe('follow')
    const warm = paint('paged')
    act(() => root.render(null))
    const capture = paint('paged', true)
    expect(cold).toEqual({ label: expect.stringMatching(/ · Brass$/), codes: ['BR'], widths: [(1200 - 92) / 16] })
    expect(warm).toEqual(cold)
    expect(capture).toEqual(cold)
  })

  it('reuses a settled scroll source synchronously and ignores a late hash from a replaced scene', async () => {
    const hub = createPulseStripHub()
    const flute = musicXml.replace('Trumpet', 'Flute')
    const horn = musicXml.replace('Trumpet', 'Horn')
    const publish = (xml: string) => {
      hub.setScene(scoreScene(xml), true)
      hub.publish(frame(0))
    }
    publish(flute)
    const fluteHash = '1111111111111111'
    let finishHorn!: (value: string) => void
    const pendingHorn = new Promise<string>(resolve => { finishHorn = resolve })
    const hash = vi.spyOn(pulseModel, 'computeCanonicalRosterHash')
      .mockResolvedValueOnce(fluteHash).mockReturnValueOnce(pendingHorn)
    const draw = vi.spyOn(pulseCanvas, 'drawFollow')
    const scoreBridge = { displayedEdition: 'full', pulseStrip: hub.bridge } as ScoreShellBridge
    await act(async () => root.render(<LocaleProvider fixedLocale="en">
      <FermataContext.Provider value={{ controller, bundle, ui, actions: {} as FermataActions,
        catalog: [], scoreBridge, surface: 'interactive' }}>
        <BeatMapPlugin bundle={bundle} ui={ui} />
      </FermataContext.Provider>
    </LocaleProvider>))
    expect(draw.mock.lastCall![2].rosterHash).toBe(fluteHash)
    draw.mockClear()
    act(() => publish(horn))
    expect(draw.mock.lastCall![2]).toMatchObject({ sourceMusicXml: horn, rosterHash: undefined })
    act(() => publish(flute))
    expect(draw.mock.lastCall![2]).toMatchObject({ sourceMusicXml: flute, rosterHash: fluteHash })
    await act(async () => finishHorn('2222222222222222'))
    act(() => hub.publish(frame(2)))
    expect(draw.mock.lastCall![2]).toMatchObject({ sourceMusicXml: flute, rosterHash: fluteHash })
    expect(hash.mock.calls).toEqual([[flute], [horn]])
  })

  it('restores study lanes after paged study → scroll full → paged study, even with a stale publisher', async () => {
    const hub = createPulseStripHub()
    const score = { ...bundle, fullScoreUrl: '/full.xml' }
    const cached = vi.spyOn(scoreResources, 'getCachedFullScoreXml').mockReturnValue(null)
    const hash = vi.spyOn(pulseModel, 'computeCanonicalRosterHash').mockResolvedValue(undefined)
    const editions = { scroll: 'full', paged: 'study' } as const
    const render = async (scrollMode: AppUIState['scrollMode'], scoreBridge: ScoreShellBridge | null) => {
      const state = { ...ui, scrollMode, scoreEditionByMode: editions }
      await act(async () => root.render(<LocaleProvider fixedLocale="en">
        <FermataContext.Provider value={{ controller, bundle: score, ui: state, actions: {} as FermataActions,
          catalog: [], scoreBridge }}>
          <BeatMapPlugin bundle={score} ui={state} />
        </FermataContext.Provider>
      </LocaleProvider>))
      return canvas().getAttribute('aria-label')
    }
    const study = await render('paged', null)
    expect(study).toContain('Brass')
    const fullBridge = { pulseStrip: hub.bridge, displayedEdition: 'full' } as ScoreShellBridge
    hub.setScene(makeScene(), true)
    hub.publish(frame(2))
    const full = await render('scroll', fullBridge)
    expect(full).toContain('Woodwinds')
    expect(stats().mode).toBe('follow')
    act(() => hub.setScene(hub.bridge.getScene(), false))
    expect(await render('paged', { ...fullBridge, displayedEdition: 'study' })).toBe(study)
    expect(await render('paged', null)).toBe(study)
    expect(stats().mode).toBe('overview')
    // The displayed edition wins over preferences when the score shell overrides them.
    const pending = { ...fullBridge, pulseStrip: undefined, fullLoadPending: true }
    expect(await render('paged', pending)).toBe(study)
    const flute = musicXml.replace('Trumpet', 'Flute')
    cached.mockReturnValue(flute)
    expect(await render('paged', { ...pending, fullLoadPending: false })).toMatch(/ · Woodwinds$/)
    cached.mockReturnValue(musicXml)
    expect(await render('paged', pending)).toBe(study)
    expect(hash.mock.calls).toEqual([[musicXml], [flute]])
  })

  it('skips ruler resolution within a bar, skips equal-text setters and suspends hidden listeners', () => {
    const resolve = vi.fn(() => 'Ruler A')
    const section = {
      id: 'a', label: 'A', shortLabel: 'A', mStart: 1, mEnd: 2, tickStart: 0, tickEnd: 3840,
      color: '#aaa', subs: [], get key() { return resolve() },
    }
    const score = { ...bundle, form: [section] }
    const actions = { getActiveRecording: () => recording } as FermataActions
    rulerSetter.mockClear()
    const subscribe = vi.spyOn(controller, 'subscribe')
    const render = (active: boolean) => act(() => root.render(<LocaleProvider fixedLocale="en">
      <FermataContext.Provider value={{ controller, bundle: score, ui, actions, catalog: [], scoreBridge: null }}>
        <ContinuousScoreView bundle={score} ui={ui} active={active} musicXml="" />
      </FermataContext.Provider>
    </LocaleProvider>))
    render(false)
    expect(subscribe).not.toHaveBeenCalled()
    render(true)
    expect(host.textContent).toContain('Ruler A')
    resolve.mockClear()
    act(() => {
      for (let i = 0; i < 120; i++) controller.renderAtDeterministic(i / 60)
    })
    expect(resolve).not.toHaveBeenCalled()
    act(() => { controller.renderAtDeterministic(10) })
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(rulerSetter).not.toHaveBeenCalled()
    render(false)
    resolve.mockReturnValue('Ruler B')
    act(() => { controller.renderAtDeterministic(1) })
    expect(resolve).toHaveBeenCalledTimes(1)
    render(true)
    expect(rulerSetter).toHaveBeenCalledExactlyOnceWith('Ruler B')
    expect(host.textContent).toContain('Ruler B')
  })

  function scoreOnlyHarness(scrollFraming = ui.scrollFraming, slot = recording) {
    let getBridge: () => ScoreShellBridge | null = () => null
    let layoutFrame: PulseStripFrameSnapshot | null = null
    function Harness({ beatmapOpen, movement, controls }: {
      beatmapOpen?: boolean, movement: MovementBundle, controls: Partial<AppUIState>
    }) {
      const [scoreBridge, reportScoreShellBridge] = useState<ScoreShellBridge | null>(null)
      getBridge = () => scoreBridge
      // Sample after the score's layout effects, before its passive viewport effect.
      useLayoutEffect(() => { layoutFrame = scoreBridge?.pulseStrip?.getFrame() ?? null })
      const actions = useMemo(() => ({
        getActiveRecording: () => slot, reportScoreShellBridge, seekPerfTick: controller.seekPerfTick.bind(controller),
      }) as unknown as FermataActions, [])
      const state = { ...ui, scrollFraming, ...controls, ...(beatmapOpen === undefined ? {} : { beatmapOpen }), recordings: [slot],
        scoreEditionByMode: { ...ui.scoreEditionByMode, scroll: 'full' as const } }
      return <FermataContext.Provider value={{ controller, bundle: movement, ui: state, actions, catalog: [], scoreBridge }}>
        <ScoreVerovioPlugin bundle={movement} ui={state} />
      </FermataContext.Provider>
    }
    const render = (open: boolean | undefined, movement = bundle, controls: Partial<AppUIState> = {}) => root.render(<LocaleProvider fixedLocale="en">
      <Harness beatmapOpen={open} movement={movement} controls={controls} />
    </LocaleProvider>)
    return { render, pulseBridge: () => getBridge()!.pulseStrip!, edition: () => getBridge()?.displayedEdition,
      getLayoutFrame: () => layoutFrame }
  }

  async function scoreViewport({
    deferInitialPlan = false, scrollFraming = 'directed' as AppUIState['scrollFraming'],
    movement = bundle, overviewStaffPx = null as number | null, slot = recording, initiallyCollapsed = false,
  } = {}) {
    await engraveContinuousScore(movement.musicXml, meter)
    let resize!: () => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { this.callback = callback }
      callback: () => void
      observe(element: Element) {
        if (element.classList.contains('fermata-verovio-host')) resize = this.callback
      }
      disconnect() {}
    })
    // Run the real planner, but control when each result reaches the view.
    const pending: Array<(error?: Error) => void> = []
    vi.spyOn(directorClient, 'canUseDirectorWorker').mockReturnValue(true)
    const worker = vi.spyOn(directorClient, 'planDirectedInWorker').mockImplementation((scene, params) =>
      new Promise((resolve, reject) => pending.push(error => {
        if (error) return reject(error)
        const model = passageModel.hydratePassageModel(
          scene.modelData, params.alignment, params.durationSec, params.globalDelayMs
        )
        const solver = createPlacementSolver({
          ...scene, ...params, blocks: model.roster.blocks, familyByBlock: model.roster.familyByBlock,
          inkTable: scene.modelData.inkTable,
        })
        resolve(planDirectedPresentation({ ...scene, ...params, model, solver }))
      }))
    )
    const finish = async (error?: Error) => {
      const reply = pending.shift()
      if (!reply) throw new Error('Expected a pending director request')
      await act(async () => { reply(error) })
    }
    const { render, pulseBridge, getLayoutFrame } = scoreOnlyHarness(scrollFraming, slot)
    const renderUi = (open: boolean, controls: Partial<AppUIState> = {}) =>
      render(open, movement, { overviewStaffPx, ...controls })
    if (initiallyCollapsed) {
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(0)
      vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(0)
    }
    await act(async () => renderUi(false))
    const initialRequest = scrollFraming === 'directed' && slot.alignment.length >= 2 && !initiallyCollapsed
    expect(worker).toHaveBeenCalledTimes(initialRequest ? 1 : 0)
    if (initialRequest && !deferInitialPlan) await finish()
    const stage = host.querySelector<HTMLElement>('.fm-score-stage')!
    const strip = stage.querySelector<SVGSVGElement>('.fm-score-strip')!
    const viewport = stage.closest('.fermata-verovio-host')!
    const height = vi.spyOn(viewport, 'clientHeight', 'get')
    const width = vi.spyOn(viewport, 'clientWidth', 'get')
    const pointer = (type: string, clientX: number) =>
      stage.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX }))
    const geometry = () => {
      const [, y, , h] = strip.getAttribute('viewBox')!.split(' ').map(Number)
      const scale = Number(strip.getAttribute('height')) / h
      return { height: stage.style.height, y, scale, offsetY: -y * scale }
    }
    const toggle = (open: boolean) => {
      height.mockReturnValue(open ? 560 : 600)
      act(() => renderUi(open))
      return geometry()
    }
    const slide = (beatmapHeight: number, sidebarWidth: number) => {
      height.mockReturnValue(600 - beatmapHeight)
      width.mockReturnValue(1200 - sidebarWidth)
      act(() => renderUi(true, { beatmapHeight, sidebarWidth }))
    }
    const resizeTo = (h: number, w?: number) => {
      height.mockReturnValue(h)
      if (w !== undefined) width.mockReturnValue(w)
      act(() => resize())
    }
    return { stage, worker, finish, toggle, slide, geometry, resize: resizeTo, pointer, pulseBridge, render, width, height,
      getLayoutFrame }
  }

  // Enough staves for fit-all to be height-limited even in the 600px viewport.
  const part = musicXml.slice(musicXml.indexOf('<part id='), musicXml.indexOf('</score-partwise>'))
  const instruments = ['Flute', 'Oboe', 'Clarinet', 'Horn', 'Trumpet', 'Cello']
  function scoreWithParts(names: string[]) {
    return {
      ...bundle,
      musicXml: `<score-partwise version="4.0"><part-list>
        ${names.map((name, i) => `<score-part id="P${i + 1}"><part-name>${name}</part-name></score-part>`).join('')}
        </part-list>${names.map((_, i) => part.replace('P1', `P${i + 1}`)).join('')}</score-partwise>`,
    }
  }
  const tallScore = scoreWithParts(instruments)

  it.each([
    ['directed', 'pointerup'], ['overview', 'pointercancel'], ['overview', 'seek'],
  ] as const)('resizes the %s drag before any plan and refits on %s', async (scrollFraming, end) => {
    const { stage, geometry, toggle, pointer, worker } = await scoreViewport({
      scrollFraming, movement: tallScore, deferInitialPlan: true,
    })
    vi.useFakeTimers()
    pointer('pointerdown', 800)
    pointer('pointermove', 720)
    const initial = geometry()
    const preview = toggle(true)
    expect(preview.height).toBe('560px')
    expect(stage.querySelector<HTMLElement>('.fm-playhead-line')!.style.height).toBe('560px')
    expect(preview.scale).toBeCloseTo(initial.scale, 6)
    if (end === 'seek') act(() => controller.seekTime(4))
    else pointer(end, 720)
    expect(geometry().height).toBe('560px')
    expect(geometry().scale).toBeCloseTo(initial.scale * 540 / 580, 5)
    expect(worker).toHaveBeenCalledTimes(scrollFraming === 'overview' ? 0 : 2)
  }, 15000)

  it.each([0, 1])('uses persisted Overview zoom in Directed with %i alignment points', async count => {
    const { stage, geometry, render, height, worker } = await scoreViewport({
      movement: tallScore, overviewStaffPx: 48, slot: { ...recording, alignment: recording.alignment.slice(0, count) },
    })
    const viewport = stage.closest<HTMLElement>('.fermata-verovio-host')!
    height.mockReturnValue(500)
    act(() => render(true, tallScore, { overviewStaffPx: 48 }))
    const fallback = geometry()
    expect(fallback.height).toBe('858px')
    expect(viewport.style.overflowY).toBe('auto')
    act(() => render(true, tallScore, { scrollFraming: 'overview', overviewStaffPx: 48 }))
    expect(geometry()).toEqual(fallback)
    expect(worker).not.toHaveBeenCalled()
  }, 15000)

  it('ignores persisted Overview zoom until the first directed plan arrives', async () => {
    const { geometry, toggle } = await scoreViewport({
      movement: tallScore, overviewStaffPx: 56, deferInitialPlan: true,
    })
    const initial = geometry()
    expect(initial.height).toBe('600px')
    const preview = toggle(true)
    expect(preview.height).toBe('560px')
    expect(preview.scale).toBeCloseTo(initial.scale * 540 / 580, 5)
  }, 15000)

  it('refits the deferred preview on cancel without disturbing the slider debounce', async () => {
    const { geometry, toggle, slide, pointer, worker, finish } = await scoreViewport({
      movement: tallScore, deferInitialPlan: true,
    })
    vi.useFakeTimers()
    const initial = geometry()
    pointer('pointerdown', 800)
    pointer('pointermove', 720)
    toggle(true)
    slide(80, 240)
    act(() => vi.advanceTimersByTime(100))
    pointer('pointercancel', 720)
    expect(geometry().height).toBe('520px')
    expect(geometry().scale).toBeCloseTo(initial.scale * 500 / 580, 5)
    expect(window.__fermataScoreReady).toBe(false)
    act(() => vi.advanceTimersByTime(79))
    expect(worker).toHaveBeenCalledTimes(2)
    act(() => vi.advanceTimersByTime(1))
    expect(worker).toHaveBeenCalledTimes(3)
    expect(worker.mock.calls[2][1]).toMatchObject({ hostW: 960, hostH: 520 })
    await finish()
    await finish()
    expect(window.__fermataScoreReady).toBe(false)
    await finish()
    expect(window.__fermataScoreReady).toBe(true)
  }, 15000)

  it('reuses the fallback camera across width changes and rebuilds it for scale or timing changes', async () => {
    const slot = { ...recording }
    const { stage, resize, render } = await scoreViewport({ scrollFraming: 'overview', movement: tallScore, slot })
    const rebuild = vi.spyOn(scrollCamera, 'createTimeScrollCamera')
    resize(600, 522)
    expect(stage.style.width).toBe('522px')
    expect(rebuild).not.toHaveBeenCalled()
    resize(560, 522)
    expect(rebuild).toHaveBeenCalledTimes(1)
    resize(560, 490)
    expect(rebuild).toHaveBeenCalledTimes(1)
    for (const change of [{ globalDelayMs: 250 }, { durationSec: 17 }, { alignment: [...slot.alignment] }]) {
      rebuild.mockClear()
      Object.assign(slot, change)
      act(() => render(false, tallScore))
      expect(rebuild).toHaveBeenCalledTimes(1)
      expect(rebuild.mock.calls[0][0]).toMatchObject(change)
    }
  }, 15000)

  it('keeps the initial directed camera through 12 width-only resizes until the latest Worker reply', async () => {
    const rebuild = vi.spyOn(scrollCamera, 'createTimeScrollCamera')
    const { resize, worker, finish, geometry } = await scoreViewport({ movement: tallScore, deferInitialPlan: true })
    vi.useFakeTimers()
    expect(rebuild).toHaveBeenCalledTimes(1)
    const initial = geometry()
    rebuild.mockClear()
    for (let i = 1; i <= 12; i++) resize(600, 1200 - i * 20)
    expect(geometry().scale).toBeCloseTo(initial.scale, 6)
    expect(worker).toHaveBeenCalledTimes(1)
    act(() => vi.advanceTimersByTime(180))
    expect(worker.mock.calls[1][1]).toMatchObject({ hostW: 960, hostH: 600 })
    await finish()
    expect(rebuild).not.toHaveBeenCalled()
    await finish()
    expect(rebuild).toHaveBeenCalledTimes(1)
  }, 15000)

  it('keeps one directed preview camera within 9.5px of the playhead across 100 height resizes', async () => {
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(260)
    // A sudden spacing change just after the second bar puts the smoother near its drift limit.
    vi.spyOn(scrollCamera, 'buildCameraKnots').mockReturnValue([
      { tick: 0, x: 0, mNum: 1 }, { tick: 1920, x: 1000, mNum: 2 },
      { tick: 1980, x: 2500, mNum: 2 }, { tick: 3840, x: 3500, mNum: 2 },
    ])
    const rebuild = vi.spyOn(scrollCamera, 'createTimeScrollCamera')
    const { resize, render, pulseBridge, worker } = await scoreViewport({ movement: tallScore, deferInitialPlan: true })
    vi.useFakeTimers()
    act(() => render(true, tallScore))
    const initialScale = pulseBridge().getFrame()!.scale
    const maxScale = Number((56 / worker.mock.calls[0][0].medianStaffHeight).toFixed(6))
    expect(maxScale).toBeGreaterThan(initialScale)
    for (let i = 1; i <= 100; i++) {
      resize(260 + i * 10)
      act(() => { controller.renderAtDeterministic(8) })
      const { scale, tx, playheadX } = pulseBridge().getFrame()!
      expect(scale).toBeLessThanOrEqual(maxScale)
      expect(Math.abs(1000 * scale + tx - playheadX)).toBeLessThanOrEqual(9.5)
    }
    expect(pulseBridge().getFrame()!.scale).toBe(maxScale)
    expect(rebuild).toHaveBeenCalledTimes(1)
    expect(rebuild.mock.calls[0][0].scaleAtTimeSec(8)).toBe(maxScale)
    expect(worker).toHaveBeenCalledTimes(1)
  }, 15000)

  it('evicts the least recently used time camera after six distinct Overview scales', async () => {
    const { render } = await scoreViewport({ scrollFraming: 'overview', overviewStaffPx: 24 })
    const rebuild = vi.spyOn(scrollCamera, 'createTimeScrollCamera')
    const zoom = (overviewStaffPx: number) => act(() => render(false, bundle, { overviewStaffPx }))
    for (const px of [25, 26, 27, 28, 29, 24]) zoom(px)
    expect(rebuild).toHaveBeenCalledTimes(5)
    zoom(30)
    zoom(24)
    expect(rebuild).toHaveBeenCalledTimes(6)
    zoom(25)
    expect(rebuild).toHaveBeenCalledTimes(7)
  }, 15000)

  it('builds one time camera when a directed plan settles during drag and is replayed on release', async () => {
    const { pointer, toggle, finish } = await scoreViewport()
    const rebuild = vi.spyOn(scrollCamera, 'createTimeScrollCamera')
    pointer('pointerdown', 400)
    pointer('pointermove', 380)
    toggle(true)
    await finish()
    expect(rebuild).toHaveBeenCalledTimes(1)
    pointer('pointerup', 380)
    expect(rebuild).toHaveBeenCalledTimes(1)
    toggle(false)
    expect(rebuild).toHaveBeenCalledTimes(1)
  }, 15000)

  it('reuses warm cameras and publishes once before paint for each framing or zoom change', async () => {
    const { render, pulseBridge, geometry, getLayoutFrame } = await scoreViewport()
    act(() => render(true))
    const rebuild = vi.spyOn(scrollCamera, 'createTimeScrollCamera')
    const disconnect = vi.spyOn(ResizeObserver.prototype, 'disconnect')
    const bridge = pulseBridge()
    const directed = bridge.getFrame()!.scale
    const frames: PulseStripFrameSnapshot[] = []
    const unsubscribe = bridge.subscribe(() => {
      const frame = bridge.getFrame()
      if (frame) frames.push(frame)
    })
    const change = (scrollFraming: AppUIState['scrollFraming'], overviewStaffPx: number | null, builds: number) => {
      frames.length = 0
      rebuild.mockClear()
      act(() => render(true, bundle, { scrollFraming, overviewStaffPx }))
      const scale = geometry().scale
      expect(rebuild).toHaveBeenCalledTimes(builds)
      expect(disconnect).not.toHaveBeenCalled()
      expect(frames).toHaveLength(1)
      expect(getLayoutFrame()).toBe(frames[0])
      expect(frames[0].scrollFraming).toBe(scrollFraming)
      expect(frames[0].scale).toBeCloseTo(scale, 6)
      return scale
    }
    const small = change('overview', 24, 1)
    expect(change('overview', 32, 1)).toBeCloseTo(small * 32 / 24, 5)
    // Fit-all reuses the initial directed preview's camera at the same scale.
    expect(change('overview', null, 0)).toBeGreaterThan(small * 32 / 24)
    expect(change('overview', 24, 0)).toBeCloseTo(small, 6)
    expect(change('directed', 24, 0)).toBeCloseTo(directed, 6)
    unsubscribe()
  }, 15000)

  it('applies hidden Overview zoom on the first frame of a same-size keep-alive return', async () => {
    const { render, pulseBridge, geometry, stage } = await scoreViewport({
      scrollFraming: 'overview', overviewStaffPx: 24,
    })
    act(() => render(true, bundle, { overviewStaffPx: 24 }))
    const bridge = pulseBridge()
    const before = geometry().scale
    const rebuild = vi.spyOn(scrollCamera, 'createTimeScrollCamera')
    act(() => render(true, bundle, { scrollMode: 'paged', overviewStaffPx: 24 }))
    act(() => render(true, bundle, { scrollMode: 'paged', overviewStaffPx: 32 }))
    expect(bridge.isActive()).toBe(false)
    expect(rebuild).not.toHaveBeenCalled()
    const scales: number[] = []
    const unsubscribe = bridge.subscribe(() => {
      const frame = bridge.getFrame()
      if (frame) scales.push(frame.scale)
    })
    act(() => render(true, bundle, { overviewStaffPx: 32 }))
    expect(host.querySelector('.fm-score-stage')).toBe(stage)
    expect(rebuild).toHaveBeenCalledTimes(1)
    expect(scales[0]).toBeCloseTo(before * 32 / 24, 5)
    expect(geometry().scale).toBeCloseTo(scales[0], 6)
    unsubscribe()
  }, 15000)

  it('restores readiness from the settled Scroll plan when leaving an unfinished Paged render', async () => {
    const { render, worker, stage } = await scoreViewport()
    expect(window.__fermataScoreReady).toBe(true)
    act(() => render(false, bundle, { scrollMode: 'paged' }))
    expect(window.__fermataScoreReady).toBe(false)
    act(() => render(false))
    expect(host.querySelector('.fm-score-stage')).toBe(stage)
    expect(window.__fermataScoreReady).toBe(true)
    expect(worker).toHaveBeenCalledTimes(1)
  }, 15000)

  it('dispatches the director immediately when Scroll was resized while hidden', async () => {
    const { render, worker, width, finish } = await scoreViewport()
    vi.useFakeTimers()
    act(() => render(false, bundle, { scrollMode: 'paged' }))
    width.mockReturnValue(920)
    act(() => render(false))
    expect(worker.mock.calls.map(([, params]) => params.hostW)).toEqual([1200, 920])
    expect(window.__fermataScoreReady).toBe(false)
    await finish()
    expect(window.__fermataScoreReady).toBe(true)
  }, 15000)

  it('applies a hidden seek on the first keep-alive frame while the resize plan is uncached', async () => {
    const { render, toggle, pulseBridge, worker, finish } = await scoreViewport()
    toggle(true)
    const bridge = pulseBridge()
    const before = bridge.getFrame()!
    act(() => render(true, bundle, { scrollMode: 'paged' }))
    act(() => controller.seekTime(4))
    // The passive playback subscription can correct a stale first frame before act returns.
    const frames: PulseStripFrameSnapshot[] = []
    const unsubscribe = bridge.subscribe(() => {
      const frame = bridge.getFrame()
      if (frame) frames.push(frame)
    })
    act(() => render(true))
    unsubscribe()
    const [opening] = frames
    expect(worker).toHaveBeenCalledTimes(2)
    expect(window.__fermataScoreReady).toBe(false)
    expect(opening.timeSec).toBe(4)
    expect(opening.tx).not.toBe(before.tx)
    await finish()
    expect(window.__fermataScoreReady).toBe(true)
    expect(bridge.getFrame()!.tx).toBeCloseTo(opening.tx, 6)
  }, 15000)

  it('reattaches to a pending director plan when its keep-alive slot returns', async () => {
    const { render, finish, worker } = await scoreViewport({ deferInitialPlan: true })
    act(() => render(false, bundle, { scrollMode: 'paged' }))
    act(() => render(false))
    expect(worker).toHaveBeenCalledTimes(1)
    expect(window.__fermataScoreReady).toBe(false)
    await finish()
    expect(window.__fermataScoreReady).toBe(true)
  }, 15000)

  it('keeps an active Overview drag at 24px until releasing into the new 32px zoom', async () => {
    const { stage, pointer, geometry, render, pulseBridge } = await scoreViewport({
      scrollFraming: 'overview', overviewStaffPx: 24,
    })
    act(() => render(true, bundle, { overviewStaffPx: 24 }))
    pointer('pointerdown', 800)
    pointer('pointermove', 780)
    const before = pulseBridge().getFrame()!
    act(() => render(true, bundle, { overviewStaffPx: 32 }))
    expect(stage.classList.contains('fm-score-stage--dragging')).toBe(true)
    expect(geometry().scale).toBeCloseTo(before.scale, 6)
    pointer('pointermove', 760)
    expect(pulseBridge().getFrame()!.perfTick).toBeGreaterThan(before.perfTick)
    pointer('pointerup', 760)
    expect(stage.classList.contains('fm-score-stage--dragging')).toBe(false)
    expect(geometry().scale).toBeCloseTo(before.scale * 32 / 24, 5)
  }, 15000)

  it.each(['overview', 'directed'] as const)('scrolls the last 27px in %s framing at minimum scale on a 45px host', async scrollFraming => {
    const movement = scoreWithParts(Array(4).fill(instruments).flat())
    const slot = scrollFraming === 'directed' ? { ...recording, alignment: [] } : recording
    const { stage, render, width, height, geometry, getLayoutFrame } = await scoreViewport({
      scrollFraming, movement, slot,
    })
    const viewport = stage.closest<HTMLElement>('.fermata-verovio-host')!
    height.mockReturnValue(45)
    width.mockImplementation(() => viewport.style.overflowY === 'auto' &&
      parseFloat(stage.style.height) > viewport.clientHeight ? 516 : 522)
    width.mockClear()
    act(() => render(true, movement))
    expect(geometry().scale).toBeCloseTo(0.001, 6)
    expect(stage.style.height).toBe('72px')
    expect(viewport.style.overflowY).toBe('auto')
    expect(width.mock.results.map(result => result.value)).toEqual([516])
    expect(getLayoutFrame()).toMatchObject({ hostW: 516, gutterWidth: 84 })
    act(() => { controller.renderAtDeterministic(1) })
    expect(stage.style.height).toBe('72px')
    expect(stage.querySelector('.fm-score-strip')!.getAttribute('height')).toBe('72')
    viewport.scrollTop = 27
    act(() => render(false, movement))
    expect(viewport.scrollTop).toBe(27)
    height.mockReturnValue(72)
    act(() => render(true, movement))
    expect(viewport.style.overflowY).toBe('hidden')
    expect(viewport.scrollTop).toBe(0)
    expect(stage.style.width).toBe('522px')
  }, 15000)

  it.each([
    ['directed', 56], ['overview', null], ['overview', 24],
  ] as const)('keeps all 522px on vertical shrink in %s at %s staff px', async (scrollFraming, overviewStaffPx) => {
    const { stage, render, resize, width, height, pulseBridge } = await scoreViewport({ scrollFraming, overviewStaffPx })
    resize(625, 522)
    expect(stage.style.height).toBe('625px')
    const viewport = stage.closest<HTMLElement>('.fermata-verovio-host')!
    vi.spyOn(stage, 'offsetHeight', 'get').mockImplementation(() => parseFloat(stage.style.height))
    // Chrome reserves a 6px scrollbar before clientWidth is read if the old stage still overflows.
    width.mockImplementation(() => viewport.style.overflowY !== 'hidden' && stage.offsetHeight > viewport.clientHeight
      ? 516 : 522)
    height.mockReturnValue(585)
    width.mockClear()
    act(() => render(true, bundle, { overviewStaffPx }))
    expect(width.mock.results.map(result => result.value)).toEqual([522])
    expect(viewport.className).not.toMatch(/\boverflow-y-/)
    expect(viewport.style.overflowY).toBe('hidden')
    expect([stage.style.width, stage.style.height]).toEqual(['522px', '585px'])
    expect(pulseBridge().getFrame()!.hostW).toBe(522)
  }, 15000)

  async function overviewWithScrollbar(initialZoom: number) {
    const { stage, render, pointer, width, height, pulseBridge } = await scoreViewport({
      scrollFraming: 'overview', movement: tallScore, overviewStaffPx: initialZoom,
    })
    const viewport = stage.closest<HTMLElement>('.fermata-verovio-host')!
    // This score fits at 24px and overflows at 32px. A 6px scrollbar crosses the gutter breakpoint.
    height.mockReturnValue(500)
    vi.spyOn(stage, 'offsetHeight', 'get').mockImplementation(() => parseFloat(stage.style.height))
    width.mockImplementation(() => stage.offsetHeight > viewport.clientHeight ? 516 : 522)
    const zoom = (overviewStaffPx: number | null) => act(() => render(true, tallScore, { overviewStaffPx }))
    zoom(initialZoom)
    return { stage, viewport, pointer, width, pulseBridge, zoom }
  }

  it('measures the fixed Overview scrollbar before publishing a zoom change', async () => {
    const { stage, viewport, width, pulseBridge, zoom } = await overviewWithScrollbar(24)
    expect(stage.style.width).toBe('522px')
    width.mockClear()
    zoom(32)
    expect(width.mock.results.map(result => result.value)).toEqual([516])
    expect(pulseBridge().getFrame()).toMatchObject({ hostW: 516, gutterWidth: 84 })
    viewport.scrollTop = 50
    zoom(24)
    expect(viewport.scrollTop).toBe(0)
    expect(stage.style.width).toBe('522px')
  }, 15000)

  it.each([[24, 32, 522, 516], [32, 24, 516, 522], [32, null, 516, 522]] as const)(
    'preserves scrollbar state at %ipx during drag and publishes once on release into %s',
    async (from, to, dragW, releaseW) => {
      const { stage, viewport, pointer, width, pulseBridge, zoom } = await overviewWithScrollbar(from)
      width.mockImplementation(() => {
        // A layout read clamps scrollTop if the stage was temporarily shrunk.
        if (viewport.style.overflowY === 'auto' && stage.offsetHeight > viewport.clientHeight) return 516
        viewport.scrollTop = 0
        return 522
      })
      expect(stage.style.width).toBe(`${dragW}px`)
      const dragH = stage.style.height
      if (from === 32) expect(dragH).toBe('579px')
      const scrollTop = dragW === 516 ? 50 : 0
      viewport.scrollTop = scrollTop
      pointer('pointerdown', 400)
      pointer('pointermove', 380)
      width.mockClear()
      zoom(to)
      pointer('pointermove', 370)
      expect(viewport.style.overflowY).toBe(dragW === 516 ? 'auto' : 'hidden')
      expect(viewport.classList.contains('overflow-y-hidden')).toBe(false)
      expect(width.mock.results.map(result => result.value)).not.toContain(releaseW)
      expect(stage.style.height).toBe(dragH)
      expect(viewport.scrollTop).toBe(scrollTop)
      const before = pulseBridge().getFrame()!
      expect(before.hostW).toBe(dragW)
      width.mockClear()
      pointer('pointerup', 365)
      expect(width.mock.results.map(result => result.value)).toEqual([releaseW])
      expect(viewport.style.overflowY).toBe(releaseW === 516 ? 'auto' : 'hidden')
      expect(viewport.scrollTop).toBe(0)
      expect(stage.style.width).toBe(`${releaseW}px`)
      expect(viewport.clientWidth).toBe(releaseW)
      const frame = pulseBridge().getFrame()!
      expect(frame.revision).toBe(before.revision + 1)
      expect(frame.hostW).toBe(releaseW)
      if (releaseW === 516) expect(frame.gutterWidth).toBe(84)
      else expect(frame.gutterWidth).toBeGreaterThan(84)
    }, 15000
  )

  it('releases the frozen Overview scrollbar after an interactive __renderAt', async () => {
    const { stage, viewport, pointer, pulseBridge, zoom } = await overviewWithScrollbar(32)
    vi.useFakeTimers()
    act(() => { window.__renderAt!(1) })
    pointer('pointerdown', 400)
    pointer('pointermove', 380)
    expect(controller.isDeterministic()).toBe(true)
    const anchor = pulseBridge().getFrame()!
    zoom(24)
    expect(pulseBridge().getFrame()).toMatchObject({ hostW: 516, scale: anchor.scale })
    expect(stage.style.height).toBe('579px')
    const before = pulseBridge().getFrame()!
    pointer('pointerup', 365)
    expect(stage.style.width).toBe('522px')
    expect(viewport.clientWidth).toBe(522)
    const released = pulseBridge().getFrame()!
    expect(released).toMatchObject({ revision: before.revision + 1, hostW: 522, perfTick: controller.getFrame().perfTick })
    expect(released.gutterWidth).toBeGreaterThan(84)
    expect(released.scale).toBeCloseTo(anchor.scale * 24 / 32, 5)
  }, 15000)

  it('retains scrollable height while dragging an explicitly zoomed Overview', async () => {
    const { stage, geometry, toggle, pointer } = await scoreViewport({
      scrollFraming: 'overview', movement: tallScore, overviewStaffPx: 56,
    })
    expect(stage.closest<HTMLElement>('.fermata-verovio-host')!.style.overflowY).toBe('auto')
    pointer('pointerdown', 800)
    pointer('pointermove', 720)
    const before = geometry()
    expect(parseFloat(before.height)).toBeGreaterThan(600)
    expect(toggle(true)).toEqual(before)
    pointer('pointercancel', 720)
    expect(geometry()).toEqual(before)
  }, 15000)

  it.each(['jump', 'release'])('publishes the controller frame on %s with a deferred drag and collapsed host', async end => {
    const { render, pointer, width, resize, geometry, pulseBridge } = await scoreViewport({
      scrollFraming: 'overview', overviewStaffPx: 24,
    })
    vi.useFakeTimers()
    pointer('pointerdown', 400)
    pointer('pointermove', 380)
    act(() => render(true, bundle, { overviewStaffPx: 32 }))
    const before = pulseBridge().getFrame()!
    width.mockReturnValue(0)
    if (end === 'jump') act(() => { window.__renderAt!(4) })
    else pointer('pointerup', 365)
    const { timeSec, perfTick } = controller.getFrame()
    if (end === 'jump') expect(perfTick).toBe(960)
    expect(pulseBridge().getFrame()).toMatchObject({ revision: before.revision + 1, timeSec, perfTick })
    resize(600, 1200)
    expect(geometry().scale).toBeCloseTo(before.scale * 32 / 24, 5)
  }, 15000)

  it('lays out an initially collapsed score on the first visible toggle before the observer fires', async () => {
    const { worker, toggle, width, getLayoutFrame, finish, resize } = await scoreViewport({ initiallyCollapsed: true })
    vi.useFakeTimers()
    width.mockReturnValue(522)
    expect(toggle(true).height).toBe('560px')
    expect(getLayoutFrame()).toMatchObject({ hostW: 522, timeSec: 0 })
    expect(worker).toHaveBeenCalledTimes(1)
    expect(worker.mock.calls[0][1]).toMatchObject({ hostW: 522, hostH: 560 })
    resize(560, 522)
    act(() => vi.advanceTimersByTime(200))
    expect(worker).toHaveBeenCalledTimes(1)
    await finish()
    expect(window.__fermataScoreReady).toBe(true)
  }, 15000)

  it('lays out a collapsed keep-alive scene before paint on returning from Paged', async () => {
    const { render, worker, width, height, getLayoutFrame, finish } = await scoreViewport({ initiallyCollapsed: true })
    act(() => render(false, bundle, { scrollMode: 'paged' }))
    width.mockReturnValue(522)
    height.mockReturnValue(560)
    act(() => render(true))
    expect(getLayoutFrame()).toMatchObject({ hostW: 522, timeSec: 0 })
    expect(worker).toHaveBeenCalledTimes(1)
    await finish()
  }, 15000)

  it.each([true, false])('dispatches immediately after collapse and debounces subsequent resizes (initially collapsed = %s)', async initiallyCollapsed => {
    const { resize, worker, finish } = await scoreViewport({ initiallyCollapsed })
    vi.useFakeTimers()
    worker.mockClear()
    if (!initiallyCollapsed) resize(0, 0)
    expect(worker).not.toHaveBeenCalled()
    resize(560, 522)
    expect(worker).toHaveBeenCalledTimes(1)
    expect(worker.mock.calls[0][1]).toMatchObject({ hostW: 522, hostH: 560 })
    await finish()
    resize(550, 522)
    act(() => vi.advanceTimersByTime(179))
    expect(worker).toHaveBeenCalledTimes(1)
    act(() => vi.advanceTimersByTime(1))
    expect(worker).toHaveBeenCalledTimes(2)
    await finish()
  }, 15000)

  it('dispatches immediately when a BeatMap height reset restores a collapsed score before the observer', async () => {
    const { toggle, slide, worker, resize, finish } = await scoreViewport()
    vi.useFakeTimers()
    toggle(true)
    await finish()
    worker.mockClear()
    resize(0, 0)
    slide(60, 0)
    expect(worker).toHaveBeenCalledTimes(1)
    expect(worker.mock.calls[0][1]).toMatchObject({ hostW: 1200, hostH: 540 })
    resize(540, 1200)
    act(() => vi.advanceTimersByTime(180))
    expect(worker).toHaveBeenCalledTimes(1)
    await finish()
  }, 15000)

  it('preserves the directed stage through a zero-width collapse and same-size restore', async () => {
    const { stage, toggle, finish, resize, worker } = await scoreViewport()
    toggle(true)
    await finish()
    expect(stage.style.height).toBe('560px')
    resize(500, 0)
    expect(stage.style.height).toBe('560px')
    resize(560, 1200)
    expect(stage.style.height).toBe('560px')
    expect(worker).toHaveBeenCalledTimes(2)
  }, 15000)

  it.each(['resolve', 'reject', 'still pending'])('restores Directed after collapse and retries only failed plans (Worker %s)', async outcome => {
    const { resize, render, worker, finish, width, height } = await scoreViewport({ deferInitialPlan: true })
    resize(500, 0)
    act(() => render(false, bundle, { scrollFraming: 'overview' }))
    if (outcome !== 'still pending') await finish(outcome === 'reject' ? new Error('discarded plan') : undefined)

    width.mockReturnValue(1200)
    height.mockReturnValue(600)
    act(() => render(false, bundle, { scrollFraming: 'directed' }))
    const expectedRequests = outcome === 'reject' ? 2 : 1
    expect(worker).toHaveBeenCalledTimes(expectedRequests)
    if (outcome !== 'resolve') {
      expect(window.__fermataScoreReady).toBe(false)
      act(() => render(false, bundle, { overviewStaffPx: 24 }))
      expect(worker).toHaveBeenCalledTimes(expectedRequests)
      await finish()
    }
    expect(window.__fermataScoreReady).toBe(true)
  }, 15000)

  it.each([[500, 0], [1, 1200]])('applies an Overview zoom change after restoring from %ipx high by %ipx wide', async (h, w) => {
    const { geometry, resize, render } = await scoreViewport({ scrollFraming: 'overview', overviewStaffPx: 24 })
    const before = geometry()
    resize(h, w)
    act(() => render(false, bundle, { overviewStaffPx: 32 }))
    expect(geometry()).toEqual(before)
    resize(600, 1200)
    expect(geometry().scale).toBeCloseTo(before.scale * 32 / 24, 5)
  }, 15000)

  it('repairs a stale stage height even when the directed projection height is unchanged', async () => {
    const { stage, toggle, finish } = await scoreViewport()
    toggle(true)
    await finish()
    stage.style.height = '500px'
    act(() => controller.seekTime(1))
    expect(stage.style.height).toBe('560px')
  }, 15000)

  it('keeps a newer slider preview on release after a cached drag commit', async () => {
    const { stage, worker, finish, toggle, slide, pointer } = await scoreViewport()
    toggle(true)
    await finish()
    vi.useFakeTimers()
    pointer('pointerdown', 800)
    pointer('pointermove', 720)
    toggle(false)
    toggle(true)
    slide(80, 240)
    pointer('pointerup', 720)
    expect(stage.style.width).toBe('960px')
    expect(stage.style.height).toBe('520px')
    act(() => vi.advanceTimersByTime(179))
    expect(worker).toHaveBeenCalledTimes(2)
    act(() => vi.advanceTimersByTime(1))
    expect(worker).toHaveBeenCalledTimes(3)
    await finish()
    expect(stage.style.height).toBe('520px')
  }, 15000)

  it.each([true, false])('refits an open sidebar immediately when commentaryAutoHide becomes %s', async commentaryAutoHide => {
    const movement = { ...bundle, enabledPlugins: ['score-verovio', 'multi-level-commentary'] }
    const { stage, worker, render, width } = await scoreViewport({ movement })
    const sidebar = { sidebarOpen: true, sidebarWidth: 240 }
    act(() => render(false, movement, { ...sidebar, commentaryAutoHide: !commentaryAutoHide }))

    // The overlay frees the sidebar column. No ResizeObserver delivery or debounce should be needed.
    const hostW = 1200 + (commentaryAutoHide ? sidebar.sidebarWidth : -sidebar.sidebarWidth)
    width.mockReturnValue(hostW)
    act(() => render(false, movement, { ...sidebar, commentaryAutoHide }))
    expect(stage.style.width).toBe(`${hostW}px`)
    expect(worker.mock.calls.map(([, params]) => params.hostW)).toEqual([1200, hostW])
  }, 15000)

  it('refits immediately when enabling the commentary plugin adds a sidebar column', async () => {
    const movement = { ...bundle, enabledPlugins: ['score-verovio'] }
    const { stage, worker, render, width } = await scoreViewport({ movement })
    const sidebar = { sidebarOpen: true, sidebarWidth: 240, commentaryAutoHide: false }
    act(() => render(false, movement, sidebar))
    width.mockReturnValue(960)
    act(() => render(false, { ...movement, enabledPlugins: ['score-verovio', 'multi-level-commentary'] }, sidebar))
    expect(stage.style.width).toBe('960px')
    expect(worker.mock.calls.map(([, params]) => params.hostW)).toEqual([1200, 960])
  }, 15000)

  it('previews both sliders synchronously and debounces only the Worker dispatch', async () => {
    const { stage, worker, finish, toggle, slide, resize } = await scoreViewport()
    vi.useFakeTimers()
    toggle(true)
    expect(worker).toHaveBeenCalledTimes(2)
    await finish()
    slide(60, 0)
    expect(window.__fermataScoreReady).toBe(false)
    expect(stage.style.height).toBe('540px')
    expect(worker).toHaveBeenCalledTimes(2)
    act(() => vi.advanceTimersByTime(100))
    slide(60, 240)
    expect(stage.style.width).toBe('960px')
    resize(540, 960)
    act(() => vi.advanceTimersByTime(179))
    expect(worker).toHaveBeenCalledTimes(2)
    act(() => vi.advanceTimersByTime(1))
    expect(worker).toHaveBeenCalledTimes(3)
    expect(worker.mock.calls[2][1]).toMatchObject({ hostW: 960, hostH: 540 })
    await finish()
    expect(window.__fermataScoreReady).toBe(true)
  }, 15000)

  it('resizes the preview before the first director reply and ignores superseded plans', async () => {
    const { stage, worker, finish, toggle, resize, geometry } = await scoreViewport({ deferInitialPlan: true })
    expect(geometry().height).toBe('600px')
    expect(toggle(true).height).toBe('560px')
    vi.useFakeTimers()
    resize(560, 500)
    expect(stage.style.width).toBe('500px')
    expect(worker).toHaveBeenCalledTimes(2)
    const preview = geometry()
    await finish()
    await finish()
    expect(geometry()).toEqual(preview)
    expect(stage.style.width).toBe('500px')
    act(() => vi.advanceTimersByTime(180))
    expect(worker.mock.calls[2][1]).toMatchObject({ hostW: 500, hostH: 560, gutterWidth: 84 })
    await finish()
    expect(geometry().height).toBe('560px')
  }, 15000)

  it('keeps interactive __renderAt on the resized viewport until the director replies', async () => {
    const { stage, finish, toggle, geometry, pulseBridge, resize } = await scoreViewport()
    expect(window.__fermataScoreReady).toBe(true)
    const preview = toggle(true)
    act(() => { window.__renderAt!(1) })
    expect(stage.style.height).toBe('560px')
    expect(geometry().offsetY).toBeCloseTo(preview.offsetY, 2)
    expect(window.__fermataScoreReady).toBe(false)
    await finish()
    expect(window.__fermataScoreReady).toBe(true)
    expect(pulseBridge().getFrame()!.timeSec).toBe(1)
    // The controller remains deterministic across subsequent resizes.
    vi.useFakeTimers()
    resize(520, 516)
    act(() => { window.__renderAt!(2) })
    expect(stage.style.height).toBe('520px')
    expect(pulseBridge().getFrame()).toMatchObject({ hostW: 516, gutterWidth: 84, timeSec: 2 })
    expect(window.__fermataScoreReady).toBe(false)
    act(() => vi.advanceTimersByTime(180))
    await finish()
    expect(window.__fermataScoreReady).toBe(true)
  }, 15000)

  it('publishes one frame when opening BeatMap resizes the score and the first subscriber joins', async () => {
    const { toggle, pulseBridge, getLayoutFrame, width, finish } = await scoreViewport()
    const bridge = pulseBridge()
    expect(bridge.getFrame()).toBeNull()
    width.mockReturnValue(920)
    toggle(true)
    const opening = getLayoutFrame()
    expect(opening).toMatchObject({ revision: 1, hostW: 920 })
    const unsubscribe = bridge.subscribe(vi.fn())
    expect(bridge.getFrame()).toBe(opening)
    unsubscribe()
    expect(bridge.getFrame()).toBe(opening)
    await finish()
    expect(bridge.getFrame()!.revision).toBe(2)
  }, 15000)

  function useWideOpeningHeader() {
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(500)
    // Make the opening header determine the directed anchor instead of the 30% default.
    vi.spyOn(scrollCamera, 'buildCameraKnots').mockImplementation(([first]) => [
      { tick: 0, x: first.left + 5348.3, mNum: 1 }, { tick: 3840, x: first.left + 10000, mNum: 2 },
    ])
  }

  it.each([
    { pending: 'first plan', hostW: 1200 },
    { pending: 'width change', hostW: 900 }, // The narrower viewport caps the old plan's anchor.
  ])('matches the settled playheadX on the toggle frame during a pending $pending', async ({ pending, hostW }) => {
    useWideOpeningHeader()
    const { worker, resize, height, render, getLayoutFrame, pulseBridge, finish } = await scoreViewport({
      movement: tallScore, deferInitialPlan: pending === 'first plan',
    })
    if (pending === 'width change') {
      vi.useFakeTimers()
      resize(500, hostW)
      act(() => vi.advanceTimersByTime(180))
    }
    expect(worker.mock.lastCall![1]).toMatchObject({ hostW, hostH: 500 })
    height.mockReturnValue(460)
    act(() => render(true, tallScore))
    const opening = getLayoutFrame()!
    expect(opening.hostW).toBe(hostW)
    expect(worker.mock.lastCall![1]).toMatchObject({ hostW, hostH: 460, gutterWidth: opening.gutterWidth })

    await finish() // Superseded request for the closed BeatMap.
    expect(window.__fermataScoreReady).toBe(false)
    await finish()
    expect(window.__fermataScoreReady).toBe(true)
    const committed = pulseBridge().getFrame()!
    expect(committed.revision).toBeGreaterThan(opening.revision)
    expect(committed.playheadX).toBe(opening.playheadX)
  }, 15000)

  it('matches the settled playhead after a gutter-only change in live and deterministic frames', async () => {
    const createGutter = vi.spyOn(staffGutter, 'createStaffGutterController')
    const { worker, render, getLayoutFrame, pulseBridge, finish } = await scoreViewport()
    const { hostW, hostH, gutterWidth } = worker.mock.calls[0][1]
    const gutter = createGutter.mock.results.at(-1)!.value
    vi.spyOn(gutter, 'computePreferredWidth').mockReturnValue(gutterWidth - 12)
    // A zoom preference change remeasures the directed viewport at the same host size.
    act(() => render(true, bundle, { overviewStaffPx: 24 }))
    expect(worker.mock.lastCall![1]).toMatchObject({ hostW, hostH, gutterWidth: gutterWidth - 12 })
    const opening = getLayoutFrame()!
    act(() => { window.__renderAt!(2) })
    const deterministic = pulseBridge().getFrame()!
    await finish()
    const settled = pulseBridge().getFrame()!
    expect(opening.playheadX).toBe(settled.playheadX)
    expect(deterministic.playheadX).toBe(settled.playheadX)
    expect(deterministic.tx).toBeCloseTo(settled.tx, 6)
  }, 15000)

  it('keeps playheadX fixed when a height-only BeatMap toggle shrinks the pending shot', async () => {
    useWideOpeningHeader()
    const samples = vi.spyOn(trajectory, 'samplePresentationPlan')
    const { stage, height, render, getLayoutFrame, pulseBridge, finish } = await scoreViewport({ movement: tallScore })
    const line = stage.querySelector<HTMLElement>('.fm-playhead-line')!
    const before = line.style.transform
    const { scale, playheadX } = samples.mock.results.at(-1)!.value

    height.mockReturnValue(460)
    act(() => render(true, tallScore))
    const opening = getLayoutFrame()!
    expect(opening.scale).toBeLessThan(scale)
    expect(opening.playheadX).toBe(playheadX)
    expect(line.style.transform).toBe(before)

    await finish()
    const committed = pulseBridge().getFrame()!
    expect(committed.revision).toBeGreaterThan(opening.revision)
    expect(committed.playheadX).toBe(opening.playheadX)
    expect(line.style.transform).toBe(before)
  }, 15000)

  it('recenters on the toggle commit before the worker replies and reuses both directed plans', async () => {
    const { worker, finish, toggle, geometry, resize } = await scoreViewport()
    const closed = geometry()
    expect(closed.height).toBe('600px')
    vi.useFakeTimers()
    const opening = toggle(true)
    expect(opening.height).toBe('560px')
    expect(opening.y).toBeGreaterThan(closed.y)
    expect(opening.scale).toBeCloseTo(closed.scale, 6)
    expect(opening.offsetY).toBeCloseTo(closed.offsetY - 20, 2)
    expect(worker.mock.calls.map(([, params]) => params.hostH)).toEqual([600, 560])
    resize(560)
    act(() => vi.advanceTimersByTime(200))
    expect(worker).toHaveBeenCalledTimes(2)
    await finish()
    const opened = geometry()
    const rebuild = vi.spyOn(scrollCamera, 'createTimeScrollCamera')
    for (let i = 0; i < 6; i++) {
      expect(toggle(false)).toEqual(closed)
      expect(toggle(true)).toEqual(opened)
    }
    expect(rebuild).not.toHaveBeenCalled()
    expect(worker).toHaveBeenCalledTimes(2)
  }, 15000)

  it.each(['before', 'after'])('reuses the open plan when BeatMap reopens %s Worker settlement', async when => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(522)
    const { worker, finish, toggle, geometry } = await scoreViewport()
    const closed = geometry()
    toggle(true)
    expect(worker.mock.calls[1][1]).toMatchObject({ hostW: 522, hostH: 560 })
    expect(toggle(false)).toEqual(closed)
    if (when === 'after') {
      await finish()
      expect(geometry()).toEqual(closed)
      expect(window.__fermataScoreReady).toBe(true)
    }
    expect(toggle(true).height).toBe('560px')
    expect(worker).toHaveBeenCalledTimes(2)
    if (when === 'before') {
      expect(window.__fermataScoreReady).toBe(false)
      await finish()
    }
    expect(window.__fermataScoreReady).toBe(true)
    expect(geometry().height).toBe('560px')
  }, 15000)

  it('fits during a live resize and ignores stale worker results after a cached toggle', async () => {
    const { worker, finish, toggle, geometry, resize } = await scoreViewport()
    const closed = geometry()
    toggle(true)
    await finish()
    vi.useFakeTimers()
    resize(40)
    expect(geometry().height).toBe('40px')
    expect(geometry().scale).toBeLessThan(closed.scale)
    expect(worker).toHaveBeenCalledTimes(2)
    act(() => vi.advanceTimersByTime(180))
    expect(worker).toHaveBeenCalledTimes(3)
    expect(toggle(false)).toEqual(closed)
    await finish()
    expect(geometry()).toEqual(closed)
    expect(worker).toHaveBeenCalledTimes(3)
  }, 15000)

  it('reuses a worker plan that settles during the resize debounce for the same height', async () => {
    const { worker, finish, toggle, resize, geometry } = await scoreViewport()
    vi.useFakeTimers()
    toggle(true)
    resize(540)
    resize(560)
    await finish()
    act(() => vi.advanceTimersByTime(179))
    expect(window.__fermataScoreReady).toBe(false)
    act(() => vi.advanceTimersByTime(1))
    expect(worker.mock.calls.map(([, params]) => params.hostH)).toEqual([600, 560])
    expect(window.__fermataScoreReady).toBe(true)
    expect(geometry().height).toBe('560px')
  }, 15000)

  it('keeps the last six viewport plans in order of use and cancels superseded resizes', async () => {
    const { worker, finish, resize } = await scoreViewport()
    vi.useFakeTimers()
    const settleResize = async (h: number) => {
      resize(h)
      act(() => vi.advanceTimersByTime(180))
      await finish()
    }
    for (const h of [590, 580, 570, 560, 550]) await settleResize(h)
    resize(600) // Refresh the oldest plan so that 590 is evicted next.
    await settleResize(540)
    resize(530)
    resize(600)
    act(() => vi.advanceTimersByTime(180))
    expect(worker).toHaveBeenCalledTimes(7)
    await settleResize(590)
    expect(worker.mock.calls.map(([, params]) => params.hostH)).toEqual([600, 590, 580, 570, 560, 550, 540, 590])
  }, 15000)

  it.each(['directed', 'overview'] as const)('keeps the directed playhead fixed after a 490px to 270px drag from %s', async scrollFraming => {
    // At 270px the header sets the directed anchor while the frozen shot still fits at 30%.
    vi.spyOn(scrollCamera, 'buildCameraKnots').mockImplementation(([first]) => [
      { tick: 0, x: first.left + 810.8, mNum: 1 }, { tick: 3840, x: first.left + 10000, mNum: 2 },
    ])
    const { width, toggle, finish, resize, pointer, pulseBridge, render } = await scoreViewport({
      movement: tallScore, scrollFraming,
    })
    width.mockReturnValue(490)
    toggle(true)
    if (scrollFraming === 'directed') await finish()
    vi.useFakeTimers()
    pointer('pointerdown', 240)
    pointer('pointermove', 220)
    expect(pulseBridge().getFrame()!.hostW).toBe(490)
    if (scrollFraming === 'overview') {
      act(() => render(true, tallScore, { scrollFraming: 'directed' }))
      await finish()
    }
    resize(560, 270)
    const preview = pulseBridge().getFrame()!
    expect(preview.hostW).toBe(270)
    act(() => vi.advanceTimersByTime(180))
    await finish()
    expect(pulseBridge().getFrame()!.playheadX).toBe(preview.playheadX)
    pointer('pointerup', 220)
    const released = pulseBridge().getFrame()!
    expect(released.playheadX).toBeCloseTo(147.55, 2)
    expect(preview.playheadX).toBe(released.playheadX)
  }, 15000)

  it('refits the directed playhead on a gutter-only drag resize', async () => {
    const createGutter = vi.spyOn(staffGutter, 'createStaffGutterController')
    const { pointer, render, finish, pulseBridge } = await scoreViewport()
    act(() => render(true))
    pointer('pointerdown', 400)
    pointer('pointermove', 380)
    const before = pulseBridge().getFrame()!
    const gutter = createGutter.mock.results.at(-1)!.value
    vi.spyOn(gutter, 'computePreferredWidth').mockReturnValue(before.gutterWidth - 12)
    act(() => render(true, bundle, { overviewStaffPx: 24 }))
    const preview = pulseBridge().getFrame()!
    expect(preview.hostW).toBe(before.hostW)
    expect(preview.gutterWidth).toBe(before.gutterWidth - 12)
    expect(preview.playheadX).not.toBe(before.playheadX)
    await finish()
    pointer('pointerup', 380)
    expect(pulseBridge().getFrame()!.playheadX).toBe(preview.playheadX)
  }, 15000)

  it('uses the same drag playhead for pending and cached widths and restores the original shot', async () => {
    const sample = trajectory.samplePresentationPlan
    vi.spyOn(trajectory, 'samplePresentationPlan').mockImplementation((plan, time) => {
      const frame = sample(plan, time)
      return { ...frame, playheadX: frame.playheadX + 37 }
    })
    const { stage, worker, finish, resize, pointer, pulseBridge, toggle, geometry } = await scoreViewport()
    toggle(true)
    await finish()
    vi.useFakeTimers()
    pointer('pointerdown', 800)
    pointer('pointermove', 720)
    const line = stage.querySelector<HTMLElement>('.fm-playhead-line')!
    const frame = () => {
      const { playheadX, tx, perfTick, scale } = pulseBridge().getFrame()!
      const lineX = parseFloat(line.style.transform.slice('translate3d('.length))
      return { ...geometry(), pulseScale: scale, playheadX, tx, perfTick, lineX }
    }
    const wide = frame()
    resize(560, 400)
    const narrow = frame()
    const { openingHeaderUnits } = worker.mock.calls[0][0]
    const expectedX = computePlayheadXForScale(84, 400 - 84, openingHeaderUnits, wide.pulseScale)
    expect(narrow.playheadX).toBe(expectedX)
    expect(narrow.lineX).toBeCloseTo(expectedX - 1, 2)
    act(() => vi.advanceTimersByTime(180))
    await finish()
    expect(frame()).toEqual(narrow)
    resize(560, 1200)
    expect(frame()).toEqual(wide)
    resize(560, 400)
    expect(frame()).toEqual(narrow)
    pointer('pointerup', 720)
    expect(worker).toHaveBeenCalledTimes(3)
  }, 15000)

  it.each([
    [522, false], [490, false], [522, true], [490, true],
  ] as const)('publishes one %ipx release before the BeatMap Worker replies (coast = %s)', async (releaseW, coast) => {
    const { stage, toggle, finish, resize, pointer, width, worker, pulseBridge } = await scoreViewport()
    vi.useFakeTimers()
    pointer('pointerdown', 400)
    pointer('pointermove', 385)
    width.mockReturnValue(522)
    toggle(true)
    if (coast) vi.advanceTimersByTime(16)
    pointer('pointermove', 375)
    const before = pulseBridge().getFrame()!
    expect(before.hostW).toBe(522)
    expect(worker).toHaveBeenCalledTimes(2)
    // The new width is visible to layout before ResizeObserver delivers it.
    width.mockReturnValue(releaseW)
    pointer('pointerup', 360)
    const released = pulseBridge().getFrame()!
    expect(released).toMatchObject({ hostW: releaseW, revision: before.revision + 1 })
    expect(released.perfTick).toBeGreaterThan(before.perfTick)
    if (coast) expect(controller.getFrame().perfTick).toBe(0)
    else expect(released.perfTick).toBe(controller.getFrame().perfTick)
    expect(stage.style.width).toBe(`${releaseW}px`)
    if (releaseW === 490) expect(released.gutterWidth).toBe(84)
    resize(560, releaseW)
    expect(pulseBridge().getFrame()!.revision).toBe(released.revision)
    expect(worker.mock.calls.map(([, params]) => params.hostW)).toEqual(
      releaseW === 522 ? [1200, 522] : [1200, 522, 490]
    )
    await finish()
    if (releaseW === 490) {
      expect(window.__fermataScoreReady).toBe(false)
      expect(pulseBridge().getFrame()!.revision).toBe(released.revision)
      await finish()
    }
    expect(window.__fermataScoreReady).toBe(true)
    expect(pulseBridge().getFrame()!.hostW).toBe(releaseW)
  }, 15000)

  it('publishes one drag release with a cached resize when demo playback resumes', async () => {
    const { pointer, toggle, finish, pulseBridge, resize, stage } = await scoreViewport()
    toggle(true)
    await finish()
    vi.useFakeTimers()
    await act(async () => { await controller.play() })
    pointer('pointerdown', 400)
    pointer('pointermove', 385)
    expect(controller.getFrame().isPlaying).toBe(false)
    resize(600)
    const before = pulseBridge().getFrame()!
    pointer('pointerup', 365)
    const released = pulseBridge().getFrame()!
    expect(controller.getFrame().isPlaying).toBe(true)
    expect(stage.style.height).toBe('600px')
    expect(released.revision).toBe(before.revision + 1)
    expect(released.perfTick).toBe(controller.getFrame().perfTick)
    act(() => vi.advanceTimersByTime(32))
    expect(pulseBridge().getFrame()!.timeSec).toBeGreaterThan(released.timeSec)
  }, 15000)

  async function playingMediaViewport() {
    const slot = { ...recording, isDemoClock: false, objectUrl: 'blob:test' }
    controller.setRecording(slot, false)
    vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4)
    let audio!: HTMLMediaElement
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function(this: HTMLMediaElement) {
      audio = this
    })
    const view = await scoreViewport({ slot })
    view.toggle(true)
    await view.finish()
    vi.useFakeTimers()
    await act(async () => { await controller.play() })
    return { ...view, audio, play }
  }

  it.each([0, 0.025])('publishes the drag release and the later media frame (advance = %ss)', async (advance) => {
    const { pointer, pulseBridge, audio, width, finish } = await playingMediaViewport()
    pointer('pointerdown', 400)
    pointer('pointermove', 385)
    expect(controller.getFrame().isPlaying).toBe(false)
    const before = pulseBridge().getFrame()!
    // Release sees the narrower host before ResizeObserver or the new plan arrives.
    width.mockReturnValue(490)
    pointer('pointerup', 365)
    const released = pulseBridge().getFrame()!
    expect(released).toMatchObject({ revision: before.revision + 1, hostW: 490, gutterWidth: 84 })
    expect(released.perfTick).toBe(controller.getFrame().perfTick)
    // The media clock can advance before the awaited play() resolves.
    audio.currentTime += advance
    await act(async () => {})
    expect(controller.getFrame().isPlaying).toBe(true)
    expect(pulseBridge().getFrame()!.revision).toBe(released.revision + 1)
    expect(pulseBridge().getFrame()!.timeSec).toBeCloseTo(released.timeSec + advance, 6)
    await finish()
    expect(pulseBridge().getFrame()!.revision).toBe(released.revision + 2)
    audio.currentTime += 0.05
    act(() => vi.advanceTimersToNextFrame())
    expect(pulseBridge().getFrame()!.timeSec).toBeCloseTo(audio.currentTime, 6)
  }, 15000)

  it('publishes the drag release immediately and the paused frame when media rejects play', async () => {
    const { pointer, pulseBridge, play } = await playingMediaViewport()
    play.mockRejectedValueOnce(new Error('play blocked'))
    pointer('pointerdown', 400)
    pointer('pointermove', 385)
    const before = pulseBridge().getFrame()!
    pointer('pointerup', 365)
    expect(pulseBridge().getFrame()!.revision).toBe(before.revision + 1)
    await act(async () => {})
    expect(play).toHaveBeenCalledTimes(2)
    expect(controller.getFrame().isPlaying).toBe(false)
    expect(pulseBridge().getFrame()).toMatchObject({
      revision: before.revision + 2, perfTick: controller.getFrame().perfTick,
    })
  }, 15000)

  it.each([0.125, 60])('ignores a %spx wheel delta during a drag with deferred zoom', async deltaX => {
    const { stage, pointer, render, pulseBridge } = await scoreViewport({
      scrollFraming: 'overview', overviewStaffPx: 24,
    })
    vi.useFakeTimers()
    act(() => render(true, bundle, { overviewStaffPx: 24 }))
    pointer('pointerdown', 800)
    pointer('pointermove', 780)
    act(() => render(true, bundle, { overviewStaffPx: 32 }))
    const before = pulseBridge().getFrame()!
    const playback = controller.getFrame()
    stage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX }))
    act(() => vi.advanceTimersByTime(200))
    expect(controller.getFrame()).toBe(playback)
    expect(pulseBridge().getFrame()).toBe(before)
    pointer('pointermove', 760)
    expect(pulseBridge().getFrame()!.perfTick).toBeGreaterThan(before.perfTick)
    expect(pulseBridge().getFrame()!.scale).toBe(before.scale)
    pointer('pointerup', 760)
    expect(pulseBridge().getFrame()!.scale).toBeCloseTo(before.scale * 32 / 24, 5)
  }, 15000)

  it('restores zero on pointercancel during a wheel scrub and applies the rejected play frame', async () => {
    const { stage, pointer, pulseBridge, play } = await playingMediaViewport()
    play.mockRejectedValueOnce(new Error('play blocked'))
    stage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX: 60 }))
    act(() => vi.advanceTimersToNextFrame())
    const scrub = pulseBridge().getFrame()!
    expect(scrub.timeSec).toBeGreaterThan(0)
    expect(controller.getFrame()).toMatchObject({ timeSec: 0, isPlaying: false })
    pointer('pointerdown', 400)
    pointer('pointercancel', 400)
    expect(play).toHaveBeenCalledTimes(2)
    expect(pulseBridge().getFrame()).toMatchObject({ revision: scrub.revision + 1, timeSec: 0, perfTick: 0 })
    await act(async () => {})
    expect(controller.getFrame()).toMatchObject({ timeSec: 0, isPlaying: false })
    expect(pulseBridge().getFrame()).toMatchObject({ revision: scrub.revision + 2, timeSec: 0, perfTick: 0 })
  }, 15000)

  async function pendingMediaResume() {
    const view = await playingMediaViewport()
    const { pointer, play } = view
    let resolvePlay!: () => void
    let rejectPlay!: (error: Error) => void
    play.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      resolvePlay = resolve
      rejectPlay = reject
    }))
    pointer('pointerdown', 400)
    pointer('pointermove', 385)
    pointer('pointerup', 365)
    expect(play).toHaveBeenCalledTimes(2)
    return { ...view, resolvePlay, rejectPlay }
  }

  it.each(['Spacebar', 'seek', '__renderAt'])('cancels a held pointer on %s at the pending media release time', async event => {
    const { pointer, stage, pulseBridge, resolvePlay } = await pendingMediaResume()
    const released = pulseBridge().getFrame()!
    pointer('pointerdown', 400)
    if (event === 'Spacebar') controller.togglePlay()
    else if (event === 'seek') controller.seekTime(released.timeSec)
    else window.__renderAt!(released.timeSec)
    pointer('pointermove', 380)
    expect(stage.classList.contains('fm-score-stage--dragging')).toBe(false)
    pointer('pointerup', 380)
    expect(pulseBridge().getFrame()).toMatchObject({
      revision: released.revision + 1, perfTick: released.perfTick, timeSec: released.timeSec,
    })
    await act(async () => { resolvePlay() })
    expect(controller.isDeterministic()).toBe(event === '__renderAt')
    expect(controller.getFrame().isPlaying).toBe(event === 'seek')
  }, 15000)

  it.each(['seek', 'Spacebar', '__renderAt'])('publishes once when %s interrupts a resized drag', async event => {
    const { toggle, resize, pointer, pulseBridge, stage, geometry } = await scoreViewport({
      scrollFraming: 'overview', movement: tallScore,
    })
    vi.useFakeTimers()
    const initial = toggle(true)
    pointer('pointerdown', 400)
    pointer('pointermove', 380)
    resize(480, 490)
    expect(geometry().scale).toBeCloseTo(initial.scale, 5)
    expect(pulseBridge().getFrame()!.revision).toBe(3)
    if (event === 'seek') controller.seekTime(4)
    else if (event === 'Spacebar') controller.togglePlay()
    else window.__renderAt!(4)
    expect(stage.classList.contains('fm-score-stage--dragging')).toBe(false)
    const { timeSec, perfTick } = controller.getFrame()
    expect(pulseBridge().getFrame()).toMatchObject({ revision: 4, timeSec, perfTick, hostW: 490, gutterWidth: 84 })
    expect(geometry().scale).toBeCloseTo(initial.scale * 460 / 540, 5)
    pointer('pointerup', 360)
    expect(pulseBridge().getFrame()!.revision).toBe(4)
  }, 15000)

  it.each(['deterministic jump', 'pause', 'paused seek'])('drops pending resume ownership on external %s before the next drag', async event => {
    const { pointer, play, resolvePlay } = await pendingMediaResume()
    if (event === 'deterministic jump') window.__renderAt!(4)
    else {
      controller.pause()
      if (event === 'paused seek') controller.seekTime(4)
    }
    expect(controller.getFrame().isPlaying).toBe(false)
    pointer('pointerdown', 400)
    pointer('pointermove', 385)
    pointer('pointerup', 365)
    await act(async () => { resolvePlay() })
    expect(play).toHaveBeenCalledTimes(2)
    expect(controller.getFrame().isPlaying).toBe(false)
  }, 15000)

  it('cancels a held pointer as soon as media playback resumes at the same time', async () => {
    const { pointer, stage, pulseBridge, audio, resolvePlay } = await pendingMediaResume()
    const released = pulseBridge().getFrame()!
    pointer('pointerdown', 400)
    await act(async () => { resolvePlay() })
    expect(controller.getFrame().isPlaying).toBe(true)
    expect(pulseBridge().getFrame()!.revision).toBe(released.revision + 1)
    pointer('pointermove', 385)
    expect(stage.classList.contains('fm-score-stage--dragging')).toBe(false)
    audio.currentTime += 1
    act(() => vi.advanceTimersToNextFrame())
    const playing = pulseBridge().getFrame()!
    expect(playing.timeSec).toBeGreaterThan(released.timeSec)
    expect(playing.tx).not.toBeCloseTo(released.tx)
    pointer('pointermove', 385)
    expect(stage.classList.contains('fm-score-stage--dragging')).toBe(false)
    pointer('pointerup', 365)
    expect(pulseBridge().getFrame()).toBe(playing)
    expect(controller.getFrame().isPlaying).toBe(true)
  }, 15000)

  it('cancels a held click on an external seek during playback', async () => {
    const { pointer, pulseBridge } = await playingMediaViewport()
    controller.seekTime(1)
    const x = pulseBridge().getFrame()!.playheadX
    pointer('pointerdown', x)
    controller.seekTime(4)
    expect(pulseBridge().getFrame()).toMatchObject({ timeSec: 4, perfTick: 960 })
    pointer('pointerup', x)
    expect(controller.getFrame()).toMatchObject({ timeSec: 4, isPlaying: true })
  }, 15000)

  it('lets external play cancel a drag that paused playback and applies the playing frame', async () => {
    const { pointer, stage, pulseBridge } = await playingMediaViewport()
    pointer('pointerdown', 400)
    pointer('pointermove', 385)
    expect(controller.getFrame().isPlaying).toBe(false)
    expect(stage.classList.contains('fm-score-stage--dragging')).toBe(true)
    const before = pulseBridge().getFrame()!
    await act(async () => { await controller.play() })
    expect(stage.classList.contains('fm-score-stage--dragging')).toBe(false)
    const { timeSec, perfTick, isPlaying } = controller.getFrame()
    expect(isPlaying).toBe(true)
    expect(pulseBridge().getFrame()).toMatchObject({ revision: before.revision + 1, timeSec, perfTick })
    pointer('pointerup', 365)
    expect(controller.getFrame()).toMatchObject({ timeSec, perfTick, isPlaying: true })
  }, 15000)

  it.each(['paused seek', 'deterministic jump'])('cancels a held pointer on a %s', async event => {
    const { pointer, stage, pulseBridge, toggle } = await scoreViewport({ scrollFraming: 'overview' })
    toggle(true)
    pointer('pointerdown', 400)
    if (event === 'paused seek') controller.seekTime(4)
    else window.__renderAt!(4)
    pointer('pointermove', 380)
    expect(stage.classList.contains('fm-score-stage--dragging')).toBe(false)
    expect(pulseBridge().getFrame()!.timeSec).toBe(4)
  }, 15000)

  it.each([
    ['drag', 'resolves'], ['drag', 'rejects'], ['wheel', 'resolves'], ['wheel', 'rejects'],
  ])('keeps a new %s in control when an earlier play %s', async (gesture, outcome) => {
    const { stage, pointer, pulseBridge, play, audio, resolvePlay, rejectPlay } = await pendingMediaResume()
    const released = pulseBridge().getFrame()!
    vi.mocked(audio.pause).mockClear()
    if (gesture === 'wheel') {
      stage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX: 30 }))
    } else {
      pointer('pointerdown', 400)
      expect(audio.pause).not.toHaveBeenCalled()
      pointer('pointermove', 385)
    }
    expect(audio.pause).toHaveBeenCalledTimes(1)
    const before = pulseBridge().getFrame()!
    const onFrame = vi.fn()
    const unsubscribe = controller.subscribe(onFrame)
    onFrame.mockClear()
    await act(async () => {
      if (outcome === 'rejects') rejectPlay(new Error('superseded'))
      else resolvePlay()
    })
    expect(onFrame).not.toHaveBeenCalled()
    unsubscribe()
    expect(controller.getFrame().isPlaying).toBe(false)
    expect(pulseBridge().getFrame()!.revision).toBe(before.revision)

    if (gesture === 'wheel') {
      await act(async () => { vi.advanceTimersByTime(700) })
    } else {
      pointer('pointermove', 370)
      expect(stage.classList.contains('fm-score-stage--dragging')).toBe(true)
      await act(async () => { pointer('pointerup', 350) })
    }
    expect(controller.getFrame().perfTick).toBeGreaterThan(released.perfTick)
    expect(controller.getFrame().isPlaying).toBe(true)
    expect(play).toHaveBeenCalledTimes(3)
  }, 15000)

  it('publishes only the newer playback frame when an older resume finishes first', async () => {
    const { pointer, pulseBridge, play, resolvePlay: finishOlder } = await pendingMediaResume()
    let finishNewer!: () => void
    play.mockImplementationOnce(() => new Promise<void>(resolve => { finishNewer = resolve }))
    pointer('pointerdown', 400)
    pointer('pointermove', 385)
    pointer('pointerup', 365)
    const released = pulseBridge().getFrame()!
    await act(async () => { finishOlder() })
    expect(pulseBridge().getFrame()).toBe(released)
    await act(async () => { finishNewer() })
    expect(controller.getFrame().isPlaying).toBe(true)
    expect(pulseBridge().getFrame()!.revision).toBe(released.revision + 1)
  }, 15000)

  it('keeps readiness pending when a same-size form change supersedes a deferred drag plan', async () => {
    const { pointer, toggle, finish, render, worker } = await scoreViewport()
    vi.useFakeTimers()
    pointer('pointerdown', 400)
    pointer('pointermove', 380)
    toggle(true)
    await finish()
    expect(window.__fermataScoreReady).toBe(true)
    const form = [...bundle.form]
    act(() => render(true, { ...bundle, form }))
    expect(worker).toHaveBeenCalledTimes(3)
    expect(worker.mock.calls[2][1].form).toBe(form)
    expect(window.__fermataScoreReady).toBe(false)
    pointer('pointerup', 365)
    expect(window.__fermataScoreReady).toBe(false)
    await finish()
    expect(window.__fermataScoreReady).toBe(true)
  }, 15000)

  it('reuses an in-flight directed plan when the viewport effect reruns during a drag', async () => {
    const { toggle, render, finish, pointer, worker, pulseBridge } = await scoreViewport()
    vi.useFakeTimers()
    pointer('pointerdown', 400)
    pointer('pointermove', 380)
    toggle(true)
    // Persisting Overview zoom reruns viewport setup without changing the directed plan key.
    act(() => render(true, bundle, { overviewStaffPx: 24 }))
    const before = pulseBridge().getFrame()!
    pointer('pointerup', 365)
    expect(pulseBridge().getFrame()!.revision).toBe(before.revision + 1)
    expect(worker).toHaveBeenCalledTimes(2)
    await finish()
    expect(window.__fermataScoreReady).toBe(true)
  }, 15000)

  it('publishes only the matching cached plan when the host changes before the release observer fires', async () => {
    const { toggle, finish, resize, pointer, width, worker, pulseBridge } = await scoreViewport()
    toggle(true)
    await finish()
    vi.useFakeTimers()
    pointer('pointerdown', 800)
    pointer('pointermove', 720)
    resize(560, 400)
    act(() => vi.advanceTimersByTime(180))
    await finish()
    const narrow = pulseBridge().getFrame()!
    expect(narrow.hostW).toBe(400)
    // The DOM has returned to a cached width, but the deferred plan still targets 400px.
    width.mockReturnValue(1200)
    pointer('pointerup', 710)
    expect(pulseBridge().getFrame()).toMatchObject({ hostW: 1200, revision: narrow.revision + 1 })
    resize(560, 1200)
    act(() => vi.advanceTimersByTime(180))
    expect(pulseBridge().getFrame()!.revision).toBe(narrow.revision + 1)
    expect(worker).toHaveBeenCalledTimes(3)
  }, 15000)

  it('moves the strip and playhead together without changing drag scale on a toggle', async () => {
    const { stage, toggle, geometry, finish, pointer } = await scoreViewport()
    pointer('pointerdown', 800)
    pointer('pointermove', 720)
    expect(stage.classList.contains('fm-score-stage--dragging')).toBe(true)
    const dragging = geometry()
    const opening = toggle(true)
    expect(opening.height).toBe('560px')
    expect(opening.scale).toBeCloseTo(dragging.scale, 6)
    expect(opening.offsetY).toBeCloseTo(dragging.offsetY - 20, 2)
    expect(stage.querySelector<HTMLElement>('.fm-playhead-line')!.style.height).toBe('560px')
    pointer('pointercancel', 720)
    expect(toggle(false)).toEqual(dragging)
    await finish()
    expect(geometry()).toEqual(dragging)
  }, 15000)

  function belowStaffOmissions(...labels: string[]): trajectory.OmittedStaffGap[] {
    return [{
      position: 'below', prevVisibleStaffIdx: 0, nextVisibleStaffIdx: -1,
      hiddenStaffIndices: labels.map((_, i) => i + 1), soundingCount: labels.length, soundingLabels: labels, opacity: 1,
    }]
  }

  it('positions omissions in the narrower gutter before the resize worker replies', async () => {
    const sample = trajectory.samplePresentationPlan
    vi.spyOn(trajectory, 'samplePresentationPlan').mockImplementation((plan, time) => ({
      ...sample(plan, time), omissions: belowStaffOmissions('Horn'),
    }))
    const { resize, worker } = await scoreViewport()
    const tickEnd = () => host.querySelector('.fm-gutter-omissions line')!.getAttribute('x2')
    expect(Number(tickEnd())).toBeGreaterThan(84)
    resize(600, 500)
    expect(worker).toHaveBeenCalledTimes(1)
    expect(tickEnd()).toBe('82') // 84px gutter, 2px inset
    expect(host.querySelector('.fm-gutter-omissions text')!.getAttribute('x')).toBe('74')
  }, 15000)

  it('keeps the last displayed shot’s omissions when dragging across a cut and resizing', async () => {
    const sample = trajectory.samplePresentationPlan
    vi.spyOn(trajectory, 'samplePresentationPlan').mockImplementation((plan, time) => ({
      ...sample(plan, time), omissions: time < 2 ? [] : belowStaffOmissions('Horn'),
    }))
    const { pointer, toggle, pulseBridge } = await scoreViewport()
    const marker = () => host.querySelector('.fm-gutter-omissions text')?.textContent
    expect(marker()).toBeUndefined()
    act(() => controller.seekTime(4))
    expect(marker()).toBe('⋮ +1')
    pointer('pointerdown', 800)
    pointer('pointermove', 1200)
    toggle(true)
    expect(pulseBridge().getFrame()!.timeSec).toBeLessThan(2)
    expect(marker()).toBe('⋮ +1')
    pointer('pointercancel', 1200)
  }, 15000)

  it('freezes the pointer tick and shot across worker and cached commits until drag release', async () => {
    vi.spyOn(scrollCamera, 'buildCameraKnots').mockReturnValue([
      { tick: 0, x: 0, mNum: 1 }, { tick: 3840, x: 10000, mNum: 2 },
    ])
    const sample = trajectory.samplePresentationPlan
    vi.spyOn(trajectory, 'samplePresentationPlan').mockImplementation((plan, time) => {
      const frame = sample(plan, time)
      return plan.hostH === 560 ? {
        ...frame, scale: frame.scale / 2, playheadX: frame.playheadX + 30,
        layout: { ...frame.layout, opacity: Float32Array.of(0.5) },
        omissions: belowStaffOmissions('Horn', 'Flute'),
      } : { ...frame, omissions: belowStaffOmissions('Horn') }
    })
    const { pointer, toggle, finish, resize, pulseBridge, worker } = await scoreViewport()
    toggle(true)
    pointer('pointerdown', 800)
    pointer('pointermove', 720)
    const current = () => pulseBridge().getFrame()!
    const { perfTick, scale, playheadX, tx, staffOpacity } = current()
    expect(perfTick).toBeGreaterThan(0)
    expect(perfTick).toBeLessThan(3840)
    const expectFrozen = () => {
      expect(current()).toMatchObject({ perfTick, scale, playheadX, tx, staffOpacity })
      expect(host.querySelector('.fm-gutter-omissions text')?.textContent).toBe('⋮ +1')
      pointer('pointermove', 720)
      expect(current().perfTick).toBe(perfTick)
    }
    await finish()
    expectFrozen()
    resize(600)
    expectFrozen()
    resize(560)
    expectFrozen()
    expect(worker).toHaveBeenCalledTimes(2)
    const revision = current().revision
    pointer('pointercancel', 720)
    expect(current().revision).toBe(revision + 1)
    expect(worker).toHaveBeenCalledTimes(2)
    expect(current().scale).toBeLessThan(scale)
    expect(current().staffOpacity[0]).toBe(0.5)
    expect(host.querySelector('.fm-gutter-omissions text')?.textContent).toBe('⋮ +2')
  }, 15000)

  it('clamps drag framing to the ink and moves the gutter omission with the staff', async () => {
    const sample = trajectory.samplePresentationPlan
    vi.spyOn(trajectory, 'samplePresentationPlan').mockImplementation((plan, time) => {
      const frame = sample(plan, time)
      const { layout, scale } = frame
      // Top ink sits 10px above the staff bounds, with only 10px to spare above the ink.
      return {
        ...frame,
        layout: { ...layout, inkWorldTopY: layout.worldTopY - 10 / scale },
        offsetY: 28 - layout.worldTopY * scale,
        omissions: belowStaffOmissions('Horn'),
      }
    })
    const { pointer, geometry, resize, finish } = await scoreViewport()
    vi.useFakeTimers()
    resize(660)
    act(() => vi.advanceTimersByTime(180))
    await finish()
    const markerY = () => {
      const marker = host.querySelector('.fm-gutter-omissions > g')!
      expect(marker.textContent).toContain('⋮ +1')
      return Number(marker.getAttribute('transform')!.match(/translate\(0, (.+)\)/)![1])
    }
    pointer('pointerdown', 800)
    pointer('pointermove', 720)
    const before = geometry()
    const initialY = markerY()
    resize(620)
    expect(geometry().offsetY).toBeCloseTo(before.offsetY - 10, 2)
    expect(markerY()).toBeCloseTo(initialY - 10, 1)
    act(() => vi.advanceTimersByTime(180))
    await finish()
    resize(660)
    expect(geometry()).toEqual(before)
    expect(markerY()).toBe(initialY)
    // Uncached previews must use the same original anchor as cached commits.
    resize(610)
    resize(670)
    expect(geometry().offsetY).toBeCloseTo(before.offsetY + 5, 2)
    // Even the staff bounds no longer fit. Keep the drag scale and anchor at the top pad.
    resize(40)
    expect(geometry().scale).toBeCloseTo(before.scale, 6)
    expect(geometry().offsetY).toBeCloseTo(before.offsetY - 20, 2)
    pointer('pointercancel', 720)
  }, 15000)

  it('keeps the later tick of a camera plateau on toggle and director commit during a drag', async () => {
    vi.spyOn(scrollCamera, 'buildCameraKnots').mockReturnValue([
      { tick: 0, x: 0, mNum: 1 }, { tick: 960, x: 100, mNum: 1 }, { tick: 3840, x: 100, mNum: 2 },
    ])
    const { pointer, toggle, finish, pulseBridge } = await scoreViewport()
    pointer('pointerdown', 800)
    pointer('pointermove', 720)
    expect(host.querySelector('[data-playhead-measure-badge]')?.textContent).toBe('2')
    toggle(true)
    expect(pulseBridge().getFrame()).toMatchObject({ perfTick: 3840, timeSec: 16 })
    await finish()
    expect(pulseBridge().getFrame()).toMatchObject({ perfTick: 3840, timeSec: 16 })
    pointer('pointercancel', 720)
  }, 15000)

  it.each([false, true])('skips full-score pulse XML and hashing when closed or excluded (open = %s)', async open => {
    await engraveContinuousScore(musicXml, meter)
    vi.spyOn(scoreResources, 'getCachedFullScoreXml').mockReturnValue(musicXml)
    const hash = vi.spyOn(pulseModel, 'recoverAuthoritativeRoster')
    const build = vi.spyOn(pulseModel, 'buildPulseScene')
    const { render, pulseBridge, edition } = scoreOnlyHarness()
    await act(async () => render(open, {
      ...bundle, fullScoreUrl: '/full.xml', motifStaffRosterHash: '1234567890abcdef',
      enabledPlugins: open ? ['score-verovio'] : ['score-verovio', 'orchestra-beatmap'],
    }))
    expect(edition()).toBe('full')
    expect(pulseBridge().getScene()).toBeNull()
    expect(hash).not.toHaveBeenCalled()
    expect(build).not.toHaveBeenCalled()
  }, 15000)

  it.each([
    ['overview', true], ['directed', false], ['directed', true],
  ] as const)('builds the strip only on demand in %s framing (aligned = %s)', async (scrollFraming, aligned) => {
    await engraveContinuousScore(musicXml, meter)
    const buildPassage = vi.spyOn(passageModel, 'buildOccurrencePassageModel')
    const buildStrip = vi.spyOn(pulseModel, 'buildPulseScene')
    const slot = aligned ? recording : { ...recording, alignment: [] }
    const { render, pulseBridge } = scoreOnlyHarness(scrollFraming, slot)
    await act(async () => render(undefined))
    const bridge = pulseBridge()
    const directed = scrollFraming === 'directed' && aligned
    expect(buildPassage).toHaveBeenCalledTimes(directed ? 1 : 0)
    expect(buildStrip).not.toHaveBeenCalled()
    expect(bridge.getScene()).toBeNull()
    expect(bridge.getFrame()).toBeNull()

    act(() => { controller.renderAtDeterministic(4) })
    const unsubscribe = bridge.subscribe(vi.fn())
    expect(bridge.getScene()?.events.count).toBe(2)
    expect(bridge.getFrame()).toMatchObject({ perfTick: 960, timeSec: 4, scrollFraming })
    const unsubscribeSecond = bridge.subscribe(vi.fn())
    expect(buildStrip).toHaveBeenCalledTimes(1)
    unsubscribe()
    expect(bridge.isActive()).toBe(true)
    unsubscribeSecond()
    expect(bridge.getScene()).toBeNull()
    expect(bridge.getFrame()).toBeNull()

    act(() => { controller.renderAtDeterministic(10) })
    act(() => render(true))
    expect(bridge.getScene()?.events.count).toBe(2)
    const enabledBundle = { ...bundle, enabledPlugins: ['score-verovio', 'orchestra-beatmap'] }
    act(() => render(true, enabledBundle))
    const snapshot = bridge.getScene()
    expect(snapshot?.events.offSec[1]).toBe(16)
    expect(bridge.getFrame()).toMatchObject({ perfTick: 2400, timeSec: 10, scrollFraming })
    act(() => render(false, enabledBundle))
    expect(bridge.getScene()).toBeNull()
    expect(bridge.getFrame()).toBeNull()
    act(() => render(true, enabledBundle))
    expect(buildStrip).toHaveBeenCalledTimes(1)
    expect(bridge.getScene()).toBe(snapshot)
    expect(bridge.getFrame()).toMatchObject({ perfTick: 2400, timeSec: 10, scrollFraming })
    expect(buildPassage).toHaveBeenCalledTimes(directed ? 1 : 0)
  }, 15000)

  it.each([false, true])('blocks external pulse demand for 60 frames when closed or excluded (open = %s)', async open => {
    await engraveContinuousScore(musicXml, meter)
    const buildStrip = vi.spyOn(pulseModel, 'buildPulseScene')
    const enabled = { ...bundle, enabledPlugins: ['score-verovio', 'orchestra-beatmap'] }
    const movement = open ? { ...bundle, enabledPlugins: ['score-verovio'] } : enabled
    const { render, pulseBridge } = scoreOnlyHarness()
    await act(async () => render(open, movement))
    const bridge = pulseBridge()
    const listener = vi.fn()
    const unsubscribe = bridge.subscribe(listener)
    for (let i = 1; i <= 60; i++) {
      act(() => { controller.renderAtDeterministic(i / 60) })
      expect(bridge.getFrame()).toBeNull()
    }
    expect(buildStrip).not.toHaveBeenCalled()
    expect(listener).not.toHaveBeenCalled()
    expect(bridge.getScene()).toBeNull()
    act(() => render(true, enabled))
    expect(buildStrip).toHaveBeenCalledTimes(1)
    expect(bridge.getFrame()).toMatchObject({ perfTick: 240, timeSec: 1 })
    act(() => render(open, movement))
    expect(bridge.getScene()).toBeNull()
    expect(bridge.getFrame()).toBeNull()
    unsubscribe()
  }, 15000)

  it('opens during a gesture with fallback timing and rebinds when aligned', async () => {
    await engraveContinuousScore(musicXml, meter)
    let slot: RecordingSlot = { ...recording, alignment: [], durationSec: 0 }
    let getBridge: () => ScoreShellBridge | null = () => null
    function Harness({ current, open }: { current: RecordingSlot, open: boolean }) {
      const [scoreBridge, reportScoreShellBridge] = useState<ScoreShellBridge | null>(null)
      getBridge = () => scoreBridge
      const actions = useMemo(() => ({
        getActiveRecording: () => current, seekPerfTick: vi.fn(), reportScoreShellBridge,
      }) as unknown as FermataActions, [current])
      const state = { ...ui, beatmapOpen: open }
      return <FermataContext.Provider value={{ controller, bundle, ui: state, actions, catalog: [], scoreBridge }}>
        <ScoreVerovioPlugin bundle={bundle} ui={state} />
        {open && <BeatMapPlugin bundle={bundle} ui={state} />}
      </FermataContext.Provider>
    }
    const render = (open: boolean) => act(async () => root.render(
      <LocaleProvider fixedLocale="en"><Harness current={slot} open={open} /></LocaleProvider>
    ))
    await render(false)
    const bridge = getBridge()?.pulseStrip
    expect(bridge?.getScene()).toBeNull()
    const stage = host.querySelector('.fm-score-stage')!
    const pointer = (type: string, clientX: number) =>
      stage.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX }))
    pointer('pointerdown', 800)
    pointer('pointermove', 720)
    await render(true)
    expect(bridge?.getScene()?.durationSec).toBe(60)
    expect(stats().perfTick).toBeGreaterThan(0)
    expect(stats().timeSec).toBeCloseTo(stats().perfTick / 3840 * 60, 5)
    pointer('pointermove', 700)
    expect(stats().timeSec).toBeCloseTo(stats().perfTick / 3840 * 60, 5)
    expect(controller.getFrame().timeSec).toBe(0)
    pointer('pointercancel', 720)
    slot = { ...recording, globalDelayMs: 250 }
    await render(true)
    expect(getBridge()?.pulseStrip).toBe(bridge)
    expect(bridge?.getScene()?.events.onsetSec[0]).toBe(0)
    expect(bridge?.getScene()?.events.offSec[1]).toBe(15.75)
  }, 15000)

  it('measures only on host width changes while a 6px score scrollbar persists', () => {
    const hub = createPulseStripHub()
    hub.setScene(makeScene(), true)
    const publish = (time: number, hostW: number) =>
      hub.publish({ ...frame(time), scrollFraming: 'overview', hostW, gutterWidth: 84 })
    publish(0, 516)
    const scoreBridge = { pulseStrip: hub.bridge, displayedEdition: 'study' } as ScoreShellBridge
    const rect = vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect')
    const width = vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(522)
    act(() => root.render(<LocaleProvider fixedLocale="en">
      <FermataContext.Provider value={{ controller, bundle, ui, actions: {} as FermataActions, catalog: [], scoreBridge }}>
        <BeatMapPlugin bundle={bundle} ui={ui} />
      </FermataContext.Provider>
    </LocaleProvider>))
    expect(canvas().width).toBe(522 * window.devicePixelRatio)
    width.mockClear()
    for (let i = 1; i <= 60; i++) publish(i / 60, 516)
    expect(stats().revision).toBe(hub.bridge.getFrame()!.revision)
    expect(width).not.toHaveBeenCalled()
    width.mockReturnValue(506)
    publish(2, 500)
    expect(canvas().width).toBe(506 * window.devicePixelRatio)
    publish(3, 500)
    expect(width).toHaveBeenCalledTimes(1)
    expect(rect).not.toHaveBeenCalled()
  })

  it('skips a duplicate Overview paint after layout but repaints on observer-only size and DPR changes', () => {
    let resize!: () => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(target: Element) { if (target instanceof HTMLCanvasElement) resize = this.callback }
      disconnect() {}
    })
    vi.stubGlobal('devicePixelRatio', 1)
    const draw = vi.spyOn(pulseCanvas, 'drawOverview')
    const actions = {} as FermataActions
    const render = (beatmapHeight: number) => {
      const state = { ...ui, scrollMode: 'paged' as const, beatmapHeight }
      act(() => root.render(<LocaleProvider fixedLocale="en">
        <FermataContext.Provider value={{ controller, bundle, ui: state, actions, catalog: [], scoreBridge: null }}>
          <BeatMapPlugin bundle={bundle} ui={state} />
        </FermataContext.Provider>
      </LocaleProvider>))
    }
    render(40)
    const height = vi.spyOn(canvas(), 'clientHeight', 'get').mockReturnValue(59)
    draw.mockClear()
    render(60)
    expect(canvas().height).toBe(59)
    expect(draw).toHaveBeenCalledTimes(1)
    act(resize)
    expect(draw).toHaveBeenCalledTimes(1)
    height.mockReturnValue(49)
    act(resize)
    expect(canvas().height).toBe(49)
    expect(draw).toHaveBeenCalledTimes(2)
    vi.stubGlobal('devicePixelRatio', 2)
    act(resize)
    expect(canvas().height).toBe(98)
    expect(draw).toHaveBeenCalledTimes(3)
  })

  it('resizes the backing store on sidebar, auto-hide, lyrics and calibrator commits before ResizeObserver fires', () => {
    vi.stubGlobal('devicePixelRatio', 2)
    const hub = createPulseStripHub()
    hub.setScene(makeScene(), true)
    hub.publish(frame(1))
    const actions = {} as FermataActions
    const scoreBridge = { pulseStrip: hub.bridge, displayedEdition: 'study' } as ScoreShellBridge
    const render = (controls: Partial<AppUIState> = {}) => {
      const state = { ...ui, sidebarOpen: false, commentaryAutoHide: false, lyricsOpen: false, calibratorOpen: false,
        ...controls }
      act(() => root.render(<LocaleProvider fixedLocale="en">
        <FermataContext.Provider value={{ controller, bundle, ui: state, actions, catalog: [], scoreBridge }}>
          <BeatMapPlugin bundle={bundle} ui={state} />
        </FermataContext.Provider>
      </LocaleProvider>))
    }
    render()
    expect(canvas().width).toBe(2400)
    const width = vi.spyOn(canvas(), 'clientWidth', 'get')
    const height = vi.spyOn(canvas(), 'clientHeight', 'get')
    const resizeCanvas = (w: number, h: number) => {
      width.mockReturnValue(w)
      height.mockReturnValue(h)
      ctx.setTransform.mockClear()
      ctx.fillRect.mockClear()
    }
    const expectPaint = (w: number, h: number) => {
      expect([canvas().width, canvas().height]).toEqual([w * 2, h * 2])
      expect(ctx.setTransform).toHaveBeenLastCalledWith(2, 0, 0, 2, 0, 0)
      expect(ctx.fillRect).toHaveBeenNthCalledWith(1, 0, 0, w, h)
      expect(stats().revision).toBe(hub.bridge.getFrame()!.revision)
    }
    // The score's layout effect publishes before the strip's layout effect.
    resizeCanvas(960, 39)
    act(() => hub.publish({ ...frame(2), hostW: 960 }))
    expectPaint(960, 39)
    render({ sidebarOpen: true })
    // A paused camera may publish nothing during the UI commit.
    resizeCanvas(1200, 39)
    render({ sidebarOpen: true, commentaryAutoHide: true })
    expectPaint(1200, 39)
    resizeCanvas(960, 39)
    render({ sidebarOpen: true })
    expectPaint(960, 39)
    resizeCanvas(1200, 39)
    render()
    expectPaint(1200, 39)
    resizeCanvas(1200, 40)
    render({ lyricsOpen: true })
    expectPaint(1200, 40)
    resizeCanvas(1200, 39)
    render()
    expectPaint(1200, 39)
    resizeCanvas(960, 39)
    render({ calibratorOpen: true })
    expectPaint(960, 39)
    resizeCanvas(1200, 39)
    render()
    expectPaint(1200, 39)
    resizeCanvas(1200, 59)
    render({ beatmapHeight: 60 })
    expectPaint(1200, 59)
  })

  it('switches modes without resizing, seeks through the right inverse, and keeps broadcast pure', async () => {
    vi.spyOn(pulseModel, 'computeCanonicalRosterHash').mockResolvedValue(undefined)
    const hub = createPulseStripHub()
    const scene = makeScene()
    const seekPerfTick = vi.fn()
    const actions = { seekPerfTick } as unknown as FermataActions
    const render = (overrides: Partial<AppUIState> = {}) => act(async () => {
      const state = { ...ui, ...overrides }
      root.render(<LocaleProvider fixedLocale="en">
        <FermataContext.Provider value={{ controller, bundle, ui: state, actions, catalog: [],
          scoreBridge: { pulseStrip: hub.bridge, displayedEdition: 'full' } as ScoreShellBridge }}>
          <BeatMapPlugin bundle={bundle} ui={state} />
        </FermataContext.Provider>
      </LocaleProvider>)
    })
    const click = (clientX: number) => canvas().dispatchEvent(new MouseEvent('click', { bubbles: true, clientX }))
    await render()
    expect(stats().mode).toBe('overview')
    expect(stats().gutterWidth).toBe(92)
    expect(toggle()).toBeNull()
    act(() => {
      hub.setScene(scene, true)
      hub.publish(frame(1))
    })
    expect(stats().mode).toBe('follow')
    expect(toggle()?.textContent).toBe('Follow')
    expect(canvas().parentElement?.style.height).toBe('40px')
    expect(toggle()!.classList.contains('leading-[16px]')).toBe(true)
    await render({ beatmapHeight: BEATMAP_HEIGHT_MIN })
    expect(canvas().parentElement?.style.height).toBe('15px')
    expect([...toggle()!.classList]).toEqual(expect.arrayContaining([
      'top-1/2', '-translate-y-1/2', 'leading-[13px]', 'text-[9.5px]',
    ]))
    await render()
    click(50)
    expect(seekPerfTick).not.toHaveBeenCalled()
    click(500)
    expect(seekPerfTick).toHaveBeenCalledWith(Math.round(camera.tickAtX((500 - frame(1).tx) / frame(1).scale)))
    const { gutterWidth, hostW } = frame(1)
    expect(stats().gutterWidth).toBe(gutterWidth)
    ctx.fillRect.mockClear()
    ctx.roundRect.mockClear()
    act(() => toggle()!.click())
    expect(stats().mode).toBe('overview')
    expect(stats().gutterWidth).toBe(gutterWidth)
    expect(ctx.fillRect).toHaveBeenCalledWith(gutterWidth, 0, 1, canvas().clientHeight)
    expect(ctx.roundRect).toHaveBeenCalled() // synthesized directly from score events
    expect(toggle()?.textContent).toBe('Overview')
    click((gutterWidth + hostW) / 2)
    expect(seekPerfTick).toHaveBeenLastCalledWith(1920)
    expect(canvas().parentElement?.style.height).toBe('40px')
    ctx.fillRect.mockClear()
    for (const invalid of [0, hostW / 2]) {
      act(() => hub.publish({ ...frame(2), gutterWidth: invalid }))
      expect(stats().gutterWidth).toBe(92)
    }
    expect(ctx.fillRect).toHaveBeenCalledWith(92, 0, 1, canvas().clientHeight)
    act(() => hub.publish(frame(2)))
    expect(ctx.fillRect).toHaveBeenCalledWith(gutterWidth, 0, 1, canvas().clientHeight)
    act(() => toggle()!.click())
    expect(stats().mode).toBe('follow')
    expect(stats().gutterWidth).toBe(gutterWidth)
    await render({ scrollMode: 'paged' })
    expect(stats().mode).toBe('overview')
    expect(stats().gutterWidth).toBe(92)
    expect(toggle()).toBeNull()
    await render({ mode: 'broadcast' })
    expect(stats().mode).toBe('follow')
    expect(host.querySelectorAll('button,select,input,[role=button],[role=radio],[title]')).toHaveLength(0)
    click(600)
    expect(seekPerfTick).toHaveBeenCalledTimes(2)
  })

  async function renderScoreCapture(mode: AppUIState['mode'], edition: 'study' | 'full', score = bundle,
    scrollMode: AppUIState['scrollMode'] = 'scroll', slot = recording, mountBeatmap = true) {
    controller.setMeter(score.meter)
    controller.setRecording(slot, false)
    const projection = buildContinuousScoreProjection({ musicXml: score.musicXml, meter: score.meter, segments: slot.segments })
    await engraveContinuousScore(projection.musicXml, projection.meter)
    const coordinator = new CaptureCoordinator()
    coordinator.configure({ edition, mode: scrollMode, requiredViews: mountBeatmap ? ['beatmap'] : [] })
    const capture = coordinator.buildBridge(controller)
    const captureUi: AppUIState = { ...ui, mode, scrollMode, recordings: [slot],
      beatmapOpen: mountBeatmap ? ui.beatmapOpen : true, scoreEditionByMode: { scroll: edition, paged: edition } }
    let shell: ScoreShellBridge | null = null
    const commits = vi.fn()
    function Harness() {
      const [scoreBridge, reportScoreShellBridge] = useState<ScoreShellBridge | null>(null)
      shell = scoreBridge
      const actions = useMemo(() => ({
        getActiveRecording: () => slot, reportScoreShellBridge,
      }) as unknown as FermataActions, [])
      return <FermataContext.Provider value={{ controller, bundle: score, ui: captureUi, actions, catalog: [],
        scoreBridge, surface: 'capture' }}>
        <ScoreVerovioPlugin bundle={score} ui={captureUi} />
        {mountBeatmap && <Profiler id="beatmap" onRender={commits}>
          <BeatMapPlugin bundle={score} ui={captureUi} />
        </Profiler>}
      </FermataContext.Provider>
    }
    await act(async () => root.render(<LocaleProvider fixedLocale="en">
      <CaptureProvider coordinator={coordinator}><Harness /></CaptureProvider>
    </LocaleProvider>))
    const bridge = (shell as ScoreShellBridge | null)?.pulseStrip
    return { bridge, coordinator, capture, commits }
  }

  it('folds Trumpet on the second engraved row when Harp adds a temporary staff', async () => {
    const parts = ['Harp', 'Trumpet', 'Cello']
    const xml = `<score-partwise version="4.0"><part-list>
      ${parts.map((name, i) => `<score-part id="P${i + 1}"><part-name>${name}</part-name></score-part>`).join('')}
      </part-list>${parts.map((_, i) => `<part id="P${i + 1}">
        ${[1, 2, 1].map((count, m) => `<measure number="${m + 1}">
          <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time>
            ${i === 0 ? `<staves>${count}</staves>` : ''}</attributes>
          <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note>
        </measure>`).join('')}</part>`).join('')}</score-partwise>`
    const build = vi.spyOn(pulseModel, 'buildPulseScene')
    const { bridge, capture } = await renderScoreCapture('broadcast', 'full', {
      ...bundle, musicXml: xml, meter: { ...meter, totalMeasures: 3 },
    })
    const scene = bridge!.getScene()!
    expect(build.mock.lastCall![0].staffGeoms).toHaveLength(3)
    expect(scene.staffRefs).toEqual(['P1#1', 'P1#2', 'P2', 'P3'])
    expect(Array.from(scene.opacityStaffIdx!)).toEqual([0, 0, 1, 2])
    ctx.fillText.mockClear()
    const result = drawFollow(ctx as unknown as CanvasRenderingContext2D, prepareStrip(scene, palette, []), scene,
      { ...bridge!.getFrame()!, visWorldLeft: -Infinity, visWorldRight: Infinity, staffOpacity: Float32Array.of(1, 0, 1) },
      1200, 40)
    expect(result.visibleFoldedCount).toBe(3)
    expect(result.activeFoldedTags).toEqual(['Trp'])
    expect(ctx.fillText.mock.calls.map(([label]) => label)).toContain('Trp')
    capture.dispose()
  }, 15000)

  it('preserves a leading BOM in both part IDs when computing the Python roster hash', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const xml = musicXml.replaceAll('id="P1"', 'id="\ufeffP1"').replace('Trumpet', 'Flute')
    expect(await pulseModel.computeCanonicalRosterHash(xml)).toBe('8a8453a6a2b7ca21')
    const scene = buildXmlOverviewScene(xml, meter)
    expect(scene.staffRefs).toEqual(['\ufeffP1'])
    expect(scene.events.count).toBe(2)
  })

  it('strips spaces and NEL from roster fields and keeps BOM distinct in clef signs', () => {
    const xml = `<score-partwise><part-list>
      <score-part id="  P1&#x85;"><part-name> &#x85; </part-name>
        <score-instrument><instrument-name> English &#x85; Horn </instrument-name></score-instrument>
      </score-part>
      <score-part id="P2"><score-instrument><instrument-sound> &#x85;Keyboard.Piano </instrument-sound></score-instrument>
        <midi-instrument><midi-program> &#x85;1 </midi-program></midi-instrument></score-part>
      </part-list><part id="&#x85;P1 "><measure><attributes><staves> &#x85;2 </staves>
        <clef number="1"><sign> G&#x85;</sign></clef><clef number="2"><sign> F </sign></clef>
      </attributes></measure></part></score-partwise>`
    expect(pulseModel.extractCanonicalSourceRoster(xml).canonicalText)
      .toBe('P1:2:grand:0:english horn\nP2:1:single:1:keyboard.piano')
    expect(pulseModel.extractCanonicalSourceRoster(xml.replace(' G&#x85;', '\ufeffG')).canonicalText)
      .toContain('P1:2:divisi:0:english horn')
  })

  // Hashes from pipeline/score_roster.py. NEL splits words in Python, U+FEFF does not.
  it.each([
    { name: 'NEL', horn: 'English\u0085Horn', hash: 'a5fd9f8de9f66557' },
    { name: 'U+FEFF', horn: 'English\ufeffHorn', hash: '3f22f1359a03e6ca' },
    { name: 'skipped third staff', horn: '', hash: '2fc9e9ea6c1b9ce7' },
  ])('verifies the source Piano hand and voice in Follow and Paged for $name', async ({ horn, hash }) => {
    vi.stubGlobal('crypto', webcrypto)
    const piano = horn ? 'P2' : 'P1'
    const counts = horn ? [2, 2] : [2, 3, 2]
    const refs = horn ? ['P1', 'P2#1', 'P2#2'] : ['P1#1', 'P1#2', 'P1#3']
    const segments: MeasureSegment[] | undefined = horn ? undefined : [[1, 1], [3, 3]]
    const attributes = '<divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time>'
    const notes = horn ? [[1, 2, 1], [2, 1, 1], [2, 2, 2]] : [[1, 2, 2], [2, 2, 2]]
    const xml = `<score-partwise version="4.0"><part-list>
      ${horn ? `<score-part id="P1"><part-name>${horn}</part-name></score-part>` : ''}
      <score-part id="${piano}"><part-name>Piano</part-name>
        <midi-instrument id="I1"><midi-program>1</midi-program></midi-instrument>
      </score-part></part-list>
      ${horn ? `<part id="P1">${counts.map((_, i) => `<measure number="${i + 1}"><attributes>${attributes}</attributes>
        <note><rest/><duration>4</duration><type>whole</type></note></measure>`).join('')}</part>` : ''}
      <part id="${piano}">${counts.map((count, i) => `<measure number="${i + 1}">
        <attributes>${attributes}<staves>${count}</staves></attributes>
        ${notes.map(([staff, voice, duration]) => `<note><pitch><step>C</step><octave>4</octave></pitch>
          <duration>${duration}</duration><voice>${voice}</voice><type>${duration === 1 ? 'quarter' : 'half'}</type>
          <staff>${staff}</staff></note>`).join('')}
      </measure>`).join('')}</part></score-partwise>`
    const ref = `${piano}#2`
    const score: MovementBundle = {
      ...bundle, musicXml: xml, meter: { ...meter, totalMeasures: counts.length }, motifStaffRosterHash: hash,
      motifs: [{
        id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
        occurrences: [{
          id: 'entry', tickStart: 0, tickEnd: counts.length * 1920, start: { m: 1 }, end: { m: counts.length },
          target: { families: ['harp_keys'] }, staves: [ref], voices: { [ref]: ['2'] },
        }],
      }],
    }
    const slot = { ...recording, segments }
    const engraving = vi.spyOn(motifBindings, 'prepareScoreRoster')
    const verification = vi.spyOn(pulseModel, 'recoverAuthoritativeRoster')
    const draw = vi.spyOn(pulseCanvas, 'drawFollow')
    const { bridge, capture } = await renderScoreCapture('broadcast', 'full', score, 'scroll', slot)
    expect(verification.mock.calls[0][0]).toBe(xml)
    await act(async () => {
      await Promise.all([...engraving.mock.results, ...verification.mock.results].map(result => result.value))
    })
    expect(bridge!.getScene()!.sourceMusicXml).toBe(xml)
    expect(bridge!.getFrame()).not.toBeNull()
    expect(draw).toHaveBeenCalled()
    const follow = draw.mock.lastCall![2]
    capture.dispose()
    verification.mockClear()
    const overview = vi.spyOn(pulseCanvas, 'drawOverview')
    const state: AppUIState = { ...ui, recordings: [slot], scrollMode: 'paged', scoreEditionByMode: { scroll: 'full', paged: 'full' } }
    await act(async () => root.render(<LocaleProvider fixedLocale="en">
      <FermataContext.Provider value={{ controller, bundle: score, ui: state, actions: {} as FermataActions,
        catalog: [], scoreBridge: null, surface: 'interactive' }}>
        <BeatMapPlugin bundle={score} ui={state} />
      </FermataContext.Provider>
    </LocaleProvider>))
    expect(verification.mock.calls[0][0]).toBe(xml)
    expect(overview).toHaveBeenCalled()
    const motifs = projectMotifs(score.motifs, buildPerformanceTimeline(score.meter, segments))
    for (const scene of [follow, overview.mock.lastCall![2]!]) {
      expect(scene.rosterHash).toBe(hash)
      expect(scene.staffRefs).toEqual(refs)
      expect([...scene.events.staffIdx]).toEqual(horn ? [1, 2, 2, 1, 2, 2] : [0, 1, 0, 1])
      const strip = prepareStrip(scene, { ...palette, motifs, motifStaffRosterHash: hash, colorByMotif: true }, [])
      expect([...strip.motifMatch]).toEqual(horn ? [-1, -1, 0, -1, -1, 0] : [-1, 0, -1, 0])
    }
  }, 15000)

  function trimmedPiano(retainedStaves = 2, clefOnly = false, originalStaves = clefOnly ? 2 : 3) {
    const raw = `<score-partwise version="4.0">
      <part-list><score-part id="P1"><part-name>Piano</part-name>
        ${clefOnly ? '' : '<midi-instrument id="I1"><midi-program>1</midi-program></midi-instrument>'}
      </score-part></part-list>
      <part id="P1">${[originalStaves, retainedStaves, retainedStaves].map((count, i) => `<measure number="${i + 1}">
        <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time>
          <staves>${count}</staves>
          ${clefOnly ? `<clef number="1"><sign>G</sign></clef><clef number="2"><sign>${i ? 'G' : 'F'}</sign></clef>` : ''}
        </attributes>
        ${i === 0 ? '<note><rest/><duration>4</duration></note>' :
          [[1, 2, 1], [2, 1, 1], [2, 2, 2]].map(([staff, voice, duration]) =>
            `<note><pitch><step>C</step><octave>4</octave></pitch><duration>${duration}</duration>
              <voice>${voice}</voice><staff>${Math.min(staff, count)}</staff></note>`).join('')}
      </measure>`).join('')}</part></score-partwise>`
    const original = clefOnly ? 'P1:2:grand:0:piano' : `P1:${originalStaves}:grand:1:`
    const hash = createHash('sha256').update(original).digest('hex').slice(0, 16)
    const score: MovementBundle = {
      ...bundle, lyrics: [], fullScoreUrl: clefOnly ? '/works/test/clefs.musicxml' : '/works/test/full.musicxml',
      motifStaffRosterHash: hash,
      reductionMap: { trimmedLeadInBars: 1, hasPickup: false, pickupTrimQl: 0, pickupPadLeftQl: 0 },
      motifs: [{
        id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
        occurrences: [{
          id: 'entry', tickStart: 0, tickEnd: 3840, start: { m: 1 }, end: { m: 2 },
          target: { families: ['harp_keys'] }, staves: ['P1#2'], voices: { 'P1#2': ['2'] },
        }],
      }],
    }
    return { raw, score }
  }

  it.each([
    ['interactive', 2], ['interactive', 3], ['interactive', 5],
    ['capture', 2], ['capture', 3], ['capture', 5],
  ] as const)('colors only P1#2 voice 2 in %s Follow and Paged Overview after %i → 2 trimming', async (surface, original) => {
    vi.stubGlobal('crypto', webcrypto)
    const clefOnly = original === 2
    const { raw, score: source } = trimmedPiano(2, clefOnly, original)
    const fetchScore = vi.fn(async () => new Response(raw))
    vi.stubGlobal('fetch', fetchScore)
    // Start the five-staff regression with only the normalized XML available.
    const loadScore = surface === 'interactive' && original !== 5
    const displayed = loadScore ? await scoreResources.acquireFullScoreXml(source)
      : normalizeFullScoreMusicXml(raw, meter, source.reductionMap)
    if (surface === 'interactive' && !loadScore) vi.spyOn(scoreResources, 'getCachedFullScoreXml').mockReturnValue(displayed)
    const score = surface === 'capture'
      ? { ...source, musicXml: displayed, fullScoreUrl: undefined, reductionMap: undefined }
      : source
    expect(await pulseModel.computeCanonicalRosterHash(raw)).toBe(source.motifStaffRosterHash)
    expect(await pulseModel.computeCanonicalRosterHash(displayed)).toBe(clefOnly
      ? createHash('sha256').update('P1:2:divisi:0:piano').digest('hex').slice(0, 16)
      : 'f92ade2326759ff0')
    const hub = createPulseStripHub()
    hub.setScene(scoreScene(displayed, undefined, 2), true)
    hub.publish(frame(0))
    const scoreBridge = { displayedEdition: surface === 'capture' ? 'study' : 'full', pulseStrip: hub.bridge } as ScoreShellBridge
    const follow = vi.spyOn(pulseCanvas, 'drawFollow')
    const overview = vi.spyOn(pulseCanvas, 'drawOverview')
    const recovery = vi.spyOn(pulseModel, 'recoverAuthoritativeRoster')
    const render = async (scrollMode: AppUIState['scrollMode']) => {
      const state: AppUIState = { ...ui, scrollMode, beatmapColorBy: 'motif',
        scoreEditionByMode: { scroll: 'full', paged: 'full' } }
      await act(async () => root.render(<LocaleProvider fixedLocale="en">
        <FermataContext.Provider value={{ controller, bundle: score, ui: state, actions: {} as FermataActions,
          catalog: [], scoreBridge, surface }}>
          <BeatMapPlugin bundle={score} ui={state} />
        </FermataContext.Provider>
      </LocaleProvider>))
    }
    await render('scroll')
    await act(async () => { await recovery.mock.results[0].value })
    await render('paged')
    for (const [, strip, scene] of [follow.mock.lastCall!, overview.mock.lastCall!]) {
      expect(strip.lanes.find(lane => lane.id === 'harp_keys')?.code).toBe('KEYS')
      expect([...strip.motifMatch]).toEqual([-1, -1, 0, -1, -1, 0])
      expect(scene?.rosterHash).toBe(source.motifStaffRosterHash)
      expect(scene?.staffRefs).toEqual(['P1#1', 'P1#2'])
    }
    expect(fetchScore).toHaveBeenCalledTimes(loadScore ? 1 : 0)
    if (loadScore) scoreResources.evictFullScoreCacheKey(scoreResources.buildFullScoreCacheKey(score)!)
  })

  it.each(['grand', 'divisi'])('recovers a 16-staff %s part even without numbered references', async topology => {
    vi.stubGlobal('crypto', webcrypto)
    const original = `P1:16:${topology}:0:trumpet`
    const hash = createHash('sha256').update(original).digest('hex').slice(0, 16)
    expect(await pulseModel.recoverAuthoritativeRoster(musicXml, [], hash)).toEqual({
      rosterHash: hash, staffRefs: ['P1#1'],
    })
  })

  it('tries both numbered parts through 16 staves before unrelated combinations', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const xml = musicXml.replace('</part-list>', `
      <score-part id="P2"><part-name>Horn</part-name></score-part>
      <score-part id="P3"><part-name>Organ</part-name></score-part></part-list>`)
    const { score } = trimmedPiano()
    score.motifs[0].occurrences[0].staves = ['P1#2', 'P3#2']
    const original = 'P1:16:divisi:0:trumpet\nP2:1:single:0:horn\nP3:16:grand:0:organ'
    const hash = createHash('sha256').update(original).digest('hex').slice(0, 16)
    expect(await pulseModel.recoverAuthoritativeRoster(xml, score.motifs, hash)).toEqual({
      rosterHash: hash, staffRefs: ['P1#1', 'P2', 'P3#1'],
    })
  })

  it.each([
    ['G', 'grand'], ['F', 'grand'], ['G', 'divisi'],
  ])('verifies a trimmed %s clef as %s alongside an unreferenced trimmed harp', async (sign, topology) => {
    vi.stubGlobal('crypto', webcrypto)
    const xml = `<score-partwise><part-list>
      <score-part id="P1"><part-name>Choir</part-name></score-part>
      <score-part id="P2"><score-instrument><instrument-sound>pluck.harp</instrument-sound></score-instrument></score-part>
      <score-part id="P3"><part-name>Horn</part-name></score-part>
    </part-list><part id="P1"><measure><attributes><clef><sign>${sign}</sign></clef></attributes></measure></part>
    </score-partwise>`
    const { score } = trimmedPiano()
    score.motifs[0].occurrences[0].staves = ['P1#4']
    const original = `P1:4:${topology}:0:choir\nP2:2:grand:0:pluck.harp\nP3:1:single:0:horn`
    const hash = createHash('sha256').update(original).digest('hex').slice(0, 16)
    expect(await pulseModel.recoverAuthoritativeRoster(xml, score.motifs, hash)).toEqual({
      rosterHash: hash, staffRefs: ['P1#1', 'P2#1', 'P3'],
    })
  })

  it('highlights only Trumpet after a frozen capture swaps the instruments on P1 and P2', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const body = musicXml.slice(musicXml.indexOf('<part id='), musicXml.indexOf('</score-partwise>'))
    const xml = `<score-partwise><part-list>
      <score-part id="P1"><part-name>Horn</part-name></score-part>
      <score-part id="P2"><part-name>Trumpet</part-name></score-part>
    </part-list>${body}${body.replace('P1', 'P2')}</score-partwise>`
    const hash = createHash('sha256').update('P1:1:single:0:trumpet\nP2:1:single:0:horn').digest('hex').slice(0, 16)
    expect(await pulseModel.computeCanonicalRosterHash(xml)).not.toBe(hash)
    const frozen: MovementBundle = {
      ...bundle, musicXml: xml, motifStaffRosterHash: hash,
      motifs: [{
        id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
        occurrences: [{
          id: 'entry', tickStart: 0, tickEnd: 3840, start: { m: 1 }, end: { m: 2 },
          target: { families: ['brass'], instruments: ['trumpet'] }, staves: ['P1'],
        }],
      }],
    }
    const state: AppUIState = { ...ui, scrollMode: 'paged', beatmapColorBy: 'motif',
      scoreEditionByMode: { scroll: 'full', paged: 'full' } }
    const draw = vi.spyOn(pulseCanvas, 'drawOverview')
    const recovery = vi.spyOn(pulseModel, 'recoverAuthoritativeRoster')
    await act(async () => root.render(<LocaleProvider fixedLocale="en">
      <FermataContext.Provider value={{ controller, bundle: frozen, ui: state, actions: {} as FermataActions,
        catalog: [], scoreBridge: null, surface: 'capture' }}>
        <BeatMapPlugin bundle={frozen} ui={state} />
      </FermataContext.Provider>
    </LocaleProvider>))
    await act(async () => { await recovery.mock.results[0].value })
    const [, strip, scene] = draw.mock.lastCall!
    const highlighted = Array.from(scene!.events.blockIdx, (block, i) =>
      strip.motifMatch[i] >= 0 ? scene!.blocks[block].label : null).filter(Boolean)
    expect(highlighted).toEqual(['Trumpet', 'Trumpet'])
    expect(scene!.rosterHash).not.toBe(hash)
  })

  it.each([
    { name: 'matches the surviving hand', ref: 'P1#1', matches: [-1, 0, -1, -1, 0, -1] },
    { name: 'ignores a removed hand', ref: 'P1#2', matches: [-1, -1, -1, -1, -1, -1] },
    { name: 'falls back for a missing part', ref: 'P1#1', extra: 'missing#1', matches: [0, 0, 0, 0, 0, 0] },
    { name: 'falls back for a malformed ref', ref: 'P1#1', extra: 'P1#0', matches: [0, 0, 0, 0, 0, 0] },
    { name: 'falls back for a staff beyond the MusicXML limit', ref: 'P1#1', extra: 'P1#17', matches: [0, 0, 0, 0, 0, 0] },
    { name: 'falls back for an external import', ref: 'P1#1', external: true, matches: [0, 0, 0, 0, 0, 0] },
  ])('frozen single-staff capture $name', async ({ ref, extra, external, matches }) => {
    vi.stubGlobal('crypto', webcrypto)
    const { raw, score } = trimmedPiano(1)
    const xml = normalizeFullScoreMusicXml(raw, meter, score.reductionMap)
    expect(await pulseModel.computeCanonicalRosterHash(raw)).toBe(score.motifStaffRosterHash)
    await pulseModel.computeCanonicalRosterHash(xml)
    const recovery = vi.spyOn(pulseModel, 'recoverAuthoritativeRoster')
    const frozen = { ...score, musicXml: xml, fullScoreUrl: undefined, reductionMap: undefined, isExternalImport: external }
    const occurrences = frozen.motifs[0].occurrences
    occurrences[0].staves = [ref]
    occurrences[0].voices = { [ref]: ['1'] }
    // Validate even references outside the performed timeline.
    if (extra) occurrences.push({ ...occurrences[0], id: 'other', staves: [extra], tickStart: 3840, tickEnd: 4320 })
    const state: AppUIState = { ...ui, scrollMode: 'paged', beatmapColorBy: 'motif',
      scoreEditionByMode: { scroll: 'full', paged: 'full' } }
    const draw = vi.spyOn(pulseCanvas, 'drawOverview')
    await act(async () => root.render(<LocaleProvider fixedLocale="en">
      <FermataContext.Provider value={{ controller, bundle: frozen, ui: state, actions: {} as FermataActions,
        catalog: [], scoreBridge: null, surface: 'capture' }}>
        <BeatMapPlugin bundle={frozen} ui={state} />
      </FermataContext.Provider>
    </LocaleProvider>))
    expect(recovery).toHaveBeenCalledTimes(external ? 0 : 1)
    if (!external) await act(async () => { await recovery.mock.results[0].value })
    expect([...draw.mock.lastCall![1].motifMatch]).toEqual(matches)
  })

  it('hashes only the displayed trimmed score when no motif roster hash was supplied', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const { raw, score } = trimmedPiano()
    const displayed = normalizeFullScoreMusicXml(raw, meter, score.reductionMap)
    const fetchScore = vi.fn()
    vi.stubGlobal('fetch', fetchScore)
    expect(await pulseModel.computeCanonicalRosterHash(displayed)).toBe('f92ade2326759ff0')
    expect(fetchScore).not.toHaveBeenCalled()
  })

  it('uses the displayed staff refs directly when trimming leaves the roster intact', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const { raw, score } = trimmedPiano()
    const displayed = normalizeFullScoreMusicXml(raw.replace('<staves>3</staves>', '<staves>2</staves>'),
      meter, score.reductionMap)
    score.motifStaffRosterHash = 'f92ade2326759ff0'
    const fetchScore = vi.fn()
    vi.stubGlobal('fetch', fetchScore)
    expect(await pulseModel.recoverAuthoritativeRoster(displayed, score.motifs, score.motifStaffRosterHash)).toEqual({
      rosterHash: score.motifStaffRosterHash, staffRefs: ['P1#1', 'P1#2'],
    })
    expect(fetchScore).not.toHaveBeenCalled()
  })

  it.each([
    { original: [2, 2, 2], matches: [0, -1, -1] },
    { original: [3, 3, 3], matches: [0, -1, -1] },
    { original: [9, 11, 13], matches: [0, 0, 0] },
  ])('matches interactive and capture with no requests after trimming Trumpets from $original', async ({ original, matches }) => {
    vi.stubGlobal('crypto', webcrypto)
    const fetchScore = vi.fn()
    vi.stubGlobal('fetch', fetchScore)
    const ids = ['P1', 'P2', 'P3']
    const raw = `<score-partwise version="4.0"><part-list>
      ${ids.map(id => `<score-part id="${id}"><part-name>Trumpet</part-name></score-part>`).join('')}
      </part-list>${ids.map((id, i) => `<part id="${id}">
        ${[original[i], 1, 1].map((count, m) => `<measure number="${m + 1}">
          <attributes><divisions>1</divisions><staves>${count}</staves></attributes>
          <note>${m === 1 ? '<pitch><step>C</step><octave>5</octave></pitch>' : '<rest/>'}
            <duration>4</duration><type>whole</type></note>
        </measure>`).join('')}</part>`).join('')}</score-partwise>`
    const hash = await pulseModel.computeCanonicalRosterHash(raw)
    const source: MovementBundle = {
      ...bundle, fullScoreUrl: '/works/trumpets.mxl', motifStaffRosterHash: hash,
      reductionMap: { trimmedLeadInBars: 1, hasPickup: false, pickupTrimQl: 0, pickupPadLeftQl: 0 },
      motifs: [{
        id: 'A', color: '#754c78', code: 'A', name: 'Test', description: '',
        occurrences: [{
          id: 'entry', tickStart: 0, tickEnd: 1920, start: { m: 1 }, end: { m: 2 },
          target: { families: ['brass'], instruments: ['trumpet'] }, staves: ['P1#1'],
        }],
      }],
    }
    const displayed = normalizeFullScoreMusicXml(raw, meter, source.reductionMap)
    expect(await pulseModel.computeCanonicalRosterHash(displayed)).not.toBe(hash)
    vi.spyOn(scoreResources, 'getCachedFullScoreXml').mockReturnValue(displayed)
    const recover = vi.spyOn(pulseModel, 'recoverAuthoritativeRoster')
    const draw = vi.spyOn(pulseCanvas, 'drawOverview')
    const state: AppUIState = { ...ui, scrollMode: 'paged', beatmapColorBy: 'motif',
      scoreEditionByMode: { scroll: 'full', paged: 'full' } }
    for (const surface of ['interactive', 'capture'] as const) {
      const score = surface === 'interactive' ? source :
        { ...source, musicXml: displayed, fullScoreUrl: undefined, reductionMap: undefined }
      await act(async () => root.render(<LocaleProvider fixedLocale="en" key={surface}>
        <FermataContext.Provider value={{ controller, bundle: score, ui: state, actions: {} as FermataActions,
          catalog: [], scoreBridge: null, surface }}>
          <BeatMapPlugin bundle={score} ui={state} />
        </FermataContext.Provider>
      </LocaleProvider>))
      await act(async () => { await recover.mock.results.at(-1)!.value })
      const [, strip, scene] = draw.mock.lastCall!
      expect([...strip.motifMatch]).toEqual(matches)
      expect(scene!.rosterHash).toBe(matches[1] === -1 ? hash : undefined)
      expect(scene!.staffRefs).toEqual(matches[1] === -1 ? ['P1#1', 'P2#1', 'P3#1'] : ids)
    }
    expect(recover).toHaveBeenCalledTimes(2)
    expect(fetchScore).not.toHaveBeenCalled()
  })

  it.each([false, true])('waits for the paged full-score roster before family-mode capture and acks (authored = %s)', async authored => {
    vi.stubGlobal('crypto', webcrypto)
    const binding = await motifBindings.prepareScoreRoster(musicXml, true)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    // Let the paged score finish its own preparation while the strip awaits the source hash.
    vi.spyOn(motifBindings, 'prepareScoreRoster').mockResolvedValue(binding)
    vi.spyOn(pulseModel, 'recoverAuthoritativeRoster').mockImplementation(() => pending.then(() => ({
      rosterHash: binding.lookup!.rosterHash, staffRefs: ['P1'],
    })))
    const { coordinator, capture } = await renderScoreCapture('broadcast', 'full', {
      ...bundle, motifStaffRosterHash: binding.lookup!.rosterHash,
      beatmapEvents: authored ? [{
        mStart: 1, mEnd: 2, tickStart: 0, tickEnd: 3840, familyId: 'brass', intensity: 1, articulation: 'legato',
      }] : [],
    }, 'paged')
    expect(coordinator.getDiagnostics().pendingViews).toContain('beatmap')
    expect(coordinator.getDiagnostics().pendingViews).not.toContain('score')
    await act(async () => release())
    expect(coordinator.getDiagnostics().pendingViews).not.toContain('beatmap')

    const ack = coordinator.reportScoreAck.bind(coordinator)
    const observed = vi.spyOn(coordinator, 'reportScoreAck').mockImplementation(payload => {
      expect(payload.mode).toBe('paged')
      expect(stats().perfTick).toBe(payload.tick)
      const x = Number.parseFloat(head().style.transform.slice('translate3d('.length))
      expect(x).toBeCloseTo(stats().playheadX - 1, 2)
      ack(payload)
    })
    for (const [i, timeSec] of [3.125, 12.25, 1.125, 16].entries()) {
      await act(async () => {
        const receipt = await capture.renderFrame({ sequence: i + 1, outputFrame: i, timeSec, phase: 'score', overlayOpacity: 0 })
        expect(observed.mock.lastCall?.[0].sequence).toBe(i + 1)
        expect(receipt.tick).toBe(stats().perfTick)
      })
    }
    capture.dispose()
  }, 15000)

  it.each(['scroll', 'paged'] as const)('waits for the full source hash without any binding metadata in %s capture', async mode => {
    let settle!: (hash: string | undefined) => void
    const pending = new Promise<string | undefined>(resolve => { settle = resolve })
    const hash = vi.spyOn(pulseModel, 'computeCanonicalRosterHash').mockReturnValue(pending)
    const { coordinator, capture } = await renderScoreCapture('broadcast', 'full', {
      ...bundle, motifStaffRosterHash: undefined, direction: undefined,
      beatmapEvents: [{
        mStart: 1, mEnd: 2, tickStart: 0, tickEnd: 3840, familyId: 'brass', intensity: 1, articulation: 'legato',
      }],
    }, mode)
    expect(hash).toHaveBeenCalledExactlyOnceWith(musicXml)
    expect(coordinator.getDiagnostics().pendingViews).toContain('beatmap')
    const ready = vi.spyOn(coordinator, 'reportViewReady')
    await act(async () => settle(undefined))
    expect(ready).toHaveBeenCalledWith('beatmap')
    expect(coordinator.getDiagnostics().pendingViews).not.toContain('beatmap')
    expect(stats().mode).toBe(mode === 'scroll' ? 'follow' : 'overview')
    await act(async () => {
      await capture.renderFrame({ sequence: 1, outputFrame: 0, timeSec: 1, phase: 'score', overlayOpacity: 0 })
    })
    expect(hash).toHaveBeenCalledTimes(1)
    capture.dispose()
  }, 15000)

  it('acks score-only capture with the strip enabled and no canvas subscriber', async () => {
    const { bridge, coordinator, capture } = await renderScoreCapture('broadcast', 'study', bundle, 'scroll', recording, false)
    expect(bridge!.getFrame()).not.toBeNull()
    expect(canvas()).toBeNull()
    expect(coordinator.getDiagnostics().scoreSequence).toBe(0)
    await act(async () => {
      const receipt = await capture.renderFrame({ sequence: 1, outputFrame: 0, timeSec: 3, phase: 'score', overlayOpacity: 0 })
      expect(receipt.tick).toBe(bridge!.getFrame()!.perfTick)
    })
    capture.dispose()
  }, 15000)

  it.each([
    ['paged', false], ['paged', true], ['scroll', false], ['scroll', true],
  ] as const)('settles a collapsed %s canvas without ResizeObserver (recovers = %s)', async (mode, recovers) => {
    const { bridge, coordinator, capture } = await renderScoreCapture('broadcast', 'study', bundle, mode)
    const stage = document.createElement('div')
    stage.setAttribute('data-fermata-stage', '')
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1920, 1080))
    document.body.appendChild(stage)
    try {
      coordinator.setSessionHydrated(true)
      coordinator.setLocaleReady(true)
      await capture.ready()
      const previous = stats().perfTick
      const height = vi.spyOn(canvas(), 'clientHeight', 'get').mockReturnValue(0)
      ctx.fillRect.mockClear()
      await act(async () => {
        const receipt = capture.renderFrame({ sequence: 1, outputFrame: 0, timeSec: 3, phase: 'score', overlayOpacity: 0 })
        expect(stats().perfTick).toBe(previous)
        if (mode === 'scroll') expect(coordinator.getDiagnostics().scoreSequence).toBe(1)
        if (recovers) {
          await new Promise(requestAnimationFrame)
          height.mockReturnValue(39) // Recover without a ResizeObserver delivery.
          const result = await receipt
          expect(result.tick).toBe(720)
          expect(stats().perfTick).toBe(result.tick)
          if (mode === 'scroll') expect(stats().revision).toBe(bridge!.getFrame()!.revision)
          expect(canvas().height).toBe(39)
          expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 1200, 39)
        } else {
          await expect(receipt).rejects.toThrow('BeatMap canvas collapsed to zero dimensions during capture')
        }
      })
    } finally {
      stage.remove()
      capture.dispose()
    }
  }, 15000)

  it('resizes the capture backing store before scroll ack when ResizeObserver has not fired', async () => {
    const rect = vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect')
    let height = 67
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function(this: Element) {
      return this instanceof HTMLCanvasElement ? height : 600
    })
    const { bridge, coordinator, capture } = await renderScoreCapture('broadcast', 'study')
    expect(canvas().height).toBe(67)
    const previous = stats().revision
    const expectResizedFrame = () => {
      expect(canvas().height).toBe(39)
      expect(stats().revision).toBeGreaterThan(previous)
      expect(stats().revision).toBe(bridge!.getFrame()!.revision)
    }
    const ack = coordinator.reportScoreAck.bind(coordinator)
    const observed = vi.spyOn(coordinator, 'reportScoreAck').mockImplementation(payload => {
      expectResizedFrame()
      ack(payload)
    })
    await act(async () => {
      height = 39
      await capture.renderFrame({ sequence: 1, outputFrame: 0, timeSec: 3, phase: 'score', overlayOpacity: 0 })
      expectResizedFrame()
      expect(observed.mock.lastCall?.[0].sequence).toBe(1)
      expect(rect).not.toHaveBeenCalled()
    })
    capture.dispose()
  }, 15000)

  it('keeps scroll acks while waiting for initial sizing and observed collapse recovery', async () => {
    let resize!: () => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(target: Element) { if (target instanceof HTMLCanvasElement) resize = this.callback }
      disconnect() {}
    })
    let width = 0, height = 39
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function(this: Element) {
      return this instanceof HTMLCanvasElement ? width : 1200
    })
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function(this: Element) {
      return this instanceof HTMLCanvasElement ? height : 600
    })
    const { bridge, coordinator, capture } = await renderScoreCapture('broadcast', 'study')
    expect(bridge!.getFrame()).not.toBeNull()
    expect(coordinator.getDiagnostics().scoreSequence).toBe(0)
    expect(coordinator.getDiagnostics().pendingViews).toContain('beatmap')
    expect(stats()).toBeUndefined()
    width = 1200
    act(resize)
    expect(coordinator.getDiagnostics().pendingViews).not.toContain('beatmap')
    expect(stats().revision).toBe(bridge!.getFrame()!.revision)

    const previous = stats().revision
    height = 0
    act(resize)
    expect(coordinator.getDiagnostics().scoreSequence).toBe(0)
    await act(async () => {
      const receipt = capture.renderFrame({ sequence: 1, outputFrame: 0, timeSec: 3, phase: 'score', overlayOpacity: 0 })
      expect(bridge!.getFrame()!.revision).toBeGreaterThan(previous)
      expect(stats().revision).toBe(previous)
      expect(coordinator.getDiagnostics().scoreSequence).toBe(1)
      height = 39
      resize()
      expect(stats().revision).toBe(bridge!.getFrame()!.revision)
      expect((await receipt).tick).toBe(stats().perfTick)
    })
    expect(coordinator.getDiagnostics().lastError).toBeUndefined()
    capture.dispose()
  }, 15000)

  it('paints every sequence-0 scroll ack while the hash is pending and repaints before readiness', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const hash = createHash('sha256').update('P1:1:single:0:trumpet').digest('hex').slice(0, 16)
    const engraving = vi.spyOn(motifBindings, 'prepareScoreRoster')
    const draw = vi.spyOn(pulseCanvas, 'drawFollow')
    const hubs = vi.spyOn(pulseModel, 'createPulseStripHub')
    const reportAck = CaptureCoordinator.prototype.reportScoreAck
    const initialAcks: unknown[] = []
    vi.spyOn(CaptureCoordinator.prototype, 'reportScoreAck').mockImplementation(function(this: CaptureCoordinator, payload) {
      const current = stats()
      initialAcks.push({
        sequence: payload.sequence, pending: this.getDiagnostics().pendingViews.includes('beatmap'),
        painted: ctx.fillRect.mock.calls.length > 0 && current?.mode === 'follow',
        synchronized: current?.perfTick === payload.tick &&
          current?.revision === hubs.mock.results.at(-1)!.value.bridge.getFrame()?.revision,
      })
      reportAck.call(this, payload)
    })
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const recover = pulseModel.recoverAuthoritativeRoster
    const binding = vi.spyOn(pulseModel, 'recoverAuthoritativeRoster').mockImplementation(async (...args) => {
      await pending
      return recover(...args)
    })
    const { bridge, coordinator, capture } = await renderScoreCapture('broadcast', 'full', {
      ...bundle, motifStaffRosterHash: hash,
    })
    expect(binding.mock.calls[0][0]).toBe(musicXml)
    await act(async () => { await Promise.all(engraving.mock.results.map(result => result.value)) })
    expect(bridge?.isActive()).toBe(true)
    expect(bridge?.getScene()?.sourceMusicXml).toBe(musicXml)
    expect(initialAcks.length).toBeGreaterThan(0)
    for (const ack of initialAcks) {
      expect(ack).toEqual({ sequence: 0, pending: true, painted: true, synchronized: true })
    }
    expect(draw.mock.lastCall![2].rosterHash).toBeUndefined()
    expect(coordinator.getDiagnostics().pendingViews).toContain('beatmap')

    const report = coordinator.reportViewReady.bind(coordinator)
    const painted: (string | undefined)[] = []
    vi.spyOn(coordinator, 'reportViewReady').mockImplementation(view => {
      if (view === 'beatmap') painted.push(draw.mock.lastCall?.[2].rosterHash)
      report(view)
    })
    await act(async () => {
      release()
      await Promise.all(binding.mock.results.map(result => result.value))
    })
    expect(bridge?.isActive()).toBe(true)
    expect(draw.mock.lastCall![2].rosterHash).toBe(hash)
    expect(bridge?.getFrame()).not.toBeNull()
    expect(stats()).toMatchObject({ mode: 'follow', revision: bridge!.getFrame()!.revision })
    expect(painted).toEqual([hash])
    expect(coordinator.getDiagnostics().pendingViews).not.toContain('beatmap')
    capture.dispose()
  }, 15000)

  it.each([
    ['broadcast', 'study'], ['workbench', 'full'],
  ] as const)('keeps %s %s capture passive and commits frames before ack without React frame renders', async (mode, edition) => {
    const { bridge, coordinator, capture, commits } = await renderScoreCapture(mode, edition)
    expect(bridge?.getScene()?.events.count, host.textContent ?? '').toBe(2)
    expect(bridge?.getScene()?.edition).toBe(edition)
    expect(stats().mode).toBe('follow')
    expect(bridge?.isActive()).toBe(true)
    expect(host.querySelector('[title], [data-beatmap-mode-toggle]')).toBeNull()
    const stage = host.querySelector('.fm-score-stage')!
    expect(stage.classList.contains('fm-score-stage--passive')).toBe(true)
    const before = bridge!.getFrame()
    stage.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: 800 }))
    stage.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 650 }))
    expect(bridge!.getFrame()).toBe(before)
    expect(coordinator.getDiagnostics().pendingViews).not.toContain('beatmap')
    const ack = coordinator.reportScoreAck.bind(coordinator)
    const observed: number[] = []
    vi.spyOn(coordinator, 'reportScoreAck').mockImplementation(payload => {
      expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 1200, 39)
      expect(ctx.fillText).toHaveBeenCalled()
      observed.push(stats().timeSec)
      expect(stats().perfTick).toBe(payload.tick)
      expect(stats().revision).toBe(bridge!.getFrame()!.revision)
      expect(stats().playheadX).toBe(bridge!.getFrame()!.playheadX)
      const line = host.querySelector<HTMLElement>('.fm-playhead-line')!
      expect(head().style.transform.split(',')[0]).toBe(line.style.transform.split(',')[0])
      ack(payload)
    })
    commits.mockClear()
    for (const [i, timeSec] of [3.125, 12.25, 1.125, 16].entries()) {
      ctx.fillRect.mockClear()
      ctx.fillText.mockClear()
      await act(async () => {
        const receipt = capture.renderFrame({ sequence: i + 1, outputFrame: i, timeSec, phase: 'score', overlayOpacity: 0 })
        expect(stats().timeSec).toBe(timeSec)
        expect(observed.at(-1)).toBe(timeSec)
        expect((await receipt).tick).toBe(stats().perfTick)
      })
    }
    expect(bridge!.getFrame()!.isTerminal).toBe(true)
    expect(commits).not.toHaveBeenCalled()
    capture.dispose()
  }, 15000)
})
