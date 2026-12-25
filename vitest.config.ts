import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    globalSetup: ["tests/clean-temp.ts"],
    include: ["tests/**/*.test.ts", "src/**/*.test.ts"],
    testTimeout: 60_000,
    pool: "forks"
  }
});
