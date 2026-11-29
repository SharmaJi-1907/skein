import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { zipSync, strToU8 } from "fflate";
import { indexWorkspace } from "../../src/application/index.js";
import { sourceRoot, nodeDetail, findSymbol } from "../../src/application/query.js";
import { contentHash } from "../../src/domain/ids.js";
import { GraphStore } from "../../src/graph/store.js";

const exists = (p: string) => fs.stat(p).then(() => true, () => false);

async function tmpZip(): Promise<{ zip: string; dir: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-qafix7-"));
  const data = zipSync({ "proj/a.py": strToU8("def a():\n    return b()\n\ndef b():\n    return 1\n") });
  const zip = path.join(dir, "p.zip"); await fs.writeFile(zip, data); return { zip, dir };
}

describe("qafix 7: the zip extraction folder does not outlive the index run", () => {
  it("removes the extraction folder after indexing, keeps the index, and re-extracts on demand for source text", async () => {
    const { zip, dir } = await tmpZip();
    const indexFile = path.join(dir, "idx", "index.db");
    const rep = await indexWorkspace(zip, { reset: true, indexFile });
    expect(rep.extractedFrom).toBe(zip);
    const store = await GraphStore.open(indexFile);
    try {
      const extracted = store.getMeta("root")!;
      expect(extracted).toMatch(/skein-.*zip-/);
      expect(await exists(extracted)).toBe(false);          // cleaned up
      expect(await exists(indexFile)).toBe(true);           // index kept
      // A re-run is still incremental: same extraction path, so the index is not rebuilt.
      const again = await indexWorkspace(zip, { indexFile });
      expect(again.counts.reused).toBe(1);
      expect(await exists(extracted)).toBe(false);
      // Source text is still available: the zip is extracted again on demand.
      const src = await sourceRoot(store, zip);
      expect(src).toBe(extracted);
      const a = findSymbol(store, "a")[0]!;
      const d = await nodeDetail(store, src, a.id, true);
      expect(d?.source?.text).toContain("return b()");
    } finally { store.close(); }
    // The next index run removes the on-demand folder too.
    await indexWorkspace(zip, { indexFile });
    const s2 = await GraphStore.open(indexFile); const root2 = s2.getMeta("root")!; s2.close();
    expect(await exists(root2)).toBe(false);
    await fs.rm(dir, { recursive: true, force: true });
  });
  it("removes the extraction folder when the run fails after extracting", async () => {
    const { zip, dir } = await tmpZip();
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    const root = path.join(os.tmpdir(), uid === null ? "skein" : `skein-${uid}`, "zip-" + contentHash(path.resolve(zip)).slice(0, 16));
    await expect(indexWorkspace(zip, { reset: true, indexFile: path.join(zip, "not-a-dir", "index.db") })).rejects.toThrow();
    expect(await exists(root)).toBe(false);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
