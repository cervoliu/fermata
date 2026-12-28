import { createHash } from 'node:crypto'
import { withMotifCues } from './helpers/motifCues'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { SemanticTarget } from '../core/types'
import type { PartStaffMap } from '../plugins/score-verovio/timemapIndex'
import * as evidence from '../plugins/score-verovio/directorEvidence'
import { buildContinuousScoreProjection } from '../plugins/score-verovio/continuousScoreProjection'
import {
  createAcousticPrior, endpoint, exp2, log2Positive, RADIATION, resolveRadiation,
  type AcousticGroup, type AcousticNote,
} from '../plugins/score-verovio/directorAcousticSalience'
import {
  blocksToMask, buildGapEvidenceAndKnots, buildWorldXAtSec, DEFAULT_DIRECTOR_PARAMS,
  entranceAverage, evalAtomRateContinuous, evalAtomsReward, evalKnotMergedReward, generateTopMSubsetsExactOrGuided, maskToBlocks, planningTimeline,
  readabilityAtPx,
} from '../plugins/score-verovio/directorEvidence'
import {
  createSharedDpCaches, evaluateDagTransitionEdge, improvesPolish, planDirectedPresentation, runSemiMarkovDagDp, shotCfgBigKey,
} from '../plugins/score-verovio/directorPlanner'
import { buildOccurrencePassageModel, NOTE_FLAG_PROMINENCE, NOTE_FLAG_TIE_STOP, NOTE_FLAG_UNPITCHED } from '../plugins/score-verovio/occurrencePassageModel'
import { buildDefaultMeasureInkTable, createPlacementSolver } from '../plugins/score-verovio/placementSolver'
import {
  certifyThreePhaseTransition, computePlacementScreenY, verifyPlacementSubsetStrict,
} from '../plugins/score-verovio/staffMotion'
import { buildSyntheticSceneInkGeometry } from '../plugins/score-verovio/staffInkProfiles'
import { samplePresentationPlan } from '../plugins/score-verovio/trajectorySampler'

const sounds = ['strings.violin', 'wind.reed.oboe', 'brass.trumpet', 'drum.timpani']
function stage(lines: string[], hostH = 480, seconds = 4, tied = false) {
  const bars = lines[0].length
  const meter = { numerator: 4, denominator: 4, totalMeasures: bars }
  const parts = lines.map((_,i) => `<score-part id="P${i}"><part-name>Player</part-name>
    <score-instrument id="I${i}"><instrument-sound>${sounds[i % sounds.length]}</instrument-sound></score-instrument></score-part>`)
  const body = lines.map((line,i) => '<part id="P'+i+'">'+Array.from(line,(c,m) => {
    const pitch = c === '-' ? '<rest/>' : `<pitch><step>${c}</step><octave>${i === 3 ? 2 : 4}</octave></pitch>`
    const attrs = '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>'
    const tie = tied && i === 0 ? '<tie type="' + (m ? 'stop' : 'start') + '"/>' : ''
    const dyn = i >= 2 ? 'ff' : 'mp'
    return `<measure number="${m+1}">${m ? '' : attrs}<direction><direction-type><dynamics><${dyn}/></dynamics></direction-type></direction>
      <note>${pitch}<duration>4</duration>${tie}</note></measure>`
  }).join('')+'</part>')
  const musicXml = '<score-partwise><part-list>'+parts.join('')+'</part-list>'+body.join('')+'</score-partwise>'
  const projection = buildContinuousScoreProjection({musicXml,meter})
  const staffGeoms = lines.map((_,staffIdx) => {
    const topY = 1000 + 2100*staffIdx
    return { staffIdx, label:'Player', topY, bottomY:topY+720, centerY:topY+360, height:720, lineCount:5 }
  })
  const measureGeoms = Array.from({length:bars},(_,i) => ({
    mNum:i+1, printedLabel:String(i+1), svgId:'m'+i, left:i*4000, contentLeft:i*4000+100,
    right:(i+1)*4000, inkLeft:i*4000, inkRight:(i+1)*4000,
  }))
  const alignment = Array.from({length:bars+1},(_,i)=>({ tick:i*1920,m:i+1,beat:1,timeSec:i*seconds }))
  const inkTable = buildDefaultMeasureInkTable(staffGeoms,bars)
  const modelInput = {projection,meter,staffGeoms,measureGeoms,inkTable,
    alignment,durationSec:bars*seconds,globalDelayMs:0}
  const model = buildOccurrencePassageModel(modelInput)
  const view = {hostH,topPadPx:10,bottomPadPx:10,origWorldTopY:0,origWorldBottomY:lines.length*2100}
  const solver = createPlacementSolver({...view,staffGeoms,measureGeoms,inkTable,blocks:model.roster.blocks,
    medianStaffHeight:720,openingHeaderUnits:200})
  const world = buildWorldXAtSec(model)
  const tl = buildGapEvidenceAndKnots(model,solver,0,model.durationSec,world,DEFAULT_DIRECTOR_PARAMS)
  return { ...view,model,solver,meter,world,tl,inkTable,modelInput }
}

describe('Semantic motif hard clauses', () => {
  it.each<{ name: string; target: SemanticTarget; staves?: string[]; violin?: string; expected: number[][] }>([
    { name: 'ignores stale exact staves and keeps brass alternatives together',
      target: { families: ['brass'] }, staves: ['P0'], expected: [[2, 3]] },
    { name: 'requires the condensed woodwind staff without exact staves',
      target: { families: ['woodwinds'] }, expected: [[1]] },
    { name: 'requires violin I and condensed woodwinds without expanding the strings',
      target: { families: ['woodwinds', 'strings_high'], instruments: ['violin_1'] }, expected: [[0], [1]] },
    { name: 'requires both violin I and woodwinds in unison', violin: 'D',
      target: { families: ['woodwinds', 'strings_high'], instruments: ['violin_1'] }, expected: [[0], [1]] },
    { name: 'requires resting violin I while woodwinds sound', violin: '-',
      target: { families: ['woodwinds', 'strings_high'], instruments: ['violin_1'] }, expected: [[0], [1]] },
    { name: 'leaves ensemble unconstrained', target: { families: ['ensemble'] }, expected: [] },
  ])('$name', ({ target, staves, violin = 'C', expected }) => {
    const scene = stage([violin, 'D', 'E', 'F', 'G'])
    const model = buildOccurrencePassageModel(withMotifCues({
      ...scene.modelInput, rosterHash: 'current', motifStaffRosterHash: 'stale',
      partStaffMap: {
        byInstrument: new Map([['violin_1', [0]]]),
        byFamily: new Map([['brass', [3, 2, 3]], ['woodwinds', [1]], ['strings_high', [0, 4]]]),
      } as PartStaffMap,
      motifs: [{ id: 'm', code: 'a', name: 'cue', color: '#aaaaaa', description: '',
        occurrences: [{ id: 'c', staves, target, start: { m: 1 }, end: { m: 2 }, tickStart: 0, tickEnd: 1920 }] }],
    }))
    const { atoms } = buildGapEvidenceAndKnots(model, scene.solver, 0, model.durationSec, scene.world, DEFAULT_DIRECTOR_PARAMS)
    expect(atoms.length).toBeGreaterThan(0)
    for (const atom of atoms) {
      expect(atom.clauses.filter(c => c.source === 'motif').map(c => c.blocks)).toEqual(expected)
    }
  })
})

describe('Inline radiation and auditory excitation', () => {
  it('covers the full descriptive table and modern ordinary and articulated grids under 15 KB', () => {
    const source = readFileSync('src/plugins/score-verovio/directorAcousticSalience.ts','utf8')
    expect(Buffer.byteLength(source.split('// End of compact source tables.')[0])).toBeLessThan(15000)
    expect(Object.keys(RADIATION)).toHaveLength(22)
    expect(RADIATION['voice.soprano']).toBeDefined()
    expect(endpoint(RADIATION['strings.violin'][1],55,true).db).toBeCloseTo(64.968,1)
    let differences = 0
    for (const [,pp,ff] of Object.values(RADIATION)) for (const grid of [pp,ff]) {
      for (let i = 0; i < grid[1].length/4; i++) {
        const p = grid[0]+i, a = endpoint(grid,p,true), b = endpoint(grid,p,false)
        if (a.db !== b.db) differences++
        expect(Number.isFinite(a.alpha) && a.db > 0 && b.db > 0).toBe(true)
      }
    }
    expect(differences).toBeGreaterThan(0)
    expect(resolveRadiation('brass.trombone',0)).toHaveLength(2)
    expect(resolveRadiation('',73)).toEqual(['wind.flutes.flute'])
    expect(resolveRadiation('voice.tenor',0)).toEqual(['voice.soprano'])
    expect(resolveRadiation('strings.group',0)).toHaveLength(4)
    expect(resolveRadiation('',48)).toEqual(['drum.timpani'])
  })

  it('conserves octave-group mass and normalizes to active clusters with no tied re-attack', () => {
    const {model} = stage(['C','E','C','G'])
    const acoustic = createAcousticPrior(model.roster)
    const notes: AcousticNote[] = [60,64,72,43].map((midi,b)=>({b,midi,onTick:0,dyn:b===2?7:4,flags:0,sSec:0}))
    const trace: AcousticGroup[] = []
    const values = [...acoustic(notes,.3,3,trace)]
    expect(trace).toHaveLength(3)
    expect(trace.some(g=>g.shares.length===2)).toBe(true)
    for (const g of trace) {
      expect(g.shares.reduce((a,b)=>a+b,0)).toBeCloseTo(1,14)
      expect(g.shares.every(x=>x>=0)).toBe(true)
    }
    expect(values.reduce((a,b)=>a+b,0)).toBeCloseTo(3,12)
    const tied = notes.map(n=>({...n,flags:NOTE_FLAG_TIE_STOP}))
    expect([...acoustic(tied,0,3)]).toEqual(values)
    expect(acoustic(tied.map(n=>n.b===2?notes[2]:n),0,3)[2]).toBeGreaterThan(values[2])
    const noise = {...notes[0],midi:-1,flags:1}
    expect(acoustic([noise],0,1)[0]).toBeCloseTo(1,12)
  })

  it('splits one string section across divisi without manufacturing acoustic energy', () => {
    const { model } = stage(['C','C','G'])
    const { roster } = model
    const violin = roster.parts[0]
    const parts = new Map(roster.partById)
    parts.set(roster.parts[1].partId, { ...roster.parts[1], instrumentSound: violin.instrumentSound })
    const prior = createAcousticPrior({ ...roster, partById: parts })
    const line = { b:0, midi:67, dyn:5, flags:0, onTick:0, sSec:0 }
    const brass = { ...line, b:2, midi:72, dyn:7 }
    const one = [...prior([line,brass],0,2)]
    const groups: AcousticGroup[] = []
    const two = prior([line,{ ...line, b:1 },brass],0,2,groups)
    const [left, right] = groups[0].shares
    expect(left + right).toBe(1)
    expect(Math.abs(left - right)).toBeLessThanOrEqual(Number.EPSILON)
    expect(two[0]+two[1]).toBeCloseTo(one[0],1)
    expect(two[2]).toBeGreaterThan(two[0])
  })

  it('uses deterministic range reduction and repeatable quantized evidence', () => {
    for (const file of ['directorAcousticSalience','directorEvidence','directorPlanner']) {
      const source = readFileSync('src/plugins/score-verovio/'+file+'.ts','utf8')
      expect(source).not.toMatch(/Math\.(?:exp|log|pow)\w*\s*\(|\s\*\*\s/)
    }
    for (const x of [.01,.75,1,2,3.7,180,10000]) expect(exp2(log2Positive(x))/x).toBeCloseTo(1,8)
    const a = stage(['CEGC','E-DC','G--A']), b = stage(['CEGC','E-DC','G--A'])
    expect(a.tl.atoms.map(t=>t.v)).toEqual(b.tl.atoms.map(t=>t.v))
    for (const at of a.tl.atoms) for (const v of at.v) expect(Number.isInteger(v*16384)).toBe(true)
    expect(planDirectedPresentation(a)).toEqual(planDirectedPresentation(b))
  })
})

describe('Performance-time rests and spare height', () => {
  it('charges only the exact interior of long gaps, including one-sided grace', () => {
    const {tl} = stage(['C-C---C','---E---','-------'])
    const rest = (b:number) => tl.prefRest[tl.atoms.length*tl.B+b]
    for (const b of [0,1,2]) {
      const integral = tl.atoms.reduce((sum,at) => sum + at.excessRest[b] * at.dur, 0)
      expect(rest(b)).toBe(integral)
    }
    const charged = (b: number) => tl.atoms.filter(a => a.excessRest[b]).reduce((s,a) => s+a.dur, 0)
    expect(charged(0)).toBeCloseTo(12-2.9-2.6,12)
    expect(charged(1)).toBeCloseTo(24-2.9-2.6,12)
    expect(charged(2)).toBe(28)
    expect(rest(2)/charged(2)).toBeGreaterThan(rest(0)/charged(0))
    expect(tl.atoms.filter(a=>a.sSec>=4 && a.eSec<=8).every(a=>!a.excessRest[0])).toBe(true)
    expect(tl.atoms.filter(a=>a.sSec>=21.5 && a.eSec<=24).every(a=>!a.excessRest[0])).toBe(true)
    const priced = {...DEFAULT_DIRECTOR_PARAMS,lambdaBlank:1}
    for (const tier of priced.tiersPx) {
      expect(evalAtomsReward(tl,0,tl.atoms.length,blocksToMask([2]),tier,priced)).toBeCloseTo(-rest(2),10)
    }
  })

  it('retains sounding players and completes the remaining slot with exposed brass', () => {
    const {model,solver,tl} = stage(['CCCC','EEEE','GGGG','----'],205)
    const tier = 24, fixed = blocksToMask([0,1])
    const win = solver.worldWindowForXSpan(tl.knotX[0],tl.knotX[tl.K],solver.scaleForTier(tier))
    const [m] = generateTopMSubsetsExactOrGuided(model,tl,solver,0,tl.atoms.length,tier,win,
      fixed,DEFAULT_DIRECTOR_PARAMS,1,null,undefined,true)
    expect(maskToBlocks(m,tl.B)).toEqual([0,1,2])
    expect(solver.fitsFixed([0,1,2,3],solver.scaleForTier(tier),win)).toBe(false)
  })

  it('adds an emerging phrase while retaining both ongoing lines in the automatic plan', () => {
    const scene = stage(['C'.repeat(40),'E'.repeat(40),'-'.repeat(16)+'G'.repeat(8)+'-'.repeat(16)])
    const plan = planDirectedPresentation(scene)
    expect(plan.diagnostics).toEqual([])
    expect(plan.shots.every(s=>s.placement.blocks.includes(0) && s.placement.blocks.includes(1))).toBe(true)
    // With room to spare at full size the phrase's row may wait in place; it must show throughout.
    for (let t = 64; t < 96; t += .5) expect(samplePresentationPlan(plan,t).layout.opacity[2]).toBe(1)
  })

  it('swaps to an active ff line, returns after a long rest and stays safe at 60 Hz', () => {
    const scene = stage(['C'.repeat(36),'E'.repeat(10)+'-'.repeat(16)+'E'.repeat(10),
      '-'.repeat(10)+'G'.repeat(16)+'-'.repeat(10)],138)
    const {model,world,solver} = scene
    const plan = planDirectedPresentation(scene)
    expect(plan.diagnostics).toEqual([])
    // Two rows fit. Across the handover the drone yields while the ending and entering lines both show.
    expect(plan.shots.map(s=>s.placement.blocks)).toEqual([[0,1],[1,2],[0,2],[0,1]])
    expect(plan.shots.every(s=>s.transition.kind!=='cut')).toBe(true)
    for (let i = 0; i < model.durationSec*60; i++) {
      const t = i/60, f = samplePresentationPlan(plan,t)
      const ids = plan.blocks.filter(b=>f.layout.visible[b.startStaff]).map(b=>b.id)
      const win = solver.worldWindowForXSpan(world(t),world(t),f.scale)
      const placement = {...plan.shots[0].placement,layout:f.layout,offsetY:f.offsetY,scale:f.scale,staffPx:f.scale*720}
      if (!ids.length || !verifyPlacementSubsetStrict(placement,ids,win,solver,model.staffGeoms,plan.blocks).ok)
        throw Error('unsafe frame '+i)
    }
  })
})

describe('Anchored placement', () => {
  it('keeps exact surviving Y on drop, addition and replacement, rejecting impossible insertions', () => {
    const {model,solver,world} = stage(['CC','EE','GG','AA'])
    const scale = solver.scaleForTier(24), win = solver.worldWindowForXSpan(world(0),world(8),scale)
    const blocks = model.roster.blocks
    const full = solver.placeFixed([0,1,3],scale,win)!
    const drop = solver.placeFixedAnchored!([0,3],scale,win,full)!
    const add = solver.placeFixedAnchored!([0,1,3],scale,win,drop)!
    const swap = solver.placeFixedAnchored!([0,2,3],scale,win,add)!
    for (const [from,to] of [[full,drop],[drop,add],[add,swap]]) {
      expect(verifyPlacementSubsetStrict(to,to.blocks,win,solver,model.staffGeoms,blocks).ok).toBe(true)
      const sy = computePlacementScreenY(from,model.staffGeoms), target = computePlacementScreenY(to,model.staffGeoms)
      for (const b of from.blocks) if (to.blocks.includes(b)) expect(target[b]).toBe(sy[b])
      const cert = certifyThreePhaseTransition(from,to,0,8,solver,model.staffGeoms,blocks,world)
      expect(cert.valid).toBe(true)
      expect(cert.mode).toBe('inPlaceSwap')
      expect(cert.maxRetainedDispPx).toBe(0)
      expect(cert.t2).toBe(cert.t1)
    }
    const compact = solver.placeFixed([0,3],scale,win)!
    expect(solver.placeFixedAnchored!([0,1,3],scale,win,compact)).toBeNull()
  })
})

function geometry(scene: ReturnType<typeof stage>, height = 720) {
  const { model, inkTable } = scene
  const staffGeoms = model.staffGeoms.map(g => ({
    ...g, height, centerY:g.topY + height/2, bottomY:g.topY + height,
  }))
  return createPlacementSolver({ ...scene, inkTable, staffGeoms, blocks:model.roster.blocks,
    measureGeoms:model.measureGeoms, medianStaffHeight:height, openingHeaderUnits:200 })
}

describe('Director regression cases', () => {
  it('keeps GM 49 noise out of string pools alongside loud timpani and other percussion', () => {
    const { roster } = stage(['C','D','E','G']).model
    const prior = (gm:number) => {
      const parts = new Map(roster.partById)
      for (const p of roster.parts.slice(1,3)) {
        parts.set(p.partId,{ ...p, instrumentSound:'', midiProgram:gm })
      }
      return createAcousticPrior({ ...roster, partById:parts })
    }
    const drum = { b:1, midi:-1, dyn:3, onTick:0, flags:0, sSec:0 }
    const cymbal = { ...drum, b:2, midi:61, flags:NOTE_FLAG_UNPITCHED }
    const timpani = { ...drum, b:3, midi:42, dyn:7 }
    const violin = { ...drum, b:0, midi:67, dyn:5 }
    const noise = prior(49), single = prior(1)
    expect(noise([drum,timpani],0,2)[3]).toBeGreaterThan(.5)
    for (const notes of [[drum,timpani],[drum,cymbal,timpani,violin]]) {
      const trace: AcousticGroup[] = []
      expect([...noise(notes,0,3,trace)]).toEqual([...single(notes,0,3)])
      expect(trace).toHaveLength(notes.length === 2 ? 2 : 3)
      if (notes.length > 2) expect(trace[0].shares).toEqual([.5,.5])
    }
  })

  it('integrates a clipped entrance exactly regardless of subdivision', () => {
    for (const n of [1,4,16]) {
      const dt = 4/n
      const integral = (ready:number) => Array.from({length:n},(_,i) =>
        dt * entranceAverage(i*dt,(i+1)*dt,ready)).reduce((a,b)=>a+b,0)
      expect(integral(0)).toBe(4)
      expect(integral(1)).toBeCloseTo(4 + .6*36,12)
    }
    expect(entranceAverage(3,5,0)).toBe(.125)
    const { model, solver, world } = stage(['-C'])
    const credits = [1,4,16].map(n => {
      const extra = Array.from({length:n},(_,i) => 4 + 4*i/n)
      const tl = buildGapEvidenceAndKnots(model,solver,0,8,world,DEFAULT_DIRECTOR_PARAMS,extra)
      return tl.atoms.reduce((sum,at) => sum + at.dur * at.entry[0], 0)
    })
    for (const v of credits) expect(v).toBeCloseTo(credits[0],12)
  })

  it('discounts simultaneous unison entrances exactly once', () => {
    const {tl} = stage(['-C','-C','-C'])
    const at = tl.atoms.find(a => a.sSec === 4)!
    expect(at.numClusters).toBe(1)
    const params = DEFAULT_DIRECTOR_PARAMS
    const values = Array.from(at.v,(v,i)=>v + at.entry[i])
    const expected = (1-params.eta)*Math.max(...values) + params.eta*values.reduce((a,b)=>a+b,0)
    expect(evalAtomRateContinuous(at,[0,1,2],null,18,params)).toBeCloseTo(expected,12)
  })

  it('checks the wider explicit range on ordinary and anchored placements', () => {
    const scene = stage(['CC','EE'],200)
    scene.inkTable.topPad[2] = 6000
    const solver = geometry(scene), scale = solver.scaleForTier(18)
    const win = [100,3900] as const
    const anchor = solver.placeFixed([0,1],scale,win)!
    expect(anchor).toBeTruthy()
    expect(solver.placeFixed([0,1],scale,win,[0,1])).toBeNull()
    expect(solver.placeFixedAnchored!([0,1],scale,win,anchor,[0,1])).toBeNull()
  })

  it('keeps tier floors literal for fractional and non-binary staff sizes', () => {
    const scene = stage(['CC','EE'])
    for (const h of [613,701.3,719.9999999999993,723,809.7]) {
      const solver = geometry(scene,h)
      expect(solver.minFocusScale*h).toBeGreaterThanOrEqual(18)
      for (const tier of [18,24]) expect(solver.scaleForTier(tier)*h).toBeGreaterThanOrEqual(tier)
    }
  })

  it('retains a silent bridge between geometrically incompatible compulsory solos', () => {
    const scene = stage(['C---------','----------','---GGGGGGG'],145)
    for (let i=0; i<10; i++) {
      scene.inkTable.topPad[i*3] += 1000
      scene.inkTable.bottomPad[i*3+2] += 1000
    }
    const solver = geometry(scene), scale = solver.scaleForTier(18)
    const win = [0,40000] as const
    expect(solver.fitsFixed([0,2],scale,win)).toBe(false)
    for (const ids of [[0,1],[1,2]]) expect(solver.fitsFixed(ids,scale,win)).toBe(true)
    const plan = planDirectedPresentation({...scene,solver})
    expect(plan.diagnostics).toEqual([])
    const transitions = plan.motion!.flatMap(m=>m.transitions)
    expect(transitions.length).toBeGreaterThan(0)
    for (const tr of transitions) {
      expect(tr.retainedStaffMask.some(Boolean)).toBe(true)
      for (const t of [tr.t0,tr.t1,tr.t2,tr.t3]) {
        expect(Math.max(...samplePresentationPlan(plan,t).layout.opacity)).toBe(1)
      }
    }
    expect(plan.shots.some(s=>s.placement.blocks.includes(1))).toBe(true)
    const bridge = transitions.find(tr => tr.retainedStaffMask[1])
    expect(bridge).toBeDefined()
    for (const t of [bridge!.t0,bridge!.t1,bridge!.t2,bridge!.t3]) {
      expect(samplePresentationPlan(plan,t).layout.opacity[1]).toBe(1)
    }
  })

  it('preserves the ensemble around a mandatory singleton and a short ff substitution', () => {
    const scene = stage(['C'.repeat(40),'E'.repeat(40),'G'.repeat(14)+'-'.repeat(10)+'G'.repeat(16),
      '-'.repeat(16)+'A'+'-'.repeat(23)],190,3.2)
    const nt = scene.model.noteTable
    for (let i=0; i<nt.count; i++) if (!nt.blockIdx[i]) nt.flags[i] |= NOTE_FLAG_PROMINENCE
    const plan = planDirectedPresentation({...scene,params:{tiersPx:[24],beamWidth:1}})
    expect(plan.diagnostics).toEqual([])
    const visible = (t:number) => [...samplePresentationPlan(plan,t).layout.opacity]
    expect(visible(10)).toEqual([1,1,1,0])
    expect(visible(16*3.2)).toEqual([1,1,0,1])
    expect(visible(17*3.2)).toEqual([1,1,0,1])
    expect(visible(24*3.2)).toEqual([1,1,1,0])
    const swap = plan.motion!.flatMap(m=>m.transitions).find(t=>t.incomingStaffMask[3])!
    expect(swap.mode).toBe('inPlaceSwap')
    expect(swap.t3).toBeLessThanOrEqual(16*3.2)
  })

  it('finishes a required zoom glide before the new voice attacks', () => {
    const scene = stage(['C'.repeat(40),'E'.repeat(40),'-'.repeat(20)+'G'.repeat(20)],180)
    const nt = scene.model.noteTable
    for (let i=0; i<nt.count; i++) if (nt.blockIdx[i] < 2) nt.flags[i] |= NOTE_FLAG_PROMINENCE
    const plan = planDirectedPresentation({...scene,params:{tiersPx:[18,32],tauEvent:2,tauZoom:1}})
    const incoming = plan.motion!.flatMap(m=>m.transitions).find(t=>t.incomingStaffMask[2])!
    expect(incoming.mode).toBe('zoomGlide')
    expect(incoming.t3).toBeLessThanOrEqual(80)
    expect(samplePresentationPlan(plan,80).layout.opacity[2]).toBe(1)
  })
})

function mixedScene(lines: string[], hostH = 480) {
  const scene = stage(lines,hostH)
  const staffGeoms = scene.model.staffGeoms.map((g,i) => i ? g : {
    ...g, lineCount:3, height:360, centerY:g.topY+180, bottomY:g.topY+360,
  })
  const model = {...scene.model,staffGeoms}
  const solver = createPlacementSolver({...scene,staffGeoms,blocks:model.roster.blocks,
    measureGeoms:model.measureGeoms,medianStaffHeight:720,openingHeaderUnits:200})
  return {...scene,model,solver}
}

describe('Director soundness under changes of geometry and time partition', () => {
  it('polish accepts only a higher raw reward without extra motion', () => {
    const path = (weight:number, seconds:number) => ({
      edges: [{edgeWeight:weight,cert:{mode:'zoomGlide' as const,t0:0,t3:seconds}}],
    })
    const incumbent = path(100,2)
    expect(improvesPolish(incumbent,path(90,3))).toBe(false)
    expect(improvesPolish(incumbent,path(101,3))).toBe(true)
    expect(improvesPolish(incumbent,{edges:[...incumbent.edges,...path(101,3).edges]})).toBe(false)
  })

  it('keeps the hidden short staff out of tier scaling and enforces a visible short staff floor', () => {
    for (const height of [130,480]) {
      const scene = mixedScene(['--','CC','EE'],height)
      const {model,solver} = scene
      for (let i=0; i<model.noteTable.count; i++) model.noteTable.flags[i] |= NOTE_FLAG_PROMINENCE
      const plan = planDirectedPresentation(scene)
      expect(plan.diagnostics).toEqual([])
      expect(plan.shots[0].placement.blocks).toEqual([1,2])
      // Planned at the largest whole-pixel size the two rows allow.
      if (height === 130) {
        expect(plan.shots[0].placement.staffPx).toBeGreaterThanOrEqual(18)
        expect(plan.shots[0].placement.staffPx).toBeLessThan(24)
      } else {
        expect(plan.shots[0].placement.staffPx).toBeCloseTo(32,10)
      }
      expect(plan.shots[0].placement.scale).toBeLessThanOrEqual(solver.maxFocusScale)
      const short = solver.placeFixed([0],solver.scaleForTier(18),[100,3900])!
      expect(short.scale*360).toBeGreaterThanOrEqual(18)
      expect(short.scale).toBeLessThanOrEqual(solver.maxFocusScale)
      expect(solver.fit(0,1,[0])!.scale*360).toBeGreaterThanOrEqual(18)
    }
    const {solver} = stage(['C'],62.05)
    const fixed = solver.placeFixed([0],solver.scaleForTier(18),[100,3900])!
    expect(fixed.requiredHeight).toBe(1682)
    expect(solver.fit(0,0,[0])?.scale).toBe(fixed.scale)
  })

  it('bounds the upshift by the static destination and accepts a profitable downshift', () => {
    // Tall ink in one bar holds every shot whose window reaches it below 32 px.
    function solve(tallBar: number, cut: number, allowStatic: boolean) {
      const scene = stage(['C'.repeat(16)])
      scene.inkTable.topPad[tallBar] += 12000
      const solver = geometry(scene)
      const {model,world} = scene
      const params = {...DEFAULT_DIRECTOR_PARAMS,tauEvent:0,tauZoom:0,lambdaMotion:0}
      const tl = buildGapEvidenceAndKnots(model,solver,0,64,world,params,[cut])
      const mask = blocksToMask([0])
      const cands = Array.from({length:tl.K+1},(_,k) => tl.knotSec[k]===cut || k===tl.K ? [{mask}] : [])
      const dp = runSemiMarkovDagDp(cands,model,tl,solver,world,params,allowStatic ? tl.K : tl.K-1,
        createSharedDpCaches(),1,false,false)
      const at = (px: number) => evalAtomsReward(tl,0,tl.atoms.length,mask,px,params)
      return {dp,at}
    }
    const {dp:up,at} = solve(0,24,false)
    expect(up.ok).toBe(true)
    const [small,big] = up.edges.map(e => e.toConfig.px)
    expect(small).toBeLessThan(32)
    expect(big).toBe(32)
    expect(up.totalObjective).toBeLessThanOrEqual(at(32) + 1e-10)
    // A static shot is held to the smaller size throughout, so the upshift still wins.
    expect(solve(0,24,true).dp.totalObjective).toBeCloseTo(up.totalObjective,10)
    const {dp:down,at:downAt} = solve(15,12,true)
    expect(down.edges.map(e => e.toConfig.px)).toEqual([32,small])
    expect(down.totalObjective).toBeGreaterThan(downAt(small))
    expect(down.edges.at(-1)?.cert.mode).toBe('zoomGlide')
  })

  it('retains the connected bridge across dense form knots', () => {
    const scene = stage(['C'.repeat(20)+'-'.repeat(180),'-'.repeat(200),'-'.repeat(60)+'G'.repeat(140)],145,.2)
    for (let i=0; i<200; i++) {
      scene.inkTable.topPad[3*i] += 1000
      scene.inkTable.bottomPad[3*i+2] += 1000
    }
    const form = Array.from({length:55},(_,i)=>({id:String(i),label:'',shortLabel:'',key:'',color:'',subs:[],
      mStart:21+i,mEnd:21+i,tickStart:(20+i)*1920,tickEnd:(21+i)*1920}))
    const plan = planDirectedPresentation({...scene,solver:geometry(scene),form})
    expect(plan.diagnostics).toEqual([])
    // The silent bridge carries the swap; afterwards it may leave, since it never sounds.
    expect(plan.shots.map(s=>s.placement.blocks).slice(0,2)).toEqual([[0,1],[1,2]])
    expect(plan.shots.slice(2).every(s=>!s.placement.blocks.includes(0))).toBe(true)
    const motions = plan.motion!.flatMap(m=>m.transitions)
    expect(motions[0].retainedStaffMask[1]).toBe(1)
    expect(motions[0].t3).toBeLessThanOrEqual(12)
  })

  it('includes a third bar touching the expanded explicit window in both placement checks', () => {
    const scene = stage(['CCC','EEE'],200)
    scene.inkTable.topPad[4] = 6000
    const win = [100,3900] as const, ids = [0,1]
    for (const hostH of [200,480]) {
      const solver = geometry({...scene,hostH}), scale = solver.scaleForTier(18)
      const anchor = solver.placeFixed(ids,scale,win)!
      expect(anchor).toBeTruthy()
      const ordinary = solver.placeFixed(ids,scale,win,[0,1])
      const anchored = solver.placeFixedAnchored!(ids,scale,win,anchor,[0,1])
      if (hostH===200) {
        expect(ordinary).toBeNull()
        expect(anchored).toBeNull()
      } else {
        expect(ordinary?.worldWindow).toEqual([0,8000])
        for (const p of [ordinary,anchored]) if (p) {
          expect(p.seqRange).toEqual([0,2])
          expect(verifyPlacementSubsetStrict(p,ids,p.worldWindow,solver,scene.model.staffGeoms,scene.model.roster.blocks).ok).toBe(true)
        }
      }
    }
  })

  it('keeps break pressure unchanged when an intervening attack is subdivided', () => {
    const {model,solver,world} = stage(['---------','---------','G-----GGG','---A-----'])
    const totals = [1,2,8,32].map(n=>{
      const times = Array.from({length:n-1},(_,i)=>12+.6*(i+1)/n)
      const tl = buildGapEvidenceAndKnots(model,solver,0,36,world,DEFAULT_DIRECTOR_PARAMS,times)
      expect(tl.breaks).toContainEqual([4,24])
      return tl.prefRest[tl.atoms.length*tl.B+2]
    })
    expect(totals[0]).toBeGreaterThan(600)
    for (const t of totals) expect(Math.abs(t-totals[0])).toBeLessThan(1e-12)
  })

  function fadeScores({model,solver,world}: ReturnType<typeof stage>, reverse: boolean) {
    const scale = solver.scaleForTier(18), win = solver.worldWindowForXSpan(world(0),world(8),scale)
    const from = solver.placeFixed([0,1],scale,win)!
    const to = solver.placeFixedAnchored!([0,2],scale,win,from)!
    const config = (p: typeof from,id:number) => ({id,placement:p,mask:blocksToMask(p.blocks),px:18,
      scale,screenY:computePlacementScreenY(p,model.staffGeoms),posKey:String(id)})
    const start = reverse ? 4 : 3.4
    const left = config(from,1), right = config(to,2)
    return [1,2,8,32,64,'single' as const].map(n=>{
      const extra = n === 'single' ? [4.05] : Array.from({length:n-1},(_,i)=>4+.6*(i+1)/n)
      const times = [3.4,4,4.6,5.2,...extra]
      const tl = buildGapEvidenceAndKnots(model,solver,0,8,world,DEFAULT_DIRECTOR_PARAMS,times)
      const score = () => evaluateDagTransitionEdge(reverse ? right : left,reverse ? left : right,start,8,tl,
        tl.knotAtomIdx[tl.knotSec.indexOf(start)],tl.atoms.length,solver,model,world,DEFAULT_DIRECTOR_PARAMS)
      const edge = score()
      expect(edge.valid).toBe(true)
      expect(edge.cert.mode).toBe('inPlaceSwap')
      expect(reverse ? edge.cert.t1 : edge.cert.t3).toBeCloseTo(4.6,12)
      for (const at of tl.atoms) if (at.sSec>=4 && at.sSec<4.6) {
        at.entry[2]=0
        at.entrySlope[2]=0
      }
      const without = score().transReward
      return {credit:edge.transReward-without, reward:edge.transReward, without}
    })
  }

  function expectInvariant(scores: ReturnType<typeof fadeScores>) {
    for (const key of ['credit','reward','without'] as const) {
      const values = scores.map(s=>s[key])
      expect(Math.max(...values)-Math.min(...values),key).toBeLessThan(1e-12)
    }
  }

  it('integrates moving fade entrance credit independently of attack subdivisions', () => {
    const scene = stage(['CC','C-','-E'])
    const scores = fadeScores(scene,false)
    expect(scores[0].credit).toBeCloseTo(98.987142857143,10)
    expectInvariant(scores)
    expectInvariant(fadeScores(scene,true))
  })

  it.each(['in','out'])('splits a changing unison leader during fade-%s', direction => {
    const scores = fadeScores(stage(['CC','C-','-C']),direction === 'out')
    expectInvariant(scores)
    if (direction === 'in') expect(scores[0].credit).toBeCloseTo(5.283409160240,10)
  })

  it.each(['in','out'])('preserves tied-unison credit across rebuilt fade-%s partitions', direction => {
    const scene = stage(['CC','C-','-C'], 480, 4, true)
    expect([...scene.model.noteTable.flags]).toEqual([0,NOTE_FLAG_TIE_STOP,0,0])
    const scores = fadeScores(scene, direction === 'out')
    expectInvariant(scores)
    expect(scores[0].credit).toBeCloseTo(direction === 'in' ? 5.283409160240 : 5.402497748005, 10)
  })

  it('ends the attack once when the pulse endpoint and a cut coincide within 1e-12', () => {
    const {model,solver,world} = stage(['CC','C-','-C'], 480, 4, true)
    const totals = [0,-5e-13,5e-13].map(offset => {
      const params = {...DEFAULT_DIRECTOR_PARAMS, evidenceTimes:[4.6 + offset,4.8]}
      const tl = buildGapEvidenceAndKnots(model,solver,0,8,world,params)
      const tail = tl.atoms.find(a => a.sSec < 4.7 && a.eSec > 4.7)!
      const value = tail.entry[2] + (4.7-tail.sSec-tail.dur/2)*tail.entrySlope[2]
      expect(value).toBeCloseTo((2 - .7/2 + .95) * DEFAULT_DIRECTOR_PARAMS.entryWeight, 11)
      // A nearby decision must preserve both the pulse and its exact end.
      const planned = buildGapEvidenceAndKnots(model,solver,0,8,world,params,[4.6 + offset])
      const next = planned.atoms.find(a => a.sSec < 4.7 && a.eSec > 4.7)!
      expect(next.entry[2] + (4.7-next.sSec-next.dur/2)*next.entrySlope[2]).toBeCloseTo(value, 12)
      return tl.atoms.reduce((sum,a) => sum + a.dur*a.entry[2], 0)
    })
    expect(Math.max(...totals)-Math.min(...totals)).toBeLessThan(1e-12)
  })

  // Intercept only the raw event sort, before the public observation pass.
  function withRawCut<T>(t: number, build: () => T) {
    const sort = Array.prototype.sort
    let injections = 0
    const spy = vi.spyOn(Array.prototype, 'sort').mockImplementation(function (this: unknown[], compare) {
      const first = this[0]
      if (first && typeof first === 'object' && 'isKnot' in first && 't' in first) {
        this.push({ t, isKnot: false })
        injections++
      }
      return sort.call(this, compare)
    })
    try {
      const result = build()
      expect(injections).toBe(1)
      return result
    } finally {
      spy.mockRestore()
    }
  }

  it.each(['-C', '-E'])('preserves the complete edge and entrance credit near pulse and phase ends for %s', line => {
    const {model,solver,world} = stage(['CC','C-',line], 480, 4, true)
    const params = DEFAULT_DIRECTOR_PARAMS
    const scale = solver.scaleForTier(18), win = solver.worldWindowForXSpan(world(0),world(8),scale)
    const from = solver.placeFixed([0,1],scale,win)!
    const to = solver.placeFixedAnchored!([0,2],scale,win,from)!
    const config = (placement: typeof from, id: number) => ({
      id, placement, mask:blocksToMask(placement.blocks), px:18, scale,
      screenY:computePlacementScreenY(placement,model.staffGeoms),
    })
    const left = config(from,1), right = config(to,2)
    for (const start of [3.4,3.3]) {
      const build = (knots: number[] = []) =>
        buildGapEvidenceAndKnots(model,solver,0,8,world,params,[start,4,5.2,...knots])
      const base = build()
      const score = (raw: typeof base) => {
        expect(raw.atoms.every(a=>a.dur > 0)).toBe(true)
        expect(raw.atoms.some(a=>a.sSec === 4.6)).toBe(true)
        const integral = raw.atoms.reduce((s,a)=>s+a.dur*a.entry[2],0)
        const tl = planningTimeline(raw)
        const a0 = tl.knotAtomIdx[tl.knotSec.indexOf(start)], end = tl.atoms.length
        const settled = (until: number) => evalAtomsReward(tl,a0,until,right.mask,18,params)
        const objective = () => {
          const edge = evaluateDagTransitionEdge(left,right,start,8,tl,a0,end,solver,model,world,params)
          expect(edge.valid).toBe(true)
          expect(edge.cert.t3).toBeCloseTo(start + 1.2, 12)
          return edge.transReward + (settled(end) - settled(edge.transEndAtomIdx)) - edge.cost
        }
        const reward = objective()
        for (const a of tl.atoms) {
          a.entry[2] = 0
          a.entrySlope[2] = 0
        }
        const without = objective()
        return {integral,reward,without,credit:reward-without}
      }
      const rows = [score(base)]
      expect(rows[0].integral).toBeGreaterThan(line === '-E' ? 80 : 9)
      for (const offset of [-5e-13,0,5e-13]) {
        const t = (start === 3.4 ? 4.6 : 4.5) + offset
        const raw = withRawCut(t,build)
        expect(raw.knotSec).toEqual(base.knotSec)
        if (start === 3.4) expect(raw.atoms.map(a=>a.sSec)).toEqual(base.atoms.map(a=>a.sSec))
        rows.push(score(raw))
        const forced = build([t])
        expect(forced.knotSec.includes(t)).toBe(true)
        rows.push(score(forced))
      }
      for (const key of ['integral','reward','without','credit'] as const) {
        const values = rows.map(r=>r[key])
        expect(Math.max(...values)-Math.min(...values),key).toBeLessThan(1e-12)
      }
    }
  })

  it.each([18,32])('integrates both sides of a short phase overlap at tier %i', tier => {
    const {model,solver,world} = stage(['CC','CC','CC'])
    const params = DEFAULT_DIRECTOR_PARAMS
    const config = (tierPx: number, ids: number[]) => {
      const scale = solver.scaleForTier(tierPx)
      const placement = solver.placeFixed(ids,scale,solver.worldWindowForXSpan(world(0),world(8),scale))!
      return {id:ids.length,placement,px:tierPx,scale,mask:blocksToMask(ids),
        screenY:computePlacementScreenY(placement,model.staffGeoms)}
    }
    const from = config(18,[0,1,2]), to = config(tier,[0,1])
    const score = (cuts: number[]) => {
      const tl = planningTimeline(buildGapEvidenceAndKnots(model,solver,0,8,world,params,cuts))
      for (const t of cuts) expect(tl.knotSec.includes(t)).toBe(true)
      const edge = evaluateDagTransitionEdge(from,to,0,8,tl,0,tl.atoms.length,solver,model,world,params)
      expect(edge.valid).toBe(true)
      const settled = (a: number) => evalAtomsReward(tl,0,a,to.mask,tier,params)
      return {cert:edge.cert, reward:edge.transReward + (settled(tl.atoms.length) - settled(edge.transEndAtomIdx)) - edge.cost}
    }
    const {cert,reward} = score([])
    expect(cert.t2).toBeGreaterThan(cert.t1)
    for (const t of [cert.t1,cert.t2]) {
      const cuts = [t-5e-13,t,t+5e-13]
      for (const variant of [[cuts[0]],[cuts[2]],cuts]) {
        expect(Math.abs(score(variant).reward-reward)).toBeLessThan(1e-12)
      }
    }
  })

  it('keeps an interior sliver of a sustained motif from creating a spurious decision', () => {
    const {model,solver,world} = stage(['CC','C-','-E'])
    const cue = {id:'cue', perfTickStart:0, perfTickEnd:3840,
      seqStart:0, seqEnd:1, weight:1, requirementBlockSets:[[0,1]]}
    for (const t of [4.6-5e-13,4.6+5e-13]) {
      const tl = buildGapEvidenceAndKnots({...model,cues:[cue]},solver,0,8,world,DEFAULT_DIRECTOR_PARAMS,[t])
      const sliver = tl.atoms.find(a=>a.sSec === Math.min(t,4.6))!
      expect(sliver.eSec).toBe(Math.max(t,4.6))
      expect(sliver.clauses.some(c=>c.source === 'motif')).toBe(true)
      expect(tl.knotSec.includes(t)).toBe(true)
      expect(tl.knotSec.includes(4.6)).toBe(false)
    }
  })

  it('keeps the rest charge and decay on the score grid beside a decision', () => {
    const {model,solver,world} = stage(['CCCC','C--C','-EEE'])
    const build = (cuts: number[]) => buildGapEvidenceAndKnots(model,solver,0,16,world,DEFAULT_DIRECTOR_PARAMS,cuts)
    const base = build([])
    for (const t of [4+2.9,12-2.6,8]) {
      for (const offset of [-5e-13,5e-13]) {
        const cut = t+offset
        for (const tl of [withRawCut(cut,()=>build([])),build([cut])]) {
          expect(tl.atoms.some(a=>a.sSec === t)).toBe(true)
          for (const key of ['prefV','prefRest','prefSoundDur'] as const) {
            const last = (x: typeof tl) => x[key].slice(-x.B)
            last(tl).forEach((v,b)=>expect(Math.abs(v-last(base)[b])).toBeLessThan(1e-12))
          }
        }
      }
    }
  })

  it('keeps physical scores and clusters independent of mandatory, ceiling and motif knots', () => {
    const {model,solver,world,tl} = stage(['CCCC-----','-C------C','---G-----','----A---G'])
    const cue = {id:'cue', perfTickStart:1234, perfTickEnd:6765,
      seqStart:0, seqEnd:3, weight:1, requirementBlockSets:[[0,1]]}
    const build = (m = model, params = DEFAULT_DIRECTOR_PARAMS, cuts: number[] = []) =>
      buildGapEvidenceAndKnots(m,solver,0,m.durationSec,world,params,cuts)
    for (const other of [
      build(model,DEFAULT_DIRECTOR_PARAMS,[1.23,4.51,9.125,12.04,20.001,29.25]),
      build(model,{...DEFAULT_DIRECTOR_PARAMS,maxKnotDurSec:.31}),
      build({...model,cues:[cue]}),
    ]) {
      expect(other.knotSec).not.toEqual(tl.knotSec)
      expect(other.breaks).toEqual(tl.breaks)
      for (const a of other.atoms) {
        const mid = a.sSec + a.dur/2
        const parent = tl.atoms.find(x => x.sSec <= mid && mid < x.eSec)!
        expect(a.v).toEqual(parent.v)
        expect(a.clusterId).toEqual(parent.clusterId)
        expect(a.excessRest).toEqual(parent.excessRest)
        expect(a.entrySlope).toEqual(parent.entrySlope)
      }
    }
  })

  it('keeps decision times and the complete plan hash under internal evidence refinement', () => {
    const scene = stage(['CCCC-----','-C------C','---G-----','----A---G'], 165)
    const {tl,model,solver,world} = scene
    const evidenceTimes = tl.atoms.flatMap(a => Array.from({length:31},(_,i) => a.sSec + a.dur*(i+1)/32))
    const params = {...DEFAULT_DIRECTOR_PARAMS,evidenceTimes}
    const fine = buildGapEvidenceAndKnots(model,solver,0,model.durationSec,world,params)
    expect(fine.atoms.length).toBe(tl.atoms.length*32)
    expect(fine.knotSec).toEqual(tl.knotSec)
    const coarse = planningTimeline(tl)
    function check(timeline: typeof tl) {
      const reduced = planningTimeline(timeline)
      expect(reduced.knotSec).toEqual(coarse.knotSec)
      expect(reduced.knotAtomIdx).toEqual(coarse.knotAtomIdx)
      expect(reduced.prefRest).toEqual(coarse.prefRest)
      expect(reduced.nextSound).toEqual(coarse.nextSound)
      expect(reduced.prevSound).toEqual(coarse.prevSound)
      for (const [i,v] of reduced.prefV.entries()) expect(Math.abs(v-coarse.prefV[i])).toBeLessThan(1e-12)
      for (const [i, {entry, ...state}] of reduced.atoms.entries()) {
        const {entry: expected, ...other} = coarse.atoms[i]
        expect(state).toEqual(other)
        for (const [b,v] of entry.entries()) expect(Math.abs(v-expected[b])).toBeLessThan(1e-12)
      }
    }
    check(fine)
    const hash = (plan: ReturnType<typeof planDirectedPresentation>) => createHash('sha256')
      .update(JSON.stringify(plan, (_,v) => ArrayBuffer.isView(v)
        ? [v.constructor.name, Buffer.from(v.buffer,v.byteOffset,v.byteLength).toString('base64')]
        : typeof v === 'number' ? Buffer.from(new Float64Array([v]).buffer).toString('base64') : v)).digest('hex')
    const plan = planDirectedPresentation(scene)
    expect(plan.shots.length).toBeGreaterThan(1)
    expect(hash(planDirectedPresentation({...scene,params}))).toBe(hash(plan))

    // Replace the builder at its public boundary. None of its derived
    // arrays are rebuilt by the test, so stale indexes cannot hide a bug.
    const split = (raw: typeof tl) => {
      const atoms = raw.atoms.flatMap(a => Array.from({length:32}, (_,i) => {
        const sSec = a.sSec + a.dur*i/32, eSec = i===31 ? a.eSec : a.sSec + a.dur*(i+1)/32
        const dur = eSec - sSec, dt = sSec - a.sSec + (dur - a.dur)/2
        return { idx:a.idx*32+i, sSec, eSec, dur, seq:a.seq, x0:world(sSec), x1:world(eSec),
          v:a.v.slice(), sounding:a.sounding.slice(), clusterId:a.clusterId.slice(), numClusters:a.numClusters,
          entry:a.entry.map((v,b)=>v+dt*a.entrySlope[b]), entrySlope:a.entrySlope.slice(),
          excessRest:a.excessRest.slice(), clauses:structuredClone(a.clauses) }
      }))
      return {...raw, atoms, knotAtomIdx:raw.knotAtomIdx.map(i=>i*32)}
    }
    check(split(tl))
    const build = evidence.buildGapEvidenceAndKnots
    const spy = vi.spyOn(evidence,'buildGapEvidenceAndKnots').mockImplementation((...args)=>split(build(...args)))
    try {
      expect(hash(planDirectedPresentation(scene))).toBe(hash(plan))
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it.each([[18,.73],[32,.73],[18,3.91],[32,3.91]])('integrates a unison leader change at tier %i and time %f', (tier,crossing) => {
    const {model,solver,world} = stage(['CC','CC','CC'])
    const params = DEFAULT_DIRECTOR_PARAMS
    const config = (tierPx:number, ids:number[]) => {
      const scale = solver.scaleForTier(tierPx)
      const placement = solver.placeFixed(ids,scale,solver.worldWindowForXSpan(world(0),world(8),scale))!
      return {id:ids.length,placement,px:tierPx,scale,mask:blocksToMask(ids),
        screenY:computePlacementScreenY(placement,model.staffGeoms)}
    }
    const from = config(18,[0,1,2]), to = config(tier,[0,1])
    const rows = [1,2,8,32,'single' as const].map(n => {
      const times = n==='single' ? [.65] : Array.from({length:n-1},(_,i)=>.6+3.4*(i+1)/n)
      const tl = buildGapEvidenceAndKnots(model,solver,0,8,world,params,[.6,4,...times])
      for (const t of times) expect(tl.knotSec.includes(t)).toBe(true)
      const k = tl.knotSec.indexOf(.6), end = tl.knotSec.indexOf(4)
      for (const at of tl.atoms) {
        at.v.set([1,.5,.1])
        at.entry.fill(0)
        at.entrySlope.fill(0)
        if (at.sSec>=.6 && at.sSec<4) {
          at.entry[1] = .5 + .125*(crossing - at.sSec - at.dur/2)
          at.entrySlope[1] = -.125
        }
      }
      const reward = evalAtomsReward(tl,tl.knotAtomIdx[k],tl.knotAtomIdx[end],to.mask,18,params)
      // The excess over the sustained voice is a triangle up to the intersection.
      const width = crossing - .6
      const exact = (1-params.eta)*(3.4+.125*width*width/2) + params.eta*3.4*(2+.125*(crossing-2.3))
      expect(Math.abs(reward-exact)).toBeLessThan(1e-14)
      let merged = 0
      for (let i=k; i<end; i++) {
        const [music, blank] = evalKnotMergedReward(tl,i,to.mask,params)
        merged += readabilityAtPx(18,params)*music - blank
      }
      const edge = evaluateDagTransitionEdge(from,to,0,8,tl,0,tl.atoms.length,solver,model,world,params)
      expect(edge.valid).toBe(true)
      expect(edge.cert.mode).toBe(tier===18 ? 'fixedZoomGlide' : 'zoomGlide')
      expect(edge.cert.t1).toBeLessThan(.73)
      expect(edge.cert.t2).toBeGreaterThan(.73)
      expect(edge.cert.t3).toBeLessThan(3.91)
      const head = evalAtomsReward(tl,0,edge.transEndAtomIdx,to.mask,tier,params)
      return {reward, merged, head, transition:edge.transReward}
    })
    for (const key of ['reward','merged','head','transition'] as const) {
      const values = rows.map(row=>row[key])
      expect(Math.max(...values)-Math.min(...values),key).toBeLessThan(1e-14)
    }
  })

  it.each(['retained','fading','close pair'])('isolates %s crossings within one fade', kind => {
    const {model,solver,world} = stage(['CC','CC','CC'])
    const scale = solver.scaleForTier(18), win = solver.worldWindowForXSpan(world(0),world(8),scale)
    const from = solver.placeFixed(kind === 'retained' ? [0,1] : [0],scale,win)!
    const to = solver.placeFixedAnchored!([0,1,2],scale,win,from)!
    const config = (p: typeof from,id:number) => ({id,placement:p,mask:blocksToMask(p.blocks),px:18,
      scale,screenY:computePlacementScreenY(p,model.staffGeoms),posKey:String(id)})
    const rewards = [1,32,128].map(n=>{
      const times = Array.from({length:n+1},(_,i)=>4+.6*i/n)
      const tl = buildGapEvidenceAndKnots(model,solver,0,8,world,DEFAULT_DIRECTOR_PARAMS,times)
      for (const at of tl.atoms) if (at.sSec>=4 && at.sSec<4.6) {
        expect([...at.clusterId]).toEqual([0,0,0])
        // In the mixed case H(u)F overtakes 1 and drops back below it
        // inside the last 1/16 of the fade. Both bracket endpoints lose.
        const close = kind === 'close pair'
        at.v.set(kind === 'fading' ? [.1,.9,1] : [1,close ? .9995 : .9,.1])
        at.entrySlope[1] = close ? -.05 : -.5
        at.entry[1] = at.entrySlope[1]*(at.sSec+at.dur/2-4.6)
      }
      const edge = evaluateDagTransitionEdge(config(from,1),config(to,2),4,8,tl,
        tl.knotAtomIdx[tl.knotSec.indexOf(4)],tl.atoms.length,solver,model,world,DEFAULT_DIRECTOR_PARAMS)
      expect(edge.valid).toBe(true)
      expect(edge.cert.t3).toBeCloseTo(4.6,12)
      return edge.transReward
    })
    expect(Math.max(...rewards)-Math.min(...rewards)).toBeLessThan(1e-12)
  })
})

describe('Hard-clause grazing at a swap', () => {
  it('joins equivalent OR sets only across consecutive atoms and keeps exact cue ends', () => {
    const { model, solver, world } = stage(['CC', 'C-', '-E'])
    const params = DEFAULT_DIRECTOR_PARAMS
    const scale = solver.scaleForTier(18), win = solver.worldWindowForXSpan(world(0), world(8), scale)
    const from = solver.placeFixed([0,1], scale, win)!
    const to = solver.placeFixedAnchored!([0,2], scale, win, from)!
    const config = (placement: typeof from, id: number) => ({
      id, placement, mask: blocksToMask(placement.blocks), px: 18, scale,
      screenY: computePlacementScreenY(placement, model.staffGeoms),
    })
    const start = 2.8000000000014
    const points = [4, 4 + 6e-13, 4 + 8e-13, 4 + 1.4e-12]
    const cue = (i: number, blocks: number[]) => ({
      id: String(i), perfTickStart: 1920+i, perfTickEnd: 1921+i,
      seqStart: 1, seqEnd: 1, weight: 1, requirementBlockSets: [blocks],
    })
    for (const middle of [[2,1], [2,0], [2], []]) {
      const cues = [cue(0, [1,2]), cue(2, [1,2])]
      if (middle.length) cues.push(cue(1, middle))
      const input = { ...model, cues, secAtPerfTick: (tick: number) => points[tick-1920] ?? model.secAtPerfTick(tick) }
      const tl = buildGapEvidenceAndKnots(input, solver, 0, 8, world, params, [start, ...points, points[3]+5e-13])
      expect(tl.atoms.find(a => a.sSec === points[3])!.clauses).toEqual([])
      const edge = evaluateDagTransitionEdge(config(from, 1), config(to, 2), start, 8, tl,
        tl.knotAtomIdx[tl.knotSec.indexOf(start)], tl.atoms.length, solver, input, world, params)
      expect(edge.valid).toBe(!middle.includes(1))
    }
  })

  it.each(['unique', 'prominence', 'motif'] as const)('keeps %s feasibility independent of forced cuts', source => {
    for (const tied of [false, true]) {
      const scene = stage([source === 'unique' ? 'C-' : 'CC', 'C-', '-E'], 480, 4, tied)
      const { solver, world } = scene
      const cue = { id: 'incoming', perfTickStart: 1920, perfTickEnd: 3840,
        seqStart: 1, seqEnd: 1, weight: 1, requirementBlockSets: [[2]] }
      const model = { ...scene.model, cues: source === 'motif' ? [cue] : [] }
      const notes = model.noteTable
      if (source === 'prominence') notes.flags[notes.blockIdx.indexOf(2)] |= NOTE_FLAG_PROMINENCE
      const params = DEFAULT_DIRECTOR_PARAMS
      const scale = solver.scaleForTier(18), win = solver.worldWindowForXSpan(world(0), world(8), scale)
      const from = solver.placeFixed([0,1], scale, win)!
      const to = solver.placeFixedAnchored!([0,2], scale, win, from)!
      const config = (placement: typeof from, id: number) => ({
        id, placement, mask: blocksToMask(placement.blocks), px: 18, scale,
        screenY: computePlacementScreenY(placement, model.staffGeoms),
      })
      const left = config(from, 1), right = config(to, 2)
      for (const start of [2.8000000000014, 2.8000000000008, 2.79]) {
        const t3 = start + .6 + .6
        const valid = t3 - 4 <= 1e-12
        for (const cut of [undefined, 4 + 5e-13, t3 - 5e-13, 4 - 5e-13, t3 + 5e-13]) {
          const knots = cut === undefined ? [start] : [start, cut]
          const raw = buildGapEvidenceAndKnots(model, solver, 0, 8, world, params, knots)
          for (const tl of [raw, planningTimeline(raw)]) {
            for (const t of knots) expect(tl.knotSec.includes(t)).toBe(true)
            for (const at of tl.atoms) {
              expect(at.clauses.some(c => c.source === source && c.blocks.includes(2))).toBe(at.sSec >= 4)
            }
            const a0 = tl.knotAtomIdx[tl.knotSec.indexOf(start)]
            const edge = evaluateDagTransitionEdge(left, right, start, 8, tl, a0, tl.atoms.length,
              solver, model, world, params)
            expect(edge.cert.t3).toBe(t3)
            expect(edge.valid).toBe(valid)
            const candidates = Array.from(tl.knotSec, (t, i) => t === start ? [left] : i === tl.K ? [right] : [])
            const dp = runSemiMarkovDagDp(candidates, model, tl, solver, world, params, tl.K - 1,
              createSharedDpCaches(), 1, false, false)
            expect(dp.ok).toBe(valid)
            if (dp.ok) expect(dp.edges.map(e => e.cert.mode)).toEqual(['hold', 'inPlaceSwap'])
          }
        }
      }
    }
  })
})

describe('Motion across a destination knot', () => {
  const start = 2.8000000000014
  const finish = start + .6 + .6
  const params = DEFAULT_DIRECTOR_PARAMS
  const outgoing = { id: 'opening', perfTickStart: 0, perfTickEnd: 960,
    seqStart: 0, seqEnd: 0, weight: 1, requirementBlockSets: [[1]] }

  function swap(kind: 'unique' | 'prominence' | 'motif' | 'or' | 'free' | 'disjoint', tied = false) {
    const scene = stage([kind === 'unique' ? 'C-' : 'CC', 'C-', '-E'], 480, 4, tied)
    const { solver, world } = scene
    const cues = [outgoing]
    if (kind === 'motif' || kind === 'or') cues.push({ ...outgoing, id: 'incoming',
      perfTickStart: 1920, perfTickEnd: 3840, seqStart: 1, seqEnd: 1,
      requirementBlockSets: [kind === 'or' ? [2,1] : [2]] })
    const points = [4-7e-13, 4-1e-13, 4+1e-13, 4+7e-13]
    if (kind === 'disjoint') {
      for (const i of [0, 2]) cues.push({ ...outgoing, id: 'pulse'+i, perfTickStart: 1919+i,
        perfTickEnd: 1920+i, seqStart: 0, seqEnd: 1, requirementBlockSets: [[2]] })
    }
    const model = { ...scene.model, cues, secAtPerfTick: (tick: number) =>
      (kind === 'disjoint' ? points[tick-1919] : undefined) ?? scene.model.secAtPerfTick(tick) }
    const notes = model.noteTable
    if (kind === 'prominence') notes.flags[notes.blockIdx.indexOf(2)] |= NOTE_FLAG_PROMINENCE
    const scale = solver.scaleForTier(18), win = solver.worldWindowForXSpan(world(0), world(8), scale)
    const from = solver.placeFixed([0,1], scale, win)!
    const to = solver.placeFixedAnchored!([0,2], scale, win, from)!
    const config = (placement: typeof from, id: number) => ({ id, placement, scale, px: 18,
      mask: blocksToMask(placement.blocks), screenY: computePlacementScreenY(placement, model.staffGeoms) })
    const left = config(from, 1), right = config(to, 2)
    const timeline = (cuts: number[], end = 8) =>
      buildGapEvidenceAndKnots(model, solver, 0, end, world, params, [start, ...cuts])
    const edge = (tl: ReturnType<typeof timeline>, end: number, geometry = solver) =>
      evaluateDagTransitionEdge(left, right, start, end, tl, tl.knotAtomIdx[tl.knotSec.indexOf(start)],
        tl.knotAtomIdx[tl.knotSec.indexOf(end)], geometry, model, world, params)
    const solve = (tl: ReturnType<typeof timeline>, ends: number[],
      last: Pick<typeof right, 'mask'> = right, carry = false, limit = 8) => {
      const candidates = Array.from(tl.knotSec, (t, i) =>
        t === start ? [left] : i === tl.K ? [last] : ends.includes(t) ? [right] : [])
      return runSemiMarkovDagDp(candidates, model, tl, solver, world, { ...params, maxLookbackSec: limit },
        tl.K, createSharedDpCaches(), 1, false, carry)
    }
    return { timeline, edge, solve, right, solver, world }
  }

  it.each(['unique', 'prominence', 'motif', 'or'] as const)('rejects a %s violation through the physical finish', kind => {
    for (const tied of [false, true]) {
      const { timeline, edge, solve } = swap(kind, tied)
      for (const end of [8, 4-5e-13, 4, 4+5e-13, finish-5e-13, finish, finish+5e-13]) {
        const cuts = end === 8 ? [] : [end]
        const raw = timeline(cuts)
        for (const tl of [raw, planningTimeline(raw)]) {
          expect(tl.knotSec.includes(end)).toBe(true)
          const direct = edge(tl, end)
          expect(direct.cert).toMatchObject({ valid: true, mode: 'inPlaceSwap', t3: finish })
          expect(direct.valid).toBe(false)
          expect(edge(tl, 8).valid).toBe(false)
          expect(solve(tl, cuts).ok).toBe(false)
        }
      }
    }
  })

  it('checks the gap end and the incoming ink through the overhang', () => {
    const { timeline, edge, solver, world } = swap('free')
    expect(edge(timeline([], 4), 4).valid).toBe(false)
    const tl = timeline([4])
    expect(edge(tl, 4).valid).toBe(true)
    const window = vi.fn(solver.worldWindowForXSpan)
    const blocked = { ...solver, worldWindowForXSpan: window, topHeadroomForWindow: () => 1e6 }
    expect(edge(tl, 4, blocked).valid).toBe(false)
    expect(window).toHaveBeenCalledWith(world(start+.6), world(finish), solver.scaleForTier(18))
  })

  it('allows only the same placement to hold until the previous motion ends', () => {
    const { timeline, solve, right, edge } = swap('free')
    const mid = finish - 5e-13
    const tl = timeline([4, mid, finish])
    const merged = solve(tl, [])
    const split = solve(tl, [4], right, false, 4)
    expect(merged.ok && split.ok).toBe(true)
    expect(split.edges.map(e => e.cert.mode)).toEqual(['hold', 'inPlaceSwap', 'hold'])
    expect(split.edges[1].cert.t3).toBeGreaterThan(split.edges[1].t1)
    expect(split.edges[2].toConfig).toBe(split.edges[1].toConfig)
    expect(edge(tl, 4).transEndAtomIdx).toBe(edge(tl, 8).transEndAtomIdx)
    expect(split.totalObjective).toBeCloseTo(merged.totalObjective, 12)
    const next = { mask: blocksToMask([0,1,2]) }
    // No shortcut from start to 8. A second fade may start exactly at t3.
    for (const end of [4, mid, finish]) {
      expect(solve(tl, [end], next, false, 4).ok).toBe(end === finish)
    }
  })

  it('accepts two separate sub-tolerance requirements on either side of the destination knot', () => {
    const { solve, timeline, edge } = swap('disjoint')
    const raw = timeline([4])
    for (const tl of [raw, planningTimeline(raw)]) {
      const misses = tl.atoms.filter(a => a.clauses.some(c => c.blocks.includes(2)))
      expect(misses).toHaveLength(2)
      expect(misses[0].eSec).toBeLessThan(misses[1].sSec)
      expect(misses.every(a => a.dur > 0 && a.dur < 1e-12)).toBe(true)
      expect(misses[0].dur + misses[1].dur).toBeGreaterThan(1e-12)
      expect(edge(tl, 4).valid && edge(tl, 8).valid).toBe(true)
      expect(solve(tl, [4], undefined, false, 4).ok).toBe(true)
    }
  })

  it('preserves the pending finish across carry holds on sub-picosecond knots', () => {
    const { solve, timeline, edge } = swap('disjoint')
    const tl = timeline([4, finish-5e-13, finish])
    expect(edge(tl, 4).valid).toBe(true)
    const next = { mask: blocksToMask([0,1,2]) }
    const dp = solve(tl, [4], next, true, 4)
    expect(dp.ok).toBe(true)
    expect(dp.edges.some(e => e.cert.t3 > e.t1)).toBe(true)
    expect(dp.edges.some(e => e.t0 > 4 && e.t0 < finish)).toBe(true)
    let until = 0
    for (const e of dp.edges) {
      if (e.t0 < until) {
        expect(e.cert.mode).toBe('hold')
        expect(e.fromConfig).toBe(e.toConfig)
      } else if (e.cert.mode !== 'hold') until = e.cert.t3
    }
  })

  function trumpetScene() {
    const scene = stage(['CCCCCCCCCCCC', 'C-----------', 'E-----------', 'GGGGGGGGGGGG'], 155)
    const rosterHash = createHash('sha256').update(scene.model.roster.canonicalText).digest('hex').slice(0, 16)
    const model = buildOccurrencePassageModel(withMotifCues({ ...scene.modelInput, rosterHash, motifStaffRosterHash: rosterHash,
      motifs: [{ id: 'm', code: 'a', name: 'cue', color: '#aaaaaa', description: 'Opening trumpet', prototypeId: 'c',
        occurrences: [{ id: 'c', staves: ['P2'], start: { m: 1 }, end: { m: 2 }, tickStart: 0, tickEnd: 1920,
          role: 'exposition', target: { families: ['brass'] } }] }] }))
    expect(model.cues[0].requirementBlockSets).toEqual([[2]])
    const geometry = { ...scene.modelInput, blocks: model.roster.blocks, medianStaffHeight: 720,
      familyByBlock: model.roster.familyByBlock }
    const inkGeometry = buildSyntheticSceneInkGeometry({ ...geometry, coarse: scene.inkTable })
    const solver = createPlacementSolver({ ...scene, ...geometry, inkGeometry, openingHeaderUnits: 200 })
    return { ...scene, model, solver }
  }

  it('keeps the opening trumpet fully opaque until the authored shot starts', () => {
    const scene = trumpetScene()
    const plan = planDirectedPresentation({ ...scene, direction: {
      schemaVersion: 2, staffRosterHash: scene.model.rosterHash,
      shots: [{ id: 'next', start: { m: 2 }, end: { m: 13 }, primary: ['P0', 'P3'], fill: 'none' }],
    } })
    expect(plan.diagnostics).toEqual([])
    expect(plan.shots.map(s => s.source)).toEqual(['auto', 'authored'])
    expect(plan.motion?.flatMap(r => r.transitions)).toMatchObject([{ t0: 4 }])
    for (let frame = 0; frame < 240; frame++) {
      const { layout } = samplePresentationPlan(plan, frame / 60)
      expect(layout.visible[2]).toBe(1)
      expect(layout.opacity[2]).toBe(1)
    }
  })

  it('diagnoses a cut when the preceding authored shot has no room for a mandatory entrance', () => {
    const scene = trumpetScene()
    const plan = planDirectedPresentation({ ...scene, direction: {
      schemaVersion: 2, staffRosterHash: scene.model.rosterHash,
      shots: [{ id: 'intro', start: { m: 1 }, end: { m: 1, beat: 2 }, primary: ['P0', 'P3'], fill: 'none' }],
    } })
    expect(plan.diagnostics.map(d => d.code)).toEqual(['NO_FEASIBLE_TRANSITION'])
    expect(plan.shots[1].transition.kind).toBe('cut')
    for (let frame = 60; frame < 240; frame++) {
      expect(samplePresentationPlan(plan, frame / 60).layout.opacity[2]).toBe(1)
    }
  })

  it('reports search exhaustion for the five-bar exact-staff conflict', () => {
    const scene = stage(['CCCCC', 'C----', '-EEEE'], 104, 4, false)
    const model = buildOccurrencePassageModel(withMotifCues({ ...scene.modelInput, rosterHash: 'fixture', motifStaffRosterHash: 'fixture',
      motifs: [[0,9600], [0,1344], [1920,9600]].map(([tickStart,tickEnd], i) => ({
        id: String(i), code: String(i), name: 'cue', color: '', description: '',
        occurrences: [{ id: String(i), staves: ['P'+i], start: {m: i === 2 ? 2 : 1}, end: {m: i === 1 ? 1 : 5},
          tickStart, tickEnd, role: 'exposition', target: { families: [] } }],
      })) }))
    expect(model.cues.map(c => c.requirementBlockSets)).toEqual([[[1]], [[0]], [[2]]])
    expect(model.secAtPerfTick(1344)).toBe(2.800000000745058)
    expect(model.secAtPerfTick(1920)).toBe(4)
    const plan = planDirectedPresentation({ ...scene, model })
    expect(plan.diagnostics.map(d => d.code)).toEqual(['SEARCH_LIMIT_REACHED'])
    expect(plan.motion?.flatMap(run => run.transitions)).toEqual([])
    expect(plan.shots).toHaveLength(1)
    expect(plan.shots[0]).toMatchObject({ startSec: 0, endSec: 20, placement: { blocks: [0,1,2] } })
    expect(plan.shots[0].placement.staffPx).toBeCloseTo(12.11976, 5)
  })
})

describe('Position and window reuse', () => {
  it('keeps adjacent shot starts distinct at and above the 16-bit knot limit', () => {
    const mask = blocksToMask([0, 63])
    for (const end of [65536, 0xffffffff]) {
      expect(shotCfgBigKey(65534, end, mask)).not.toBe(shotCfgBigKey(65535, end, mask))
    }
  })

  it('matches direct certification at both duration guards and adjacent endpoints', () => {
    const { model, solver, world, tl } = stage(['CC','CC','CC'])
    const params = DEFAULT_DIRECTOR_PARAMS
    const start = 3.4
    const cfg = (blocks: number[], tierPx: number) => {
      const scale = solver.scaleForTier(tierPx)
      const placement = solver.placeFixed(blocks, scale, solver.worldWindowForXSpan(world(0), world(8), scale))!
      return { id: 1, mask: blocksToMask(blocks), placement, px: tierPx, scale,
        screenY: computePlacementScreenY(placement, model.staffGeoms) }
    }
    const from = cfg([0,1], 18)
    for (const to of [from, cfg([0,2], 18), cfg([0,2], 24), cfg([0,1], 32), cfg([2], 24)]) {
      const evaluate = (end: number, timing?: { totalTrans: number; finish: number }) =>
        evaluateDagTransitionEdge(from, to, start, end, tl, 0, tl.atoms.length, solver, model, world, params, timing)
      const timing = { totalTrans: 0, finish: start }
      const horizon = evaluate(8, timing)
      expect(horizon).toStrictEqual(evaluate(8))
      const physical = certifyThreePhaseTransition(from.placement, to.placement, start, 8, solver,
        model.staffGeoms, model.roster.blocks, world, { skipGeometryCheck: true })
      expect(timing.totalTrans).toBe(physical.t3 - physical.t0)
      for (const boundary of [physical.t3 - 1e-9, horizon.cert.t3]) {
        for (const delta of [-5e-13, 0, 5e-13]) {
          const end = Math.max(start, boundary + delta)
          expect(evaluate(end, { totalTrans: 0, finish: start })).toStrictEqual(evaluate(end))
          if (end === start) continue
          // Force an intermediate destination and a final hold. Neither
          // the opening nor the transition may skip the destination.
          const axis = buildGapEvidenceAndKnots(model, solver, 0, Math.min(8, end + start), world, params, [start, end])
          const candidates = Array.from(axis.knotSec, (t, i) =>
            t === start ? [from] : t === end || i === axis.K ? [to] : [])
          const solve = (caches: ReturnType<typeof createSharedDpCaches>) =>
            runSemiMarkovDagDp(candidates, model, axis, solver, world, { ...params, maxLookbackSec: start + 1e-14 },
              axis.K, caches, 1, true, false)
          const cached = solve(createSharedDpCaches())
          expect(cached).toStrictEqual(solve({ ...createSharedDpCaches(), transCache: undefined }))
          if (horizon.valid && end >= horizon.cert.t3) {
            expect(cached.ok).toBe(true)
            expect(cached.edges.map(e => e.t1)).toEqual([start, end, axis.knotSec[axis.K]])
          }
        }
      }
    }
  })

  it('shares a gap context only for the same solver and exact pair of coordinates', () => {
    const { model, solver, tl } = stage(['CC','EE'])
    const prepare = vi.fn(solver.prepareWindowContext)
    const first = { ...solver, prepareWindowContext: prepare }
    const second = { ...first }
    const win: [number, number] = [100, 3900]
    const generate = (s: typeof first, w: [number, number]) =>
      generateTopMSubsetsExactOrGuided(model, tl, s, 0, tl.atoms.length, 18,
        w, blocksToMask([]), DEFAULT_DIRECTOR_PARAMS, 2)
    expect(generate(first, win)).toEqual(generate(first, [...win]))
    expect(prepare).toHaveBeenCalledTimes(1)
    generate(second, win)
    win[0] += 5e-13
    generate(first, win)
    win[1] += 5e-13
    generate(first, win)
    expect(prepare).toHaveBeenCalledTimes(4)
  })
})

describe('Audit must-fix regressions', () => {
  it('smoothly transitions into a below-min authored shot after an opening motif and syncs transition bounds', () => {
    const scene = stage(['CCCCCCCCCCCC', 'C-----------', 'E-----------', 'GGGGGGGGGGGG', 'AAAAAAAAAAAA'], 155, 4)
    const rosterHash = createHash('sha256').update(scene.model.roster.canonicalText).digest('hex').slice(0, 16)
    const model = buildOccurrencePassageModel(withMotifCues({
      ...scene.modelInput, rosterHash, motifStaffRosterHash: rosterHash,
      motifs: [{ id: 'm', code: 'a', name: 'cue', color: '#aaaaaa', description: 'Opening trumpet', prototypeId: 'c',
        occurrences: [{ id: 'c', staves: ['P2'], start: { m: 1 }, end: { m: 2 }, tickStart: 0, tickEnd: 1920,
          role: 'exposition', target: { families: ['brass'] } }] }],
    }))
    const geometry = { ...scene.modelInput, blocks: model.roster.blocks, medianStaffHeight: 720, familyByBlock: model.roster.familyByBlock }
    const inkGeometry = buildSyntheticSceneInkGeometry({ ...geometry, coarse: scene.inkTable })
    const solver = createPlacementSolver({ ...scene, ...geometry, inkGeometry, openingHeaderUnits: 200 })
    const plan = planDirectedPresentation({
      ...scene, model, solver,
      direction: { schemaVersion: 2, staffRosterHash: rosterHash,
        shots: [{ id: 'next', start: { m: 2 }, end: { m: 13 }, primary: ['P0', 'P1', 'P3', 'P4'], fill: 'none' }] },
    })
    expect(plan.diagnostics.map(d => d.code)).toEqual(['DIRECTION_PRIMARY_BELOW_MIN'])
    expect(plan.shots[1].transition.kind).toBe('move')
    const tr = plan.motion![0].transitions[0]
    expect(plan.shots[1].transition.startSec).toBe(tr.t0)
    expect(plan.shots[1].transition.endSec).toBe(tr.t3)
    expect(tr.t3).toBeGreaterThan(tr.t0)
  })

  it('polishes resting staves out of coalesced holds longer than maxLookbackSec', () => {
    const scene = stage([
      'C'.repeat(30),
      'E'.repeat(9) + '-'.repeat(21),
      '-'.repeat(16) + 'A'.repeat(14),
      ...Array.from({ length: 8 }, () => '-'.repeat(30)),
    ], 120, 4)
    const nt = scene.model.noteTable
    for (let i = 0; i < nt.count; i++) if (nt.blockIdx[i] === 0) nt.flags[i] |= NOTE_FLAG_PROMINENCE
    // Only two rows fit, and swaps are prohibitive, so one coalesced hold spans all 120 s.
    const plan60 = planDirectedPresentation({ ...scene, params: { maxLookbackSec: 60, tauSwap: 500 } })
    const plan150 = planDirectedPresentation({ ...scene, params: { maxLookbackSec: 150, tauSwap: 500 } })
    expect(plan60.shots).toHaveLength(1)
    expect(plan60.shots.map(s => s.placement.blocks)).toEqual(plan150.shots.map(s => s.placement.blocks))
    expect(plan60.shots[0].placement.blocks).toEqual([0, 2])
  })
})

