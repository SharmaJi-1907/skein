import { indexWorkspace } from "../src/application/index.js";
import { openIndex, impactReport, findSymbol, factsMarkdown, explainEdge } from "../src/application/query.js";
const root = process.argv[2] ?? "tests/fixtures/f2_multi_python";
const rep = await indexWorkspace(root, { reset: true, onProgress: (m) => console.error("  ..", m) });
console.log("REPORT", JSON.stringify({ ...rep, failures: rep.failures.length }, null, 1).slice(0, 1500));
console.log("FAILURES", rep.failures);
const store = await openIndex(root);
console.log("\nUNKNOWN EDGES:");
for (const e of store.unknownEdges()) console.log(`  ${e.kind.padEnd(8)} ${e.anchor?.path}:${e.anchor?.startLine}  ${e.rawTarget}  — ${e.reason}`);
console.log("\nALL NON-STRUCTURE EDGES:");
for (const k of ["imports", "uses_library", "calls", "inherits", "reads_global", "writes_global"]) for (const e of store.edgesByKind(k)) {
  const s = store.getNode(e.sourceId)!; const t = e.targetId ? store.getNode(e.targetId) : null;
  console.log(`  ${k.padEnd(13)} ${e.confidence.padEnd(8)} ${s.qualifiedName.padEnd(32)} -> ${(t ? t.qualifiedName : "?").padEnd(32)} ${e.anchor?.path}:${e.anchor?.startLine}${e.reason ? "  (" + e.reason + ")" : ""}`);
}
const clamp = findSymbol(store, "clamp", "function")[0]!;
const imp = impactReport(store, clamp.id, "backward", 12)!;
console.log("\nIMPACT OF clamp:", "refused" in imp ? imp : imp.hops.map((h) => `${h.depth}:${h.node.qualifiedName}@${h.node.anchor?.path}:${h.pathConfidence}`), "frontier", "refused" in imp ? "" : imp.frontier.length, "refused" in imp ? "" : imp.coverage);
const sp = findSymbol(store, "set_speed")[0]!;
const imp2 = impactReport(store, sp.id, "backward", 12)!;
console.log("\nIMPACT OF", sp.qualifiedName, "refused" in imp2 ? imp2 : imp2.hops.map((h) => `${h.depth}:${h.node.qualifiedName}:${h.pathConfidence}`), "refused" in imp2 ? "" : imp2.frontier.map(f=>f.rawTarget));
console.log("\n" + factsMarkdown(store, root).slice(0, 2500));
// second run: nothing changed
const rep2 = await indexWorkspace(root, {});
console.log("\nSECOND RUN parsed", rep2.counts.parsed, "reused", rep2.counts.reused, "nodes", rep2.counts.nodes, "edges", rep2.counts.edges, "ms", rep2.durationMs);
void explainEdge;
store.close();
