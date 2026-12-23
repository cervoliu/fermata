import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildContinuousScoreProjection } from '../plugins/score-verovio/continuousScoreProjection'
import {
  createAcousticPrior, endpoint, exp2, log2Positive, RADIATION, resolveRadiation, TABLE_I,
  type AcousticGroup, type AcousticNote,
} from '../plugins/score-verovio/directorAcousticSalience'
import {
  blocksToMask, buildGapEvidenceAndKnots, buildWorldXAtSec, DEFAULT_DIRECTOR_PARAMS,
  entranceAverage, evalAtomRateContinuous, evalAtomsReward, generateTopMSubsetsExactOrGuided, maskToBlocks,
} from '../plugins/score-verovio/directorEvidence'
import {
  createSharedDpCaches, evaluateDagTransitionEdge, improvesPolish, planDirectedPresentation, runSemiMarkovDagDp,
} from '../plugins/score-verovio/directorPlanner'
import { buildOccurrencePassageModel, NOTE_FLAG_PROMINENCE, NOTE_FLAG_TIE_STOP, NOTE_FLAG_UNPITCHED } from '../plugins/score-verovio/occurrencePassageModel'
import { buildDefaultMeasureInkTable, createPlacementSolver } from '../plugins/score-verovio/placementSolver'
import {
  certifyThreePhaseTransition, computePlacementScreenY, verifyPlacementSubsetStrict,
} from '../plugins/score-verovio/staffMotion'
import { samplePresentationPlan } from '../plugins/score-verovio/trajectorySampler'

const sounds = ['strings.violin', 'wind.reed.oboe', 'brass.trumpet', 'drum.timpani']
function stage(lines: string[], hostH = 480, seconds = 4) {
  const bars = lines[0].length
  const meter = { numerator: 4, denominator: 4, totalMeasures: bars }
  const parts = lines.map((_,i) => `<score-part id="P${i}"><part-name>Player</part-name>
    <score-instrument id="I${i}"><instrument-sound>${sounds[i]}</instrument-sound></score-instrument></score-part>`)
  const body = lines.map((line,i) => '<part id="P'+i+'">'+Array.from(line,(c,m) => {
    const pitch = c === '-' ? '<rest/>' : `<pitch><step>${c}</step><octave>${i === 3 ? 2 : 4}</octave></pitch>`
    const attrs = '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>'
    const dyn = i >= 2 ? 'ff' : 'mp'
    return `<measure number="${m+1}">${m ? '' : attrs}<direction><direction-type><dynamics><${dyn}/></dynamics></direction-type></direction>
      <note>${pitch}<duration>4</duration></note></measure>`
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
  const model = buildOccurrencePassageModel({projection,meter,staffGeoms,measureGeoms,inkTable,
    alignment,durationSec:bars*seconds,globalDelayMs:0})
  const view = {hostW:1560,hostH,topPadPx:10,bottomPadPx:10,origWorldTopY:0,origWorldBottomY:lines.length*2100}
  const solver = createPlacementSolver({...view,staffGeoms,measureGeoms,inkTable,blocks:model.roster.blocks,
    medianStaffHeight:720,gutterWidth:160,openingHeaderUnits:200})
  const world = buildWorldXAtSec(model)
  const tl = buildGapEvidenceAndKnots(model,solver,0,model.durationSec,world,DEFAULT_DIRECTOR_PARAMS)
  return { ...view,model,solver,meter,world,tl,inkTable }
}

describe('Inline radiation and auditory excitation', () => {
  it('covers the full descriptive table and modern ordinary and articulated grids under 15 KB', () => {
    const source = readFileSync('src/plugins/score-verovio/directorAcousticSalience.ts','utf8')
    expect(Buffer.byteLength(source.split('// End of compact source tables.')[0])).toBeLessThan(15000)
    expect(Object.keys(TABLE_I)).toHaveLength(40)
    expect(Object.keys(RADIATION)).toHaveLength(22)
    expect(RADIATION['voice.soprano']).toBeDefined()
    expect(TABLE_I.Trumpet_modern).toEqual([112,74,107,83])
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
    for (const tier of DEFAULT_DIRECTOR_PARAMS.tiersPx) {
      expect(evalAtomsReward(tl,0,tl.atoms.length,blocksToMask([2]),tier,DEFAULT_DIRECTOR_PARAMS))
        .toBeCloseTo(-rest(2)*DEFAULT_DIRECTOR_PARAMS.lambdaBlank,10)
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
    expect(plan.shots.some(s=>s.transition.incoming.includes(2) && !s.transition.outgoing.length)).toBe(true)
    expect(plan.shots.every(s=>s.placement.blocks.includes(0) && s.placement.blocks.includes(1))).toBe(true)
    expect(samplePresentationPlan(plan,72).layout.opacity[2]).toBe(1)
  })

  it('swaps to an active ff line, returns after a long rest and stays safe at 60 Hz', () => {
    const scene = stage(['C'.repeat(36),'E'.repeat(10)+'-'.repeat(16)+'E'.repeat(10),
      '-'.repeat(10)+'G'.repeat(16)+'-'.repeat(10)],138)
    const {model,world,solver} = scene
    const plan = planDirectedPresentation(scene)
    expect(plan.diagnostics).toEqual([])
    expect(plan.shots.map(s=>s.placement.blocks)).toEqual([[0,1],[0,2],[0,1]])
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
    measureGeoms:model.measureGeoms, medianStaffHeight:height, gutterWidth:160, openingHeaderUnits:200 })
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
    measureGeoms:model.measureGeoms,medianStaffHeight:720,gutterWidth:160,openingHeaderUnits:200})
  return {...scene,model,solver}
}

describe('Director soundness under changes of geometry and time partition', () => {
  it('rejects worse raw reward after duty repricing, even when the trial beats the priced total', () => {
    const path = (weight:number, seconds:number, price:number) => ({
      totalObjective: weight - price * seconds,
      edges: [{edgeWeight:weight,cert:{mode:'zoomGlide' as const,t0:0,t3:seconds}}],
    })
    const incumbent = path(100,2,15), worse = path(90,3,0)
    expect(worse.totalObjective).toBeGreaterThan(incumbent.totalObjective)
    expect(improvesPolish(incumbent,worse,4)).toBe(false)
    expect(improvesPolish(incumbent,path(101,3,0),4)).toBe(true)
    expect(improvesPolish(incumbent,path(101,5,0),4)).toBe(false)
    expect(improvesPolish(incumbent,{edges:[...incumbent.edges,...worse.edges]},6)).toBe(false)
  })

  it('keeps the hidden short staff out of tier scaling and enforces a visible short staff floor', () => {
    for (const height of [130,480]) {
      const scene = mixedScene(['--','CC','EE'],height)
      const {model,solver} = scene
      for (let i=0; i<model.noteTable.count; i++) model.noteTable.flags[i] |= NOTE_FLAG_PROMINENCE
      const plan = planDirectedPresentation(scene)
      expect(plan.diagnostics).toEqual([])
      expect(plan.shots[0].placement.blocks).toEqual([1,2])
      expect(plan.shots[0].placement.staffPx).toBeCloseTo(height===130 ? 18 : 32,10)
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
    const {model,solver,world} = mixedScene(['--','--','-G'])
    const params = {...DEFAULT_DIRECTOR_PARAMS,tauEvent:0,tauZoom:0,lambdaMotion:0}
    const tl = buildGapEvidenceAndKnots(model,solver,0,8,world,params,[3.35])
    const mask = blocksToMask([2])
    function solve(tierPx: number, allowStatic: boolean) {
      const cands = Array.from({length:tl.K+1},(_,k) =>
        tl.knotSec[k]===3.35 ? [{mask,tierPx}] : k===tl.K ? [{mask,tierPx:24}] : [])
      return runSemiMarkovDagDp(cands,model,tl,solver,world,params,allowStatic ? tl.K : tl.K-1,
        createSharedDpCaches(),1,false,0,false)
    }
    const staticScore = evalAtomsReward(tl,0,tl.atoms.length,mask,24,params)
    const up = solve(18,false)
    expect(up.ok).toBe(true)
    expect(up.totalObjective).toBeLessThanOrEqual(staticScore + 1e-10)
    expect(solve(18,true).totalObjective).toBeCloseTo(staticScore,10)
    const down = solve(32,true)
    expect(down.totalObjective).toBeGreaterThan(staticScore)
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
    expect(plan.shots.map(s=>s.placement.blocks)).toEqual([[0,1],[1,2]])
    const motions = plan.motion!.flatMap(m=>m.transitions)
    expect(motions).toHaveLength(1)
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
    const config = (p: typeof from,id:number) => ({id,placement:p,mask:blocksToMask(p.blocks),tierPx:18,
      scale,screenY:computePlacementScreenY(p,model.staffGeoms),posKey:String(id)})
    const start = reverse ? 4 : 3.4
    const left = config(from,1), right = config(to,2)
    return [1,2,8,32,'single' as const].map(n=>{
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
    expect(scores[0].credit).toBeCloseTo(32.99571428571429,10)
    expectInvariant(scores)
    expectInvariant(fadeScores(scene,true))
  })

  it.each(['in','out'])('splits a changing unison leader during fade-%s', direction => {
    const scores = fadeScores(stage(['CC','C-','-C']),direction === 'out')
    expectInvariant(scores)
    if (direction === 'in') expect(scores[0].credit).toBeCloseTo(1.79157512465,10)
  })

  it.each(['retained','fading','close pair'])('isolates %s crossings within one fade', kind => {
    const {model,solver,world} = stage(['CC','CC','CC'])
    const scale = solver.scaleForTier(18), win = solver.worldWindowForXSpan(world(0),world(8),scale)
    const from = solver.placeFixed(kind === 'retained' ? [0,1] : [0],scale,win)!
    const to = solver.placeFixedAnchored!([0,1,2],scale,win,from)!
    const config = (p: typeof from,id:number) => ({id,placement:p,mask:blocksToMask(p.blocks),tierPx:18,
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
