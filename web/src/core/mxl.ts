import { unzipSync, strFromU8 } from 'fflate'

const MAX_DECOMPRESSED_XML_BYTES = 50 * 1024 * 1024
const MAX_CONTAINER_XML_BYTES = 1024 * 1024

function stripLeadingSlashes(p: string): string {
  return p.replace(/^\/+/, '').replace(/\\/g, '/')
}

function normalizeZipPath(p: string): string {
  return stripLeadingSlashes(p).toLowerCase()
}

/**
 * Extract MusicXML text from a compressed `.mxl` archive.
 * - Inspects ZIP central-directory headers first (0 bytes inflated) to pick exactly ONE entry (L-R1).
 * - Prefers exact declared pathname in `META-INF/container.xml` before unambiguous case-insensitive fallback (M-R6).
 * - Enforces pre- and post-inflation byte bounds before allocating large buffers (M-06).
 */
export function extractMusicXmlFromMxlBuffer(
  buf: Uint8Array,
  missingMsg = 'No MusicXML file found inside the .mxl archive.'
): string {
  // Pass 0: Inspect archive headers with zero inflation (retaining stored size & compression — M-06)
  const entries: Array<{
    name: string
    size: number
    originalSize: number
    compression: number
  }> = []
  unzipSync(buf, {
    filter: (file) => {
      entries.push({
        name: file.name,
        size: file.size,
        originalSize: file.originalSize,
        compression: file.compression,
      })
      return false
    },
  })

  const validateEntryBounds = (
    entry: { name: string; size: number; originalSize: number; compression: number },
    maxBytes: number,
    label: string
  ): void => {
    if (entry.compression === 0 && entry.size !== entry.originalSize) {
      throw new Error(`Malformed stored ZIP entry "${entry.name}" (${label}): size mismatch.`)
    }
    if (Math.max(entry.size, entry.originalSize) > maxBytes) {
      throw new Error(`Decompressed ${label} exceeds maximum supported size.`)
    }
  }

  // Select at most ONE container.xml entry (preferring exact case, rejecting ambiguous aliases — L-R1)
  const containerMatches = entries.filter(
    (e) => normalizeZipPath(e.name) === 'meta-inf/container.xml'
  )
  let chosenContainerEntry: (typeof entries)[number] | null = null
  if (containerMatches.length === 1) {
    validateEntryBounds(containerMatches[0], MAX_CONTAINER_XML_BYTES, 'container.xml')
    chosenContainerEntry = containerMatches[0]
  } else if (containerMatches.length > 1) {
    const literal = containerMatches.filter((e) => e.name === 'META-INF/container.xml')
    const exact =
      literal.length === 1
        ? literal
        : containerMatches.filter((e) => stripLeadingSlashes(e.name) === 'META-INF/container.xml')
    if (exact.length === 1) {
      validateEntryBounds(exact[0], MAX_CONTAINER_XML_BYTES, 'container.xml')
      chosenContainerEntry = exact[0]
    } else {
      throw new Error('Ambiguous duplicate META-INF/container.xml entries in .mxl archive.')
    }
  }

  let rawDeclaredRootPath: string | null = null
  if (chosenContainerEntry) {
    const chosenContainerName = chosenContainerEntry.name
    let inflatedOne = false
    const containerFiles = unzipSync(buf, {
      filter: (file) => {
        if (inflatedOne || file.name !== chosenContainerName) return false
        if (Math.max(file.size, file.originalSize) > MAX_CONTAINER_XML_BYTES) return false
        inflatedOne = true
        return true
      },
    })
    const containerEntry = containerFiles[chosenContainerName]
    if (containerEntry && containerEntry.byteLength <= MAX_CONTAINER_XML_BYTES) {
      try {
        const containerText = strFromU8(containerEntry)
        const parser = new DOMParser()
        const cDoc = parser.parseFromString(containerText, 'application/xml')
        if (!cDoc.querySelector('parsererror')) {
          const rootfiles = Array.from(cDoc.querySelectorAll('rootfile'))
          for (const rf of rootfiles) {
            const fullPath = rf.getAttribute('full-path')?.trim()
            if (fullPath) {
              rawDeclaredRootPath = fullPath
              break
            }
          }
        }
      } catch {
        // Fall back to extension scan below
      }
    }
  }

  // Pick exactly ONE score XML entry (M-R6 & L-01: literal match > unambiguous exact-case > unambiguous CI)
  let targetEntry: (typeof entries)[number] | null = null
  if (rawDeclaredRootPath) {
    const literalMatches = entries.filter((e) => e.name === rawDeclaredRootPath)
    if (literalMatches.length === 1) {
      targetEntry = literalMatches[0]
    } else if (literalMatches.length > 1) {
      throw new Error(`Ambiguous duplicate rootfile entries for "${rawDeclaredRootPath}".`)
    } else {
      const strippedDeclared = stripLeadingSlashes(rawDeclaredRootPath)
      const exactMatches = entries.filter((e) => stripLeadingSlashes(e.name) === strippedDeclared)
      if (exactMatches.length === 1) {
        targetEntry = exactMatches[0]
      } else if (exactMatches.length > 1) {
        throw new Error(`Ambiguous normalized rootfile aliases for "${rawDeclaredRootPath}".`)
      } else {
        const lowerDeclared = strippedDeclared.toLowerCase()
        const ciMatches = entries.filter((e) => normalizeZipPath(e.name) === lowerDeclared)
        if (ciMatches.length === 1) {
          targetEntry = ciMatches[0]
        } else if (ciMatches.length > 1) {
          throw new Error(`Ambiguous case-insensitive rootfile matches for "${rawDeclaredRootPath}".`)
        }
      }
    }
  }

  if (!targetEntry) {
    targetEntry =
      entries.find((e) => {
        const norm = normalizeZipPath(e.name)
        return (norm.endsWith('.musicxml') || norm.endsWith('.xml')) && !norm.startsWith('meta-inf/')
      }) ?? null
  }

  if (!targetEntry) {
    throw new Error(missingMsg)
  }
  validateEntryBounds(targetEntry, MAX_DECOMPRESSED_XML_BYTES, 'MusicXML')

  // Inflate ONLY the single chosen entry
  const chosenName = targetEntry.name
  let inflatedScore = false
  const targetFiles = unzipSync(buf, {
    filter: (file) => {
      if (inflatedScore || file.name !== chosenName) return false
      if (Math.max(file.size, file.originalSize) > MAX_DECOMPRESSED_XML_BYTES) return false
      inflatedScore = true
      return true
    },
  })

  const xmlBytes = targetFiles[chosenName]
  if (!xmlBytes) {
    throw new Error(missingMsg)
  }
  if (xmlBytes.byteLength > MAX_DECOMPRESSED_XML_BYTES) {
    throw new Error('Decompressed MusicXML exceeds maximum supported size.')
  }
  const text = strFromU8(xmlBytes)
  if (!text.trim()) {
    throw new Error(missingMsg)
  }
  return text
}

