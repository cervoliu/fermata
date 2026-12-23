import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildContinuousScoreProjection } from '../plugins/score-verovio/continuousScoreProjection'
import {
  createAcousticPrior, endpoint, exp2, log2Positive, RADIATION, resolveRadiation, TABLE_I,
  type AcousticGroup, type AcousticNote,
} from '../plugins/score-verovio/directorAcousticSalience'
import {
  blocksToMask, buildGapEvidenceAndKnots, buildWorldXAtSec, DEFAULT_DIRECTOR_PARAMS,
  evalAtomsReward, generateTopMSubsetsExactOrGuided, maskToBlocks,
} from '../plugins/score-verovio/directorEvidence'
import { planDirectedPresentation } from '../plugins/score-verovio/directorPlanner'
import { buildOccurrencePassageModel, NOTE_FLAG_TIE_STOP } from '../plugins/score-verovio/occurrencePassageModel'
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
  return { ...view,model,solver,meter,world,tl }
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
    expect(rest(0)).toBeCloseTo(12-3.25-2.5,12)
    expect(rest(1)).toBeCloseTo(24-3.25-2.5,12)
    expect(rest(2)).toBe(28)
    expect(tl.atoms.filter(a=>a.sSec>=4 && a.eSec<=8).every(a=>!a.excessRest[0])).toBe(true)
    expect(tl.atoms.filter(a=>a.sSec>=21.5 && a.eSec<=24).every(a=>!a.excessRest[0])).toBe(true)
    for (const tier of DEFAULT_DIRECTOR_PARAMS.tiersPx) {
      expect(evalAtomsReward(tl,0,tl.atoms.length,blocksToMask([2]),tier,DEFAULT_DIRECTOR_PARAMS))
        .toBeCloseTo(-28*DEFAULT_DIRECTOR_PARAMS.lambdaBlank,10)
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
