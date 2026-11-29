// Phase 0 spike 2: recursive CTE impact query at 100k edges.
import { GraphStore } from "../src/graph/store.js";
import type { GraphNode, GraphEdge } from "../src/domain/kinds.js";
const store = GraphStore.openInMemory();
const N = 30000, E = 100000;
const t0 = performance.now();
store.transaction(() => {
  for (let i = 0; i < N; i++) {
    const n: GraphNode = { id: `n${i}`, kind: "function", name: `f${i}`, qualifiedName: `f${i}`, language: "python", anchor: { path: `m${i % 500}.py`, startLine: 1, endLine: 5 }, parentId: null, isWall: false, isOwnCode: true };
    store.insertNode(n);
  }
  let seed = 42 >>> 0; const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 4294967296; };
  for (let i = 0; i < E; i++) {
    const s = Math.floor(rnd() * N), t = Math.floor(rnd() * N);
    const e: GraphEdge = { id: `e${i}`, kind: "calls", sourceId: `n${s}`, targetId: `n${t}`, rawTarget: `f${t}`, confidence: rnd() < 0.2 ? "probable" : "certain", authority: "static-inference", reason: null, anchor: { path: `m${s % 500}.py`, startLine: 2, endLine: 2 }, conditional: false };
    store.insertEdge(e);
  }
});
const t1 = performance.now();
console.log(`spike2 insert ${N} nodes + ${E} edges: ${(t1 - t0).toFixed(0)} ms`);
const probe = (() => { for (let i = 0; i < N; i++) if (store.edgesTo(`n${i}`).length >= 3) return `n${i}`; return "n0"; })();
console.log("probe node", probe, "in-degree", store.edgesTo(probe).length);
for (const depth of [3, 6, 12]) {
  const s = performance.now();
  const r = store.impact(probe, "backward", depth)!;
  console.log(`  impact backward depth ${depth}: ${r.hops.length} nodes, frontier ${r.frontier.length}, ${(performance.now() - s).toFixed(0)} ms, limit hit=${r.depthLimitReached}`);
}
const s2 = performance.now(); const v = store.viewLevel1(); console.log(`  level1 view: ${v.nodes.length} nodes ${v.edges.length} edges in ${(performance.now() - s2).toFixed(0)} ms`);
