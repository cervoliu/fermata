#!/usr/bin/env node
/**
 * Record what the score director decides for every movement in FERMATA_WORKS_DIR.
 *
 * Each movement goes through the real export path in headless Chrome: `/?cliPrep=1` builds the
 * concert-score snapshot (bundle alignment, silent clock, en), `/?renderSession=<id>` lays the
 * score out with Verovio and plans in the director Worker, and the committed plan is read from
 * `window.__fermataDirectorPlan` after `__fermataCapture.ready()`.
 *
 * Per movement it records an exact fingerprint (sha256 over the canonicalised plan and camera
 * knots, typed arrays and float bits included), an inputs hash (score, guide, alignment) and a
 * summary for comparing director changes. `soundingShownPct` is shot-granular:
 * a staff counts as sounding for a whole shot if it sounds anywhere in it.
 *
 * Usage (from web/, FERMATA_BROWSER_PATH set):
 *   node scripts/director-baseline.mjs [--work <id>] [--movement <id>] [--json]
 *   node scripts/director-baseline.mjs --out ../recordings/local/director-baseline-<commit>.json
 *   node scripts/director-baseline.mjs --compare ../recordings/local/director-baseline-<commit>.json [--json]
 * A baseline depends on the private works dir and the Chrome version, so it is local runtime state:
 * record one on the commit before a change, then compare after it. Never commit it.
 * Compare exits 1 when any fingerprint differs or a movement is missing/new; workerMs is never compared.
 * Fingerprints include Chrome-measured text layout, so compare warns when the Chrome version differs.
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VIEWPORT = { width: 1920, height: 1080 }
const PRESET = 'concert-score'
const LOCALE = 'en'
const DUTY_CAP_PCT = 7
const READY_TIMEOUT_MS = 300_000

function parseArgs(argv) {
  const args = { json: false, work: null, movement: null, out: null, compare: null }
  const valued = { '--work': 'work', '--movement': 'movement', '--out': 'out', '--compare': 'compare' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') args.json = true
    else if (valued[a] && argv[i + 1] && !argv[i + 1].startsWith('--')) args[valued[a]] = argv[++i]
    else throw new Error(`Unknown or incomplete argument "${a}". Flags: --work <id> --movement <id> --json --out <file> --compare <baseline.json>`)
  }
  if (args.movement && !args.work) throw new Error('--movement requires --work.')
  return args
}

function resolveWorksDir() {
  const home = (p) => p.replace(/^~(?=\/|$)/, os.homedir())
  if (process.env.FERMATA_WORKS_DIR) return home(process.env.FERMATA_WORKS_DIR)
  const envLocal = path.join(WEB_DIR, '.env.local')
  const m = fs.existsSync(envLocal) && /^FERMATA_WORKS_DIR=(.+)$/m.exec(fs.readFileSync(envLocal, 'utf8'))
  if (m) return home(m[1].trim().replace(/^["']|["']$/g, ''))
  throw new Error('FERMATA_WORKS_DIR is not set (shell env or web/.env.local).')
}

function listMovements(worksDir, work, movement) {
  const out = []
  for (const workId of fs.readdirSync(worksDir).sort()) {
    if (work && workId !== work) continue
    const manifest = path.join(worksDir, workId, 'work.json')
    if (!fs.existsSync(manifest)) continue
    for (const m of JSON.parse(fs.readFileSync(manifest, 'utf8')).movements) {
      if (!movement || m.id === movement) out.push({ workId, movementId: m.id })
    }
  }
  if (out.length === 0) throw new Error(`No movement matches work=${work ?? '*'} movement=${movement ?? '*'} in ${worksDir}.`)
  return out
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)

/** Runs in the page. Hashes the committed plan and derives the summary without shipping the plan to Node. */
async function readCommittedPlan(dutyCapPct) {
  const { plan, cameraKnots, workerMs } = window.__fermataDirectorPlan
  const canon = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0) ? String(v) : `"${Object.is(v, -0) ? '-0' : v}"`
    if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
    if (ArrayBuffer.isView(v)) return `${v.constructor.name}[${Array.from(v).join(',')}]`
    if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canon({ plan, cameraKnots })))
  const fingerprint = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16)

  const dur = plan.durationSec
  let moves = 0, cuts = 0, dutySec = 0, visibleSec = 0, soundingSec = 0, shownSec = 0
  const tierSec = {}
  for (const shot of plan.shots) {
    const d = shot.endSec - shot.startSec
    const t = shot.transition
    if (t.kind === 'move') { moves++; dutySec += t.endSec - t.startSec }
    if (t.kind === 'cut') cuts++
    const tier = String(Math.round(shot.placement.staffPx))
    tierSec[tier] = (tierSec[tier] ?? 0) + d
    const visible = shot.placement.visibleMask
    for (let s = 0; s < visible.length; s++) {
      const sounding = shot.sounding?.[s] > 0
      if (visible[s]) visibleSec += d
      if (sounding) { soundingSec += d; if (visible[s]) shownSec += d }
    }
  }
  const r = (v, k = 1) => Math.round(v * 10 ** k) / 10 ** k
  const diagnostics = {}
  for (const g of plan.diagnostics) diagnostics[g.code] = (diagnostics[g.code] ?? 0) + 1
  return {
    fingerprint,
    durationSec: r(dur, 2),
    staves: plan.staffCount,
    shots: plan.shots.length,
    moves,
    cuts,
    switchesPerMin: r(((moves + cuts) * 60) / dur, 2),
    dutyPct: r((100 * dutySec) / dur, 2),
    overDutyCap: (100 * dutySec) / dur > dutyCapPct,
    tierPct: Object.fromEntries(Object.entries(tierSec).sort(([a], [b]) => a - b).map(([k, v]) => [k, r((100 * v) / dur)])),
    meanVisibleStaves: r(visibleSec / dur, 2),
    soundingShownPct: r((100 * shownSec) / Math.max(soundingSec, 1e-9), 2),
    diagnostics,
    workerMs: Math.round(workerMs),
  }
}

async function recordMovement(context, origin, sessions, { workId, movementId }, index) {
  const id = `db_${index}`
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (msg) => {
    // Optional bundle files (i18n, lyrics, direction) 404 by design; anything else is fatal.
    if ((msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) || msg.text().includes('worker-fallback')) errors.push(msg.text())
  })

  try {
    await page.goto(`${origin}/?cliPrep=1`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => Boolean(window.__fermataPrep), undefined, { timeout: 60_000 })
    const built = await page.evaluate(
      async ({ workId, movementId, locale, presetId }) => {
        await window.__fermataPrep.inspectMovement({ workBaseUrl: `/works/${workId}`, movementId, locale })
        return window.__fermataPrep.buildSession({ presetId, locale })
      },
      { workId, movementId, locale: LOCALE, presetId: PRESET }
    )
    const { score, movement, recording } = built.snapshot
    if (built.snapshot.settings.scrollFraming !== 'directed') throw new Error(`preset ${PRESET} is not directed`)
    sessions.set(id, { snapshot: JSON.stringify(built.snapshot), xml: built.displayXml })

    await page.goto(`${origin}/?renderSession=${id}`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => Boolean(window.__fermataCapture), undefined, { timeout: 60_000 })
    let timer
    await Promise.race([
      page.evaluate(() => window.__fermataCapture.ready()),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`capture.ready() timed out after ${READY_TIMEOUT_MS} ms`)), READY_TIMEOUT_MS)
      }),
    ]).finally(() => clearTimeout(timer))
    if (!(await page.evaluate(() => Boolean(window.__fermataDirectorPlan)))) {
      throw new Error(`no Worker plan committed (${errors.at(-1) ?? 'no console error'})`)
    }
    const summary = await page.evaluate(readCommittedPlan, DUTY_CAP_PCT)
    if (errors.length > 0) throw new Error(`page errors: ${errors.join(' | ')}`)
    return {
      movement: `${workId}/${movementId}`,
      fingerprint: summary.fingerprint,
      inputs: sha(JSON.stringify({ score, movement, recording })),
      ...summary,
    }
  } catch (err) {
    throw new Error(`${workId}/${movementId}: ${err.message}`)
  } finally {
    sessions.delete(id)
    await page.close()
  }
}

async function record(args) {
  const executablePath = process.env.FERMATA_BROWSER_PATH
  if (!executablePath || !fs.existsSync(executablePath)) {
    throw new Error('Set FERMATA_BROWSER_PATH to a Chrome/Chromium binary (e.g. "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome").')
  }
  const worksDir = resolveWorksDir()
  process.env.FERMATA_WORKS_DIR = worksDir
  const targets = listMovements(worksDir, args.work, args.movement)

  const sessions = new Map()
  const sessionPlugin = {
    name: 'director-baseline-sessions',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const m = /^\/api\/export\/render\/([^/?#]+)(\/score)?(?:[?#]|$)/.exec(req.url ?? '')
        const s = m && sessions.get(m[1])
        if (!s) return next()
        res.setHeader('Content-Type', m[2] ? 'application/xml; charset=utf-8' : 'application/json; charset=utf-8')
        res.end(m[2] ? s.xml : s.snapshot)
      })
    },
  }

  const port = await freePort()
  const server = await createServer({
    root: WEB_DIR,
    configFile: path.join(WEB_DIR, 'vite.config.ts'),
    logLevel: 'error',
    plugins: [sessionPlugin],
    server: { host: '127.0.0.1', port, strictPort: true },
  })
  let browser = null
  try {
    await server.listen()
    browser = await chromium.launch({ executablePath, headless: true })
    const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 })
    const movements = []
    for (const [i, target] of targets.entries()) {
      const row = await recordMovement(context, `http://127.0.0.1:${port}`, sessions, target, i)
      if (!args.json) process.stderr.write(`${row.movement} ${row.fingerprint} (${row.workerMs} ms)\n`)
      movements.push(row)
    }
    const git = (...a) => execFileSync('git', a, { cwd: WEB_DIR, encoding: 'utf8' }).trim()
    return {
      commit: git('rev-parse', '--short', 'HEAD'),
      dirty: git('status', '--porcelain', '--untracked-files=no') !== '',
      browser: browser.version(),
      setup: { preset: PRESET, locale: LOCALE, viewport: `${VIEWPORT.width}x${VIEWPORT.height}`, alignment: 'bundle default (silent clock)' },
      movements,
    }
  } finally {
    if (browser) await browser.close()
    await server.close()
  }
}

function compare(baseline, current, partial) {
  const before = new Map(baseline.movements.map((m) => [m.movement, m]))
  const after = new Map(current.movements.map((m) => [m.movement, m]))
  const rows = []
  for (const [name, b] of before) {
    const a = after.get(name)
    if (!a) {
      if (!partial) rows.push({ movement: name, status: 'missing' })
      continue
    }
    const changes = {}
    for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
      if (key === 'workerMs' || key === 'movement') continue
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) changes[key] = [b[key], a[key]]
    }
    const status = a.fingerprint === b.fingerprint ? 'same' : a.inputs !== b.inputs ? 'inputs-changed' : 'changed'
    rows.push({ movement: name, status, workerMs: [b.workerMs, a.workerMs], ...(Object.keys(changes).length ? { changes } : {}) })
  }
  for (const name of after.keys()) if (!before.has(name)) rows.push({ movement: name, status: 'new' })
  const side = (r) => ({ commit: r.commit, dirty: r.dirty, browser: r.browser })
  return { baseline: side(baseline), current: side(current), browserChanged: baseline.browser !== current.browser, identical: rows.every((r) => r.status === 'same'), rows }
}

function printRecord(rec) {
  console.log(`commit ${rec.commit}${rec.dirty ? '+dirty' : ''}  Chrome ${rec.browser}  ${rec.setup.preset} ${rec.setup.viewport} ${rec.setup.locale}`)
  console.log('movement            fingerprint       shots moves cuts sw/min duty%  tiers(px:%)              visible  shown%  diagnostics  workerMs')
  for (const m of rec.movements) {
    const tiers = Object.entries(m.tierPct).map(([k, v]) => `${k}:${v}`).join(' ')
    const diag = Object.entries(m.diagnostics).map(([k, v]) => `${k}×${v}`).join(' ') || '-'
    console.log(
      `${m.movement.padEnd(19)} ${m.fingerprint}  ${String(m.shots).padStart(5)} ${String(m.moves).padStart(5)} ${String(m.cuts).padStart(4)} ` +
        `${String(m.switchesPerMin).padStart(6)} ${String(m.dutyPct).padStart(5)}${m.overDutyCap ? '!' : ' '} ${tiers.padEnd(24)} ` +
        `${`${m.meanVisibleStaves}/${m.staves}`.padStart(8)} ${String(m.soundingShownPct).padStart(6)}  ${diag}  ${m.workerMs}`
    )
  }
}

function printCompare(cmp) {
  console.log(`baseline ${cmp.baseline.commit}${cmp.baseline.dirty ? '+dirty' : ''} → current ${cmp.current.commit}${cmp.current.dirty ? '+dirty' : ''}`)
  if (cmp.browserChanged) {
    // Gutter labels and other text are measured by Chrome, so a Chrome update alone can move the plan.
    console.log(`WARNING Chrome ${cmp.baseline.browser} → ${cmp.current.browser}: re-record the baseline on the old code with this Chrome before trusting "changed".`)
  }
  for (const r of cmp.rows) {
    const ms = r.workerMs ? `  workerMs ${r.workerMs[0]}→${r.workerMs[1]}` : ''
    console.log(`${r.status.padEnd(15)} ${r.movement}${ms}`)
    for (const [k, [b, a]] of Object.entries(r.changes ?? {})) console.log(`    ${k}: ${JSON.stringify(b)} → ${JSON.stringify(a)}`)
  }
  console.log(cmp.identical ? 'IDENTICAL' : 'DIFFERENT')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const baseline = args.compare ? JSON.parse(fs.readFileSync(args.compare, 'utf8')) : null
  const current = await record(args)
  if (args.out) fs.writeFileSync(args.out, `${JSON.stringify(current, null, 2)}\n`)
  if (!baseline) {
    if (args.json) process.stdout.write(`${JSON.stringify(current, null, 2)}\n`)
    else printRecord(current)
    return
  }
  const cmp = compare(baseline, current, Boolean(args.work))
  if (args.json) process.stdout.write(`${JSON.stringify(cmp, null, 2)}\n`)
  else printCompare(cmp)
  process.exitCode = cmp.identical ? 0 : 1
}

main().catch((err) => {
  console.error(err.message)
  process.exitCode = 1
})
