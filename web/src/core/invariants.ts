import { AlignmentPoint, MeterSpec } from './types'
import { totalMovementTicks } from './tickMapper'

export class FermataInvariantError extends Error {
  constructor(message: string) {
    super(`[fermata invariant] ${message}`)
    this.name = 'FermataInvariantError'
  }
}

/**
 * Validate strict tick & timestamp monotonicity and finite bounds on normalized alignment points.
 */
export function assertAlignmentPointsValid(
  points: AlignmentPoint[],
  meter: MeterSpec,
  context = 'alignment'
): void {
  if (points.length < 2) {
    throw new FermataInvariantError(`${context}: expected at least 2 points, got ${points.length}`)
  }
  const maxTick = totalMovementTicks(meter)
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
