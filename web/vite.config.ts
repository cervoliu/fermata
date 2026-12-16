import path from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fermataAlignPlugin } from './server/alignPlugin'
import { fermataWorksPlugin } from './server/worksPlugin'

export default defineConfig({
  plugins: [react(), tailwindcss(), fermataWorksPlugin(), fermataAlignPlugin()],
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
      allow: [path.resolve(__dirname, '..')],
    },
  },
})
