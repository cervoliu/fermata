import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'

// One observation per boundary. The same handoff may be both a reversal
// and a row change. Keep the original reversal experiment out of the
// strictly-lower-turnover replay sample.
function rowStats(run) {
  const multi = run.boundaries.filter(b => b.kind !== 'cut' && b.snap?.rows >= 2)
  assert.equal(multi.length, run.summary.multiRow, 'Inconsistent row-change sampling')
  const count = test => multi.filter(b => test(b.snap)).length
  const audited = run.decisions.filter(d => d.instant)
  const baseline = new Map(multi.map(b => [b.tick, b]))
  const trials = run.alternatives.filter(a => {
    const b = baseline.get(a.tick)
    return b && b.reversePx <= 10
  })
  const improved = trials.filter(a => a.boundary?.kind !== 'cut'
    && (a.boundary?.snap?.rows ?? 0) < baseline.get(a.tick).snap.rows)
  return {
    mixed: count(s => s.out.length && s.in.length), fourPlus: count(s => s.rows >= 4),
    sixPlus: count(s => s.rows >= 6), halfOrMore: count(s => s.fraction >= 0.5),
    acrossExitEvents: count(s => s.soundingOut?.length), acrossEntryEvents: count(s => s.soundingIn?.length),
    acrossEvents: count(s => s.soundingOut?.length || s.soundingIn?.length),
    silentEvents: count(s => s.silentOut?.length || s.silentIn?.length),
    union24: count(s => s.unionPx >= 24), activeUnion24: count(s => s.activeUnionPx >= 24),
    activeBelow20: count(s => s.activeUnionPx !== null && s.activeUnionPx < 20),
    unmeasured: count(s => s.unionPx === null || s.activeUnionPx === null),
    stackMismatches: run.boundaries.filter(b => b.kind !== 'cut' && (b.snap?.rows ?? 0) !== b.handoffRows).length,
    audited: audited.length, previewDiff: audited.filter(d => d.instant.selectedRows !== baseline.get(d.tick).snap.rows).length,
    minTwo: audited.filter(d => d.instant.minRows >= 2).length,
    minTwoWithRoom: audited.filter(d => d.instant.minRows >= 2 && baseline.get(d.tick).snap.unionPx >= 24).length,
    lowerAvailable: audited.filter(d => d.instant.lowerPairs > 0).length,
    // Blank cells distinguish runs without --replay from zero improvements.
    trials: run.ablations && trials.length,
    improved: run.ablations && improved.length,
    cleared: run.ablations && improved.filter(a => (a.boundary?.snap?.rows ?? 0) < 2).length,
    moreCuts: run.ablations && improved.filter(a => a.summary.cuts > run.summary.cuts).length,
    moreReversals: run.ablations && improved.filter(a => a.summary.reversals > run.summary.reversals).length,
    noNetReduction: run.ablations && improved.filter(a => a.summary.instantRows >= run.summary.instantRows).length,
    lostCoverage: run.ablations && improved.filter(a => a.summary.coverage < run.summary.coverage).length,
    lostGuide: run.guide?.verified && run.ablations
      ? improved.filter(a => a.guideShown < run.guide.shown).length : null,
  }
}

const dirs = process.argv.slice(2)
assert(dirs.length, 'Usage: node bench/summary.mjs DIR [DIR ...] > results.csv')
const sources = JSON.parse(fs.readFileSync(new URL('./sources.json', import.meta.url), 'utf8'))
const rows = []
let revision, sampled
for (const dir of dirs) {
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
  assert(files.length, 'Empty result directory: ' + dir)
  for (const file of files) {
    const d = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
    revision ??= d.revision
    assert.deepEqual(d.revision, revision, 'Mixed planner revisions')
    sampled ??= d.summary.multiRow !== undefined
    assert.equal(sampled, d.summary.multiRow !== undefined, 'Mixed sampling versions')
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
        host: d.host.join('x'), bpm: d.input.bpm ?? '', staves: d.staves, measures: d.measures,
        ...s, ...(sampled ? rowStats(run) : {}),
        existing, expanded, unresolved: cuts.length - existing - expanded,
        scoreHash: d.scoreHash, plannerHash: revision.directorPlanner,
      })
    }
  }
}
const keys = Object.keys(rows[0])
console.log(keys.join(','))
for (const row of rows) console.log(keys.map(k => '"' + String(row[k] ?? '').replaceAll('"','""') + '"').join(','))
