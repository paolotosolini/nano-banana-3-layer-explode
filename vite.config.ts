import { defineConfig } from "vite";

export default defineConfig({
  // Three.js alone is ~600 kB; one chunk is fine for a local tool.
  build: { chunkSizeWarningLimit: 900 },
  server: {
    port: 5173,
    // The API server holds the Gemini key; the browser only ever talks to /api.
    proxy: { "/api": { target: `http://localhost:${process.env.API_PORT || 8787}`, timeout: 660_000, proxyTimeout: 660_000 } },
  },
});
