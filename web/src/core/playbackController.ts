import { AlignmentPoint, MeasureSegment, MeterSpec, RecordingSlot, RenderFrame } from './types'
import { barBeatToTick, tickToTime, timeToTick } from './tickMapper'
import {
  buildPerformanceTimeline,
  PerformanceTimeline,
  perfTickToScorePosition,
  scoreTickToPerfTick,
} from './performanceTimeline'

export type FrameListener = (frame: RenderFrame) => void

declare global {
  interface Window {
    __renderAt?: (timeSec: number) => RenderFrame
  }
}

/**
 * Imperative 60fps PlaybackController.
 * Drives Verovio cursor, BeatMap Canvas, and timeline progress without React per-frame re-renders.
 * Supports both real local audio (FLAC/WAV/MP3/M4A via HTMLAudioElement) and a built-in Demo Clock.
 */
export class PlaybackController {
  private audio: HTMLAudioElement
  private meter: MeterSpec
  private recording: RecordingSlot
  private timeline: PerformanceTimeline
  private listeners = new Set<FrameListener>()
  private rafId: number | null = null

  private isPlaying = false
  private demoTimeSec = 0
  private deterministicTimeOverride: number | null = null
  private pendingSeekTime: number | null = null
  private activeSeekTarget: number | null = null
  private lastRafMs: number | null = null
  private playbackRate = 1
  private playGen = 0
  private loadGen = 0
  private currentFrame: RenderFrame

  // Live-audio edge-anchored monotonic PLL clock (strictly bypassed in Demo Clock & deterministic mode)
  private pllSmoothedTime: number | null = null
  private pllLastRawAudioTime: number | null = null
  private pllEffectiveRate = 1
  private pllStalled = false

  private readonly onAudioEnded: () => void
  private readonly onLoadedMetadata: () => void
  private readonly onAudioWaiting: () => void
  private readonly onAudioPlaying: () => void
  private readonly onAudioSeeking: () => void
  private readonly onAudioSeeked: () => void
  private readonly onAudioRateChange: () => void
  private readonly renderAtHandler: (t: number) => RenderFrame

  constructor(meter: MeterSpec, initialRecording: RecordingSlot) {
    this.meter = meter
    this.recording = initialRecording
    this.timeline = buildPerformanceTimeline(meter, initialRecording.segments)
    this.audio = new Audio()
    this.audio.preload = 'auto'

    this.onAudioEnded = () => this.pause()
    this.onLoadedMetadata = () => {
      this.audio.playbackRate = this.playbackRate
      if (this.deterministicTimeOverride !== null) return
      if (this.pendingSeekTime !== null) {
        const target = Math.max(0, Math.min(this.getDurationSec(), this.pendingSeekTime))
        this.pendingSeekTime = null
        this.activeSeekTarget = target
        this.resetPll()
        this.audio.currentTime = target
        this.emitFrame(target)
      }
    }
    this.onAudioWaiting = () => {
      this.pllStalled = true
    }
    this.onAudioPlaying = () => {
      this.pllStalled = false
    }
    this.onAudioSeeking = () => {
      this.resetPll()
    }
    this.onAudioSeeked = () => {
      this.activeSeekTarget = null
      this.resetPll()
    }
    this.onAudioRateChange = () => {
      this.pllEffectiveRate = this.playbackRate
    }

    this.audio.addEventListener('ended', this.onAudioEnded)
    this.audio.addEventListener('loadedmetadata', this.onLoadedMetadata)
    this.audio.addEventListener('waiting', this.onAudioWaiting)
    this.audio.addEventListener('playing', this.onAudioPlaying)
    this.audio.addEventListener('canplay', this.onAudioPlaying)
    this.audio.addEventListener('seeking', this.onAudioSeeking)
    this.audio.addEventListener('seeked', this.onAudioSeeked)
    this.audio.addEventListener('ratechange', this.onAudioRateChange)

    if (!initialRecording.isDemoClock && initialRecording.objectUrl) {
      this.audio.defaultPlaybackRate = this.playbackRate
      this.audio.src = initialRecording.objectUrl
      this.audio.load()
    }

    this.currentFrame = this.computeFrame(0)
    this.renderAtHandler = (t: number) => this.renderAtDeterministic(t)
    window.__renderAt = this.renderAtHandler
  }

  public isDeterministic(): boolean {
    return this.deterministicTimeOverride !== null
  }

  public getRawMediaTimeSec(): number {
    return this.getRawTimeSec()
  }

  public getFrame(): RenderFrame {
    return this.currentFrame
  }

  public getTimeline(): PerformanceTimeline {
    return this.timeline
  }

  public subscribe(listener: FrameListener): () => void {
    this.listeners.add(listener)
    listener(this.currentFrame)
    return () => {
      this.listeners.delete(listener)
    }
  }

  public setRecording(slot: RecordingSlot, preservePosition = true): void {
    const prevScoreTick = this.currentFrame.scoreTick
    const prevPassIndex = this.currentFrame.passIndex
    const wasPlaying = this.isPlaying
    this.stopSilent()
    this.loadGen++
    this.deterministicTimeOverride = null

    this.recording = slot
    this.timeline = buildPerformanceTimeline(this.meter, slot.segments)
    const targetPerfTick = preservePosition
      ? scoreTickToPerfTick(prevScoreTick, this.meter, this.timeline, {
          preferredPassIndex: prevPassIndex,
        })
      : 0
    const targetTime = preservePosition ? this.resolveSeekTimeForPerfTick(targetPerfTick, slot) : 0

    if (!slot.isDemoClock && slot.objectUrl) {
      this.audio.defaultPlaybackRate = this.playbackRate
      this.audio.src = slot.objectUrl
      this.pendingSeekTime = targetTime
      this.activeSeekTarget = null
      this.resetPll()
      this.audio.load()
      this.demoTimeSec = targetTime
      this.emitFrame(targetTime)
    } else {
      this.pendingSeekTime = null
      this.activeSeekTarget = null
      this.resetPll()
      this.audio.removeAttribute('src')
      this.audio.load()
      this.demoTimeSec = Math.max(0, Math.min(slot.durationSec, targetTime))
      this.emitFrame(this.demoTimeSec)
    }

    if (wasPlaying) {
      void this.play()
    }
  }

  public setMeter(meter: MeterSpec, clearSegments = false): void {
    this.meter = meter
    if (clearSegments) {
      if (this.recording.segments !== undefined) {
        this.recording = { ...this.recording, segments: undefined }
      }
      this.timeline = buildPerformanceTimeline(meter)
    } else {
      try {
        this.timeline = buildPerformanceTimeline(meter, this.recording.segments)
      } catch {
        this.recording = { ...this.recording, segments: undefined }
        this.timeline = buildPerformanceTimeline(meter)
      }
    }
    this.emitFrame(this.getRawTimeSec())
  }

  public updateAlignment(
    points: AlignmentPoint[],
    globalDelayMs?: number,
    segments?: MeasureSegment[] | null
  ): void {
    const nextSegments =
      segments === null ? undefined : segments !== undefined ? segments : this.recording.segments
    this.recording = {
      ...this.recording,
      alignment: points,
      segments: nextSegments,
      globalDelayMs: globalDelayMs ?? this.recording.globalDelayMs,
    }
    this.timeline = buildPerformanceTimeline(this.meter, nextSegments)
    this.emitFrame(this.getRawTimeSec())
  }

  public setPlaybackRate(rate: number): void {
    this.playbackRate = rate
    this.pllEffectiveRate = rate
    this.audio.defaultPlaybackRate = rate
    if (!this.recording.isDemoClock) {
      this.audio.playbackRate = rate
    }
  }

  public async play(): Promise<void> {
    if (this.isPlaying) return
    const gen = ++this.playGen
    this.isPlaying = true
    this.deterministicTimeOverride = null
    this.lastRafMs = null
    this.resetPll()

    if (!this.recording.isDemoClock && this.recording.objectUrl) {
      try {
        await this.audio.play()
      } catch {
        if (this.playGen === gen) {
          this.isPlaying = false
          this.emitFrame(this.getRawTimeSec())
        }
        return
      }
      if (this.playGen !== gen) return
    }

    this.startLoop()
    this.emitFrame(this.getRawTimeSec())
  }

  public pause(): void {
    if (!this.isPlaying) return
    this.stopSilent()
    this.emitFrame(this.getRawTimeSec())
  }

  public togglePlay(): void {
    if (this.isPlaying) this.pause()
    else void this.play()
  }

  public seekTime(timeSec: number): void {
    const clamped = Math.max(0, Math.min(this.getDurationSec(), timeSec))
    this.deterministicTimeOverride = null
    this.demoTimeSec = clamped
    this.resetPll()
    if (!this.recording.isDemoClock && this.recording.objectUrl) {
      if (this.audio.readyState >= 1) {
        this.pendingSeekTime = null
        this.activeSeekTarget = clamped
        this.audio.currentTime = clamped
      } else {
        this.pendingSeekTime = clamped
        this.activeSeekTarget = null
      }
    }
    this.emitFrame(clamped)
  }

  private resolveSeekTimeForPerfTick(perfTick: number, slot: RecordingSlot = this.recording): number {
    const delaySec = (slot.globalDelayMs || 0) / 1000
    const maxDur = slot === this.recording ? this.getDurationSec() : slot.durationSec
    let t = Math.max(0, Math.min(maxDur, tickToTime(perfTick, slot.alignment) - delaySec))
    // Guard IEEE-754 inverse roundtrip landing 1-2 ULPs before a segment boundary (previous pass)
    if (t < maxDur && timeToTick(Math.max(0, t + delaySec), slot.alignment) < perfTick) {
      let step = 1e-6
      while (t < maxDur && step <= 1e-3 && timeToTick(Math.max(0, t + delaySec), slot.alignment) < perfTick) {
        t = Math.min(maxDur, t + step)
        step *= 4
      }
    }
    return t
  }

  public seekPerfTick(perfTick: number): void {
    this.seekTime(this.resolveSeekTimeForPerfTick(perfTick))
  }

  public seekScoreTick(scoreTick: number, preferredSegmentIndex?: number): void {
    const prefSeg = preferredSegmentIndex ?? this.currentFrame.segmentIndex
    const perfTick = scoreTickToPerfTick(scoreTick, this.meter, this.timeline, {
      preferredSegmentIndex: prefSeg,
    })
    this.seekPerfTick(perfTick)
  }

  public seekMeasure(m: number, preferredSegmentIndex?: number): void {
    this.seekScoreTick(barBeatToTick(m, 1, this.meter), preferredSegmentIndex)
  }

  /**
   * Stateless deterministic stepping for headless Chrome / FFmpeg export.
   */
  public renderAtDeterministic(timeSec: number): RenderFrame {
    this.stopSilent()
    const clamped = Math.max(0, Math.min(this.getDurationSec(), timeSec))
    this.demoTimeSec = clamped
    this.deterministicTimeOverride = clamped
    this.pendingSeekTime = null
    this.activeSeekTarget = null
    this.resetPll()
    if (!this.recording.isDemoClock && this.recording.objectUrl && this.audio.readyState >= 1) {
      this.audio.currentTime = clamped
    }
    this.emitFrame(clamped)
    return this.currentFrame
  }

  public dispose(): void {
    this.stopSilent()
    this.audio.removeEventListener('ended', this.onAudioEnded)
    this.audio.removeEventListener('loadedmetadata', this.onLoadedMetadata)
    this.audio.removeEventListener('waiting', this.onAudioWaiting)
    this.audio.removeEventListener('playing', this.onAudioPlaying)
    this.audio.removeEventListener('canplay', this.onAudioPlaying)
    this.audio.removeEventListener('seeking', this.onAudioSeeking)
    this.audio.removeEventListener('seeked', this.onAudioSeeked)
    this.audio.removeEventListener('ratechange', this.onAudioRateChange)
    this.audio.removeAttribute('src')
    this.audio.load()
    this.listeners.clear()
    if (window.__renderAt === this.renderAtHandler) {
      delete window.__renderAt
    }
  }

  private resetPll(): void {
    this.pllSmoothedTime = null
    this.pllLastRawAudioTime = null
    this.pllEffectiveRate = this.playbackRate
    this.pllStalled = false
  }

  private stopSilent(): void {
    this.playGen++
    this.isPlaying = false
    this.resetPll()
    if (!this.recording.isDemoClock) {
      this.audio.pause()
    }
    this.stopLoop()
  }

  private getDurationSec(): number {
    if (!this.recording.isDemoClock && Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
      return this.audio.duration
    }
    return this.recording.durationSec
  }

  private getRawTimeSec(): number {
    if (this.deterministicTimeOverride !== null) {
      return this.deterministicTimeOverride
    }
    if (!this.recording.isDemoClock && this.recording.objectUrl) {
      if (this.pendingSeekTime !== null) return this.pendingSeekTime
      if (this.audio.seeking && this.activeSeekTarget !== null) return this.activeSeekTarget
      return this.audio.currentTime || 0
    }
    return this.demoTimeSec
  }

  private advanceLiveAudioPll(dtSec: number): number {
    if (this.pendingSeekTime !== null) {
      this.resetPll()
      return this.pendingSeekTime
    }
    if (this.audio.seeking && this.activeSeekTarget !== null) {
      this.resetPll()
      return this.activeSeekTarget
    }

    const duration = this.getDurationSec()
    const raw = Math.max(0, Math.min(duration, this.audio.currentTime || 0))

    if (this.pllSmoothedTime === null || this.pllLastRawAudioTime === null) {
      this.pllSmoothedTime = raw
      this.pllLastRawAudioTime = raw
      this.pllEffectiveRate = this.playbackRate
      return raw
    }

    const prevSmoothed = this.pllSmoothedTime
    const maxLead = Math.max(0.1, 0.1 * this.playbackRate)

    // Clear stale stall flag if the underlying audio clock visibly advanced
    if (raw > this.pllLastRawAudioTime) {
      this.pllStalled = false
    }

    const canExtrapolate =
      !this.pllStalled &&
      !this.audio.paused &&
      !this.audio.seeking &&
      this.audio.readyState >= 3

    // Predict current-frame time FIRST so phase error compares raw audio against NOW (zero 1-frame lead)
    const predicted =
      canExtrapolate && dtSec > 0
        ? prevSmoothed + dtSec * this.pllEffectiveRate
        : prevSmoothed

    let nextSmoothed: number
    if (raw !== this.pllLastRawAudioTime) {
      this.pllLastRawAudioTime = raw
      const err = raw - predicted
      if (Math.abs(err) > 0.15) {
        // Hard-snap directly to raw audio time without extra post-snap extrapolation
        nextSmoothed = raw
        this.pllEffectiveRate = this.playbackRate
      } else {
        const trim = Math.max(-0.06, Math.min(0.06, err * 4.0))
        this.pllEffectiveRate = this.playbackRate * (1 + trim)
        const cap = Math.min(duration, raw + maxLead)
        nextSmoothed = Math.max(prevSmoothed, Math.min(cap, predicted))
      }
    } else {
      const cap = Math.min(duration, this.pllLastRawAudioTime + maxLead)
      nextSmoothed = Math.max(prevSmoothed, Math.min(cap, predicted))
    }

    this.pllSmoothedTime = nextSmoothed
    return nextSmoothed
  }

  private computeFrame(rawTimeSec: number): RenderFrame {
    const visualTime = Math.max(0, rawTimeSec + (this.recording.globalDelayMs || 0) / 1000)
    const perfTick = timeToTick(visualTime, this.recording.alignment)
    const pos = perfTickToScorePosition(perfTick, this.meter, this.timeline)
    return {
      timeSec: rawTimeSec,
      durationSec: this.getDurationSec(),
      perfTick: pos.perfTick,
      scoreTick: pos.scoreTick,
      m: pos.m,
      beat: pos.beat,
      beatProgress: pos.beatProgress,
      segmentIndex: pos.segmentIndex,
      passIndex: pos.passIndex,
      isTerminal: pos.isTerminal,
      isPlaying: this.isPlaying,
      recordingId: this.recording.id,
    }
  }

  private emitFrame(rawTimeSec: number): void {
    this.currentFrame = this.computeFrame(rawTimeSec)
    for (const listener of this.listeners) {
      listener(this.currentFrame)
    }
  }

  private startLoop(): void {
    this.stopLoop()
    this.lastRafMs = null
    const step = (now: number) => {
      if (!this.isPlaying) return
      let dtSec = 0
      if (this.lastRafMs !== null) {
        dtSec = Math.max(0, Math.min(0.05, (now - this.lastRafMs) / 1000))
      }
      this.lastRafMs = now

      if (this.recording.isDemoClock) {
        this.demoTimeSec += dtSec * this.playbackRate
        if (this.demoTimeSec >= this.recording.durationSec) {
          this.demoTimeSec = this.recording.durationSec
          this.emitFrame(this.demoTimeSec)
          this.pause()
          return
        }
        this.emitFrame(this.demoTimeSec)
      } else {
        this.emitFrame(this.advanceLiveAudioPll(dtSec))
      }

      this.rafId = requestAnimationFrame(step)
    }
    this.rafId = requestAnimationFrame(step)
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.lastRafMs = null
  }
}
