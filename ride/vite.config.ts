import { defineConfig } from "vite";

export default defineConfig(({ command }) => ({
  // FastAPI serves the built files from its existing /static route.
  base: command === "build" ? "/static/ride/" : "/",
  build: {
    outDir: "../app/static/ride",
    emptyOutDir: true,
    chunkSizeWarningLimit: 800, // Three.js is most of the bundle.
  },
  server: {
    // Local only: the proxy makes every request look like it came from this computer.
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    // Keep the original Host header, because the API compares it with Origin.
    proxy: { "/api": { target: "http://127.0.0.1:8765", changeOrigin: false } },
  },
}));
