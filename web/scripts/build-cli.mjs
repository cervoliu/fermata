import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webRoot = path.resolve(__dirname, '..')
const outFile = path.join(webRoot, 'dist-cli', 'fermata-export.mjs')

fs.mkdirSync(path.dirname(outFile), { recursive: true })

await build({
  entryPoints: [path.join(webRoot, 'server', 'cli', 'fermata-export.ts')],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['playwright-core'],
  banner: {
    js: '#!/usr/bin/env node',
  },
  sourcemap: false,
  logLevel: 'info',
})

fs.chmodSync(outFile, 0o755)
