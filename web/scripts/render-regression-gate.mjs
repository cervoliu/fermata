#!/usr/bin/env node
/**
 * Layer 2 Real-Browser Rendering Regression Gate for Fermata.
 *
 * Spins up an ephemeral loopback Vite dev server (random port, zero conflict with 5173)
 * and runs headless Chromium + real Verovio WASM + real ContinuousScoreView capture surface:
 *   Gate A: Calibrated Verovio SVG engraving & collision hygiene (PUA tofu, cross-barline
 *           control overlaps via measureControlVisualBBox, staff-line/hairpin/cross-staff checks)
 *   Gate B: Real Capture Surface (`/?renderSession=...`) multi-frame rendering:
 *           - 0 console errors / 0 page errors
 *           - Playhead world-X via stripSvg.getScreenCTM().inverse() strictly monotonic & advancing
 *           - Visible staff-line rects non-overlapping & inside .fermata-verovio-host viewport
 *           - Consecutive 30fps transition burst: bounded single-frame staff Y & opacity deltas
 *           - Multi-point random-access determinism (viewBox, worldX, staff IDs, opacity, bounds)
 *
 * Usage:
 *   npm run test:render-gate
 *   npm run test:render-gate -- --json
 *   npm run test:render-gate -- --work beethoven-sym2 --mvt m1
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(WEB_DIR, '..')
const VALID_BUDGET_KEYS = new Set([
  'pua_tofu',
  'control_vs_control_same_staff',
  'control_vs_staff_lines',
  'control_vs_hairpin',
  'cross_staff_overlap',
])

function parseArgs(argv) {
  const args = {
    json: false,
    corpus: false,
    work: null,
    mvt: null,
    worksDir: null,
    budgetFile: null,
    frames: 16,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') args.json = true
    else if (a === '--corpus') args.corpus = true
    else if (a === '--work' && argv[i + 1]) args.work = argv[++i]
    else if (a === '--mvt' && argv[i + 1]) args.mvt = argv[++i]
    else if (a === '--works-dir' && argv[i + 1]) args.worksDir = argv[++i]
    else if (a === '--budget' && argv[i + 1]) args.budgetFile = argv[++i]
    else if (a === '--frames' && argv[i + 1]) {
      const n = Number(argv[++i])
      if (!Number.isSafeInteger(n) || n < 6 || n > 600) {
        throw new Error(`Invalid --frames value: expected integer in [6, 600], got ${n}`)
      }
      args.frames = n
    }
  }
  return args
}

async function launchManagedOrSystemBrowser() {
  if (process.env.FERMATA_BROWSER_PATH) {
    const p = process.env.FERMATA_BROWSER_PATH
    if (!fs.existsSync(p)) throw new Error(`FERMATA_BROWSER_PATH not found: ${p}`)
    const browser = await chromium.launch({ executablePath: p, headless: true })
    return { browser, source: 'env', executablePath: p, version: browser.version() }
  }
  // Prefer Playwright-managed Chromium (deterministic in GitHub Actions CI)
  try {
    const browser = await chromium.launch({ headless: true })
    return { browser, source: 'playwright', executablePath: chromium.executablePath(), version: browser.version() }
  } catch {
    // Fallback to local system Chrome/Chromium/Edge
  }
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]
  const found = candidates.find((p) => fs.existsSync(p))
  if (!found) {
    throw new Error('No Chromium executable found (install Playwright Chromium or set FERMATA_BROWSER_PATH).')
  }
  const browser = await chromium.launch({ executablePath: found, headless: true })
  return { browser, source: 'system', executablePath: found, version: browser.version() }
}

function resolveWorksDir(explicit) {
  if (explicit) return explicit.replace(/^~(?=\/|$)/, os.homedir())
  if (process.env.FERMATA_WORKS_DIR) return process.env.FERMATA_WORKS_DIR.replace(/^~(?=\/|$)/, os.homedir())
  const envLocal = path.join(WEB_DIR, '.env.local')
  if (fs.existsSync(envLocal)) {
    const m = /^FERMATA_WORKS_DIR=(.+)$/m.exec(fs.readFileSync(envLocal, 'utf8'))
    if (m) return m[1].trim().replace(/^["']|["']$/g, '').replace(/^~(?=\/|$)/, os.homedir())
  }
  return null
}

function extractMxlXml(zip, strFromU8) {
  const container = zip['META-INF/container.xml']
  if (container) {
    const text = strFromU8(container)
    const m = /full-path\s*=\s*["']([^"']+)["']/i.exec(text)
    if (m && zip[m[1]]) return strFromU8(zip[m[1]])
  }
  const entry = Object.keys(zip).find(
    (k) => (k.endsWith('.musicxml') || k.endsWith('.xml')) && !k.startsWith('META-INF/')
  )
  return entry ? strFromU8(zip[entry]) : null
}

function buildStressFixtureXml() {
  const puaBrace = String.fromCharCode(0xe000)
  const puaQuarter = String.fromCharCode(0xeca5)
  const parts = [
    { id: 'P1', name: 'Flute', clef: 'G', line: 2, oct: 5, active: (m) => m <= 6 || m >= 13 },
    { id: 'P2', name: 'Oboe', clef: 'G', line: 2, oct: 4, active: (m) => m >= 5 && m <= 12 },
    { id: 'P3', name: 'Clarinet', clef: 'G', line: 2, oct: 4, active: (m) => m >= 7 && m <= 14 },
    { id: 'P4', name: 'Horn in F', clef: 'G', line: 2, oct: 3, active: (m) => m >= 7 && m <= 15 },
    { id: 'P5', name: 'Violin I', clef: 'G', line: 2, oct: 4, active: (m) => m <= 8 || m >= 13 },
    { id: 'P6', name: 'Violoncello', clef: 'F', line: 4, oct: 2, active: () => true },
  ]
  const totalMeasures = 16
  const steps = ['C', 'D', 'E', 'F', 'G', 'A', 'B']
  const partList = parts
    .map((p) => `    <score-part id="${p.id}"><part-name>${p.name}</part-name></score-part>`)
    .join('\n')

  const partBodies = parts
    .map((p, idx) => {
      const measures = []
      for (let m = 1; m <= totalMeasures; m++) {
        const attrs =
          m === 1
            ? `<attributes><divisions>2</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>${p.clef}</sign><line>${p.line}</line></clef></attributes>`
            : ''
        let dirs = ''
        if (idx === 0 && (m === 1 || m === 9)) {
          dirs += `<direction placement="above"><direction-type><words font-weight="bold">Allegro ${puaQuarter} = 120</words></direction-type></direction>`
        }
        if (p.active(m) && (m === 1 || m === 5 || m === 9 || m === 13)) {
          dirs += `<direction placement="below"><direction-type><dynamics><mf/></dynamics></direction-type></direction>`
          dirs += `<direction placement="below"><direction-type><words font-style="italic">espressivo</words></direction-type></direction>`
          dirs += `<direction placement="below"><direction-type><wedge type="crescendo"/></direction-type></direction>`
        }
        if (idx === 0 && m === 2) {
          dirs += `<direction placement="below"><direction-type><words font-family="Leland Text">${puaBrace}</words></direction-type></direction>`
        }
        let body = ''
        if (p.active(m)) {
          const notes = []
          for (let b = 0; b < 4; b++) {
            if (idx === 0 && b === 0 && (m === 2 || m === 6)) {
              notes.push(`<note><grace slash="yes"/><pitch><step>F</step><octave>5</octave></pitch><type>eighth</type></note>`)
            }
            const step = steps[(m + b * 2 + idx) % steps.length]
            const oct = p.oct + (b === 3 ? 1 : 0)
            const lyric =
              idx === 0 && m === 1 && b === 0
                ? `<lyric number="2" color="#cc0000"><text>Motif-A</text></lyric><lyric number="3" print-object="no"><text>hidden</text></lyric>`
                : ''
            notes.push(
              `<note><pitch><step>${step}</step><octave>${oct}</octave></pitch><duration>2</duration><type>quarter</type>${lyric}</note>`
            )
          }
          body = notes.join('')
          if (m === 1 || m === 5 || m === 9 || m === 13) {
            body += `<direction placement="below"><direction-type><wedge type="stop"/></direction-type></direction>`
          }
        } else {
          body = `<note><rest measure="yes"/><duration>8</duration><type>whole</type></note>`
        }
        measures.push(`    <measure number="${m}">${attrs}${dirs}${body}</measure>`)
      }
      return `  <part id="${p.id}">\n${measures.join('\n')}\n  </part>`
    })
    .join('\n')

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list>
${partList}
  </part-list>
${partBodies}
</score-partwise>`

  return { xml, totalMeasures, partLabels: Object.fromEntries(parts.map((p) => [p.id, p.name])) }
}

function makeGateSnapshot(fixture, durationSec) {
  const { xml, totalMeasures, partLabels } = fixture
  const totalTicks = totalMeasures * 4 * 480
  const half = Math.floor(totalMeasures / 2)
  return {
    schemaVersion: 4,
    locale: 'en',
    movement: {
      work: { workId: 'render-gate', title: 'Render Gate Symphony', composer: 'Fermata Gate' },
      movementId: 'm1',
      title: 'I. Stress Test',
      tempoMarking: 'Allegro',
      keySignature: 'C major',
      timeSignature: '4/4',
      meter: { numerator: 4, denominator: 4, totalMeasures },
      enabledPlugins: ['score-verovio', 'form-timeline', 'multi-level-commentary'],
      scoreMeasureOffset: 0,
      partLabels,
      form: [
        { id: 'sec-a', label: 'Exposition', shortLabel: 'A', key: 'C', mStart: 1, mEnd: half, tickStart: 0, tickEnd: totalTicks / 2, color: '#2c5a7a', subs: [] },
        { id: 'sec-b', label: 'Development', shortLabel: 'B', key: 'G', mStart: half + 1, mEnd: totalMeasures, tickStart: totalTicks / 2, tickEnd: totalTicks, color: '#8f4f32', subs: [] },
      ],
      motifs: [],
      commentary: [
        {
          id: 'c1', sectionId: 'sec-a', tickStart: 0, tickEnd: totalTicks / 2, mStart: 1, mEnd: half, motifIds: [],
          focus: { families: ['woodwinds'], instruments: ['flute'] },
          beginner: { title: 'Opening Winds', body: 'Flute and cello frame the opening bars.' },
          advanced: { title: 'Opening Winds', body: 'Flute and cello frame the opening bars.' },
        },
        {
          id: 'c2', sectionId: 'sec-b', tickStart: totalTicks / 2, tickEnd: totalTicks, mStart: half + 1, mEnd: totalMeasures, motifIds: [],
          focus: { families: ['brass'], instruments: ['horn'] },
          beginner: { title: 'Middle Entry', body: 'Clarinet and horn enter in the middle register.' },
          advanced: { title: 'Middle Entry', body: 'Clarinet and horn enter in the middle register.' },
        },
      ],
      beatmapFamilies: [],
      beatmapEvents: [],
      lyrics: [],
    },
    score: {
      edition: 'full',
      mode: 'scroll',
      source: 'external',
      xmlSha256: crypto.createHash('sha256').update(xml).digest('hex'),
      xmlBytes: Buffer.byteLength(xml),
      normalizedForDisplay: false,
    },
    recording: {
      id: 'gate-rec',
      label: 'Gate Silence',
      durationSec,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: totalTicks, m: totalMeasures, beat: 4, timeSec: durationSec },
      ],
      globalDelayMs: 0,
      audio: { kind: 'silence' },
    },
    settings: {
      overviewStaffPx: null,
      commentaryLevel: 'beginner',
      activeMotifId: null,
      showMotifOverlay: false,
      sidebarOpen: false,
      sidebarWidth: 360,
      beatmapOpen: false,
      beatmapHeight: 68,
      beatmapColorBy: 'family',
      commentaryFontScale: 1,
      lyricsOpen: false,
      scrollFraming: 'directed',
    },
    createdAt: new Date().toISOString(),
  }
}

async function runSvgEngravingGate(page, xml, meter) {
  return page.evaluate(
    async ({ xmlText, meterSpec }) => {
      const [normMod, vrvMod, inkMod] = await Promise.all([
        import('/src/core/fullScoreNormalizer.ts'),
        import('/src/plugins/score-verovio/verovioToolkit.ts'),
        import('/src/plugins/score-verovio/scoreInkGeometry.ts'),
      ])
      const normalized = normMod.normalizeFullScoreMusicXml(xmlText, meterSpec)
      const engraved = await vrvMod.engraveContinuousScore(normalized, meterSpec)
      const host = document.createElement('div')
      host.style.cssText = 'position:fixed;left:0;top:0;width:1920px;height:1080px;overflow:hidden;visibility:hidden;'
      host.innerHTML = engraved.svg
      document.body.innerHTML = ''
      document.body.appendChild(host)
      await document.fonts.ready

      const svg = host.querySelector('svg')
      if (!svg) throw new Error('Verovio produced no <svg> element')
      vrvMod.resolveDirCollisions(svg)

      const PUA_RE = /[\uE000-\uF8FF]/
      const CONTROL_CLS = ['tempo', 'dir', 'dynam', 'harm', 'reh']
      const examples = []
      const pushEx = (item) => {
        if (examples.length < 8) examples.push(item)
      }
      const parseTranslate = (el) => {
        const t = el.getAttribute('transform') || ''
        const m = /translate\(\s*([+-]?[\d.]+)\s*,\s*([+-]?[\d.]+)\s*\)/.exec(t)
        return m ? { dx: Number(m[1]), dy: Number(m[2]) } : { dx: 0, dy: 0 }
      }
      const calibratedBox = (el) => {
        const raw = vrvMod.measureControlVisualBBox(el)
        if (!raw || raw.width <= 0 || raw.height <= 0) return null
        const { dx, dy } = parseTranslate(el)
        return { x1: raw.x + dx, y1: raw.y + dy, x2: raw.x + dx + raw.width, y2: raw.y + dy + raw.height }
      }
      const overlap2d = (a, b) => ({
        ox: Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1),
        oy: Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1),
      })

      let puaTofu = 0
      for (const ts of svg.querySelectorAll('g.dir tspan, g.dynam tspan, g.tempo tspan, g.reh tspan, g.harm tspan')) {
        if (ts.children.length > 0) continue
        const txt = ts.textContent || ''
        if (!txt) continue
        const ff = ts.getAttribute('font-family') || window.getComputedStyle(ts).fontFamily || ''
        if (/\b(?:Leipzig|Bravura)\b/i.test(ff)) continue
        if (PUA_RE.test(txt)) {
          puaTofu++
          pushEx({ kind: 'pua_tofu', ff, text: txt.trim().slice(0, 30) })
        }
      }

      let controlSameStaff = 0
      let controlStaffLines = 0
      let controlHairpin = 0
      let crossStaff = 0

      // Collect global staff bands and all controls across measures (catches cross-barline overlaps)
      const staffBounds = new Map()
      const allControlsByStaff = new Map()
      const allHairpinsByStaff = new Map()
      const measures = Array.from(svg.querySelectorAll('g.measure'))

      for (const mEl of measures) {
        for (const sEl of mEl.querySelectorAll('g.staff')) {
          const n = Number(sEl.getAttribute('data-n'))
          if (!Number.isFinite(n) || staffBounds.has(n)) continue
          let yMin = Infinity
          let yMax = -Infinity
          for (const p of sEl.querySelectorAll(':scope > path')) {
            const b = p.getBBox()
            if (b.width > 100 && b.height < 1200) {
              yMin = Math.min(yMin, b.y)
              yMax = Math.max(yMax, b.y + b.height)
            }
          }
          if (yMin < yMax) staffBounds.set(n, { y1: yMin, y2: yMax })
        }

        for (const hp of mEl.querySelectorAll('g.hairpin')) {
          const sn = Number(hp.getAttribute('data-staff') || '1')
          const slices = inkMod.extractHairpinSlices(hp)
          if (slices.length > 0) {
            const arr = allHairpinsByStaff.get(sn) || []
            for (const sl of slices) arr.push({ x1: sl.x0, y1: sl.top, x2: sl.x1, y2: sl.bottom })
            allHairpinsByStaff.set(sn, arr)
          }
        }

        for (const cls of CONTROL_CLS) {
          for (const el of mEl.querySelectorAll(`g.${cls}`)) {
            const sn = Number(el.getAttribute('data-staff') || '1')
            const box = calibratedBox(el)
            if (!box || box.x2 - box.x1 < 5 || box.y2 - box.y1 < 5) continue
            const arr = allControlsByStaff.get(sn) || []
            arr.push({ cls, box })
            allControlsByStaff.set(sn, arr)

            const sb = staffBounds.get(sn)
            if (sb) {
              const oy = Math.min(box.y2, sb.y2) - Math.max(box.y1, sb.y1)
              if (oy > 30) {
                controlStaffLines++
                pushEx({ kind: 'control_vs_staff_lines', staff: sn, cls, oy: Math.round(oy) })
              }
            }
            for (const [otherN, ob] of staffBounds) {
              if (otherN === sn) continue
              const oy = Math.min(box.y2, ob.y2) - Math.max(box.y1, ob.y1)
              if (oy > 30) {
                crossStaff++
                pushEx({ kind: 'cross_staff_overlap', staff: sn, otherStaff: otherN, cls, oy: Math.round(oy) })
              }
            }
          }
        }
      }

      // Cross-measure same-staff control vs control & control vs hairpin
      for (const [sn, list] of allControlsByStaff) {
        for (let i = 0; i < list.length; i++) {
          for (let j = i + 1; j < list.length; j++) {
            const { ox, oy } = overlap2d(list[i].box, list[j].box)
            if (ox > 20 && oy > 20) {
              controlSameStaff++
              pushEx({ kind: 'control_vs_control_same_staff', staff: sn, a: list[i].cls, b: list[j].cls, ox: Math.round(ox), oy: Math.round(oy) })
            }
          }
          const hps = allHairpinsByStaff.get(sn) || []
          for (const hp of hps) {
            const { ox, oy } = overlap2d(list[i].box, hp)
            if (ox > 25 && oy > 25) {
              controlHairpin++
              pushEx({ kind: 'control_vs_hairpin', staff: sn, cls: list[i].cls, ox: Math.round(ox), oy: Math.round(oy) })
              break
            }
          }
        }
      }

      return {
        measures: measures.length,
        counts: {
          pua_tofu: puaTofu,
          control_vs_control_same_staff: controlSameStaff,
          control_vs_staff_lines: controlStaffLines,
          control_vs_hairpin: controlHairpin,
          cross_staff_overlap: crossStaff,
        },
        examples,
      }
    },
    { xmlText: xml, meterSpec: meter }
  )
}

async function withTimeout(promise, ms, label, diagFn) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(async () => {
          const diagBound = new Promise((r) => setTimeout(() => r(null), 2_000))
          const diag = diagFn ? await Promise.race([diagFn().catch(() => null), diagBound]) : null
          reject(new Error(`${label} timed out after ${ms}ms${diag ? ` diagnostics=${JSON.stringify(diag)}` : ''}`))
        }, ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function runCaptureSurfaceGate(page, origin, sessionId, durationSec, macroFrames) {
  const consoleErrors = []
  const pageErrors = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (err) => {
    pageErrors.push(err.message || String(err))
  })

  await page.goto(`${origin}/?renderSession=${encodeURIComponent(sessionId)}`, {
    waitUntil: 'domcontentloaded',
    timeout: 30_000,
  })
  await page.waitForFunction(() => Boolean(window.__fermataCapture), { timeout: 30_000 })
  const getDiag = () => page.evaluate(() => window.__fermataCapture?.diagnostics?.() ?? null)
  await withTimeout(page.evaluate(() => window.__fermataCapture.ready()), 30_000, 'capture.ready()', getDiag)

  let seqCounter = 0
  const measureFrameDom = async (timeSec) => {
    const seq = ++seqCounter
    await withTimeout(
      page.evaluate(
        ({ sequence, t }) =>
          window.__fermataCapture.renderFrame({ sequence, timeSec: t, phase: 'score', overlayOpacity: 0 }),
        { sequence: seq, t: timeSec }
      ),
      15_000,
      `renderFrame(t=${timeSec.toFixed(3)})`,
      getDiag
    )
    return page.evaluate(() => {
      const stripSvg =
        document.querySelector('svg.fm-score-strip') ||
        Array.from(document.querySelectorAll('svg')).find((s) => s.querySelector('g.measure'))
      if (!stripSvg) return { ok: false, reason: 'missing_strip_svg', staves: [], playheadWorldX: NaN, viewBox: '' }

      const host = stripSvg.closest('.fermata-verovio-host') || stripSvg.parentElement
      const hostRect = host ? host.getBoundingClientRect() : { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight }
      const playheadEl = document.querySelector('.fm-playhead-line')
      const playheadScreenX = playheadEl
        ? (playheadEl.getBoundingClientRect().left + playheadEl.getBoundingClientRect().right) / 2
        : hostRect.left + (hostRect.right - hostRect.left) * 0.35

      // Map screen playhead X back into score-world X through stripSvg.getScreenCTM().inverse()
      const ctm = stripSvg.getScreenCTM()
      let playheadWorldX = NaN
      if (ctm) {
        const pt = stripSvg.createSVGPoint()
        pt.x = playheadScreenX
        pt.y = (hostRect.top + hostRect.bottom) / 2
        playheadWorldX = pt.matrixTransform(ctm.inverse()).x
      }

      const measures = Array.from(stripSvg.querySelectorAll('g.measure'))
      const coveringMeasure = measures.find((m) => {
        const r = m.getBoundingClientRect()
        return r.left <= playheadScreenX + 2 && r.right >= playheadScreenX - 2
      })
      if (!coveringMeasure) {
        return { ok: false, reason: 'no_measure_at_playhead', staves: [], playheadWorldX, viewBox: stripSvg.getAttribute('viewBox') || '' }
      }

      const staves = []
      for (const s of coveringMeasure.querySelectorAll('g.staff')) {
        const cs = window.getComputedStyle(s)
        const op = Number.parseFloat(cs.opacity || '1')
        if (cs.display === 'none' || cs.visibility === 'hidden' || op <= 0.05) continue
        let lineTop = Infinity
        let lineBottom = -Infinity
        for (const p of s.querySelectorAll(':scope > path')) {
          const pr = p.getBoundingClientRect()
          if (pr.width > 10 && pr.height >= 0 && pr.height < 200) {
            lineTop = Math.min(lineTop, pr.top)
            lineBottom = Math.max(lineBottom, pr.bottom)
          }
        }
        if (!(lineTop < lineBottom)) continue
        staves.push({
          n: Number(s.getAttribute('data-n') || '0'),
          top: lineTop,
          bottom: lineBottom,
          center: (lineTop + lineBottom) / 2,
          opacity: op,
        })
      }
      staves.sort((a, b) => a.n - b.n)

      return {
        ok: true,
        viewBox: stripSvg.getAttribute('viewBox') || '',
        playheadWorldX,
        playheadScreenX,
        viewportLeft: hostRect.left,
        viewportRight: hostRect.right,
        viewportTop: hostRect.top,
        viewportBottom: hostRect.bottom,
        staves,
      }
    })
  }

  const violations = []
  const macroSamples = []
  const observedStaffSets = new Set()

  // 1) Macro sweep across full duration: scroll monotonicity, viewport bounds, staff non-overlap
  for (let i = 0; i < macroFrames; i++) {
    const t = (durationSec * (i + 0.5)) / macroFrames
    const m = await measureFrameDom(t)
    macroSamples.push({ frameIndex: i, timeSec: t, ...m })

    if (!m.ok || !Number.isFinite(m.playheadWorldX)) {
      violations.push({ kind: m.reason || 'invalid_world_x', frameIndex: i, timeSec: t })
      continue
    }
    if (m.staves.length === 0) {
      violations.push({ kind: 'zero_visible_staves', frameIndex: i, timeSec: t })
    }
    observedStaffSets.add(m.staves.map((s) => s.n).join(','))

    for (let s = 0; s < m.staves.length; s++) {
      const curr = m.staves[s]
      if (curr.top < m.viewportTop - 4 || curr.bottom > m.viewportBottom + 4) {
        violations.push({ kind: 'staff_clipped_outside_viewport', frameIndex: i, staff: curr.n, top: Number(curr.top.toFixed(1)), bottom: Number(curr.bottom.toFixed(1)) })
      }
      if (s > 0 && curr.top < m.staves[s - 1].bottom + 2) {
        violations.push({ kind: 'staff_line_overlap', frameIndex: i, prevStaff: m.staves[s - 1].n, currStaff: curr.n, gapPx: Number((curr.top - m.staves[s - 1].bottom).toFixed(2)) })
      }
    }
    if (i > 0 && macroSamples[i - 1].ok) {
      const prevX = macroSamples[i - 1].playheadWorldX
      if (m.playheadWorldX < prevX - 2) {
        violations.push({ kind: 'scroll_backward_drift', frameIndex: i, prevWorldX: Number(prevX.toFixed(1)), currWorldX: Number(m.playheadWorldX.toFixed(1)) })
      }
    }
  }

  // Must actually scroll forward across the movement (rules out frozen scroll)
  const firstOk = macroSamples.find((s) => s.ok && Number.isFinite(s.playheadWorldX))
  const lastOk = [...macroSamples].reverse().find((s) => s.ok && Number.isFinite(s.playheadWorldX))
  if (!firstOk || !lastOk || lastOk.playheadWorldX - firstOk.playheadWorldX < 1000) {
    violations.push({ kind: 'frozen_scroll', firstWorldX: firstOk?.playheadWorldX, lastWorldX: lastOk?.playheadWorldX })
  }

  // Fixed blue playhead hairline must stay strictly pinned at P0 (<= 0.5px drift) and inside viewport
  const screenXs = macroSamples
    .filter((s) => s.ok && Number.isFinite(s.playheadScreenX))
    .map((s) => s.playheadScreenX)
  if (screenXs.length > 0) {
    const anchorScreenX = screenXs[0]
    let maxPlayheadDriftPx = 0
    for (const sx of screenXs) {
      const drift = Math.abs(sx - anchorScreenX)
      if (drift > maxPlayheadDriftPx) maxPlayheadDriftPx = drift
    }
    if (maxPlayheadDriftPx > 0.5) {
      violations.push({
        kind: 'playhead_moved_horizontally',
        anchorScreenX: Number(anchorScreenX.toFixed(2)),
        maxDriftPx: Number(maxPlayheadDriftPx.toFixed(2)),
      })
    }
    for (const s of macroSamples) {
      if (!s.ok || !Number.isFinite(s.playheadScreenX)) continue
      if (s.playheadScreenX < s.viewportLeft || s.playheadScreenX > s.viewportRight) {
        violations.push({
          kind: 'playhead_outside_viewport',
          frameIndex: s.frameIndex,
          playheadScreenX: Number(s.playheadScreenX.toFixed(1)),
        })
      }
    }
  }

  // 2) Consecutive 30fps burst across staff-entry transition window (bars 5..8 -> t=5.0..5.6s)
  const burstFps = 30
  const burstCount = 18
  let prevBurst = null
  for (let b = 0; b < burstCount; b++) {
    const t = 5.0 + b / burstFps
    const m = await measureFrameDom(t)
    if (!m.ok || !Number.isFinite(m.playheadWorldX)) {
      violations.push({ kind: m.reason || 'burst_invalid_frame', t: Number(t.toFixed(3)) })
      prevBurst = null
      continue
    }
    if (m.staves.length === 0) {
      violations.push({ kind: 'burst_zero_visible_staves', t: Number(t.toFixed(3)) })
      prevBurst = null
      continue
    }
    if (prevBurst) {
      const prevById = new Map(prevBurst.staves.map((s) => [s.n, s]))
      for (const curr of m.staves) {
        const prev = prevById.get(curr.n)
        if (!prev) continue
        const dy = Math.abs(curr.center - prev.center)
        const dop = Math.abs(curr.opacity - prev.opacity)
        if (dy > 16) {
          violations.push({ kind: 'single_frame_staff_jump', t: Number(t.toFixed(3)), staff: curr.n, dyPx: Number(dy.toFixed(2)) })
        }
        if (dop > 0.16) {
          violations.push({ kind: 'single_frame_opacity_snap', t: Number(t.toFixed(3)), staff: curr.n, dop: Number(dop.toFixed(3)) })
        }
      }
    }
    prevBurst = m
  }

  // 3) Multi-point random-access determinism (pre, mid, post)
  for (const probeIdx of [2, Math.floor(macroFrames / 2), macroFrames - 2]) {
    const orig = macroSamples[probeIdx]
    if (!orig?.ok) continue
    const replay = await measureFrameDom(orig.timeSec)
    if (
      !replay.ok ||
      Math.abs(replay.playheadWorldX - orig.playheadWorldX) > 2 ||
      Math.abs(replay.playheadScreenX - orig.playheadScreenX) > 0.5 ||
      replay.viewBox !== orig.viewBox
    ) {
      violations.push({
        kind: 'nondeterministic_scroll',
        probeIdx,
        origWorldX: orig.playheadWorldX,
        replayWorldX: replay.playheadWorldX,
        origScreenX: orig.playheadScreenX,
        replayScreenX: replay.playheadScreenX,
      })
      continue
    }
    const origIds = orig.staves.map((s) => s.n)
    const replayIds = replay.staves.map((s) => s.n)
    if (origIds.join(',') !== replayIds.join(',')) {
      violations.push({ kind: 'nondeterministic_staff_ids', probeIdx, origIds, replayIds })
    } else {
      for (let s = 0; s < replay.staves.length; s++) {
        const dy = Math.abs(replay.staves[s].center - orig.staves[s].center)
        const dop = Math.abs(replay.staves[s].opacity - orig.staves[s].opacity)
        if (dy > 0.5 || dop > 0.01) {
          violations.push({ kind: 'nondeterministic_staff_geom', probeIdx, staff: replay.staves[s].n, dy, dop })
        }
      }
    }
  }

  if (consoleErrors.length > 0) violations.push({ kind: 'console_errors', count: consoleErrors.length, sample: consoleErrors.slice(0, 3) })
  if (pageErrors.length > 0) violations.push({ kind: 'page_errors', count: pageErrors.length, sample: pageErrors.slice(0, 3) })

  return {
    framesChecked: macroFrames + burstCount + 3,
    distinctStaffSets: observedStaffSets.size,
    worldXDelta: firstOk && lastOk ? Math.round(lastOk.playheadWorldX - firstOk.playheadWorldX) : 0,
    consoleErrors: consoleErrors.length,
    pageErrors: pageErrors.length,
    violations,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const fixture = buildStressFixtureXml()
  const durationSec = 16
  const sessionId = 'gate_session_1'
  const snapshot = makeGateSnapshot(fixture, durationSec)

  const gatePlugin = {
    name: 'fermata-render-gate-session',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url || '').split(/[?#]/, 1)[0] || ''
        if (pathname === '/__gate__') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end('<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/src/index.css"></head><body></body></html>')
          return
        }
        if (pathname === `/api/export/render/${sessionId}`) {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify(snapshot))
          return
        }
        if (pathname === `/api/export/render/${sessionId}/score`) {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/xml; charset=utf-8')
          res.end(fixture.xml)
          return
        }
        next()
      })
    },
  }

  let server = null
  let browser = null
  const report = {
    passed: true,
    browser: null,
    gateA_svgEngraving: null,
    gateB_captureSurface: null,
    corpus: null,
  }

  try {
    const freePort = await new Promise((resolve, reject) => {
      const srv = net.createServer()
      srv.unref()
      srv.on('error', reject)
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address()
        srv.close(() => resolve(port))
      })
    })

    server = await createServer({
      root: WEB_DIR,
      configFile: false,
      logLevel: 'silent',
      resolve: { alias: { '@assets': path.resolve(REPO_ROOT, 'assets') } },
      optimizeDeps: { exclude: ['verovio'] },
      worker: { format: 'es' },
      plugins: [react(), tailwindcss(), gatePlugin],
      server: { host: '127.0.0.1', port: freePort, strictPort: true },
    })
    await server.listen()
    const origin = `http://127.0.0.1:${freePort}`

    const launched = await launchManagedOrSystemBrowser()
    browser = launched.browser
    report.browser = { source: launched.source, version: launched.version }

    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } })
    const pageA = await context.newPage()
    await pageA.goto(`${origin}/__gate__`, { waitUntil: 'networkidle' })
    const gateA = await runSvgEngravingGate(pageA, fixture.xml, { numerator: 4, denominator: 4, totalMeasures: fixture.totalMeasures })
    report.gateA_svgEngraving = gateA
    if (Object.values(gateA.counts).some((v) => v > 0)) report.passed = false
    await pageA.close()

    const pageB = await context.newPage()
    const gateB = await runCaptureSurfaceGate(pageB, origin, sessionId, durationSec, args.frames)
    report.gateB_captureSurface = gateB
    if (gateB.violations.length > 0) report.passed = false
    await pageB.close()

    if (args.corpus || args.work) {
      const worksDir = resolveWorksDir(args.worksDir)
      if (!worksDir || !fs.existsSync(worksDir)) throw new Error('FERMATA_WORKS_DIR not found for --corpus/--work mode')
      const budget = args.budgetFile ? JSON.parse(fs.readFileSync(args.budgetFile, 'utf8')) : { pua_tofu: 0 }
      for (const k of Object.keys(budget)) {
        if (!VALID_BUDGET_KEYS.has(k)) throw new Error(`Unknown budget metric key: ${k}`)
      }
      const pageC = await context.newPage()
      await pageC.goto(`${origin}/__gate__`, { waitUntil: 'networkidle' })
      const corpusResults = []
      const { unzipSync, strFromU8 } = await import('fflate')

      for (const workId of fs.readdirSync(worksDir).sort()) {
        if (args.work && workId !== args.work) continue
        const workJsonPath = path.join(worksDir, workId, 'work.json')
        if (!fs.existsSync(workJsonPath)) continue
        const workJson = JSON.parse(fs.readFileSync(workJsonPath, 'utf8'))
        for (const mvt of workJson.movements || []) {
          if (args.mvt && mvt.id !== args.mvt) continue
          const mxlPath = path.join(worksDir, workId, 'movements', mvt.id, 'score', 'full.mxl')
          if (!fs.existsSync(mxlPath)) continue
          const xmlText = extractMxlXml(unzipSync(new Uint8Array(fs.readFileSync(mxlPath))), strFromU8)
          if (!xmlText) throw new Error(`Could not extract MusicXML from ${mxlPath}`)
          const res = await runSvgEngravingGate(pageC, xmlText, mvt.meter)
          const exceeded = []
          for (const [k, maxVal] of Object.entries(budget)) {
            if ((res.counts[k] ?? 0) > maxVal) exceeded.push({ metric: k, actual: res.counts[k], budget: maxVal })
          }
          if (exceeded.length > 0) report.passed = false
          corpusResults.push({ workId, mvtId: mvt.id, ...res, exceeded })
        }
      }
      if (corpusResults.length === 0) {
        throw new Error(`No matching score found for selection (work=${args.work ?? '*'}, mvt=${args.mvt ?? '*'})`)
      }
      report.corpus = corpusResults
      await pageC.close()
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (server) await server.close().catch(() => {})
  }

  if (args.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } else {
    console.log('\n=== FERMATA RENDER REGRESSION GATE ===')
    console.log(`Browser: ${report.browser?.source} (${report.browser?.version})`)
    console.log('Gate A (Calibrated Verovio SVG):', JSON.stringify(report.gateA_svgEngraving.counts))
    if (report.gateA_svgEngraving.examples.length) console.log('  Examples:', JSON.stringify(report.gateA_svgEngraving.examples))
    console.log(
      `Gate B (Capture Surface ${report.gateB_captureSurface.framesChecked} frames, worldXΔ=${report.gateB_captureSurface.worldXDelta}): ` +
        `violations=${report.gateB_captureSurface.violations.length} consoleErr=${report.gateB_captureSurface.consoleErrors} pageErr=${report.gateB_captureSurface.pageErrors}`
    )
    if (report.gateB_captureSurface.violations.length) {
      console.log('  Violations:', JSON.stringify(report.gateB_captureSurface.violations.slice(0, 6)))
    }
    if (report.corpus) {
      for (const c of report.corpus) {
        console.log(`Corpus [${c.workId}/${c.mvtId}]:`, JSON.stringify(c.counts), c.exceeded.length ? `EXCEEDED=${JSON.stringify(c.exceeded)}` : 'OK')
      }
    }
    console.log(`RESULT: ${report.passed ? 'PASS' : 'FAIL'}`)
  }

  process.exitCode = report.passed ? 0 : 1
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
