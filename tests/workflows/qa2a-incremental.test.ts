import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { indexFixture } from "../helpers.js";
import { indexWorkspace } from "../../src/application/index.js";
import { GraphStore } from "../../src/graph/store.js";

/** QA pass 2a: incremental re-index after deleting a file must equal a fresh index (found on spring-petclinic-reactjs). */

function walls(store: GraphStore): string[] {
  return (store.db.prepare("SELECT qualified_name q, meta FROM nodes WHERE kind = 'library_wall' ORDER BY q").all() as { q: string; meta: string }[])
    .map((r) => `${r.q} ${JSON.stringify(JSON.parse(r.meta).packages ?? null)}`);
}

describe("qa2a: synthetic library walls after an incremental re-index", () => {
  it("drops a package that no file imports any more from the external-packages wall", async () => {
    const first = await indexFixture("f79b_incremental_walls");
    try { expect(walls(first.store)).toEqual(['<external-packages> ["moment","react"]']); } finally { first.store.close(); }
    await fs.rm(path.join(first.root, "web", "date.ts")); // the only importer of moment
    await indexWorkspace(first.root, { indexFile: first.indexFile });
    const inc = await GraphStore.open(first.indexFile);
    const incremental = walls(inc); inc.close();
    const fresh = await indexFixture("f79b_incremental_walls", { root: first.root, indexFile: first.indexFile + ".fresh", reset: true });
    try {
      expect(incremental).toEqual(walls(fresh.store));
      expect(incremental).toEqual(['<external-packages> ["react"]']);
    } finally { fresh.store.close(); }
  });
});
