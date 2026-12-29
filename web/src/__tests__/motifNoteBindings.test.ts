import { describe, expect, it } from 'vitest'
import { motifScoreLayer } from '../plugins/motifs/motifAnnotations'
import { resolveScoreAnchor } from '../core/tickMapper'
import type { MeterSpec, MotifDef } from '../core/types'
import {
  applyPersistentMotifPaint,
  buildNoteInkColorMap,
  clearPersistentMotifPaint,
  createEmptyMotifPaintedState,
  type MotifPaintIndex,
} from '../plugins/score-verovio/motifNoteBindings'
import type { PartStaffMap } from '../plugins/score-verovio/timemapIndex'
import { applyActiveHighlights } from '../plugins/score-verovio/verovioToolkit'

describe('Motif v3 note-level bindings, half-open anchors, and persistent SVG paint', () => {
  it('resolves strict half-open fractional beats and terminal end sentinel matching Python', () => {
    const meter: MeterSpec = {
      numerator: 3,
      denominator: 8,
      totalMeasures: 4,
      irregularBars: [{ m: 0, ticks: 240 }],
    }
    // Pickup m.0 beat 1 -> 0
    expect(resolveScoreAnchor({ m: 0, beat: 1 }, meter, 'start')).toBe(0)
    // Fractional beat 3.5 in 3/8 (tpb=240, bar=720) -> 240 + 600 = 840
    expect(resolveScoreAnchor({ m: 1, beat: 3.5 }, meter, 'start')).toBe(840)
    // Terminal end sentinel m.5:1 -> 240 + 4*720 = 3120
    expect(resolveScoreAnchor({ m: 5, beat: 1 }, meter, 'end')).toBe(3120)
    // Reject terminal sentinel as start
    expect(() => resolveScoreAnchor({ m: 5, beat: 1 }, meter, 'start')).toThrow()
    // Reject beat 4.0 in 3/8 (must use next bar m.2:1)
    expect(() => resolveScoreAnchor({ m: 1, beat: 4 }, meter, 'end')).toThrow()
  })

  it('resolves exact StaffRef + voices on Full Score and falls back to SemanticTarget on condensed score', () => {
    const motifs: MotifDef[] = [
      {
        id: 'M1',
        code: 'M1',
        name: 'Solo Horn Theme',
        color: '#2b7a9b',
        description: 'Horn 1 voice 1 only',
        prototypeId: 'M1-1',
        occurrences: [
          {
            id: 'M1-1',
            start: { m: 1, beat: 1 },
            end: { m: 2, beat: 1 },
            staves: ['P9'],
            voices: { P9: ['1'] },
            target: { families: ['brass'], instruments: ['horn'] },
            tickStart: 0,
            tickEnd: 720,
          },
        ],
      },
    ]

    const partStaffMap: PartStaffMap = {
      byInstrument: new Map([['horn', [0, 1]]]), // Horn 1 = idx 0, Horn 2 = idx 1
      byFamily: new Map([['brass', [0, 1]]]),
    }
    const staffRoster = {
      rosterHash: '4aea268ee67f1d57',
      staffIndexByRef: new Map([
        ['P9', 0],
        ['P10', 1],
      ]),
    }
    const noteOnsetTick = new Map([
      ['h1-v1-a', 0],
      ['h1-v2-a', 0],
      ['h2-v1-a', 0],
    ])
    const noteToVoice = new Map([
      ['h1-v1-a', '1'],
      ['h1-v2-a', '2'],
      ['h2-v1-a', '1'],
    ])
    const measures = [
      {
        scoreTickStart: 0,
        scoreTickEnd: 720,
        project: (s: number, e: number) => ({ tickStart: Math.max(0, s), tickEnd: Math.min(720, e) }),
        getStaffNoteIds: (idx: number) => (idx === 0 ? ['h1-v1-a', 'h1-v2-a'] : ['h2-v1-a']),
      },
    ]

    // Full score (matching rosterHash): ONLY Horn 1 (P9) voice 1 is colored; Horn 1 v2 & Horn 2 stay uncolored!
    const fullMap = buildNoteInkColorMap({
      layers: [motifScoreLayer(motifs, '4aea268ee67f1d57', null)],
      partStaffMap,
      staffRoster,
      noteOnsetTick,
      noteToVoice,
      measures,
    })
    expect(fullMap.get('h1-v1-a')?.color).toBe('#2b7a9b')
    expect(fullMap.has('h1-v2-a')).toBe(false)
    expect(fullMap.has('h2-v1-a')).toBe(false)

    // condensed score (different rosterHash): falls back to verified semantic target
    const studyMap = buildNoteInkColorMap({
      layers: [motifScoreLayer(motifs, '4aea268ee67f1d57', null)],
      partStaffMap,
      staffRoster: { rosterHash: 'deadbeef00000000', staffIndexByRef: new Map() },
      noteOnsetTick,
      noteToVoice,
      measures,
    })
    expect(studyMap.get('h1-v1-a')?.color).toBe('#2b7a9b')
    expect(studyMap.get('h2-v1-a')?.color).toBe('#2b7a9b')
  })

  it('paints uniform chords & beams, keeps mixed chords & beams neutral, and survives active playback release', () => {
    const svgNs = 'http://www.w3.org/2000/svg'
    const beamUniform = document.createElementNS(svgNs, 'g') as SVGGElement
    const beamMixed = document.createElementNS(svgNs, 'g') as SVGGElement
    const chordUniform = document.createElementNS(svgNs, 'g') as SVGGElement
    const chordMixed = document.createElementNS(svgNs, 'g') as SVGGElement
    const n1 = document.createElementNS(svgNs, 'g') as SVGGElement
    const n2 = document.createElementNS(svgNs, 'g') as SVGGElement
    const n3 = document.createElementNS(svgNs, 'g') as SVGGElement
    const n4 = document.createElementNS(svgNs, 'g') as SVGGElement

    const index: MotifPaintIndex = {
      noteMap: new Map([
        ['n1', n1],
        ['n2', n2],
        ['n3', n3],
        ['n4', n4],
      ]),
      noteToChord: new Map([
        ['n1', chordUniform],
        ['n2', chordUniform],
        ['n3', chordMixed],
        ['n4', chordMixed],
      ]),
      chordToNoteIds: new Map([
        [chordUniform, ['n1', 'n2']],
        [chordMixed, ['n3', 'n4']],
      ]),
      noteToBeam: new Map([
        ['n1', beamUniform],
        ['n2', beamUniform],
        ['n3', beamMixed],
        ['n4', beamMixed],
      ]),
      beamToNoteIds: new Map([
        [beamUniform, ['n1', 'n2']],
        [beamMixed, ['n3', 'n4']],
      ]),
      noteToVoice: new Map(),
    }

    const colors = new Map([
      ['n1', { color: '#2b7a9b', headOnly: false }],
      ['n2', { color: '#2b7a9b', headOnly: false }],
      ['n3', { color: '#4f7356', headOnly: false }],
    ])
    let painted = applyPersistentMotifPaint(colors, createEmptyMotifPaintedState(), index)

    // Uniform chord & beam get motif paint
    expect(n1.classList.contains('fm-note-motif')).toBe(true)
    expect(n1.style.getPropertyValue('--fm-motif-color')).toBe('#2b7a9b')
    expect(chordUniform.classList.contains('fm-chord-motif')).toBe(true)
    expect(beamUniform.classList.contains('fm-beam-motif')).toBe(true)

    // Mixed chord & mixed beam stay neutral on shared geometry while owned note n3 gets colored
    expect(n3.classList.contains('fm-note-motif')).toBe(true)
    expect(n4.classList.contains('fm-note-motif')).toBe(false)
    expect(chordMixed.classList.contains('fm-chord-motif')).toBe(false)
    expect(beamMixed.classList.contains('fm-beam-motif')).toBe(false)

    // Active playback enters and releases n1 -> persistent motif paint must remain intact!
    let active = applyActiveHighlights(['n1'], new Set(), index, false)
    expect(n1.classList.contains('fm-note-active')).toBe(true)
    expect(n1.classList.contains('fm-note-motif')).toBe(true)
    active = applyActiveHighlights([], active, index, false)
    expect(n1.classList.contains('fm-note-active')).toBe(false)
    expect(n1.classList.contains('fm-note-motif')).toBe(true)
    expect(n1.style.getPropertyValue('--fm-motif-color')).toBe('#2b7a9b')

    // Clearing persistent paint removes all motif classes & variables
    painted = clearPersistentMotifPaint(painted, index)
    expect(n1.classList.contains('fm-note-motif')).toBe(false)
    expect(chordUniform.classList.contains('fm-chord-motif')).toBe(false)
    expect(beamUniform.classList.contains('fm-beam-motif')).toBe(false)
    expect(painted.noteColors.size).toBe(0)
  })
})
