import vue from "@vitejs/plugin-vue";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/ui/",
  plugins: [vue()],
  build: {
    outDir: "../dist/ui",
    emptyOutDir: true,
    sourcemap: false,
  },
});
