import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/ui/",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      // monaco-editor 0.58 maps "./*" -> "./esm/vs/*" in package exports,
      // while monaco-worker-manager still imports "monaco-editor/esm/vs/...".
      { find: /^monaco-editor\/esm\/vs\/(.*)/, replacement: "monaco-editor/$1" },
    ],
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: "../dist/ui",
    emptyOutDir: true,
    sourcemap: false,
  },
});
