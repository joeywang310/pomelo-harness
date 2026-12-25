import { resolve } from "node:path"
import { defineConfig } from "electron-vite"
import react from "@vitejs/plugin-react"
import tailwind from "@tailwindcss/vite"

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        external: ["node:sqlite"],
        input: { index: resolve("desktop/main.ts"), worker: resolve("desktop/worker.ts") },
        output: { format: "es", entryFileNames: "[name].js" }
      }
    }
  },
  preload: {
    build: {
      externalizeDeps: false,
      rollupOptions: { input: resolve("desktop/preload.ts"), output: { format: "cjs", entryFileNames: "index.cjs" } }
    }
  },
  renderer: {
    root: "desktop/ui",
    plugins: [react(), tailwind()],
    build: { rollupOptions: { input: resolve("desktop/ui/index.html") } }
  }
})
