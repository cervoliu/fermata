// Run from web/ against its local Vite development server. Instrumentation
// is confined to the Playwright page, never written to application sources.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'
import { build } from 'esbuild'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' }, viewport: { type: 'string', default: '1600x900' },
    'no-direction': { type: 'boolean' },
    bpm: { type: 'string', default: '96' }, replay: { type: 'boolean' }, blinded: { type: 'boolean' },
  },
})
const [width, height] = values.viewport.split('x').map(Number)
const bpm = Number(values.bpm)
if (!values.out || !positionals.length || ![width, height, bpm].every(n => n > 0 && Number.isFinite(n))) {
  throw new Error('Usage: node bench/run.mjs --out DIR [--viewport 1600x900] [--bpm 96] [--replay] [--blinded] [--no-direction] workId/mvt | file.mxl ...')
}
fs.mkdirSync(values.out, { recursive: true })
const origin = 'http://localhost:5173'
const sha = data => createHash('sha256').update(data).digest('hex')
const planner = 'src/plugins/score-verovio/'
const revision = Object.fromEntries(['directorPlanner','trajectorySampler','placementSolver','occurrencePassageModel']
  .map(name => [name, sha(fs.readFileSync(planner + name + '.ts'))]))

// Bundle a second, observed planner. Its result must match the live one.
async function auditBundle() {
  const module = await build({ entryPoints: ['bench/cutAudit.ts'], bundle: true, write: false, format: 'esm' })
  const { transform } = await import('data:text/javascript;base64,' + Buffer.from(module.outputFiles[0].contents).toString('base64'))
  const result = await build({
    entryPoints: ['bench/measure.ts'], write: false, bundle: true, globalName: 'directorBench',
    plugins: [{ name: 'audit', setup(ctx) {
      ctx.onLoad({ filter: /\/directorPlanner\.ts$/ }, ({ path }) => ({
        contents: transform(fs.readFileSync(path, 'utf8')), loader: 'ts',
      }))
    } }],
  })
  return result.outputFiles[0].text
}

async function run(browser, target, script) {
  const page = await browser.newPage({ viewport: { width, height } })
  const local = /^[\w-]+\/[\w-]+$/.test(target)
  const id = local ? target.replace('/', '-') : path.basename(target)
  if (local && values.blinded) throw Error('Use --blinded with external scores only')
  const bytes = local ? null : fs.readFileSync(target)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  try {
    // A development reload would silently replace an injected external score.
    await page.routeWebSocket(/^ws:\/\/(localhost|127\.0\.0\.1):5173\//, () => {})
    if (values['no-direction']) {
      await page.route('**/guide/direction.json*', route => route.fulfill({ status: 404, body: '' }))
    }
    if (!local) await page.route(/\/src\/main\.tsx/, route =>
      route.fulfill({ contentType: 'text/javascript', body: 'export {}' }))
    await page.route(/\/(App|ContinuousScoreView)\.tsx/, async route => {
      const response = await route.fetch()
      const body = (await response.text())
        .replace('scroll: "study"', 'scroll: "full"')
        .replace('const directedPlan = planDirectedPresentation({', `const directedPlan = (input => {
          const plan = planDirectedPresentation(input)
          window.__directorScene = { input, plan, bundle, recording: activeRecording, controller, musicXml }
          return plan
        })({`)
      await route.fulfill({ response, body })
    })
    const [work, mvt] = target.split('/')
    await page.goto(local ? origin + '/?work=' + work + '&mvt=' + mvt : origin)
    if (bytes) await page.evaluate(async args => {
      const app = await import('/bench/external.tsx')
      app.mount(...args)
    }, [bytes.toString('base64'), bpm, height, !!values.blinded])
    await page.waitForFunction(local => {
      if (window.__directorError) throw new Error(window.__directorError)
      const s = window.__directorScene
      return s && (!local || (s.recording && !s.recording.isDemoClock && s.controller.audio.readyState >= 2))
    }, local, { timeout: 360_000 })
    await page.addScriptTag({ content: script })
    const result = await page.evaluate(replay => directorBench.measure(window.__directorScene, replay), !!values.replay)
    const file = path.join(values.out, id + '.json')
    fs.writeFileSync(file, JSON.stringify({
      id, revision, chrome: browser.version(), viewport: [width, height],
      input: bytes ? { sha256: sha(bytes), bpm, blinded: !!values.blinded } : { work, mvt, noDirection: !!values['no-direction'] }, ...result,
    }, null, 2) + '\n')
    const { entries, ...guide } = result.guide ?? {}
    console.log(id, JSON.stringify({ ...result.summary, guide }))
  } catch (e) {
    const message = await page.evaluate(() => document.body.innerText.slice(0, 200)).catch(() => '')
    console.error(id, e.message.slice(0, 600), errors.slice(0, 3), message)
    process.exitCode = 1
  } finally {
    await page.close()
  }
}

const script = await auditBundle()
const browser = await chromium.launch(process.env.FERMATA_BROWSER_PATH
  ? { executablePath: process.env.FERMATA_BROWSER_PATH } : { channel: 'chrome' })
try {
  for (const target of positionals) await run(browser, target, script)
} finally {
  await browser.close()
}
