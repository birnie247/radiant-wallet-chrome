import { defineConfig } from "vite";
import base from "./vite.config.ts";

/**
 * Config for scripts/ui-check.ts: offline unit checks for the colours
 * and icons. Same shape as vite.names-check.config.ts.
 */
export default defineConfig({
  ...base,
  ssr: {
    noExternal: true,
    target: "node",
  },
  build: {
    ssr: "scripts/ui-check.ts",
    outDir: "dist-test-ui",
    emptyOutDir: true,
    target: "es2022",
    minify: false,
    modulePreload: false,
    rollupOptions: { input: undefined },
  },
});
