import { AlignmentPoint, MeasureSegment, MeterSpec, TICKS_PER_QUARTER } from './types'
import { totalMovementTicks } from './tickMapper'
import { buildPerformanceTimeline } from './performanceTimeline'

export const VALID_METER_DENOMINATORS = new Set([1, 2, 4, 8, 16, 32])
export const MAX_TOTAL_MEASURES = 100_000
export const MAX_IRREGULAR_BAR_TICKS = 1_000_000

export class FermataInvariantError extends Error {
  constructor(message: string) {
    super(`[fermata invariant] ${message}`)
    this.name = 'FermataInvariantError'
  }
}

function safeFormatVal(v: unknown): string {
  if (v === null) return 'null'
  if (v === undefined) return 'undefined'
  if (typeof v === 'object') return Array.isArray(v) ? '[array]' : '[object]'
  return String(v)
}

/**
 * Pure runtime validator for MeterSpec (shared by browser invariants and export server validation;
 * identical to Python `pipeline/meter.py:validate_meter_spec`). Returns an error message or null.
 */
export function validateMeterSpec(raw: unknown, context = 'meter'): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return `${context}: must be an object`
  }
  const meter = raw as Record<string, unknown>
  const num = meter.numerator
  const den = meter.denominator
  const totalM = meter.totalMeasures

  if (typeof num !== 'number' || !Number.isSafeInteger(num) || num < 1 || num > 64) {
    return `${context}: numerator must be integer in [1, 64], got ${safeFormatVal(num)}`
  }
  if (typeof den !== 'number' || !Number.isSafeInteger(den) || !VALID_METER_DENOMINATORS.has(den)) {
    return `${context}: denominator must be in {1,2,4,8,16,32}, got ${safeFormatVal(den)}`
  }
  if (typeof totalM !== 'number' || !Number.isSafeInteger(totalM) || totalM < 1 || totalM > MAX_TOTAL_MEASURES) {
    return `${context}: totalMeasures must be safe integer in [1, ${MAX_TOTAL_MEASURES}], got ${safeFormatVal(totalM)}`
  }

  let hasPickup = false
  const validIrregulars: Array<{ m: number; ticks: number }> = []
  if (meter.irregularBars !== undefined) {
    if (!Array.isArray(meter.irregularBars)) {
      return `${context}: irregularBars must be an array`
    }
    let prevIm = -1
    for (let i = 0; i < meter.irregularBars.length; i++) {
      const entryRaw = meter.irregularBars[i]
      if (!entryRaw || typeof entryRaw !== 'object' || Array.isArray(entryRaw)) {
        return `${context}: irregularBars[${i}] must be an object`
      }
      const entry = entryRaw as Record<string, unknown>
      const im = entry.m
      const iticks = entry.ticks
      if (typeof im !== 'number' || !Number.isSafeInteger(im) || im < 0 || im > totalM) {
        return `${context}: irregularBars[${i}].m=${safeFormatVal(im)} outside [0, ${totalM}]`
      }
      if (im <= prevIm) {
        return `${context}: irregularBars[${i}].m=${im} must be strictly > previous m=${prevIm}`
      }
      if (
        typeof iticks !== 'number' ||
        !Number.isSafeInteger(iticks) ||
        iticks < 1 ||
        iticks > MAX_IRREGULAR_BAR_TICKS
      ) {
        return `${context}: irregularBars[${i}].ticks must be safe integer in [1, ${MAX_IRREGULAR_BAR_TICKS}], got ${safeFormatVal(iticks)}`
      }
      if (im === 0) hasPickup = true
      prevIm = im
      validIrregulars.push({ m: im, ticks: iticks })
    }
  }

  const validChanges: Array<{ m: number; numerator: number; denominator: number }> = []
  if (meter.changes !== undefined) {
    if (!Array.isArray(meter.changes)) {
      return `${context}: changes must be an array`
    }
    const minChangeM = hasPickup ? 1 : 2
    let prevM = minChangeM - 1
    let prevNum = num
    let prevDen = den
    for (let i = 0; i < meter.changes.length; i++) {
      const chRaw = meter.changes[i]
      if (!chRaw || typeof chRaw !== 'object' || Array.isArray(chRaw)) {
        return `${context}: changes[${i}] must be an object`
      }
      const ch = chRaw as Record<string, unknown>
      const cm = ch.m
      const cn = ch.numerator
      const cd = ch.denominator
      if (typeof cm !== 'number' || !Number.isSafeInteger(cm) || cm < minChangeM || cm > totalM) {
        return `${context}: changes[${i}].m=${safeFormatVal(cm)} outside [${minChangeM}, ${totalM}]`
      }
      if (cm <= prevM) {
        return `${context}: changes[${i}].m=${cm} must be strictly > previous m=${prevM}`
      }
      if (typeof cn !== 'number' || !Number.isSafeInteger(cn) || cn < 1 || cn > 64) {
        return `${context}: changes[${i}].numerator must be integer in [1, 64], got ${safeFormatVal(cn)}`
      }
      if (typeof cd !== 'number' || !Number.isSafeInteger(cd) || !VALID_METER_DENOMINATORS.has(cd)) {
        return `${context}: changes[${i}].denominator must be in {1,2,4,8,16,32}, got ${safeFormatVal(cd)}`
      }
      if (cn === prevNum && cd === prevDen) {
        return `${context}: changes[${i}] at m.${cm} repeats active signature ${cn}/${cd}`
      }
      prevM = cm
      prevNum = cn
      prevDen = cd
      validChanges.push({ m: cm, numerator: cn, denominator: cd })
    }
  }

  let chIdx = 0
  let curNum = num
  let curDen = den
  for (const { m: im, ticks: iticks } of validIrregulars) {
    if (im === 0) continue
    while (chIdx < validChanges.length && validChanges[chIdx].m <= im) {
      curNum = validChanges[chIdx].numerator
      curDen = validChanges[chIdx].denominator
      chIdx++
    }
    const nominal = curNum * Math.round((TICKS_PER_QUARTER * 4) / curDen)
    if (iticks === nominal) {
      return `${context}: irregularBars at m.${im} repeats nominal bar duration ${nominal} ticks`
    }
  }

  return null
}

/**
 * Validate MeterSpec invariants, throwing FermataInvariantError on violation.
 */
export function assertMeterSpecValid(meter: MeterSpec, context = 'meter'): void {
  const err = validateMeterSpec(meter, context)
  if (err) {
    throw new FermataInvariantError(err)
  }
}

/**
 * Validate strict tick & timestamp monotonicity and finite bounds on normalized alignment points.
 */
export function assertAlignmentPointsValid(
  points: AlignmentPoint[],
  meter: MeterSpec,
  context = 'alignment',
  segments?: readonly MeasureSegment[]
): void {
  assertMeterSpecValid(meter, `${context}.meter`)
  if (points.length < 2) {
    throw new FermataInvariantError(`${context}: expected at least 2 points, got ${points.length}`)
  }
  let maxTick: number
  if (segments !== undefined) {
    try {
      maxTick = buildPerformanceTimeline(meter, segments).totalPerfTicks
    } catch (err) {
      throw new FermataInvariantError(
        `${context}: ${err instanceof Error ? err.message : 'invalid performance segments'}`
      )
    }
  } else {
    maxTick = totalMovementTicks(meter)
  }
  for (let i = 0; i < points.length; i++) {
    const pt = points[i]
    if (
      !Number.isFinite(pt.tick) ||
      !Number.isFinite(pt.m) ||
      !Number.isFinite(pt.beat) ||
      !Number.isFinite(pt.timeSec)
    ) {
      throw new FermataInvariantError(`${context}: point[${i}] contains non-finite numeric fields`)
    }
    if (pt.tick < 0 || pt.tick > maxTick) {
      throw new FermataInvariantError(
        `${context}: point[${i}] tick=${pt.tick} outside [0, ${maxTick}]`
      )
    }
    if (pt.timeSec < 0) {
      throw new FermataInvariantError(`${context}: point[${i}] negative timeSec=${pt.timeSec}`)
    }
    if (i > 0) {
      if (pt.tick <= points[i - 1].tick) {
        throw new FermataInvariantError(
          `${context}: non-monotonic tick at index ${i} (${pt.tick} <= ${points[i - 1].tick})`
        )
      }
      if (pt.timeSec <= points[i - 1].timeSec) {
        throw new FermataInvariantError(
          `${context}: non-monotonic timeSec at index ${i} (${pt.timeSec} <= ${points[i - 1].timeSec})`
        )
      }
    }
  }
}

/**
 * Validate strict monotonicity and tick bounds on Verovio timemap event tables.
 */
export function assertTimemapTicksValid(
  entries: ReadonlyArray<{ tick: number }>,
  meter: MeterSpec,
  tableName: string
): void {
  assertMeterSpecValid(meter, `${tableName}.meter`)
  const maxTick = totalMovementTicks(meter)
  for (let i = 0; i < entries.length; i++) {
    const tick = entries[i].tick
    if (!Number.isFinite(tick) || tick < 0 || tick > maxTick) {
      throw new FermataInvariantError(
        `${tableName}[${i}]: tick=${tick} outside [0, ${maxTick}]`
      )
    }
    if (i > 0 && tick <= entries[i - 1].tick) {
      throw new FermataInvariantError(
        `${tableName}[${i}]: non-monotonic tick ${tick} <= ${entries[i - 1].tick}`
      )
    }
  }
}
