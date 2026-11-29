import { describe, it, expect } from "vitest";
import { indexFixture } from "../helpers.js";
import { graphSlice } from "../../src/application/query.js";
import type { CompactSlice } from "../../src/graph/store.js";

/**
 * QA bug 4: the index report counted only wall folders on disk (counts.walls 2 on F2) while the viewer counted every
 * library_wall node, including the synthetic standard-library wall (3). One definition now: "library walls" are every
 * library_wall node; `wallFolders` is the on-disk subset.
 */
async function surfaces(name: string) {
  const { store, report } = await indexFixture(name);
  try {
    const nodes = (store.db.prepare("SELECT count(*) c FROM nodes WHERE kind = 'library_wall'").get() as { c: number }).c;
    const onDisk = (store.db.prepare("SELECT count(*) c FROM nodes WHERE kind = 'library_wall' AND path NOT LIKE '<%'").get() as { c: number }).c;
    const facts = store.listFacts();
    const sizeWalls = Number(facts.find((f) => f.category === "size" && f.key === "walls")?.value);
    const listedWalls = facts.filter((f) => f.category === "walls").length;
    const overview = graphSlice(store, { scope: "overview" }) as CompactSlice;
    const symbols = graphSlice(store, { scope: "symbols" }) as CompactSlice;
    return { report, nodes, onDisk, sizeWalls, listedWalls, overview: overview.totals.walls, symbols: symbols.totals.walls };
  } finally { store.close(); }
}

describe("QA bug 4: every surface counts library walls the same way", () => {
  it("F2: venv + node_modules on disk + the Python standard library wall = 3 everywhere", async () => {
    const s = await surfaces("f2_multi_python");
    expect(s.nodes).toBe(3);
    expect(s.report.counts.walls).toBe(s.nodes);
    expect(s.report.counts.wallFolders).toBe(s.onDisk);
    expect(s.onDisk).toBe(2);
    expect(s.sizeWalls).toBe(s.nodes);
    expect(s.listedWalls).toBe(s.nodes);
    expect(s.overview).toBe(s.nodes);
    expect(s.symbols).toBe(s.nodes);
  });

  it("f107: no wall folder at all, only synthetic walls (stdlib, external packages) — the report no longer says 0", async () => {
    const s = await surfaces("f107_walls_synthetic");
    expect(s.onDisk).toBe(0);
    expect(s.nodes).toBe(2);
    expect(s.report.counts.walls).toBe(2);
    expect(s.report.counts.wallFolders).toBe(0);
    expect(s.sizeWalls).toBe(2);
    expect(s.listedWalls).toBe(2);
    expect(s.overview).toBe(2);
  });
});
