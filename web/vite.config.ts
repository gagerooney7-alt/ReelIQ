import { defineConfig } from "vite";

export default defineConfig({
  server: { proxy: { "/v1": "http://localhost:8000" } },
  preview: { proxy: { "/v1": "http://localhost:8000" } },
  worker: { format: "es" },
  build: { target: "es2022", chunkSizeWarningLimit: 15000 },
});
