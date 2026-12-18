import path from "node:path";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig({
  root: path.resolve(import.meta.dirname, "src/ui"),
  plugins: [viteSingleFile()],
  build: {
    outDir: path.resolve(import.meta.dirname, "assets/ui"),
    emptyOutDir: true,
    target: "es2022",
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
  },
});
