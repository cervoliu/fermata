import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'

const dirs = process.argv.slice(2)
assert(dirs.length, 'Usage: node bench/summary.mjs DIR [DIR ...] > results.csv')
const sources = JSON.parse(fs.readFileSync(new URL('./sources.json', import.meta.url), 'utf8'))
const rows = []
let revision
for (const dir of dirs) {
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
  assert(files.length, 'Empty result directory: ' + dir)
  for (const file of files) {
    const d = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
    revision ??= d.revision
    assert.deepEqual(d.revision, revision, 'Mixed planner revisions')
    const source = sources.find(s => s.filename === d.id)
    if (source) assert.equal(d.input.sha256, source.sha256)
    const cases = [d, ...(d.automatic ? [d.automatic] : [])]
    for (const run of cases) {
      const s = run.summary
      const cuts = run.decisions.filter(c => c.reason !== 'move')
      assert.equal(cuts.length, s.cuts)
      assert.equal(run.shots.length - 1, s.boundaries)
      const existing = cuts.filter(c => c.bestAlt).length
      const expanded = cuts.filter(c => c.missingCandidate).length
      rows.push({
        group: path.basename(dir), score: d.id, mode: s.authored ? 'authored' : 'auto',
        host: d.host.join('x'), bpm: d.input.bpm ?? '', staves: d.staves,
        ...s, existing, expanded, unresolved: cuts.length - existing - expanded,
        scoreHash: d.scoreHash, plannerHash: revision.directorPlanner,
      })
    }
  }
}
const keys = Object.keys(rows[0])
console.log(keys.join(','))
for (const row of rows) console.log(keys.map(k => '"' + String(row[k] ?? '').replaceAll('"','""') + '"').join(','))
