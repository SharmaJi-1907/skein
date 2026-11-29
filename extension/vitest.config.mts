import { defineConfig } from "vitest/config";
// Unit tests of the extension's pure modules (no editor needed). Run from the repo root:
//   npx vitest run --config extension/vitest.config.mts
export default defineConfig({ test: { include: ["extension/test/unit/**/*.test.ts"], root: new URL("..", import.meta.url).pathname } });
