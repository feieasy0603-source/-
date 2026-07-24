import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

export default defineConfig({
  plugins: [react()],
  build: { rollupOptions: { input: { portal: resolve(import.meta.dirname, 'portal.html'), admin: resolve(import.meta.dirname, 'admin.html'), index: resolve(import.meta.dirname, 'index.html') } } },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:4173',
    },
  },
  test: {
    environment: 'node',
    exclude: ['**/node_modules/**', '**/dist/**', '**/dist-server/**', '**/.worktrees/**'],
  },
})
