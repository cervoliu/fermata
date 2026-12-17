import { flushSync } from 'react-dom'
import type { PlaybackController } from '../core/playbackController'
import type { ScoreEdition, ScoreScrollMode } from '../core/types'
import type {
  CaptureDiagnostics,
  CapturePhase,
  CaptureReady,
  CaptureReceipt,
  CaptureRequest,
  FermataCaptureBridge,
} from '../export/contracts'

export interface CaptureCommitPayload {
  sequence: number
  phase: CapturePhase
  overlayOpacity: number
}

export const REQUIRED_CAPTURE_FONT_SPECS = [
  '400 16px "Cormorant Garamond"',
  '500 16px "Cormorant Garamond"',
  '600 16px "Cormorant Garamond"',
  'italic 400 16px "Cormorant Garamond"',
  '400 14px "JetBrains Mono"',
  '500 14px "JetBrains Mono"',
] as const

const CAPTURE_FONT_TIMEOUT_MS = 10_000

export interface ScoreAckPayload {
  sequence: number
  generation: number
  mode: ScoreScrollMode
  tick: number
  measure: number
  page?: number
  geometryRevision: number
}

interface PendingFrameWaiter {
  sequence: number
  timeSec: number
  lastObservedLayoutRev: number
  resolve: (receipt: CaptureReceipt) => void
  reject: (err: Error) => void
}

interface PendingReadyWaiter {
  resolve: (ready: CaptureReady) => void
  reject: (err: Error) => void
}

export class CaptureCoordinator {
  private disposed = false
  private sessionHydrated = false
  private localeReady = false
  private fontsSettled = false
  private expectedEdition: ScoreEdition = 'study'
  private expectedMode: ScoreScrollMode = 'scroll'
  private requiredViews = new Set<string>()
  private readyViews = new Set<string>()

  private pendingSequence = 0
  private committedSequence = 0
  private scoreAck: ScoreAckPayload | null = null
  private requestedPage: number | undefined
  private mountedPage: number | undefined
  private layoutRevision = 0
  private lastError: string | undefined

  private reactCommitTrigger: ((payload: CaptureCommitPayload) => void) | null = null
  private reapplyCallbacks = new Set<() => void>()

  private activeFrameWaiter: PendingFrameWaiter | null = null
  private readyWaiters: PendingReadyWaiter[] = []
  private settlingLayout = false

  public configure(opts: {
    edition: ScoreEdition
    mode: ScoreScrollMode
    requiredViews: string[]
  }): void {
    this.expectedEdition = opts.edition
    this.expectedMode = opts.mode
    this.requiredViews = new Set(opts.requiredViews)
  }

  public bindReactCommitTrigger(fn: ((payload: CaptureCommitPayload) => void) | null): void {
    this.reactCommitTrigger = fn
  }

  public registerReapply(cb: () => void): () => void {
    this.reapplyCallbacks.add(cb)
    return () => {
      this.reapplyCallbacks.delete(cb)
    }
  }

  public getCurrentSequence(): number {
    return this.pendingSequence
  }

  public setSessionHydrated(ready: boolean): void {
    this.sessionHydrated = ready
    this.tryResolveReady()
  }

  public setLocaleReady(ready: boolean): void {
    this.localeReady = ready
    this.tryResolveReady()
  }

  public reportViewReady(viewName: string): void {
    this.readyViews.add(viewName)
    this.tryResolveReady()
  }

  public reportScorePending(requestedPage?: number): void {
    this.requestedPage = requestedPage
    if (this.scoreAck && this.scoreAck.sequence === this.pendingSequence) {
      this.scoreAck = null
    }
  }

  public reportScoreAck(ack: ScoreAckPayload): void {
    this.scoreAck = ack
    this.mountedPage = ack.page
    this.requestedPage = ack.page
    this.readyViews.add('score')
    this.tryResolveReady()
    this.tryResolveFrame()
  }

  public reportScoreError(message: string): void {
    this.lastError = message
    const err = new Error(message)
    if (this.activeFrameWaiter) {
      const waiter = this.activeFrameWaiter
      this.activeFrameWaiter = null
      waiter.reject(err)
    }
    if (this.readyWaiters.length > 0) {
      const list = this.readyWaiters.splice(0)
      for (const w of list) w.reject(err)
    }
  }

  public reportReactCommitted(sequence: number): void {
    this.committedSequence = sequence
    this.tryResolveFrame()
  }

  public notifyLayoutInvalidated(): void {
    this.layoutRevision += 1
  }

  public getDiagnostics(): CaptureDiagnostics {
    const pendingViews: string[] = []
    if (!this.sessionHydrated) pendingViews.push('session')
    if (!this.localeReady) pendingViews.push('locale')
    if (!this.fontsSettled) pendingViews.push('fonts')
    if (!this.readyViews.has('score')) pendingViews.push('score')
    for (const v of this.requiredViews) {
      if (!this.readyViews.has(v)) pendingViews.push(v)
    }
    return {
      pendingSequence: this.pendingSequence || undefined,
      committedSequence: this.committedSequence || undefined,
      scoreSequence: this.scoreAck?.sequence,
      requestedPage: this.requestedPage,
      mountedPage: this.mountedPage,
      scoreGeneration: this.scoreAck?.generation ?? 0,
      layoutRevision: this.layoutRevision,
      pendingViews,
      lastError: this.lastError,
    }
  }

  private fontWaitPromise: Promise<void> | null = null

  private ensureFontsAfterMount(): Promise<void> {
    if (this.fontsSettled) return Promise.resolve()
    if (!this.fontWaitPromise) {
      this.fontWaitPromise = (async () => {
        if (typeof document === 'undefined' || !document.fonts) {
          this.fontsSettled = true
          return
        }
        let timeoutId: number | null = null
        try {
          const loadRequiredFaces = async () => {
            if (typeof document.fonts.load === 'function') {
              const results = await Promise.all(
                REQUIRED_CAPTURE_FONT_SPECS.map(async (spec) => {
                  const faces = await document.fonts.load(spec)
                  return { spec, faces }
                })
              )
              const missing = results
                .filter((r) => !Array.isArray(r.faces) || !r.faces.some((f) => f.status === 'loaded'))
                .map((r) => r.spec)
              if (missing.length > 0) {
                throw new Error(`Required local capture fonts unavailable: ${missing.join(', ')}`)
              }
            }
            if (document.fonts.ready) {
              await document.fonts.ready
            }
          }

          await Promise.race([
            loadRequiredFaces(),
            new Promise<never>((_, reject) => {
              timeoutId = window.setTimeout(() => {
                reject(
                  new Error(
                    `Required local capture fonts failed to settle within ${CAPTURE_FONT_TIMEOUT_MS}ms`
                  )
                )
              }, CAPTURE_FONT_TIMEOUT_MS)
            }),
          ])
          this.fontsSettled = true
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          this.reportScoreError(msg)
          throw err
        } finally {
          if (timeoutId !== null) {
            window.clearTimeout(timeoutId)
          }
        }
      })()
    }
    return this.fontWaitPromise
  }

  private isDomMountedAndScored(): boolean {
    if (this.disposed) return false
    if (!this.sessionHydrated || !this.localeReady) return false
    if (!this.scoreAck || this.scoreAck.geometryRevision <= 0) return false
    for (const v of this.requiredViews) {
      if (!this.readyViews.has(v)) return false
    }
    if (typeof document !== 'undefined') {
      const stage = document.querySelector('[data-fermata-stage]')
      if (!stage) return false
      const rect = stage.getBoundingClientRect()
      if (Math.abs(rect.width - 1920) > 2 || Math.abs(rect.height - 1080) > 2) {
        return false
      }
    }
    return true
  }

  private isStageReady(): boolean {
    return this.isDomMountedAndScored() && this.fontsSettled
  }

  private waitTwoStableRafs(): Promise<void> {
    return new Promise((resolve) => {
      let lastRev = this.layoutRevision
      let stableCount = 0
      let attempts = 0
      const step = () => {
        if (this.disposed) {
          resolve()
          return
        }
        attempts += 1
        if (this.layoutRevision === lastRev) {
          stableCount += 1
        } else {
          lastRev = this.layoutRevision
          stableCount = 0
        }
        if (stableCount >= 2 || attempts >= 12) {
          resolve()
          return
        }
        requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    })
  }

  private tryResolveReady(): void {
    if (this.readyWaiters.length === 0) return
    if (this.lastError) {
      const err = new Error(this.lastError)
      for (const w of this.readyWaiters.splice(0)) w.reject(err)
      return
    }
    if (!this.isDomMountedAndScored()) return

    void this.ensureFontsAfterMount()
      .then(() => {
        if (this.disposed || this.readyWaiters.length === 0) return
        if (!this.isStageReady()) return
        return this.waitTwoStableRafs().then(() => {
          if (this.disposed || this.readyWaiters.length === 0) return
          if (!this.isStageReady()) return
          const dpr: 1 | 2 = (typeof window !== 'undefined' && window.devicePixelRatio >= 1.5) ? 2 : 1
          const payload: CaptureReady = {
            schemaVersion: 1,
            stageWidth: 1920,
            stageHeight: 1080,
            deviceScaleFactor: dpr,
            edition: this.expectedEdition,
            mode: this.expectedMode,
            fontsReady: true,
            subscriptionsReady: true,
          }
          for (const w of this.readyWaiters.splice(0)) {
            w.resolve(payload)
          }
        })
      })
      .catch(() => {
        // Error already forwarded to readyWaiters via reportScoreError
      })
  }

  private settleAndReapply(waiter: PendingFrameWaiter): void {
    if (this.settlingLayout) return
    this.settlingLayout = true
    void this.waitTwoStableRafs().then(() => {
      if (this.disposed || this.activeFrameWaiter !== waiter) {
        this.settlingLayout = false
        return
      }
      try {
        waiter.lastObservedLayoutRev = this.layoutRevision
        for (const cb of this.reapplyCallbacks) {
          cb()
        }
        // Keep settlingLayout=true across reapply callbacks so synchronous notifyLayoutInvalidated()
        // + reportScoreAck() inside reapply cannot re-enter settleAndReapply infinitely.
        waiter.lastObservedLayoutRev = this.layoutRevision
      } finally {
        this.settlingLayout = false
      }
      this.tryResolveFrame()
    })
  }

  private tryResolveFrame(): void {
    const waiter = this.activeFrameWaiter
    if (!waiter || this.settlingLayout) return
    if (this.committedSequence !== waiter.sequence) return
    if (!this.scoreAck || this.scoreAck.sequence !== waiter.sequence) return

    if (this.layoutRevision !== waiter.lastObservedLayoutRev) {
      this.settleAndReapply(waiter)
      return
    }

    // Wait a single rAF so the browser composites the committed DOM/SVG/Canvas before screenshot;
    // re-check layoutRevision inside the callback in case ResizeObserver/lyrics invalidated layout mid-rAF.
    requestAnimationFrame(() => {
      if (this.disposed || this.activeFrameWaiter !== waiter) return
      if (this.layoutRevision !== waiter.lastObservedLayoutRev) {
        this.settleAndReapply(waiter)
        return
      }
      const ack = this.scoreAck
      if (!ack || ack.sequence !== waiter.sequence) return
      this.activeFrameWaiter = null
      waiter.resolve({
        sequence: waiter.sequence,
        timeSec: waiter.timeSec,
        tick: ack.tick,
        measure: ack.measure,
        beat: 1,
        edition: this.expectedEdition,
        mode: ack.mode,
        scoreGeneration: ack.generation,
        layoutRevision: this.layoutRevision,
        geometryRevision: ack.geometryRevision,
        page: ack.page,
        reactCommitted: true,
        scoreReady: true,
        layoutSettled: true,
      })
    })
  }

  public buildBridge(controller: PlaybackController): FermataCaptureBridge {
    return {
      ready: async (): Promise<CaptureReady> => {
        if (this.disposed) {
          throw new Error('Capture coordinator disposed')
        }
        if (this.lastError) {
          throw new Error(this.lastError)
        }
        return new Promise<CaptureReady>((resolve, reject) => {
          this.readyWaiters.push({ resolve, reject })
          this.tryResolveReady()
        })
      },

      renderFrame: (request: CaptureRequest): Promise<CaptureReceipt> => {
        if (this.disposed) {
          return Promise.reject(new Error('Capture coordinator disposed'))
        }
        if (this.lastError) {
          return Promise.reject(new Error(this.lastError))
        }
        if (this.activeFrameWaiter) {
          return Promise.reject(new Error('Another renderFrame() transaction is already in flight'))
        }
        if (!Number.isInteger(request.sequence) || request.sequence <= this.pendingSequence) {
          return Promise.reject(
            new Error(
              `Invalid non-monotonic capture sequence ${request.sequence} (last=${this.pendingSequence})`
            )
          )
        }
        if (!Number.isFinite(request.timeSec) || request.timeSec < 0) {
          return Promise.reject(new Error(`Invalid frame timestamp ${request.timeSec}`))
        }

        const startLayoutRevision = this.layoutRevision
        this.pendingSequence = request.sequence

        return new Promise<CaptureReceipt>((resolve, reject) => {
          this.activeFrameWaiter = {
            sequence: request.sequence,
            timeSec: request.timeSec,
            lastObservedLayoutRev: startLayoutRevision,
            resolve: (receipt) => {
              const liveFrame = controller.getFrame()
              resolve({
                ...receipt,
                beat: liveFrame.beat,
              })
            },
            reject,
          }

          try {
            flushSync(() => {
              controller.renderAtDeterministic(request.timeSec)
              this.reactCommitTrigger?.({
                sequence: request.sequence,
                phase: request.phase,
                overlayOpacity: request.overlayOpacity,
              })
            })
          } catch (err) {
            this.activeFrameWaiter = null
            reject(err instanceof Error ? err : new Error(String(err)))
            return
          }

          this.tryResolveFrame()
        })
      },

      diagnostics: (): CaptureDiagnostics => this.getDiagnostics(),

      dispose: (): void => {
        this.dispose()
      },
    }
  }

  public dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const err = new Error('Capture session disposed')
    if (this.activeFrameWaiter) {
      const waiter = this.activeFrameWaiter
      this.activeFrameWaiter = null
      waiter.reject(err)
    }
    for (const w of this.readyWaiters.splice(0)) {
      w.reject(err)
    }
    this.reapplyCallbacks.clear()
    this.reactCommitTrigger = null
  }
}
