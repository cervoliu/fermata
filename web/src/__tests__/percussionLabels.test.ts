import { expect, it } from 'vitest'
import { localizeStaffLabel } from '../core/instrumentAssets'
import { EN_MESSAGES, type UIKey } from '../i18n/en'

const t = (k: UIKey) => EN_MESSAGES[k]

it('names the actual percussion instrument on its staff', () => {
  expect(localizeStaffLabel('Glockenspiel', t)).toBe('Glockenspiel')
  expect(localizeStaffLabel('Triangel.', t)).toBe('Triangle')
  expect(localizeStaffLabel('Grosse Trommel.', t)).toBe('Bass Drum')
  expect(localizeStaffLabel('Becken.', t)).toBe('Cymbals')
  expect(localizeStaffLabel('Tamtam.', t)).toBe('Tam-tam')
  expect(localizeStaffLabel('Kleine Trommel.', t)).toBe('Snare Drum')
  expect(localizeStaffLabel('Percussion', t)).toBe('Percussion')
  expect(localizeStaffLabel('Timpani', t)).toBe('Timpani')
})
