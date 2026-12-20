// Unbundled MusicXML uses the application's actual engraving and ink geometry.
// Only the recording clock and the surrounding workbench chrome are absent.
import { createRoot } from 'react-dom/client'
import { LocaleProvider } from '../src/i18n/context'
import { FermataContext, type FermataContextValue } from '../src/core/context'
import { PlaybackController } from '../src/core/playbackController'
import { parseMusicXmlMetadata } from '../src/core/musicXmlParser'
import { extractMusicXmlFromMxlBuffer } from '../src/core/fullScoreNormalizer'
import { tickToBarBeat, totalMovementTicks } from '../src/core/tickMapper'
import { ContinuousScoreView } from '../src/plugins/score-verovio/ContinuousScoreView'
import '../src/index.css'

export function mount(data: string, bpm: number, height: number, blinded: boolean) {
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
  let musicXml = bytes[0] === 0x50 && bytes[1] === 0x4b
    ? extractMusicXmlFromMxlBuffer(bytes) : new TextDecoder().decode(bytes)
  if (blinded) {
    const doc = new DOMParser().parseFromString(musicXml, 'application/xml')
    const labels = doc.querySelectorAll('lyric')
    if (!labels.length || [...labels].some(l => l.getAttribute('color') !== '#FF0000')) {
      throw Error('Expected a Hauptstimme instrumental score with red lyric labels only')
    }
    labels.forEach(l => l.remove())
    musicXml = new XMLSerializer().serializeToString(doc)
  }
  const { meter } = parseMusicXmlMetadata(musicXml, 'benchmark')
  const tick = totalMovementTicks(meter)
  const durationSec = tick * 60 / (480 * bpm)
  const slot = {
    id: 'linear', label: 'linear', isDemoClock: true, durationSec, globalDelayMs: 0,
    alignment: [{ tick: 0, timeSec: 0, ...tickToBarBeat(0, meter) }, { tick, timeSec: durationSec, ...tickToBarBeat(tick, meter) }],
  }
  const controller = new PlaybackController(meter, slot)
  const value = {
    controller, actions: { getActiveRecording: () => slot },
    bundle: { meter, motifs: [], commentary: [] },
    ui: { mode: 'broadcast', scrollFraming: 'directed', showMotifOverlay: false },
  } as unknown as FermataContextValue
  createRoot(document.getElementById('root')!).render(
    <LocaleProvider fixedLocale="en">
      <FermataContext.Provider value={value}>
        <div style={{ height, display: 'flex', flexDirection: 'column' }}>
          <ContinuousScoreView active bundle={value.bundle} ui={value.ui} musicXml={musicXml}
            onEngraveError={(_, message) => { Object.assign(window, { __directorError: message }) }} />
        </div>
      </FermataContext.Provider>
    </LocaleProvider>
  )
}
