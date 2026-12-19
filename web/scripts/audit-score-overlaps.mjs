#!/usr/bin/env node
/**
 * Full-corpus SVG geometric overlap audit for Fermata.
 *
 * Uses headless Chromium + Vite ESM modules to run the exact production
 * full-score normalization, Verovio continuous engraving, and collision
 * resolution pipeline across every measure of every movement in FERMATA_WORKS_DIR.
 *
 * Usage:
 *   node scripts/audit-score-overlaps.mjs [--url http://localhost:5173] [--work mahler-sym9] [--mvt m3] [--json] [--out report.json]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const args = {
    url: 'http://localhost:5173',
    worksDir: null,
    work: null,
    mvt: null,
    json: false,
    out: null,
    includeRaw: true,
    maxExamples: 8,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--url' && argv[i + 1]) args.url = argv[++i].replace(/\/+$/, '')
    else if (a === '--works-dir' && argv[i + 1]) args.worksDir = argv[++i]
    else if (a === '--work' && argv[i + 1]) args.work = argv[++i]
    else if (a === '--mvt' && argv[i + 1]) args.mvt = argv[++i]
    else if (a === '--out' && argv[i + 1]) args.out = argv[++i]
    else if (a === '--max-examples' && argv[i + 1]) args.maxExamples = Number(argv[++i]) || 8
    else if (a === '--json') args.json = true
    else if (a === '--no-raw') args.includeRaw = false
  }
  return args
}

function resolveWorksDir(explicit) {
  if (explicit) return explicit.replace(/^~(?=\/|$)/, os.homedir())
  if (process.env.FERMATA_WORKS_DIR) {
    return process.env.FERMATA_WORKS_DIR.replace(/^~(?=\/|$)/, os.homedir())
  }
  const envLocal = path.join(WEB_DIR, '.env.local')
  if (fs.existsSync(envLocal)) {
    const text = fs.readFileSync(envLocal, 'utf8')
    const m = /^FERMATA_WORKS_DIR=(.+)$/m.exec(text)
    if (m) return m[1].trim().replace(/^["']|["']$/g, '').replace(/^~(?=\/|$)/, os.homedir())
  }
  throw new Error('Could not resolve FERMATA_WORKS_DIR (pass --works-dir or set FERMATA_WORKS_DIR).')
}

function resolveBrowserPath() {
  const candidates = [
    process.env.FERMATA_BROWSER_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)
  const found = candidates.find((p) => fs.existsSync(p))
  if (!found) throw new Error('No Chromium/Chrome executable found. Set FERMATA_BROWSER_PATH.')
  return found
}

function discoverTargets(worksDir, filterWork, filterMvt) {
  const targets = []
  for (const workId of fs.readdirSync(worksDir).sort()) {
    if (filterWork && workId !== filterWork) continue
    const workJsonPath = path.join(worksDir, workId, 'work.json')
    if (!fs.existsSync(workJsonPath)) continue
    const workJson = JSON.parse(fs.readFileSync(workJsonPath, 'utf8'))
    for (const mvt of workJson.movements ?? []) {
      if (filterMvt && mvt.id !== filterMvt) continue
      const fullPath = path.join(worksDir, workId, 'movements', mvt.id, 'score', 'full.mxl')
      if (!fs.existsSync(fullPath)) continue
      targets.push({ workId, mvtId: mvt.id, title: `${workId}/${mvt.id}` })
    }
  }
  return targets
}

async function auditMovementInPage(page, { workId, mvtId, includeRaw, maxExamples }) {
  return await page.evaluate(
    async ({ workId, mvtId, includeRaw, maxExamples }) => {
      const normMod = await import('/src/core/fullScoreNormalizer.ts')
      const vrvMod = await import('/src/plugins/score-verovio/verovioToolkit.ts')
      const geomMod = await import('/src/plugins/score-verovio/scoreInkGeometry.ts')
      const gutterMod = await import('/src/plugins/score-verovio/staffGutter.ts')

      const workRes = await fetch(`/works/${workId}/work.json`)
      const work = await workRes.json()
      const mvt = work.movements.find((x) => x.id === mvtId)
      if (!mvt) throw new Error(`Movement ${mvtId} not found in ${workId}`)

      const base = `/works/${workId}/movements/${mvtId}`
      const mxlPath = mvt.paths?.fullScore || 'score/full.mxl'
      const rmPath = mvt.paths?.reductionMap || 'score/study.reduction-map.json'

      const [mxlRes, rmRes] = await Promise.all([
        fetch(`${base}/${mxlPath}`),
        fetch(`${base}/${rmPath}`),
      ])
      const mxlBuf = new Uint8Array(await mxlRes.arrayBuffer())
      const rmRaw = rmRes.ok ? await rmRes.json() : undefined
      const reductionMap = normMod.validateReductionMapMeta(rmRaw)
      const rawXml = normMod.extractMusicXmlFromMxlBuffer(mxlBuf)
      const normalizedXml = normMod.normalizeFullScoreMusicXml(rawXml, mvt.meter, reductionMap)

      const t0 = performance.now()
      const engraved = await vrvMod.engraveContinuousScore(normalizedXml, mvt.meter)
      const engraveMs = Math.round(performance.now() - t0)

      // Mount SVG in DOM for real browser font + getBBox layout
      document.body.innerHTML = ''
      const host = document.createElement('div')
      host.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;'
      host.innerHTML = engraved.svg
      document.body.appendChild(host)
      await document.fonts.ready
      const svg = host.querySelector('svg')
      if (!svg) throw new Error('Engraved SVG missing')

      // Hide Verovio first-system labels just like ContinuousScoreView
      svg.querySelectorAll('g.label, g.labelAbbr').forEach((el) => {
        el.style.display = 'none'
      })

      const parseLocalTranslate = (el) => {
        const tf = el.getAttribute('transform') || ''
        let dx = 0
        let dy = 0
        const re = /translate\(\s*([+-]?[\d.]+)(?:[\s,]+([+-]?[\d.]+))?\s*\)/g
        let m
        while ((m = re.exec(tf)) !== null) {
          dx += Number(m[1]) || 0
          dy += Number(m[2]) || 0
        }
        return { dx, dy }
      }

      const getBox = (el, isControl) => {
        const raw = isControl ? geomMod.measureControlVisualBBox(el) : (() => {
          try {
            const b = el.getBBox()
            if (!vrvMod.isValidCoord(b.x) || !vrvMod.isValidCoord(b.y) || (b.width === 0 && b.height === 0)) return null
            return { x: b.x, y: b.y, width: b.width, height: b.height }
          } catch { return null }
        })()
        if (!raw) return null
        const { dx, dy } = geomMod.parseLocalTranslate(el)
        return {
          x1: raw.x + dx,
          x2: raw.x + raw.width + dx,
          y1: raw.y + dy,
          y2: raw.y + raw.height + dy,
          w: raw.width,
          h: raw.height,
        }
      }

      // Extract staff 5-line vertical spans once from the first measure with staves
      const measureEls = Array.from(svg.querySelectorAll('g.measure'))
      const firstWithStaves = measureEls.find((m) => m.querySelectorAll(':scope > g.staff').length > 0)
      const staffLinesByN = new Map()
      if (firstWithStaves) {
        const staffEls = Array.from(firstWithStaves.querySelectorAll(':scope > g.staff'))
        for (let i = 0; i < staffEls.length; i++) {
          const sEl = staffEls[i]
          const n = sEl.getAttribute('data-n') || String(i + 1)
          const span = gutterMod.extractStaffLineSpan(sEl, (x, y) => ({ x, y }))
          if (span) {
            staffLinesByN.set(n, { top: span.topY, bottom: span.bottomY, centerY: span.centerY })
          }
        }
      }

      const auditPass = () => {
        const counts = {
          control_vs_control_same_staff: 0,
          control_vs_staff_lines: 0,
          control_vs_note_ink: 0,
          control_vs_hairpin: 0,
          control_vs_slur: 0,
          cross_staff_overlap: 0,
          pua_tofu: 0,
        }
        const pairSubtypes = {}
        const examples = {
          control_vs_control_same_staff: [],
          control_vs_staff_lines: [],
          control_vs_note_ink: [],
          control_vs_hairpin: [],
          control_vs_slur: [],
          cross_staff_overlap: [],
          pua_tofu: [],
        }

        const pushEx = (cat, item) => {
          if (examples[cat].length < maxExamples) examples[cat].push(item)
        }

        // Cross-measure lane sweep for control-vs-control (catches cross-barline overlaps too!)
        const allControlsByStaff = new Map()

        // First scan all measures for local objects + collect controls
        for (const mEl of measureEls) {
          const mNum = mEl.getAttribute('data-n') || '?'
          const controls = []
          const hairpinsByStaff = new Map()
          const slursByStaff = new Map()
          const layerBoxesByStaff = new Map()

          for (const ch of Array.from(mEl.children)) {
            if (ch.style?.display === 'none') continue
            const cls = (ch.getAttribute('class') || '').trim().split(/\s+/)[0] || ''

            if (cls === 'staff') {
              const sN = ch.getAttribute('data-n') || ''
              // Use calibrated tight notation primitives (noteheads, stems, flags, accidentals, beam polygons)
              const noteBoxes = geomMod.extractNotationPrimitives(ch)
              if (noteBoxes.length) layerBoxesByStaff.set(sN, noteBoxes)
              continue
            }

            if (cls === 'hairpin') {
              const sN = (ch.getAttribute('data-staff') || '').trim().split(/\s+/)[0]
              const slices = geomMod.extractHairpinSlices(ch)
              if (sN && slices.length) {
                if (!hairpinsByStaff.has(sN)) hairpinsByStaff.set(sN, [])
                for (const sl of slices) {
                  hairpinsByStaff.get(sN).push({ x1: sl.x0, x2: sl.x1, y1: sl.top, y2: sl.bottom })
                }
              }
              continue
            }

            if (cls === 'slur') {
              const sN = (ch.getAttribute('data-staff') || '').trim().split(/\s+/)[0]
              const sb = getBox(ch, false)
              if (sN && sb) {
                if (!slursByStaff.has(sN)) slursByStaff.set(sN, [])
                slursByStaff.get(sN).push(sb)
              }
              continue
            }

            if (cls === 'dir' || cls === 'dynam' || cls === 'tempo' || cls === 'reh') {
              // Check for non-SMuFL PUA tofu characters
              for (const ts of Array.from(ch.querySelectorAll('tspan'))) {
                if (ts.children.length > 0) continue
                const txt = ts.textContent || ''
                if (!txt) continue
                const ff = ts.getAttribute('font-family') || ''
                const isSmuflFont = /\b(?:Leipzig|Bravura)\b/i.test(ff)
                if (!isSmuflFont) {
                  for (let i = 0; i < txt.length; i++) {
                    const code = txt.charCodeAt(i)
                    if (code >= 0xe000 && code <= 0xf8ff) {
                      counts.pua_tofu++
                      pushEx('pua_tofu', {
                        m: mNum,
                        staff: ch.getAttribute('data-staff') || '?',
                        cls,
                        ff,
                        code: 'U+' + code.toString(16).toUpperCase(),
                        text: txt.trim().slice(0, 30),
                      })
                      break
                    }
                  }
                }
              }

              const box = getBox(ch, true)
              if (!box || box.w <= 0) continue
              const sN = (ch.getAttribute('data-staff') || '').trim().split(/\s+/)[0] || '?'
              const place = ch.getAttribute('data-place') || '?'
              const text = (ch.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30)
              const rec = { m: mNum, staff: sN, place, cls, text, box }
              controls.push(rec)
              if (!allControlsByStaff.has(sN)) allControlsByStaff.set(sN, [])
              allControlsByStaff.get(sN).push(rec)
            }
          }

          // Local per-measure checks for each control
          for (const c of controls) {
            const { box } = c
            const sLines = staffLinesByN.get(c.staff)
            if (sLines) {
              // 1) Control overlapping its own 5-line staff band
              const oy = Math.min(box.y2, sLines.bottom) - Math.max(box.y1, sLines.top)
              if (oy > 35) {
                counts.control_vs_staff_lines++
                pushEx('control_vs_staff_lines', {
                  m: c.m,
                  staff: c.staff,
                  place: c.place,
                  cls: c.cls,
                  text: c.text,
                  oy: Math.round(oy),
                })
              }
            }

            // 2) Control overlapping note/beam ink on its own staff
            const nBoxes = layerBoxesByStaff.get(c.staff)
            if (nBoxes) {
              for (const nb of nBoxes) {
                const ox = Math.min(box.x2, nb.x2) - Math.max(box.x1, nb.x1)
                const oy = Math.min(box.y2, nb.y2) - Math.max(box.y1, nb.y1)
                if (ox > 35 && oy > 35) {
                  counts.control_vs_note_ink++
                  pushEx('control_vs_note_ink', {
                    m: c.m,
                    staff: c.staff,
                    place: c.place,
                    cls: c.cls,
                    text: c.text,
                    ox: Math.round(ox),
                    oy: Math.round(oy),
                  })
                  break
                }
              }
            }

            // 3) Control overlapping hairpin on its own staff
            const hBoxes = hairpinsByStaff.get(c.staff)
            if (hBoxes) {
              for (const hb of hBoxes) {
                const ox = Math.min(box.x2, hb.x2) - Math.max(box.x1, hb.x1)
                const oy = Math.min(box.y2, hb.y2) - Math.max(box.y1, hb.y1)
                if (ox > 40 && oy > 40) {
                  counts.control_vs_hairpin++
                  pushEx('control_vs_hairpin', {
                    m: c.m,
                    staff: c.staff,
                    place: c.place,
                    cls: c.cls,
                    text: c.text,
                    ox: Math.round(ox),
                    oy: Math.round(oy),
                  })
                  break
                }
              }
            }

            // 4) Control overlapping slur on its own staff
            const sBoxes = slursByStaff.get(c.staff)
            if (sBoxes) {
              for (const sb of sBoxes) {
                const ox = Math.min(box.x2, sb.x2) - Math.max(box.x1, sb.x1)
                const oy = Math.min(box.y2, sb.y2) - Math.max(box.y1, sb.y1)
                if (ox > 45 && oy > 45) {
                  counts.control_vs_slur++
                  pushEx('control_vs_slur', {
                    m: c.m,
                    staff: c.staff,
                    place: c.place,
                    cls: c.cls,
                    text: c.text,
                    ox: Math.round(ox),
                    oy: Math.round(oy),
                  })
                  break
                }
              }
            }

            // 5) Cross-staff overlap: control overlapping neighbor staff's 5-line band
            const staffNum = Number.parseInt(c.staff, 10)
            if (Number.isFinite(staffNum)) {
              for (const neighbor of [staffNum - 1, staffNum + 1]) {
                const nLines = staffLinesByN.get(String(neighbor))
                if (!nLines) continue
                const oy = Math.min(box.y2, nLines.bottom) - Math.max(box.y1, nLines.top)
                if (oy > 35) {
                  counts.cross_staff_overlap++
                  pushEx('cross_staff_overlap', {
                    m: c.m,
                    staff: c.staff,
                    hitStaff: String(neighbor),
                    place: c.place,
                    cls: c.cls,
                    text: c.text,
                    oy: Math.round(oy),
                  })
                }
              }
            }
          }
        }

        // Cross-measure same-staff control_vs_control sweep (O(N log N))
        for (const [sN, list] of allControlsByStaff.entries()) {
          list.sort((a, b) => a.box.x1 - b.box.x1)
          const active = []
          for (const cur of list) {
            for (let i = active.length - 1; i >= 0; i--) {
              if (active[i].box.x2 <= cur.box.x1 + 20) active.splice(i, 1)
            }
            for (const prev of active) {
              const ox = Math.min(cur.box.x2, prev.box.x2) - Math.max(cur.box.x1, prev.box.x1)
              const oy = Math.min(cur.box.y2, prev.box.y2) - Math.max(cur.box.y1, prev.box.y1)
              if (ox > 20 && oy > 20) {
                counts.control_vs_control_same_staff++
                const sub = [prev.cls, cur.cls].sort().join('+')
                pairSubtypes[sub] = (pairSubtypes[sub] || 0) + 1
                pushEx('control_vs_control_same_staff', {
                  m: cur.m === prev.m ? cur.m : `${prev.m}-${cur.m}`,
                  staff: sN,
                  a: `${prev.cls}(${prev.place}):"${prev.text}"`,
                  b: `${cur.cls}(${cur.place}):"${cur.text}"`,
                  ox: Math.round(ox),
                  oy: Math.round(oy),
                })
              }
            }
            active.push(cur)
          }
        }

        return { counts, pairSubtypes, examples }
      }

      const raw = includeRaw ? auditPass() : null
      const t1 = performance.now()
      vrvMod.resolveDirCollisions(svg)
      const resolveMs = Math.round(performance.now() - t1)
      const resolved = auditPass()

      return {
        workId,
        mvtId,
        measures: measureEls.length,
        staves: staffLinesByN.size,
        engraveMs,
        resolveMs,
        raw,
        resolved,
      }
    },
    { workId, mvtId, includeRaw, maxExamples }
  )
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const worksDir = resolveWorksDir(args.worksDir)
  const executablePath = resolveBrowserPath()
  const targets = discoverTargets(worksDir, args.work, args.mvt)
  if (targets.length === 0) {
    throw new Error(`No matching full.mxl targets found in ${worksDir}`)
  }

  const browser = await chromium.launch({ executablePath, headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()

  // Serve minimal clean same-origin HTML host so Vite ESM imports + /src/index.css load with zero UI overhead
  await page.route(`${args.url}/__audit__`, (route) => {
    route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/src/index.css"></head><body></body></html>`,
    })
  })
  await page.goto(`${args.url}/__audit__`, { waitUntil: 'networkidle' })
  await page.evaluate(() => document.fonts.ready)

  const results = []
  const totalsRaw = {}
  const totalsResolved = {}

  for (const t of targets) {
    if (!args.json) process.stderr.write(`Auditing ${t.title} ... `)
    const res = await auditMovementInPage(page, {
      workId: t.workId,
      mvtId: t.mvtId,
      includeRaw: args.includeRaw,
      maxExamples: args.maxExamples,
    })
    results.push(res)
    for (const [k, v] of Object.entries(res.resolved.counts)) {
      totalsResolved[k] = (totalsResolved[k] || 0) + v
    }
    if (res.raw) {
      for (const [k, v] of Object.entries(res.raw.counts)) {
        totalsRaw[k] = (totalsRaw[k] || 0) + v
      }
    }
    if (!args.json) {
      const c = res.resolved.counts
      process.stderr.write(
        `${res.measures}m×${res.staves}s (${res.engraveMs}ms+${res.resolveMs}ms) -> ` +
          `ctrl=${c.control_vs_control_same_staff} staff=${c.control_vs_staff_lines} ` +
          `note=${c.control_vs_note_ink} hp=${c.control_vs_hairpin} slur=${c.control_vs_slur} ` +
          `xstaff=${c.cross_staff_overlap} pua=${c.pua_tofu}\n`
      )
    }
  }

  await browser.close()

  const payload = {
    worksDir,
    movementCount: results.length,
    totalsRaw: args.includeRaw ? totalsRaw : null,
    totalsResolved,
    movements: results,
  }

  if (args.out) {
    fs.writeFileSync(args.out, JSON.stringify(payload, null, 2))
  }

  if (args.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
  } else {
    console.log('\n=== FULL-CORPUS OVERLAP AUDIT SUMMARY ===')
    console.log('Category                      | Raw Verovio | After Resolver')
    console.log('------------------------------|-------------|---------------')
    for (const k of Object.keys(totalsResolved)) {
      const r = args.includeRaw ? String(totalsRaw[k] ?? 0).padStart(11) : '        n/a'
      const a = String(totalsResolved[k] ?? 0).padStart(14)
      console.log(`${k.padEnd(29)} | ${r} | ${a}`)
    }
    console.log('\n=== TOP RESIDUAL EXAMPLES (AFTER RESOLVER) ===')
    for (const m of results) {
      const nonZero = Object.entries(m.resolved.counts).filter(([, v]) => v > 0)
      if (nonZero.length === 0) continue
      console.log(`\n[${m.workId}/${m.mvtId}]`, Object.fromEntries(nonZero))
      for (const [cat, exs] of Object.entries(m.resolved.examples)) {
        if (!exs.length) continue
        console.log(`  ${cat}:`)
        for (const ex of exs.slice(0, 4)) console.log('   ', JSON.stringify(ex))
      }
    }
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
