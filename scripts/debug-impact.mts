import { GraphStore } from "../src/graph/store.js";
import type { GraphNode, GraphEdge } from "../src/domain/kinds.js";
const store = GraphStore.openInMemory();
const mk = (id: string): GraphNode => ({ id, kind: "function", name: id, qualifiedName: id, language: "python", anchor: { path: "a.py", startLine: 1, endLine: 1 }, parentId: null, isWall: false, isOwnCode: true });
for (const id of ["a", "b", "c", "d"]) store.insertNode(mk(id));
const ed = (id: string, s: string, t: string, conf: GraphEdge["confidence"] = "certain"): GraphEdge => ({ id, kind: "calls", sourceId: s, targetId: t, rawTarget: t, confidence: conf, authority: "static-inference", reason: null, anchor: { path: "a.py", startLine: 1, endLine: 1 }, conditional: false });
store.insertEdge(ed("e1", "a", "b")); store.insertEdge(ed("e2", "b", "c", "probable")); store.insertEdge(ed("e3", "c", "d"));
console.log("edges:", store.countEdges(), "nodes:", store.countNodes());
console.log("edgesTo d:", store.edgesTo("d").map(e => e.id));
try {
  const r = store.impact("d", "backward", 10);
  console.log("impact d backward:", r?.hops.map(h => `${h.node.id}@${h.depth}:${h.pathConfidence}`));
} catch (e) { console.log("ERR", (e as Error).message); }
// raw CTE test
const rows = store.db.prepare(`WITH RECURSIVE walk(node_id, depth) AS (SELECT ? , 0 UNION ALL SELECT e.source_id, w.depth+1 FROM walk w JOIN edges e ON e.target_id = w.node_id WHERE w.depth < 5) SELECT * FROM walk`).all("d");
console.log("raw:", rows);
