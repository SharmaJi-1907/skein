// Measures the viewer slices on an indexed workspace: time to build each scope and its JSON payload size.
//   npx tsx scripts/bench-viewer-slices.mts <indexed-folder> [more folders...]
import { openIndex, graphSlice } from "../src/application/query.js";
for (const root of process.argv.slice(2)) {
  const store = await openIndex(root);
  const counts = store.db.prepare("SELECT (SELECT count(*) FROM nodes) n, (SELECT count(*) FROM edges WHERE kind <> 'contains') e").get() as { n: number; e: number };
  const row: Record<string, string> = { root: root.split("/").pop()!, nodes: String(counts.n), depEdges: String(counts.e) };
  for (const scope of ["overview", "symbols"] as const) {
    graphSlice(store, { scope }); // warm
    const t0 = performance.now(); const s = graphSlice(store, { scope })!; const ms = performance.now() - t0;
    const json = JSON.stringify(s);
    row[scope] = `${s.scope} ${s.nodes.id.length}n/${s.edges.src.length}e ${ms.toFixed(0)} ms ${(json.length / 1024).toFixed(0)} KB`;
  }
  const file = store.db.prepare("SELECT path FROM nodes WHERE kind = 'file' ORDER BY path LIMIT 1 OFFSET 5").get() as { path: string } | undefined;
  if (file) { const t0 = performance.now(); const s = graphSlice(store, { scope: "file", focus: file.path })!; row.file = `${s.nodes.id.length}n/${s.edges.src.length}e ${(performance.now() - t0).toFixed(0)} ms ${(JSON.stringify(s).length / 1024).toFixed(0)} KB`; }
  console.log(JSON.stringify(row));
  store.close();
}
