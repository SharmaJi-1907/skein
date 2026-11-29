import { describe, it, expect } from "vitest";
// The viewer's model is plain ESM without DOM access, so it can be tested here directly.
// @ts-expect-error -- JavaScript module without type declarations
import { decodeSlice, buildLayoutInput } from "../../viewer/src/model.js";

/** A tiny compact slice: root folder with two folders a/ and b/, two files, three symbols, one wall, one node of a kind
 * the viewer does not know (as the bridges work may add), and links inside and across folders. */
function slice(scope = "symbols") {
  const kinds = ["folder", "file", "function", "library_wall", "config_key"];
  const nodes = { id: [] as string[], kind: [] as number[], name: [] as string[], qname: [] as string[], path: [] as number[], line: [] as number[], end: [] as number[], lang: [] as number[], parent: [] as number[], flags: [] as number[], fanIn: [] as number[], unk: [] as number[], weight: [] as number[] };
  const paths: string[] = [];
  const add = (k: string, name: string, parent: number, path: string | null, flags = 0) => {
    const i = nodes.id.length;
    nodes.id.push("n" + i); nodes.kind.push(kinds.indexOf(k)); nodes.name.push(name); nodes.qname.push(""); nodes.path.push(path === null ? -1 : (paths.includes(path) ? paths.indexOf(path) : paths.push(path) - 1));
    nodes.line.push(1); nodes.end.push(9); nodes.lang.push(0); nodes.parent.push(parent); nodes.flags.push(flags); nodes.fanIn.push(0); nodes.unk.push(i === 5 ? 2 : 0); nodes.weight.push(0);
    return i;
  };
  const root = add("folder", "root", -1, null), a = add("folder", "a", root, "a"), b = add("folder", "b", root, "b");
  const fa = add("file", "x.py", a, "a/x.py"), fb = add("file", "y.py", b, "b/y.py");
  const s1 = add("function", "f", fa, "a/x.py"), s2 = add("function", "g", fa, "a/x.py"), s3 = add("function", "h", fb, "b/y.py");
  const wall = add("library_wall", "stdlib", root, "<stdlib>", 1), cfg = add("config_key", "DB_URL", fb, "b/y.py");
  const edges = { src: [s1, s1, s2, s3, s3], dst: [s2, s3, s3, wall, cfg], kind: [0, 0, 0, 0, 0], conf: [0, 1, 0, 0, 1], count: [1, 1, 1, 1, 1] };
  return { format: "skein.slice/1", scope, focus: null, aggregated: false, notice: null, totals: { files: 2, symbols: 4, unknownEdges: 2, walls: 1 }, budget: {}, kinds, paths, langs: ["python"], edgeKinds: ["calls"], nodes, edges, unknown: [], entryPoints: [], layout: { level: 1, pos: null }, coverage: { status: "partial", limitations: [] } };
}

describe("viewer model", () => {
  it("bundles links between folders, keeps the weakest confidence, and keeps bundles out of adjacency and layout", () => {
    const G = decodeSlice(slice());
    expect(G.depLinks).toBe(5); // every certain/probable link, before bundling
    const bundles: { a: string; b: string; conf: number; count: number }[] = [];
    for (let e = G.bundleFrom; e < G.m; e++) { expect(G.ebundle[e]).toBe(1); bundles.push({ a: G.name[G.esrc[e]], b: G.name[G.edst[e]], conf: G.econf[e], count: G.ecount[e] }); }
    // a/ → b/ stands for f→h (probable) and g→h (certain): weakest is probable; b/ → stdlib wall is its own group
    const ab = bundles.find((x) => [x.a, x.b].sort().join() === "a,b")!;
    expect(ab).toBeTruthy(); expect(ab.conf).toBe(1); expect(ab.count).toBe(2);
    expect(bundles.some((x) => [x.a, x.b].includes("stdlib"))).toBe(true);
    // f→g stays inside a/ and h→DB_URL stays inside b/: no bundle for links within one folder
    expect(bundles.length).toBe(2);
    // adjacency (neighbours, inspect, highlight) never walks a bundle
    for (let k = 0; k < G.adj.length; k++) expect(G.ebundle[G.adjE[k]]).toBe(0);
    const LI = buildLayoutInput(G, 3);
    expect(LI.L.linkA.length).toBeGreaterThan(0);
  });

  it("a node kind the viewer has never seen passes through instead of breaking", () => {
    const G = decodeSlice(slice());
    expect(G.kindsPresent.map(([k]: [string, number]) => k)).toContain("config_key");
    const i = G.id.indexOf("n9");
    expect(G.kind[i]).toBe("config_key");
    const LI = buildLayoutInput(G, 3);
    expect(Number.isFinite(LI.L.radius[0])).toBe(true);
  });

  it("unknown edges become visible markers and Level 2 has no bundles", () => {
    const G = decodeSlice(slice());
    expect(G.kind.filter((k: string) => k === "unknown").length).toBe(1); // node n5 (f) has 2 unresolved references
    const L2 = decodeSlice({ ...slice("file"), unknown: [] });
    expect(L2.bundleFrom).toBe(L2.m);
  });
});
