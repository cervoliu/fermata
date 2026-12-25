import { OrchestralFamilyId } from './types'

export const FAMILY_DEFAULTS: Record<
  OrchestralFamilyId,
  { id: OrchestralFamilyId; label: string; color: string }
> = {
  vocal: { id: 'vocal', label: 'Vocal / Choir', color: '#7c5278' },
  woodwinds: { id: 'woodwinds', label: 'Woodwinds', color: '#5d7b61' },
  brass: { id: 'brass', label: 'Brass', color: '#a87b2d' },
  strings_high: { id: 'strings_high', label: 'Strings (High)', color: '#2b7a9b' },
  strings_low: { id: 'strings_low', label: 'Strings (Low)', color: '#b6543d' },
  harp_keys: { id: 'harp_keys', label: 'Harp / Keys', color: '#7c5278' },
  percussion: { id: 'percussion', label: 'Timpani / Perc.', color: '#8b8d94' },
  ensemble: { id: 'ensemble', label: 'Ensemble', color: '#6b7280' },
}

/**
 * Unified orchestral family classifier shared across BeatMap, Motif overlay
 * fallback, and external .mxl imports.
 * Compound instrument names (bass clarinet, bass trombone, bass drum, contrabass)
 * are checked BEFORE generic vocal "bass" to avoid misclassification.
 */
export function classifyPartFamily(
  name: string
): { id: OrchestralFamilyId; label: string; color: string } {
  const lower = name.trim().toLowerCase()
  if (!lower) return FAMILY_DEFAULTS.ensemble

  // 1. Compound & unambiguous orchestral families first
  if (
    /\b(bass\s+clarinet|contrabassoon|piccolo|picc\.?|flute|fl\.|flöte|oboe|ob\.|english\s+horn|cor\s+anglais|clarinet|cl\.|klarinette|bassoon|bsn\.?|fagott|sax|woodwind|ww\.)/.test(
      lower
    ) ||
    /木管|长笛|双簧管|单簧管|巴松|大管|短笛|英国管/.test(lower)
  ) {
    return FAMILY_DEFAULTS.woodwinds
  }
  if (
    /\b(bass\s+trombone|horn|hn\.|hörner|corno|trumpet|tpt\.?|trompete|cornet|trombone|tbn\.?|posaune|tuba|brass|br\.)/.test(
      lower
    ) ||
    /圆号|小号|长号|大号|铜管/.test(lower)
  ) {
    return FAMILY_DEFAULTS.brass
  }
  if (
    /\b(bass\s+drum|timpani|timp\.?|pauken|percussion|perc\.?|drum|cymbal|becken|triangle|glock|gong|tam-tam|bell)/.test(
      lower
    ) ||
    /定音鼓|打击乐|三角铁|钹|鼓/.test(lower)
  ) {
    return FAMILY_DEFAULTS.percussion
  }
  if (
    /\b(contrabass|double\s+bass|kontrabass|cb\.|violoncello|cello|vc\.|viola|vla\.?|bratsche|strings\s*\(low\)|low\s*str\.?|lower[\s-]strings)/.test(
      lower
    ) ||
    /大提琴|低音提琴|中提琴|大提|低音弦乐/.test(lower)
  ) {
    return FAMILY_DEFAULTS.strings_low
  }
  if (
    /\b(violin|vln\.?|geige|violino|strings\s*\(high\)|upper[\s-]strings|high\s*str\.?)/.test(
      lower
    ) ||
    /小提琴|一提|二提|高音弦乐/.test(lower)
  ) {
    return FAMILY_DEFAULTS.strings_high
  }
  if (
    /\b(harp|hp\.|harfe|piano|pno\.?|klavier|organ|celesta|harpsichord|keyboard)/.test(lower) ||
    /钢琴|竖琴|管风琴|钢片琴|键盘/.test(lower)
  ) {
    return FAMILY_DEFAULTS.harp_keys
  }
  if (
    /\b(soprano|mezzo|alto|contralto|tenor|baritone|bass|voice|choir|chorus|vocal|voc\.)\b/.test(
      lower
    ) ||
    /女高|女中|男高|男低|合唱|独唱|声乐/.test(lower)
  ) {
    return FAMILY_DEFAULTS.vocal
  }
  return { id: 'ensemble', label: name.trim() || 'Ensemble', color: '#6b7280' }
}
