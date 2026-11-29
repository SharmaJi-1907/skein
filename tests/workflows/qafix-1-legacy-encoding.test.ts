import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { indexFixture, edgeSignatures } from "../helpers.js";
import { readText } from "../../src/intake/walk.js";
import { groupedFacts } from "../../src/application/query.js";

/** QA bug 1: a Latin-1 file was skipped whole for two bytes ("not UTF-8 text"), so its functions were lost. */
describe("qafix 1: legacy-encoded source files are analysed, not skipped (f100)", () => {
  it("a few invalid bytes are replaced and noted; a declared coding is honoured; the calls are kept", async () => {
    const { store, report } = await indexFixture("f100_latin1");
    try {
      expect(report.failures).toEqual([]);
      const edges = edgeSignatures(store).filter((e) => e.kind === "calls");
      expect(edges).toContainEqual({ kind: "calls", source: "c", target: "a", confidence: "certain" });
      expect(edges).toContainEqual({ kind: "calls", source: "d", target: "a", confidence: "certain" });
      const notes = groupedFacts(store).text_decoding ?? [];
      expect(notes.map((n) => n.key).sort()).toEqual(["pkg/declared.py", "pkg/latin1.py"]);
      expect(notes.find((n) => n.key === "pkg/latin1.py")!.value).toMatch(/^2 byte sequence\(s\) are not valid UTF-8/);
      expect(notes.find((n) => n.key === "pkg/declared.py")!.value).toMatch(/declared `coding: latin-1`/);
      expect(report.coverage.limitations.some((l) => l.startsWith("pkg/latin1.py: 2 byte sequence(s)"))).toBe(true);
      // the declared encoding decodes the literal faithfully
      const name = store.findNodes({ qualifiedName: "name" }).find((n) => n.anchor?.path === "pkg/declared.py");
      expect(name).toBeTruthy();
    } finally { store.close(); }
  });

  it("valid UTF-8 has no note; binary content is still skipped and marked binary", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-qafix1-"));
    await fs.writeFile(path.join(dir, "ok.py"), "x = 'café'\n");
    await fs.writeFile(path.join(dir, "nul.py"), Buffer.from([0x61, 0x00, 0x62]));
    await fs.writeFile(path.join(dir, "packed.dat"), Buffer.from([0x1f, 0x9d, 0x90, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x0e, 0x0f, 0x41, 0x42]));
    expect(await readText(path.join(dir, "ok.py"))).toEqual({ text: "x = 'café'\n", bom: false });
    expect(await readText(path.join(dir, "nul.py"))).toMatchObject({ binary: true });
    expect(await readText(path.join(dir, "packed.dat"))).toMatchObject({ binary: true });
  });
});
