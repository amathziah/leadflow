import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    // `@/features/leads/...` instead of long relative paths.
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    proxy: {
      // Lets the app be served from one origin in development, so the browser
      // never needs a CORS preflight to reach the API.
      '/api': { target: 'http://localhost:4000', changeOrigin: true },
    },
  },
})
