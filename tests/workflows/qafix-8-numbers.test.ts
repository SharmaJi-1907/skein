import { describe, it, expect, beforeAll } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { runCli } from "../../src/cli/index.js";
import { fmtCountsInText } from "../../src/domain/format.js";
import { fmtText } from "../../viewer/src/dom.js";
import { indexWorkspace } from "../../src/application/index.js";
import { GraphStore } from "../../src/graph/store.js";
import { graphSlice, factsMarkdown } from "../../src/application/query.js";
import type { CompactSlice } from "../../src/graph/store.js";

/** QA bug 8: human-facing counts get thousands separators; --json, MCP data and the engine's own strings keep plain digits. */
async function capture(fn: () => Promise<unknown>): Promise<string> {
  const lines: string[] = []; const orig = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: unknown }).write = (s: string) => { lines.push(String(s)); return true; };
  try { await fn(); } finally { (process.stdout as unknown as { write: unknown }).write = orig; }
  return lines.join("");
}

const N = 1203;
let root: string;
beforeAll(async () => {
  // generated at test time (1,203 one-line files), not committed as a fixture
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-qafix8-"));
  root = path.join(dir, "many"); await fs.mkdir(path.join(root, "pkg"), { recursive: true });
  for (let i = 0; i < N; i++) await fs.writeFile(path.join(root, "pkg", `m${i}.py`), `def f${i}():\n    return ${i}\n`);
}, 60_000);

describe("QA bug 8: thousands separators in human text only", () => {
  it("formats free-standing counts in engine prose and leaves names, paths, versions and anchors alone", () => {
    const s = "The project has 48041 symbols and 120000 symbol links, above the symbols budget (8000 symbols, 20000 links, 3000 files).";
    expect(fmtCountsInText(s)).toBe("The project has 48,041 symbols and 120,000 symbol links, above the symbols budget (8,000 symbols, 20,000 links, 3,000 files).");
    for (const keep of ["src/a1234.py:12345", "Python 3.10.12345", "2026-11-29", "'12345'", "L12345", "n_12345ab", "999 files", "version 1.2345"]) expect(fmtCountsInText(keep)).toBe(keep);
    expect(fmtText(s)).toBe(fmtCountsInText(s)); // the viewer's copy behaves the same
  });

  it("CLI index and facts print 1,203; --json prints 1203 as a number", async () => {
    const human = await capture(() => runCli(["index", root, "--reset"]));
    expect(human).toContain(`${N.toLocaleString("en-US")} files`);
    expect(human).not.toMatch(/\b1203 files/);
    const json = JSON.parse(await capture(() => runCli(["index", root, "--json"]))) as { counts: { files: number } };
    expect(json.counts.files).toBe(N);
    const facts = await capture(() => runCli(["facts", root]));
    expect(facts).toContain("- files: 1,203");
    const factsJson = await capture(() => runCli(["facts", root, "--json"]));
    expect(factsJson).not.toContain("1,203");
  }, 120_000);

  it("engine notices and MCP facts Markdown keep plain digits", async () => {
    const indexFile = path.join(path.dirname(root), "index.db");
    await indexWorkspace(root, { reset: true, indexFile });
    const store = await GraphStore.open(indexFile);
    try {
      const s = graphSlice(store, { scope: "overview", maxFiles: 50 } as never) as CompactSlice;
      expect(s.notice).toContain("1203 files"); // engine data: plain digits
      expect(fmtText(s.notice)).toContain("1,203 files"); // what the viewer banner shows
      expect(s.totals.files).toBe(N);
      expect(factsMarkdown(store, root)).toContain("- files: 1203"); // the MCP default
      expect(factsMarkdown(store, root, { humanNumbers: true })).toContain("- files: 1,203");
    } finally { store.close(); }
  }, 120_000);
});
