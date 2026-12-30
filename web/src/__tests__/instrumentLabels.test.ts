import { describe, expect, it } from 'vitest'
import { classifyInstrumentId } from '../plugins/score-verovio/timemapIndex'

describe('classifyInstrumentId', () => {
  it.each([
    ['Zwei Piccoli', 'piccolo'],
    ['Vier Flöten.', 'flute'],
    ['Drei Hoboen.', 'oboe'],
    ['Englisches Horn', 'english_horn'],
    ['Bassklarinette in A', 'bass_clarinet'],
    ['Drei Klarinetten in C.', 'clarinet'],
    ['Contra-Fagott', 'contrabassoon'],
    ['Zwei Fagotte.', 'bassoon'],
    ['Vier Trompeten in B.', 'trumpet'],
    ['Drei Posaunen.', 'trombone'],
    ['Basstuba.', 'tuba'],
    ['Grosse Trommel.', 'percussion'],
    ['Erste Violinen.', 'violin_1'],
    ['Zweite Violinen.', 'violin_2'],
    ['Violen.', 'viola'],
    ['Violoncelle.', 'cello'],
    ['Bässe.', 'contrabass'],
  ])('reads German plural part name %s', (label, id) => {
    expect(classifyInstrumentId(label)).toBe(id)
  })
})
