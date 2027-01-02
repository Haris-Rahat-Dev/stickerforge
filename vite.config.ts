import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  root: 'web',
  // Load .env from the repo root (shared with the Node server) instead of web/.
  envDir: '..',
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:3210'
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true
  }
})
