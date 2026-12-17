import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export function expandHome(raw: string): string {
  const trimmed = raw.trim().replace(/^["']|["']$/g, '')
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

function parseEnvLocalValue(content: string, key: string): string | null {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    if (trimmed.slice(0, eq).trim() === key) {
      return trimmed.slice(eq + 1).trim()
    }
  }
  return null
}

export function readEnvLocalValue(webRoot: string, key: string): string | null {
  const envPath = path.join(webRoot, '.env.local')
  if (!fs.existsSync(envPath)) return null
  try {
    return parseEnvLocalValue(fs.readFileSync(envPath, 'utf-8'), key)
  } catch {
    return null
  }
}

export async function readEnvLocalValueAsync(webRoot: string, key: string): Promise<string | null> {
  const envPath = path.join(webRoot, '.env.local')
  try {
    const content = await fsp.readFile(envPath, 'utf-8')
    return parseEnvLocalValue(content, key)
  } catch {
    return null
  }
}
