import { indexWorkspace } from "../../src/application/index.js";
import { GraphStore } from "../../src/graph/store.js";
import { level3Slice } from "../../src/application/query.js";
// Index a copy of a fixture, then ask for Level 3 of every function, method and module code (grammars load lazily here).
const [root, indexFile] = process.argv.slice(2);
await indexWorkspace(root!, { reset: true, indexFile: indexFile! });
const store = await GraphStore.open(indexFile!);
let units = 0; let steps = 0;
for (const r of store.db.prepare("SELECT id FROM nodes WHERE kind IN ('function','method','module_code')").all() as { id: string }[]) {
  const v = await level3Slice(store, root!, r.id);
  if (v) { units++; steps += v.nodes.length; }
}
store.close();
process.stdout.write(JSON.stringify({ units, steps }));
