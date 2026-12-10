import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// `xfwd` passes the browser-facing host along as X-Forwarded-Host, so the OAuth
// metadata the API builds (api/_lib/oauth.ts publicOrigin) points at this dev
// server rather than at the API's own port, which serves no app.
const api = { target: 'http://localhost:8787', xfwd: true }

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': api,
      // OAuth discovery documents for MCP clients; rewritten onto /api in vercel.json.
      '/.well-known': api,
    },
  },
})
