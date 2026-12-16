import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  alignmentFilePath,
  computeCacheKey,
  deleteOverride,
  ensureCacheDirs,
  getCachePaths,
  isValidCacheKey,
  isValidSha256,
  readCachedAlignment,
  sanitizeAudioExt,
  scoreBlobPath,
  writeOverride,
  writeScoreBlob,
  type AlignmentPayload,
} from '../../server/alignCache'

const tempDirs: string[] = []

function makeTempCache() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fermata-align-cache-'))
  tempDirs.push(dir)
  const paths = getCachePaths(dir)
  ensureCacheDirs(paths)
  return paths
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('alignCache content-addressed storage', () => {
  const scoreSha = 'a'.repeat(64)
  const audioSha = 'b'.repeat(64)

  it('produces deterministic 24-hex cache keys sensitive to score, audio, and repeat mode', () => {
    const k1 = computeCacheKey({ scoreSha256: scoreSha, audioSha256: audioSha })
    const k2 = computeCacheKey({
      scoreSha256: scoreSha.toUpperCase(),
      audioSha256: audioSha.toUpperCase(),
    })
    const kRepeat = computeCacheKey({
      scoreSha256: scoreSha,
      audioSha256: audioSha,
      expandRepeats: true,
    })
    expect(k1).toBe(k2)
    expect(isValidCacheKey(k1)).toBe(true)
    expect(kRepeat).not.toBe(k1)
  })

  it('rejects malformed hashes and sanitizes audio extensions', () => {
    const paths = makeTempCache()
    expect(isValidSha256('../etc/passwd')).toBe(false)
    expect(() => scoreBlobPath(paths, '../etc/passwd')).toThrow()
    expect(() => alignmentFilePath(paths, '../../evil')).toThrow()
    expect(sanitizeAudioExt('mahler2.M4A')).toBe('.m4a')
    expect(sanitizeAudioExt('evil.sh')).toBe('.audio')
  })

  it('deduplicates score blobs and merges/resets user overrides cleanly', () => {
    const paths = makeTempCache()
    const sha = writeScoreBlob(paths, '<score-partwise/>')
    expect(isValidSha256(sha)).toBe(true)
    expect(fs.existsSync(scoreBlobPath(paths, sha))).toBe(true)

    const cacheKey = computeCacheKey({ scoreSha256: sha, audioSha256: audioSha })
    expect(readCachedAlignment(paths, cacheKey).hit).toBe(false)

    const base: AlignmentPayload = {
      schemaVersion: 2,
      recordingId: 'rec-test',
      label: 'Abbado Mvt 2',
      durationSec: 565,
      globalDelayMs: 0,
      inputBinding: { status: 'estimated', scoreSha256: sha, audioSha256: audioSha },
      points: [
        { tick: 0, m: 0, beat: 1, timeSec: 0 },
        { tick: 1440, m: 2, beat: 1, timeSec: 4.5 },
      ],
    }
    fs.writeFileSync(alignmentFilePath(paths, cacheKey), JSON.stringify(base), 'utf-8')

    const hitAuto = readCachedAlignment(paths, cacheKey)
    expect(hitAuto.hit).toBe(true)
    if (hitAuto.hit) {
      expect(hitAuto.hasOverride).toBe(false)
      expect(hitAuto.alignment.globalDelayMs).toBe(0)
    }

    writeOverride(paths, cacheKey, {
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      globalDelayMs: -30,
      points: [
        { tick: 0, m: 0, beat: 1, timeSec: 0.2, isPin: true },
        { tick: 1440, m: 2, beat: 1, timeSec: 4.7, isPin: true },
      ],
    })

    const hitReviewed = readCachedAlignment(paths, cacheKey)
    expect(hitReviewed.hit).toBe(true)
    if (hitReviewed.hit) {
      expect(hitReviewed.hasOverride).toBe(true)
      expect(hitReviewed.alignment.globalDelayMs).toBe(-30)
      expect(hitReviewed.alignment.inputBinding?.status).toBe('reviewed')
      expect(hitReviewed.alignment.points[0].timeSec).toBe(0.2)
    }

    deleteOverride(paths, cacheKey)
    const hitReset = readCachedAlignment(paths, cacheKey)
    expect(hitReset.hit).toBe(true)
    if (hitReset.hit) {
      expect(hitReset.hasOverride).toBe(false)
      expect(hitReset.alignment.points[0].timeSec).toBe(0)
    }
  })

  it('ignores malformed persisted overrides safely on read', () => {
    const paths = makeTempCache()
    const sha = writeScoreBlob(paths, '<score-partwise/>')
    const cacheKey = computeCacheKey({ scoreSha256: sha, audioSha256: audioSha })
    const base: AlignmentPayload = {
      schemaVersion: 2,
      recordingId: 'rec-test',
      label: 'Abbado Mvt 2',
      durationSec: 565,
      globalDelayMs: 0,
      points: [
        { tick: 0, m: 0, beat: 1, timeSec: 0 },
        { tick: 1440, m: 2, beat: 1, timeSec: 4.5 },
      ],
    }
    fs.writeFileSync(alignmentFilePath(paths, cacheKey), JSON.stringify(base), 'utf-8')
    fs.writeFileSync(
      path.join(paths.alignmentsDir, `${cacheKey}.override.json`),
      JSON.stringify({ schemaVersion: 2, globalDelayMs: 0, points: [null, null] }),
      'utf-8'
    )
    const read = readCachedAlignment(paths, cacheKey)
    expect(read.hit).toBe(true)
    if (read.hit) {
      expect(read.hasOverride).toBe(false)
      expect(read.alignment.points).toHaveLength(2)
    }
  })
})
