import type { ExportChapterSummary } from './contracts'

export function formatYoutubeTimestamp(sec: number): string {
  const total = Math.max(0, Math.floor(sec))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function normalizeChapterTitle(raw: string, fallback: string): string {
  const singleLine = raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return singleLine || fallback
}

export function formatChaptersText(chapters: readonly ExportChapterSummary[]): string {
  return chapters
    .map((ch, idx) => `${ch.youtubeTimestamp} ${normalizeChapterTitle(ch.title, `Part ${idx + 1}`)}`)
    .join('\n')
}

export function chaptersFilenameForMp4(mp4Filename: string): string {
  const base = mp4Filename.replace(/\.mp4$/i, '')
  return `${base}.chapters.txt`
}

/**
 * Inspect synthesized chapters against YouTube / Bilibili description-chapter rules
 * without mutating the accurate MP4 chapter table.
 */
export function checkChapterPlatformWarnings(
  chapters: readonly ExportChapterSummary[]
): string[] {
  const warnings: string[] = []
  if (chapters.length === 0) return warnings

  if (chapters[0].youtubeTimestamp !== '00:00') {
    warnings.push(
      `First chapter starts at ${chapters[0].youtubeTimestamp} instead of 00:00 (required by YouTube/Bilibili).`
    )
  }

  if (chapters.length < 3) {
    warnings.push(
      `Only ${chapters.length} chapter(s): YouTube description chapters require at least 3 chapters (embedded MP4 chapters and Bilibili still work).`
    )
  }

  const seenTimestamps = new Set<string>()
  const duplicateTimestamps: string[] = []
  const shortChapters: string[] = []
  for (const ch of chapters) {
    if (seenTimestamps.has(ch.youtubeTimestamp)) {
      duplicateTimestamps.push(ch.youtubeTimestamp)
    } else {
      seenTimestamps.add(ch.youtubeTimestamp)
    }
    const dur = ch.endSec - ch.startSec
    if (dur < 10 - 1e-6) {
      shortChapters.push(`"${ch.title}" (${dur.toFixed(1)}s)`)
    }
  }

  if (duplicateTimestamps.length > 0) {
    warnings.push(
      `Duplicate whole-second chapter timestamp(s): ${Array.from(new Set(duplicateTimestamps)).join(', ')}.`
    )
  }

  if (shortChapters.length > 0) {
    warnings.push(
      `Chapter(s) shorter than 10s (YouTube minimum chapter duration): ${shortChapters.join(', ')}.`
    )
  }

  return warnings
}
