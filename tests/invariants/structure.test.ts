import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";

/** INV-19: adapters import only from domain/ and their own folder. The whole language-independence claim rests on this. */
describe("INV-19 adapter import boundary", () => {
  it("no adapter imports graph/, resolve/, bridges/, facts/, application/, mcp/ or cli/", async () => {
    const root = path.resolve(__dirname, "..", "..", "src", "adapters");
    const files: string[] = [];
    async function walk(d: string) { for (const e of await fs.readdir(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) await walk(p); else if (p.endsWith(".ts")) files.push(p); } }
    await walk(root);
    expect(files.length).toBeGreaterThan(0);
    const forbidden = /from\s+["'][^"']*\/(graph|resolve|bridges|facts|application|mcp|cli|intake)\//;
    for (const f of files) {
      const src = await fs.readFile(f, "utf8");
      const bad = src.split("\n").filter((l) => forbidden.test(l));
      expect(bad, `${path.relative(root, f)} imports a forbidden layer:\n${bad.join("\n")}`).toEqual([]);
    }
  });
});

/** D23 / INV-19 for the generic tier: language specs are data plus small hooks over their own folder; they never reach other layers or Node I/O. */
describe("INV-19 generic language specs", () => {
  // ../body.js is the generic adapter's Level-3 engine (docs/level3.md), a sibling of spec.ts: specs use its rule helpers.
  it("spec files import only from the generic adapter folder, the grammar shim and domain/", async () => {
    const dir = path.resolve(__dirname, "..", "..", "src", "adapters", "generic", "languages");
    for (const f of (await fs.readdir(dir)).filter((x) => x.endsWith(".ts"))) {
      const src = await fs.readFile(path.join(dir, f), "utf8");
      const imports = [...src.matchAll(/^import\s[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
      for (const i of imports) expect(i, `${f} imports ${i}`).toMatch(/^(\.\/[\w-]+\.js|\.\.\/(spec|body)\.js|\.\.\/\.\.\/grammar\.js|\.\.\/\.\.\/\.\.\/domain\/[\w-]+\.js)$/);
    }
  });
});
