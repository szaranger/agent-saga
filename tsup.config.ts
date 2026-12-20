import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
      sqlite: "src/sqlite-store.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    clean: true,
    treeshake: true,
    target: "node20",
    external: ["better-sqlite3"],
    outExtension({ format }) {
      return {
        js: format === "esm" ? ".mjs" : ".cjs",
        dts: format === "esm" ? ".d.ts" : ".d.cts",
      };
    },
  },
  {
    entry: {
      cli: "src/cli.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    target: "node20",
    external: ["better-sqlite3"],
    banner: {
      js: "#!/usr/bin/env node",
    },
    outExtension({ format }) {
      return {
        js: format === "esm" ? ".mjs" : ".cjs",
        dts: format === "esm" ? ".d.ts" : ".d.cts",
      };
    },
  },
]);
