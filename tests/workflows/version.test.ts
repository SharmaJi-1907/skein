import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

it("the engine, the extension and the registry entry carry one version number", () => {
  const { version } = JSON.parse(read("package.json"));
  const server = JSON.parse(read("server.json"));
  expect(JSON.parse(read("extension/package.json")).version).toBe(version);
  expect([server.version, ...server.packages.map((p: { version: string }) => p.version)]).toEqual([version, version]);
  expect(read("src/mcp/server.ts")).toContain(`const VERSION = "${version}"`);
  expect(read("src/cli/index.ts").match(/skein \d+\.\d+\.\d+/g)).toEqual([`skein ${version}`, `skein ${version}`]);
  expect(read("README.md")).toContain(`skein-code-${version}.tgz`);
  expect(read("extension/CHANGELOG.md")).toContain(`## ${version}`);
});
