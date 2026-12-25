import fs from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ViteDevServer } from 'vite'
import { describe, expect, it, vi } from 'vitest'
import { isValidAlignmentPoints, resolveFeatureScore } from '../../server/alignCache'
import { fermataAlignPlugin } from '../../server/alignPlugin'
import { runCliMain } from '../../server/cli/fermata-export'
import { buildRawWorkMovementAudioFilter } from '../../server/export/ffmpeg'
import { SessionStore } from '../../server/export/sessionStore'
import { fermataExportPlugin } from '../../server/exportPlugin'
import { createLocalSecurityContext, isAuthorizedLocalRequest } from '../../server/localRequest'
import { classifyWorkRelativePath, extractWorkPathFromRequestPathname } from '../../server/workPaths'
import { fermataWorksPlugin, serveWorkFileWithRange } from '../../server/worksPlugin'
import { LocaleProvider, useLocale } from '../i18n/context'
import type { UIKey } from '../i18n/en'
import { buildPartStaffMap, sanitizeVerovioSvg } from '../plugins/score-verovio/timemapIndex'
import { REQUIRED_CAPTURE_FONT_SPECS } from '../render/CaptureCoordinator'

describe('Audit must-fix regressions (server, audio sync, i18n, capture fonts)', () => {
  it('collapses dot-segment work routes and rejects cross-site Sec-Fetch-Site requests', () => {
    const webRoot = '/repo/web'
    for (const raw of [
      '/./works/mahler/sources/master.flac',
      '/foo/../works/mahler/sources/master.flac',
      '/works/../works/mahler/sources/master.flac',
    ]) {
      const parsed = extractWorkPathFromRequestPathname(raw, webRoot)
      expect(parsed).toEqual({ kind: 'works-route', relPath: 'mahler/sources/master.flac' })
      expect(classifyWorkRelativePath('sources/master.flac')).toBe('forbidden')
    }
    // Traversal inside a work stays forbidden
    const trav = extractWorkPathFromRequestPathname('/works/mahler/../../secret.txt', webRoot)
    expect(trav).toEqual({ kind: 'works-route', relPath: 'mahler/../../secret.txt' })
    expect(classifyWorkRelativePath('../../secret.txt')).toBe('forbidden')

    const sec = createLocalSecurityContext(() => 5173)
    const makeReq = (headers: Record<string, string>) =>
      ({ socket: { remoteAddress: '127.0.0.1' }, headers }) as unknown as IncomingMessage
    expect(isAuthorizedLocalRequest(makeReq({ host: 'localhost:5173', 'sec-fetch-site': 'same-origin' }), sec).ok).toBe(true)
    expect(isAuthorizedLocalRequest(makeReq({ host: 'localhost:5173', 'sec-fetch-site': 'none' }), sec).ok).toBe(true)
    expect(isAuthorizedLocalRequest(makeReq({ host: 'localhost:5173', 'sec-fetch-site': 'cross-site' }), sec).ok).toBe(false)
    expect(isAuthorizedLocalRequest(makeReq({ host: 'localhost:5173', 'sec-fetch-site': 'same-site' }), sec).ok).toBe(false)
  })

  it('rejects symlinked featureScore escapes outside the work directory', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fermata-feat-sym-'))
    try {
      const outside = path.join(tmp, 'secret.xml')
      fs.writeFileSync(outside, '<score-partwise/>')
      const worksDir = path.join(tmp, 'works')
      const mvtScoreDir = path.join(worksDir, 'sym1', 'movements', 'm1', 'score')
      fs.mkdirSync(mvtScoreDir, { recursive: true })
      fs.symlinkSync(outside, path.join(mvtScoreDir, 'full.xml'))
      fs.writeFileSync(
        path.join(worksDir, 'sym1', 'work.json'),
        JSON.stringify({ movements: [{ id: 'm1', paths: { featureScore: 'score/full.xml' } }] })
      )
      const prev = process.env.FERMATA_WORKS_DIR
      process.env.FERMATA_WORKS_DIR = worksDir
      try {
        expect(resolveFeatureScore(tmp, 'sym1', 'm1')).toBeNull()
      } finally {
        if (prev === undefined) delete process.env.FERMATA_WORKS_DIR
        else process.env.FERMATA_WORKS_DIR = prev
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('does not open a ReadStream when the client already aborted the Range response', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fermata-range-abort-'))
    try {
      const audio = path.join(tmp, 'rec.flac')
      fs.writeFileSync(audio, Buffer.alloc(128, 7))
      const spy = vi.spyOn(fs, 'createReadStream')
      try {
        const req = { method: 'GET', headers: { range: 'bytes=0-63' } } as unknown as IncomingMessage
        const res = {
          destroyed: true,
          writableEnded: false,
          statusCode: 0,
          setHeader: vi.fn(),
          end: vi.fn(),
          once: vi.fn(),
        } as unknown as ServerResponse
        serveWorkFileWithRange(req, res, audio, 'GET')
        expect(spy).not.toHaveBeenCalled()
      } finally {
        spy.mockRestore()
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('pads each raw chaptered movement audio stream to exact sourceAudioSamples', () => {
    const filter = buildRawWorkMovementAudioFilter({ startSec: 0, sourceAudioSamples: 480000 }, true)
    expect(filter).toContain('atrim=start_sample=0:end_sample=480000')
    expect(filter).toContain('apad=whole_len=480000')
  })

  it('returns the raw key string on missing i18n keys and gates capture on Newsreader', () => {
    let resolved = ''
    function Probe() {
      const { t } = useLocale()
      resolved = t('family.P1' as UIKey)
      return <span>{resolved}</span>
    }
    const html = renderToStaticMarkup(
      <LocaleProvider fixedLocale="en">
        <Probe />
      </LocaleProvider>
    )
    expect(resolved).toBe('family.P1')
    expect(html).toContain('family.P1')
    expect(REQUIRED_CAPTURE_FONT_SPECS.some((s) => s.includes('"Newsreader"'))).toBe(true)
    expect(REQUIRED_CAPTURE_FONT_SPECS.some((s) => s.includes('Cormorant'))).toBe(false)
  })

  it('sanitizes unsafe SVG tags/links and handles special-char part IDs without CSS selector errors', () => {
    const dirty =
      '<svg><script>alert(1)</script><foreignObject><div>x</div></foreignObject>' +
      '<g class="note" onclick="evil()" xlink:href="javascript:alert(2)" href="#ok"><path/></g></svg>'
    const clean = sanitizeVerovioSvg(dirty)
    expect(clean).not.toContain('<script')
    expect(clean).not.toContain('foreignObject')
    expect(clean).not.toContain('onclick')
    expect(clean).not.toContain('javascript:')
    expect(clean).toContain('href="#ok"')

    const xml = `<score-partwise version="4.0">
      <part-list>
        <score-part id='P1"quote'><part-name>Flute</part-name></score-part>
        <score-part id="P2\\slash"><part-name>Violoncello</part-name></score-part>
      </part-list>
      <part id='P1"quote'><measure number="1"><attributes><staves>2</staves></attributes></measure></part>
      <part id="P2\\slash"><measure number="1"/></part>
    </score-partwise>`
    const map = buildPartStaffMap(xml)
    expect(map.byInstrument.get('flute')).toEqual([0, 1])
    expect(map.byInstrument.get('cello')).toEqual([2])
  })

  it('enforces strict alignment monotonicity and fails fast on invalid CLI enum/worker flags', async () => {
    expect(
      isValidAlignmentPoints([
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 0, m: 1, beat: 1, timeSec: 1 },
      ])
    ).toBe(false)
    expect(
      isValidAlignmentPoints([
        { tick: 0.5, m: 1, beat: 1, timeSec: 0 },
        { tick: 480, m: 1, beat: 2, timeSec: 1 },
      ])
    ).toBe(false)

    await expect(runCliMain(['inspect', '--preset', 'typo-preset'])).rejects.toThrow(/Invalid --preset/)
    await expect(runCliMain(['inspect', '--framing', 'typo-framing'])).rejects.toThrow(/Invalid --framing/)
    await expect(runCliMain(['inspect', '--workers', '0'])).rejects.toThrow(/Invalid --workers/)
    await expect(runCliMain(['render', '--work', 'w', '--movement', 'm1', '--output', 'x.mp4'])).rejects.toThrow(
      /render does not accept --output/
    )

    // Transient EIO/EMFILE returns io_error instead of missing_or_corrupt so checkpoints survive
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fermata-ses-io-'))
    try {
      const store = new SessionStore(tmp)
      expect(store.inspectSealed('ses_0123456789abcdef', { verifyDisk: true }).status).toBe('missing_or_corrupt')
      const spy = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('Too many open files'), { code: 'EMFILE' })
      })
      try {
        expect(store.inspectSealed('ses_0123456789abcdef', { verifyDisk: true })).toMatchObject({ status: 'io_error' })
      } finally {
        spy.mockRestore()
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('enforces HTTP confinement, Sec-Fetch-Site, CSRF, and protected export dirs across all 3 Vite plugins', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fermata-http-mw-'))
    const prevWorks = process.env.FERMATA_WORKS_DIR
    const prevExports = process.env.FERMATA_EXPORTS_DIR
    try {
      const webRoot = path.join(tmp, 'web')
      const worksDir = path.join(tmp, 'works')
      const exportsDir = path.join(tmp, 'exports')
      fs.mkdirSync(path.join(webRoot, 'public', 'works'), { recursive: true })
      fs.mkdirSync(path.join(worksDir, 'sym1', 'sources'), { recursive: true })
      fs.mkdirSync(path.join(worksDir, 'sym1', 'movements', 'm1', 'audio'), { recursive: true })
      fs.mkdirSync(exportsDir, { recursive: true })
      fs.writeFileSync(path.join(worksDir, 'sym1', 'work.json'), JSON.stringify({ workId: 'sym1', movements: [] }))
      fs.writeFileSync(path.join(worksDir, 'sym1', 'sources', 'master.flac'), 'secret')
      fs.writeFileSync(path.join(worksDir, 'sym1', 'movements', 'm1', 'audio', 'rec.flac'), 'audio-bytes')
      fs.writeFileSync(path.join(exportsDir, 'secret.mp4'), 'mp4')
      process.env.FERMATA_WORKS_DIR = worksDir
      process.env.FERMATA_EXPORTS_DIR = exportsDir

      const middlewares: Array<(req: IncomingMessage, res: ServerResponse, next: () => void) => void> = []
      const httpServer = http.createServer((req, res) => {
        let i = 0
        const next = () => {
          const fn = middlewares[i++]
          if (fn) fn(req, res, next)
          else {
            res.statusCode = 200
            res.end('fallthrough-ok')
          }
        }
        next()
      })
      const fakeVite = {
        config: { root: webRoot, server: { fs: { deny: [] as string[] } } },
        httpServer,
        middlewares: {
          use: (fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => {
            middlewares.push(fn)
          },
        },
      } as unknown as ViteDevServer

      for (const plug of [fermataWorksPlugin(), fermataAlignPlugin(), fermataExportPlugin()]) {
        const cfg = plug.configureServer
        if (typeof cfg === 'function') cfg(fakeVite)
      }

      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
      try {
        const port = (httpServer.address() as AddressInfo).port
        const base = `http://127.0.0.1:${port}`

        // 1. Raw dot-segment wire URLs cannot fall through to Vite static server to expose sources/
        const rawGetStatus = (rawPath: string) =>
          new Promise<number>((resolve, reject) => {
            http
              .get({ host: '127.0.0.1', port, path: rawPath }, (res) => {
                res.resume()
                resolve(res.statusCode ?? 0)
              })
              .on('error', reject)
          })
        expect(await rawGetStatus('/./works/sym1/sources/master.flac')).toBe(403)
        expect(await rawGetStatus('/works/../works/sym1/sources/master.flac')).toBe(403)

        // 2. Cross-site Sec-Fetch-Site blocked on private audio, align API, and export API
        const crossAudio = await fetch(`${base}/works/sym1/movements/m1/audio/rec.flac`, {
          headers: { 'Sec-Fetch-Site': 'cross-site' },
        })
        expect(crossAudio.status).toBe(403)

        const sameAudio = await fetch(`${base}/works/sym1/movements/m1/audio/rec.flac`, {
          headers: { 'Sec-Fetch-Site': 'same-origin' },
        })
        expect(sameAudio.status).toBe(200)
        expect(sameAudio.headers.get('cross-origin-resource-policy')).toBe('same-origin')

        const crossAlign = await fetch(`${base}/api/align/jobs/nonexistent`, {
          headers: { 'Sec-Fetch-Site': 'cross-site' },
        })
        expect(crossAlign.status).toBe(403)

        // 3. Export POST without CSRF rejected; protected export storage path blocked
        const noCsrf = await fetch(`${base}/api/export/jobs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
        expect(noCsrf.status).toBe(403)

        const rawExportFs = await fetch(`${base}/@fs${exportsDir}/secret.mp4`)
        expect(rawExportFs.status).toBe(403)
      } finally {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()))
      }
    } finally {
      if (prevWorks === undefined) delete process.env.FERMATA_WORKS_DIR
      else process.env.FERMATA_WORKS_DIR = prevWorks
      if (prevExports === undefined) delete process.env.FERMATA_EXPORTS_DIR
      else process.env.FERMATA_EXPORTS_DIR = prevExports
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
