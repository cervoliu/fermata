import path from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fermataAlignPlugin } from './server/alignPlugin'
import { resolveExportPaths } from './server/export/outputStore'
import { fermataExportPlugin } from './server/exportPlugin'
import { fermataWorksPlugin } from './server/worksPlugin'

function buildFsDenyPatterns(webRoot: string): string[] {
  const deny = new Set<string>([
    '.env',
    '.env.*',
    '*.{crt,pem}',
    '**/.git/**',
    '**/recordings/exports/**',
    '**/recordings/local/**',
    '**/.fermata-export-state/**',
    '**/.fermata-export-cli/**',
    '**/sources/**',
    '**/*.override.json',
  ])
  try {
    const { exportsDir, stateDir } = resolveExportPaths(webRoot)
    const normalizedExports = exportsDir.split(path.sep).join('/')
    const normalizedState = stateDir.split(path.sep).join('/')
    deny.add(normalizedExports)
    deny.add(`${normalizedExports}/**`)
    deny.add(normalizedState)
    deny.add(`${normalizedState}/**`)
  } catch {
    // Keep Vite bootable even if FERMATA_EXPORTS_DIR is misconfigured; /api/export/health reports the error.
  }
  return Array.from(deny)
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    fermataWorksPlugin(),
    fermataAlignPlugin(),
    fermataExportPlugin(),
  ],
  resolve: {
    alias: {
      '@assets': path.resolve(__dirname, '../assets'),
    },
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['verovio'],
  },
  server: {
    port: 5173,
    strictPort: true,
    fs: {
      allow: [__dirname, path.resolve(__dirname, '../assets')],
      deny: buildFsDenyPatterns(__dirname),
    },
  },
})
