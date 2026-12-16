declare module 'verovio/wasm' {
  export default function createVerovioModule(): Promise<unknown>
}

declare module 'verovio/esm' {
  export interface VerovioTimemapEntry {
    tstamp?: number
    qstamp?: number
    on?: string[]
    off?: string[]
    restsOn?: string[]
    restsOff?: string[]
    measureOn?: string
    tempo?: number
  }

  export class VerovioToolkit {
    constructor(module: unknown)
    setOptions(options: Record<string, unknown>): void
    loadData(data: string): boolean
    getMEI(options?: Record<string, unknown>): string
    getPageCount(): number
    getPageWithElement(xmlId: string): number
    renderToSVG(page: number): string
    renderToTimemap(options?: Record<string, unknown>): VerovioTimemapEntry[]
    getElementsAtTime(millisec: number): { notes?: string[]; page?: number }
    destroy?: () => void
  }
}
