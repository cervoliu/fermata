import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

const RELATIVE_IMPORT = /(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g

/** Every source file reachable from `entry` through relative imports, sorted. */
function importClosure(entry: string): string[] {
  const seen = new Set<string>()
  const stack = [entry]
  while (stack.length > 0) {
    const file = stack.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    const text = fs.readFileSync(file, 'utf8')
    for (const [, spec] of text.matchAll(RELATIVE_IMPORT)) {
      const base = path.resolve(path.dirname(file), spec)
      const hit = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')].find(
        (p) => fs.existsSync(p) && fs.statSync(p).isFile()
      )
      if (hit && /\.tsx?$/.test(hit)) stack.push(hit)
    }
  }
  return [...seen].sort()
}

function hashFiles(root: string, files: string[], extra: string): string {
  const h = createHash('sha256').update(extra)
  for (const f of files) h.update(path.relative(root, f)).update('\0').update(fs.readFileSync(f)).update('\0')
  return h.digest('hex').slice(0, 16)
}

/**
 * Dev-only `GET /__fermata/code-hash`: hashes of the code behind the two expensive score steps
 * (Verovio engraving, director planning), recomputed per request so edits invalidate the
 * workbench's result cache. Built bundles (the export CLI) have no such endpoint and never cache.
 */
export function fermataCodeHashPlugin(): Plugin {
  return {
    name: 'fermata-code-hash',
    configureServer(server) {
      const root = server.config.root
      const scoreDir = path.join(root, 'src/plugins/score-verovio')
      server.middlewares.use('/__fermata/code-hash', (_req, res) => {
        const verovio = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/verovio/package.json'), 'utf8'))
        const body = {
          engrave: hashFiles(root, importClosure(path.join(scoreDir, 'verovio.worker.ts')), `verovio@${verovio.version}`),
          director: hashFiles(root, importClosure(path.join(scoreDir, 'director.worker.ts')), ''),
        }
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify(body))
      })
    },
  }
}
