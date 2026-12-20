// Independent exact-part recall for the six instrumental Hauptstimme scores.
// Only these pinned files use one staff per part and red lyrics as theme entries.
// https://github.com/MarkGotham/Hauptstimme/blob/9309b15c44b8e1e8c5ebce5b88173a16f72dd243/docs/annotation.md
// Count the target roster at each marked note, without credit for doublings.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { unzipSync, strFromU8 } from 'fflate'
import { JSDOM } from 'jsdom'

const { values, positionals } = parseArgs({ allowPositionals: true,
  options: { blinded: { type: 'boolean' }, details: { type: 'boolean' } },
})
const [scores, results] = positionals
assert(positionals.length === 2, 'Usage: node bench/annotations.mjs SCORES RESULTS [--blinded] [--details]')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const manifest = read(new URL('./sources.json', import.meta.url))
const names = ['Bach_BWV.1049_2', 'Schubert_D.485_1', 'Beethoven_Op.21_3',
  'Bruckner_WAB.105_3b_Trio', 'Beach_Op.32_2', 'Haydn_104_1']

function entries(doc, report) {
  const parts = [...doc.getElementsByTagName('part')]
  const roster = [...doc.getElementsByTagName('score-part')]
  assert.equal(parts.length, report.staves)
  assert.deepEqual(parts.map(p => p.id), roster.map(p => p.id))
  assert.equal(new Set(parts.map(p => p.id)).size, parts.length)
  for (const tag of doc.querySelectorAll('staves, staff')) assert.equal(Number(tag.textContent), 1)

  const bars = []
  const marks = new Map()
  for (const [block, part] of parts.entries()) {
    let divisions = 0
    let start = 0
    const measures = [...part.getElementsByTagName('measure')]
    assert.equal(measures.length, report.measures)
    for (const [i, m] of measures.entries()) {
      let cursor = 0
      let extent = 0
      let lastOnset = null
      const number = m.getAttribute('number')
      for (const e of m.children) {
        if (e.tagName === 'attributes') {
          divisions = Number(e.querySelector('divisions')?.textContent ?? divisions)
          continue
        }
        if (!['note', 'backup', 'forward'].includes(e.tagName)) continue
        const duration = Number(e.querySelector('duration')?.textContent ?? 0) * 480 / divisions
        assert(Number.isSafeInteger(duration) && duration >= 0)
        if (e.tagName === 'note') {
          const chord = e.querySelector('chord')
          if (!chord) lastOnset = cursor
          assert(lastOnset !== null)
          for (const lyric of e.getElementsByTagName('lyric')) {
            assert(lyric.getAttribute('color') === '#FF0000' && e.querySelector('pitch') && !e.querySelector('grace'))
            const tick = start + lastOnset
            assert(!marks.has(tick), 'Ambiguous simultaneous annotations')
            marks.set(tick, { number, tick, block, part: roster[block].querySelector('part-name').textContent,
              label: lyric.querySelector('text').textContent })
          }
          // A chord note shares its root onset and never advances the voice cursor.
          extent = Math.max(extent, lastOnset + duration)
          if (!chord) cursor += duration
        } else {
          lastOnset = null
          cursor += e.tagName === 'backup' ? -duration : duration
          assert(cursor >= 0)
          extent = Math.max(extent, cursor)
        }
      }
      assert(extent > 0)
      if (block === 0) bars.push({ number, start, extent })
      else assert.deepEqual({ number, start, extent }, bars[i])
      start += extent
    }
    assert.equal(start, report.shots.at(-1).end)
  }
  let previous = 0
  for (const shot of report.shots) {
    assert(shot.start === previous && shot.end > shot.start && bars.some(b => b.start === shot.start))
    assert(shot.blocks.every(b => Number.isInteger(b) && b >= 0 && b < parts.length))
    previous = shot.end
  }
  return [...marks.values()].sort((a, b) => a.tick - b.tick).map(mark => {
    const shot = report.shots.find(s => s.start <= mark.tick && mark.tick < s.end)
    return { ...mark, selected: shot.blocks.includes(mark.block), shotBlocks: shot.blocks }
  })
}

function summary(rows) {
  const hits = rows.filter(r => r.selected).length
  return { hits, entries: rows.length, exactPartRecall: hits / rows.length }
}

const all = []
for (const name of names) {
  const filename = name + '.mxl'
  const report = read(join(results, filename + '.json'))
  const bytes = readFileSync(join(scores, filename))
  const hash = createHash('sha256').update(bytes).digest('hex')
  assert.equal(hash, manifest.find(s => s.filename === filename)?.sha256)
  assert.equal(hash, report.input.sha256)
  assert.equal(report.id, filename)
  assert.equal(Boolean(report.input.blinded), Boolean(values.blinded), 'Check --blinded and result directory')
  const xml = unzipSync(bytes, { filter: f => f.name === 'score.xml' })['score.xml']
  const { window } = new JSDOM(strFromU8(xml), { contentType: 'application/xml' })
  const rows = entries(window.document, report)
  window.close()
  assert(rows.length > 0)
  console.log(JSON.stringify({ filename, ...summary(rows), rows: values.details ? rows : undefined }))
  all.push(...rows)
}
console.log(JSON.stringify({ total: summary(all), blinded: Boolean(values.blinded) }))
