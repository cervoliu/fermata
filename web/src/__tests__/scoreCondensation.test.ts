// @vitest-environment jsdom
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  extractMusicXmlFromMxlBuffer,
} from '../core/mxl'
import { localizeStaffLabel } from '../core/instrumentAssets'
import type { MeterSpec } from '../core/types'
import { EN_MESSAGES } from '../i18n/en'
import { ZH_CN_MESSAGES } from '../plugins/locales/zh-CN'
import {
  engraveContinuousScore,
  engravePagedScore,
  extractFallbackStaffLabels,
} from '../plugins/score-verovio/verovioToolkit'
import { findVisibleMeasureRange } from '../plugins/score-verovio/staffActivity'
import {
  buildDefaultMeasureInkTable,
  buildIdentityFrameLayout,
  createPlacementSolver,
  type RigidBlock,
} from '../plugins/score-verovio/placementSolver'
import {
  applyCondensationToMeasure,
  indexMeasureCondenseBinding,
} from '../plugins/score-verovio/staffSceneBindings'
import { resolveStaffLabels, type StaffGeom } from '../plugins/score-verovio/staffGutter'

/**
 * Build a self-contained 9-part (10-staff) orchestral MXL archive with:
 *  - 1 full lead-in rest bar (trimmedLeadInBars = 1)
 *  - 1 pickup bar with 1.0 ql leading rest (pickupTrimQl = 1.0), grand-staff Harp I rests,
 *    Violin I Eb4 pickup eighth, and P1 negative-offset + duplicate BPM 20 directions
 *  - 24 full 3/8 bars (m.1..4 tutti, m.5..24 strings-only so page 2 condenses to staves 6..10)
 */
const tEn = (k: keyof typeof EN_MESSAGES) => EN_MESSAGES[k]
const tZh = (k: keyof typeof EN_MESSAGES) => ZH_CN_MESSAGES[k] ?? EN_MESSAGES[k]

describe('MXL extraction', () => {

  it('M-R6, L-R1 & L-01: prefers literal rootfile, rejects ambiguous aliases, and rejects duplicate containers', () => {
    const exactZip = zipSync({
      'META-INF/container.xml': strToU8(
        '<container><rootfiles><rootfile full-path="SCORE.xml"/></rootfiles></container>'
      ),
      'score.xml': strToU8('<wrong/>'),
      'SCORE.xml': strToU8('<correct/>'),
    })
    expect(extractMusicXmlFromMxlBuffer(exactZip)).toBe('<correct/>')

    // L-01: Literal declared pathname wins over leading-slash alias (never falls back to other.xml!)
    const literalAliasZip = zipSync({
      'META-INF/container.xml': strToU8(
        '<container><rootfiles><rootfile full-path="SCORE.xml"/></rootfiles></container>'
      ),
      'other.xml': strToU8('<unrelated/>'),
      '/SCORE.xml': strToU8('<alias/>'),
      'SCORE.xml': strToU8('<literal/>'),
    })
    expect(extractMusicXmlFromMxlBuffer(literalAliasZip)).toBe('<literal/>')

    // L-01: Two non-literal normalized aliases reject instead of falling through to other.xml
    const twoAliasesZip = zipSync({
      'META-INF/container.xml': strToU8(
        '<container><rootfiles><rootfile full-path="SCORE.xml"/></rootfiles></container>'
      ),
      'other.xml': strToU8('<unrelated/>'),
      '/SCORE.xml': strToU8('<alias1/>'),
      '//SCORE.xml': strToU8('<alias2/>'),
    })
    expect(() => extractMusicXmlFromMxlBuffer(twoAliasesZip)).toThrow(/ambiguous/i)

    const dupContainerZip = zipSync({
      'META-INF/container.xml': strToU8('<container/>'),
      'META-INF/CONTAINER.XML': strToU8('<container/>'),
      'score.xml': strToU8('<score/>'),
    })
    expect(extractMusicXmlFromMxlBuffer(dupContainerZip)).toBe('<score/>')

    const ambiguousZip = zipSync({
      'meta-inf/container.xml': strToU8('<container/>'),
      'META-INF/CONTAINER.XML': strToU8('<container/>'),
      'score.xml': strToU8('<score/>'),
    })
    expect(() => extractMusicXmlFromMxlBuffer(ambiguousZip)).toThrow(/ambiguous/i)
  })

  it('H-01 & L-01: never collides equal-length distinct MusicXML sources and returns owning sessionKey on dedup', async () => {
    const mkScore = (midStep: string) => {
      const bars = Array.from({ length: 4 }, (_, i) => {
        const m = i + 1
        const attrs =
          m === 1
            ? '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>'
            : ''
        const step = m === 2 ? midStep : 'E'
        return `<measure number="${m}">${attrs}<note><pitch><step>${step}</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note></measure>`
      }).join('')
      return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list><part id="P1">${bars}</part></score-partwise>`
    }
    const xmlC = mkScore('C')
    const xmlD = mkScore('D')
    expect(xmlC.length).toBe(xmlD.length)
    expect(xmlC.slice(0, 64)).toBe(xmlD.slice(0, 64))
    expect(xmlC.slice(-64)).toBe(xmlD.slice(-64))

    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 4 }
    const pContC = engraveContinuousScore(xmlC, meter)
    const pContD = engraveContinuousScore(xmlD, meter)
    expect(engraveContinuousScore(xmlC, meter)).toBe(pContC)
    expect(pContC).not.toBe(pContD)
    const [resContC, resContD] = await Promise.all([pContC, pContD])
    expect(resContC.svg).not.toBe(resContD.svg)
    expect(await engraveContinuousScore(xmlC, { ...meter })).toBe(resContC)

    // Identical concurrent paged requests share ONE promise and preserve the owning sessionKey (L-01)
    const pPaged1 = engravePagedScore('sess-owner', xmlC, meter, 1)
    const pPaged2 = engravePagedScore('sess-second', xmlC, meter, 1)
    const pPagedD = engravePagedScore('sess-distinct', xmlD, meter, 1)
    expect(pPaged1).toBe(pPaged2)
    expect(pPaged1).not.toBe(pPagedD)
    const [r1, r2, rD] = await Promise.all([pPaged1, pPaged2, pPagedD])
    expect(r1.sessionKey).toBe('sess-owner')
    expect(r2.sessionKey).toBe('sess-owner')
    expect(rD.sessionKey).toBe('sess-distinct')
    expect(r1.optimizedMei).toContain('pname="c"')
    expect(rD.optimizedMei).toContain('pname="d"')
  }, 15000)
})

describe('Scroll-mode adaptive staff condensation (H5, H7, M4, M7, M8, M9)', () => {
  const sampleStaffGeoms: StaffGeom[] = [
    { staffIdx: 0, label: 'Flute', topY: 1000, bottomY: 1720, centerY: 1360, height: 720, lineCount: 5 },
    { staffIdx: 1, label: 'Harp I (1)', topY: 3000, bottomY: 3720, centerY: 3360, height: 720, lineCount: 5 },
    { staffIdx: 2, label: 'Harp I (2)', topY: 4500, bottomY: 5220, centerY: 4860, height: 720, lineCount: 5 },
    { staffIdx: 3, label: 'Violin I', topY: 6500, bottomY: 7220, centerY: 6860, height: 720, lineCount: 5 },
  ]

  it('preserves exact identity for overview and places rigid grand staves with local clearance', () => {
    const idLayout = buildIdentityFrameLayout(4, 480, 7740)
    expect(idLayout.isIdentity).toBe(true)
    expect(Array.from(idLayout.deltaY)).toEqual([0, 0, 0, 0])
    expect(idLayout.worldTopY).toBe(480)
    expect(idLayout.worldBottomY).toBe(7740)

    const blocks: RigidBlock[] = [
      { id: 0, startStaff: 0, endStaff: 0, topology: 'single', partId: 'P1', canonicalRef: 'P1' },
      { id: 1, startStaff: 1, endStaff: 2, topology: 'grand', partId: 'P2', canonicalRef: 'P2' },
      { id: 2, startStaff: 3, endStaff: 3, topology: 'single', partId: 'P3', canonicalRef: 'P3' },
    ]
    const solver = createPlacementSolver({
      staffGeoms: sampleStaffGeoms,
      blocks,
      measureGeoms: [],
      inkTable: buildDefaultMeasureInkTable(sampleStaffGeoms, 4),
      medianStaffHeight: 720,
      origWorldTopY: 480,
      origWorldBottomY: 7740,
      hostW: 1600,
      hostH: 720,
      gutterWidth: 160,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })

    const violinOnly = solver.fit(0, 3, [2], { allowBelowMin: true })!
    expect(violinOnly.layout.isIdentity).toBe(false)
    expect(sampleStaffGeoms[3].topY + violinOnly.layout.deltaY[3]).toBe(1000)
    expect(violinOnly.layout.deltaY[3]).toBe(-5500)
    expect(violinOnly.layout.worldBottomY).toBeLessThan(3000)

    // Coupled grand-staff (staves 1 & 2, orig gap = 4500 - 3720 = 780) stays 100% rigid when Flute hides
    const harpPlacement = solver.fit(0, 3, [1, 2], { allowBelowMin: true })!
    const harpGap =
      sampleStaffGeoms[2].topY +
      harpPlacement.layout.deltaY[2] -
      (sampleStaffGeoms[1].bottomY + harpPlacement.layout.deltaY[1])
    expect(harpGap).toBeCloseTo(780, 4)
    expect(harpPlacement.layout.deltaY[1]).toBeCloseTo(harpPlacement.layout.deltaY[2], 4)
  })

  it('resolves tie ownership by startid, preserves post-collision dir transforms, and updates barlines (H5, M8, M9)', () => {
    const svgNs = 'http://www.w3.org/2000/svg'
    const mEl = document.createElementNS(svgNs, 'g')
    mEl.setAttribute('class', 'measure')

    for (let s = 0; s < 4; s++) {
      const sEl = document.createElementNS(svgNs, 'g')
      sEl.setAttribute('class', 'staff')
      sEl.setAttribute('data-n', String(s + 1))
      mEl.appendChild(sEl)
    }

    // Tie without data-staff whose startid belongs to staff 3 (Violin I), even if geometrically closer to staff 0
    const tieEl = document.createElementNS(svgNs, 'g')
    tieEl.setAttribute('class', 'tie')
    tieEl.setAttribute('data-startid', '#note-vln-1')
    mEl.appendChild(tieEl)

    // Direction with post-collision transform (M9)
    const dirEl = document.createElementNS(svgNs, 'g')
    dirEl.setAttribute('class', 'dir')
    dirEl.setAttribute('data-staff', '4')
    dirEl.setAttribute('transform', 'translate(0, -185)')
    mEl.appendChild(dirEl)

    // Top-pinned measure number
    const mNumEl = document.createElementNS(svgNs, 'g')
    mNumEl.setAttribute('class', 'mNum')
    mEl.appendChild(mNumEl)

    // Barline spanning all 4 staves
    const blEl = document.createElementNS(svgNs, 'g')
    blEl.setAttribute('class', 'barLine')
    const blPath = document.createElementNS(svgNs, 'path')
    blPath.setAttribute('d', 'M5000 1000 L5000 7220')
    blEl.appendChild(blPath)
    mEl.appendChild(blEl)

    const noteToStaff = new Map([['note-vln-1', 3]])
    const restToStaff = new Map<string, number>()
    const identityMapPt = (_el: Element, x: number, y: number) => ({ x, y })
    const fakeBBox = () => ({ top: 1050, bottom: 1150, centerY: 1100 })

    const binding = indexMeasureCondenseBinding(
      mEl,
      sampleStaffGeoms,
      noteToStaff,
      restToStaff,
      identityMapPt,
      fakeBBox
    )

    // Apply Violin I only layout via v3 PlacementSolver
    const singleBlocks: RigidBlock[] = sampleStaffGeoms.map((_, idx) => ({
      id: idx,
      startStaff: idx,
      endStaff: idx,
      topology: 'single',
      partId: `P${idx + 1}`,
      canonicalRef: `P${idx + 1}`,
    }))
    const solver = createPlacementSolver({
      staffGeoms: sampleStaffGeoms,
      blocks: singleBlocks,
      measureGeoms: [],
      inkTable: buildDefaultMeasureInkTable(sampleStaffGeoms, 4),
      medianStaffHeight: 720,
      origWorldTopY: 480,
      origWorldBottomY: 7740,
      hostW: 1600,
      hostH: 720,
      gutterWidth: 160,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })
    const layout = solver.fit(0, 3, [3], { allowBelowMin: true })!.layout
    applyCondensationToMeasure(binding, layout, 1)

    // Tie moved with staff 3 (Violin I) via startid, NOT hidden with staff 0!
    expect(tieEl.style.display).not.toBe('none')
    expect(tieEl.getAttribute('transform')).toBe('translate(0, -5500.0)')

    // Post-collision transform on dirEl preserved alongside condensation shift (M9)!
    expect(dirEl.getAttribute('transform')).toBe('translate(0, -5500.0) translate(0, -185)')

    // Barline compacted to connect only Violin I's compacted top (1000) to bottom (1720) (M8)!
    expect(blPath.getAttribute('d')).toBe('M5000.0 1000.0 L5000.0 1720.0')

    // Staves 0..2 hidden, staff 3 visible
    expect(binding.staves[0].el.style.display).toBe('none')
    expect(binding.staves[3].el.style.display).not.toBe('none')

    // Restoring identity restores original barline path and post-collision dir transform!
    const idLayout = buildIdentityFrameLayout(4, 480, 7740)
    applyCondensationToMeasure(binding, idLayout, 2)
    expect(blPath.getAttribute('d')).toBe('M5000 1000 L5000 7220')
    expect(dirEl.getAttribute('transform')).toBe('translate(0, -185)')

    // M-08: Verify scaled native coordinate system (world = native * 0.5 => nativeScaleY = 2.0)
    const scaledBlPath = document.createElementNS(svgNs, 'path')
    scaledBlPath.setAttribute('d', 'M10000 2000 L10000 14440')
    const scaledM = document.createElementNS(svgNs, 'g')
    scaledM.setAttribute('class', 'measure')
    const scaledBl = document.createElementNS(svgNs, 'g')
    scaledBl.setAttribute('class', 'barLine')
    scaledBl.appendChild(scaledBlPath)
    scaledM.appendChild(scaledBl)
    const scaledBinding = indexMeasureCondenseBinding(
      scaledM,
      sampleStaffGeoms,
      new Map(),
      new Map(),
      (_el, x, y) => ({ x: x * 0.5, y: y * 0.5 }),
      () => null
    )
    applyCondensationToMeasure(scaledBinding, layout, 3)
    expect(scaledBlPath.getAttribute('d')).toBe('M10000.0 2000.0 L10000.0 3440.0')
  })

  it('finds visible measure range cleanly via binary search', () => {
    const geoms = Array.from({ length: 10 }, (_, i) => ({
      mNum: i + 1,
      printedLabel: String(i + 1),
      svgId: `m${i + 1}`,
      left: i * 1000,
      contentLeft: i * 1000 + 100,
      right: (i + 1) * 1000,
      inkLeft: i * 1000 - 200,
      inkRight: (i + 1) * 1000 + 200,
    }))
    expect(findVisibleMeasureRange(geoms, 2200, 5800)).toEqual({ first: 2, last: 5 })
  })
})

describe('Full-score instrument label distinctions (M13)', () => {
  it('preserves Eb transposition prefix and compound multi-staff Roman numerals', () => {
    expect(localizeStaffLabel('Eb Clarinet', tEn)).toBe('E♭ Clarinet')
    expect(localizeStaffLabel('Eb Clarinet', tZh)).toBe('E♭ 单簧管')
    expect(localizeStaffLabel('Clarinet', tZh)).toBe('单簧管')
    expect(localizeStaffLabel('Harp I (1)', tEn)).toBe('Harp I (1)')
    expect(localizeStaffLabel('Harp I (1)', tZh)).toBe('竖琴 I (1)')
    expect(localizeStaffLabel('Harp I (2)', tZh)).toBe('竖琴 I (2)')
    expect(localizeStaffLabel('Harp II', tZh)).toBe('竖琴 II')
    expect(localizeStaffLabel('Trombone 1–2', tZh)).toBe('长号 1–2')
    expect(localizeStaffLabel('Trombone 2–3', tZh)).toBe('长号 2–3')
    expect(localizeStaffLabel('Horn 1–4 in F (1)', tZh)).toBe('圆号 1–4 in F (1)')

    const xml = `<score-partwise><part-list><score-part id="P13"><part-name>Harp I</part-name></score-part></part-list><part id="P13"><measure number="1"><attributes><staves>2</staves></attributes></measure></part></score-partwise>`
    expect(extractFallbackStaffLabels(xml)).toEqual(['Harp I (1)', 'Harp I (2)'])

    // Out-of-order Verovio <g class="label"> (bracketed grpSym emitted first) must not scramble staff names
    const svgNs = 'http://www.w3.org/2000/svg'
    const sys = document.createElementNS(svgNs, 'g')
    const mkLbl = (txt: string, y: number) => {
      const g = document.createElementNS(svgNs, 'g')
      g.setAttribute('class', 'label')
      const t = document.createElementNS(svgNs, 'text')
      t.setAttribute('y', String(y))
      t.textContent = txt
      g.appendChild(t)
      return g
    }
    sys.appendChild(mkLbl('Violin I', 6000))
    sys.appendChild(mkLbl('Flute 1', 1000))
    sys.appendChild(mkLbl('Bassoon 1', 3000))
    expect(resolveStaffLabels(sys, 3, ['Flute 1', 'Bassoon 1', 'Violin I'])).toEqual([
      'Flute 1',
      'Bassoon 1',
      'Violin I',
    ])
    // Even without fallback labels, Y-sorting recovers visual top-to-bottom order
    expect(resolveStaffLabels(sys, 3, [])).toEqual(['Flute 1', 'Bassoon 1', 'Violin I'])
  })
})

