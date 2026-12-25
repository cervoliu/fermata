import type {
  CaptureReady,
  CaptureReceipt,
  CaptureRequest,
  FermataCaptureBridge,
  FramePlan,
} from '../../src/export/contracts'
import type { DiscoveredBrowser } from './capabilities'

export interface CaptureBrowserSession {
  waitReady(timeoutMs: number, signal?: AbortSignal): Promise<CaptureReady>
  renderFrame(
    request: CaptureRequest,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<CaptureReceipt>
  capturePng(timeoutMs?: number, signal?: AbortSignal): Promise<Buffer>
  close(): Promise<void>
}

export function parsePngDimensions(png: Buffer): { width: number; height: number } | null {
  // PNG signature (8 bytes) + IHDR length/type (8 bytes) + width (4 BE) + height (4 BE)
  if (png.length < 24) return null
  if (
    png[0] !== 0x89 ||
    png[1] !== 0x50 ||
    png[2] !== 0x4e ||
    png[3] !== 0x47 ||
    png[12] !== 0x49 ||
    png[13] !== 0x48 ||
    png[14] !== 0x44 ||
    png[15] !== 0x52
  ) {
    return null
  }
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  }
}

export function isAllowedCaptureRequestUrl(reqUrl: string, allowedOrigin: string): boolean {
  if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:')) {
    return true
  }
  let parsed: URL
  try {
    parsed = new URL(reqUrl)
  } catch {
    return false
  }
  return parsed.origin === allowedOrigin
}

export function shouldAttachWorkerToken(
  reqUrl: string,
  method: string,
  allowedOrigin: string,
  sessionId: string
): boolean {
  if (method.toUpperCase() !== 'GET') return false
  let parsed: URL
  try {
    parsed = new URL(reqUrl)
  } catch {
    return false
  }
  if (parsed.origin !== allowedOrigin || parsed.search !== '' || parsed.hash !== '') {
    return false
  }
  const encodedId = encodeURIComponent(sessionId)
  return (
    parsed.pathname === `/api/export/render/${encodedId}` ||
    parsed.pathname === `/api/export/render/${encodedId}/score`
  )
}

export async function launchCaptureBrowser(params: {
  browser: DiscoveredBrowser
  plan: FramePlan
  serverOrigin: string
  sessionId: string
  workerToken: string
  launchTimeoutMs?: number
  signal?: AbortSignal
}): Promise<CaptureBrowserSession> {
  if (params.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  if (!params.browser.available || !params.browser.executablePath) {
    throw new Error('No compatible Chromium browser available for headless capture.')
  }

  let playwright: typeof import('playwright-core')
  try {
    playwright = await import('playwright-core')
  } catch (err) {
    throw new Error(
      `playwright-core is not installed (${err instanceof Error ? err.message : String(err)}). Run npm install in web/.`
    )
  }

  const originUrl = new URL(params.serverOrigin)
  const allowedOrigin = originUrl.origin

  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: params.browser.executablePath,
    chromiumSandbox: true,
    timeout: params.launchTimeoutMs ?? 20_000,
    args: [
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--font-render-hinting=none',
    ],
  })

  if (params.signal?.aborted) {
    await browser.close().catch(() => {})
    throw new DOMException('Aborted', 'AbortError')
  }

  const onLaunchAbort = () => {
    void browser.close().catch(() => {})
  }
  params.signal?.addEventListener('abort', onLaunchAbort, { once: true })

  try {
    const context = await browser.newContext({
      viewport: {
        width: params.plan.viewportWidth,
        height: params.plan.viewportHeight,
      },
      screen: {
        width: params.plan.viewportWidth,
        height: params.plan.viewportHeight,
      },
      deviceScaleFactor: params.plan.deviceScaleFactor,
      colorScheme: 'light',
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    })

    // Strictly isolate network to exact local origin (no remote webfont races across parallel workers);
    // attach worker token ONLY on the two exact GET hydration endpoints for this session.
    await context.route('**/*', async (route) => {
      const req = route.request()
      const reqUrl = req.url()
      if (!isAllowedCaptureRequestUrl(reqUrl, allowedOrigin)) {
        await route.abort('blockedbyclient')
        return
      }
      if (shouldAttachWorkerToken(reqUrl, req.method(), allowedOrigin, params.sessionId)) {
        await route.continue({
          headers: {
            ...req.headers(),
            'x-fermata-worker-token': params.workerToken,
          },
        })
        return
      }
      await route.continue()
    })

    const page = await context.newPage()
    const pageErrors: string[] = []
    page.on('pageerror', (err) => {
      pageErrors.push(err.message)
    })

    const targetUrl = `${allowedOrigin}/?renderSession=${encodeURIComponent(params.sessionId)}`
    await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    })

    let cdpSession: Awaited<ReturnType<typeof context.newCDPSession>> | null = null
    try {
      cdpSession = await context.newCDPSession(page)
    } catch {
      cdpSession = null
    }

    const withTimeoutAndAbort = <T>(
      promise: Promise<T>,
      ms: number,
      label: string,
      signal?: AbortSignal
    ): Promise<T> => {
      if (signal?.aborted) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'))
      }
      let timer: NodeJS.Timeout
      let onAbort: (() => void) | null = null
      const cleanup = () => {
        clearTimeout(timer)
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort)
        }
      }
      return Promise.race([
        promise.finally(cleanup),
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => {
            cleanup()
            const errSuffix =
              pageErrors.length > 0 ? ` (pageerror: ${pageErrors[pageErrors.length - 1]})` : ''
            reject(new Error(`${label} timed out after ${ms}ms${errSuffix}`))
          }, ms)
          if (signal) {
            onAbort = () => {
              cleanup()
              reject(new DOMException('Aborted', 'AbortError'))
            }
            signal.addEventListener('abort', onAbort, { once: true })
          }
        }),
      ])
    }

    const waitReady = async (timeoutMs: number, signal?: AbortSignal): Promise<CaptureReady> => {
      await withTimeoutAndAbort(
        page.waitForFunction(
          () => {
            const doc = (globalThis as { document?: { querySelector: (s: string) => { getAttribute: (k: string) => string | null; textContent: string | null } | null } }).document
            const fatal = doc?.querySelector('[data-fermata-fatal]')
            if (fatal) {
              throw new Error(
                fatal.getAttribute('data-fermata-fatal') || fatal.textContent || 'Fatal capture boot error'
              )
            }
            return Boolean((globalThis as { __fermataCapture?: FermataCaptureBridge }).__fermataCapture)
          },
          undefined,
          { timeout: timeoutMs }
        ),
        timeoutMs,
        'Waiting for window.__fermataCapture',
        signal
      )
      return withTimeoutAndAbort(
        page.evaluate(() => {
          const bridge = (globalThis as { __fermataCapture?: FermataCaptureBridge }).__fermataCapture
          if (!bridge) {
            throw new Error('window.__fermataCapture unavailable')
          }
          return bridge.ready()
        }),
        timeoutMs,
        'Capture session ready()',
        signal
      )
    }

    const renderFrame = async (
      request: CaptureRequest,
      timeoutMs: number,
      signal?: AbortSignal
    ): Promise<CaptureReceipt> => {
      return withTimeoutAndAbort(
        page.evaluate((req) => {
          const bridge = (globalThis as { __fermataCapture?: FermataCaptureBridge }).__fermataCapture
          if (!bridge) {
            throw new Error('window.__fermataCapture unavailable')
          }
          return bridge.renderFrame(req)
        }, request),
        timeoutMs,
        `renderFrame(seq=${request.sequence}, frame=${request.outputFrame}, phase=${request.phase}, t=${request.timeSec.toFixed(3)})`,
        signal
      )
    }

    // Calibrate CDP clip.scale on first frame so 4K works identically across Chromium/Playwright versions
    let cdpClipScale: number | null = params.plan.deviceScaleFactor
    let usePlaywrightScreenshot = !cdpSession

    const captureViaCdp = async (scale: number): Promise<Buffer> => {
      const res = (await cdpSession!.send('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: false,
        optimizeForSpeed: true,
        clip: {
          x: 0,
          y: 0,
          width: params.plan.viewportWidth,
          height: params.plan.viewportHeight,
          scale,
        },
      })) as { data: string }
      return Buffer.from(res.data, 'base64')
    }

    const expectedCaptureWidth = params.plan.viewportWidth * params.plan.deviceScaleFactor
    const expectedCaptureHeight = params.plan.viewportHeight * params.plan.deviceScaleFactor
    let firstCaptureCalibrated = false

    const capturePng = async (timeoutMs = 30_000, signal?: AbortSignal): Promise<Buffer> => {
      const runCapture = async (): Promise<Buffer> => {
        if (!usePlaywrightScreenshot && cdpSession && cdpClipScale !== null) {
          const buf = await captureViaCdp(cdpClipScale)
          if (!firstCaptureCalibrated) {
            firstCaptureCalibrated = true
            const dims = parsePngDimensions(buf)
            if (
              dims &&
              dims.width === expectedCaptureWidth &&
              dims.height === expectedCaptureHeight
            ) {
              return buf
            }
            // Retry with scale=1 in case this Chromium build multiplies clip.scale by DPR
            if (cdpClipScale !== 1) {
              const alt = await captureViaCdp(1)
              const altDims = parsePngDimensions(alt)
              if (
                altDims &&
                altDims.width === expectedCaptureWidth &&
                altDims.height === expectedCaptureHeight
              ) {
                cdpClipScale = 1
                return alt
              }
            }
            // Fall back to Playwright's device-scaled screenshot
            usePlaywrightScreenshot = true
          } else {
            return buf
          }
        }
        return page.screenshot({
          type: 'png',
          fullPage: false,
          scale: 'device',
          caret: 'hide',
        })
      }

      return withTimeoutAndAbort(runCapture(), timeoutMs, 'capturePng()', signal)
    }

    let closePromise: Promise<void> | null = null
    const close = (): Promise<void> => {
      if (!closePromise) {
        const closeOps = async () => {
          try {
            await cdpSession?.detach()
          } catch {
            // ignore
          }
          try {
            await context.close()
          } catch {
            // ignore
          }
          try {
            await browser.close()
          } catch {
            // ignore
          }
        }
        closePromise = new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            void browser.close().catch(() => {})
            resolve()
          }, 5000)
          void closeOps().finally(() => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
      return closePromise
    }

    params.signal?.removeEventListener('abort', onLaunchAbort)
    return { waitReady, renderFrame, capturePng, close }
  } catch (err) {
    params.signal?.removeEventListener('abort', onLaunchAbort)
    await browser.close().catch(() => {})
    throw err
  }
}
