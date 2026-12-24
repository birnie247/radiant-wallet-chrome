import { defineConfig } from "vite";
import base from "./vite.config.ts";

/**
 * Config for scripts/names-check.ts: offline unit checks for the pure
 * recipient parser and (later) the name resolver. Same shape as
 * vite.glyph-check.config.ts.
 */
export default defineConfig({
  ...base,
  ssr: {
    noExternal: true,
    target: "node",
  },
  build: {
    ssr: "scripts/names-check.ts",
    outDir: "dist-test-names",
    emptyOutDir: true,
    target: "es2022",
    minify: false,
    modulePreload: false,
    rollupOptions: { input: undefined },
  },
});
