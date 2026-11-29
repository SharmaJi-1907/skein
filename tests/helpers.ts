import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { indexWorkspace, type IndexReport } from "../src/application/index.js";
import { GraphStore } from "../src/graph/store.js";

export const FIXTURES = path.resolve(__dirname, "fixtures");
export const fixture = (name: string) => path.join(FIXTURES, name);

/** Index a copy of a fixture (without its golden file or any stale .skein folder) into a throwaway index, so tests never write into the fixture tree and goldens do not index themselves. */
export async function indexFixture(name: string, opts: { reset?: boolean; indexFile?: string; root?: string } = {}): Promise<{ report: IndexReport; store: GraphStore; indexFile: string; root: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-test-"));
  const root = opts.root ?? path.join(dir, name);
  if (!opts.root) await fs.cp(fixture(name), root, { recursive: true, filter: (src) => { const b = path.basename(src); return b !== "expected-graph.json" && b !== ".skein"; } });
  const indexFile = opts.indexFile ?? path.join(dir, "index.db");
  const report = await indexWorkspace(root, { reset: opts.reset ?? true, indexFile });
  const store = await GraphStore.open(indexFile);
  return { report, store, indexFile, root };
}

export interface EdgeSig { kind: string; source: string; target: string | null; confidence: string }

/** Non-structure edges as (kind, source qualified name, target qualified name, confidence), sorted. */
export function edgeSignatures(store: GraphStore): EdgeSig[] {
  const rows = store.db.prepare(`SELECT e.kind, e.confidence, s.qualified_name AS s, t.qualified_name AS t, e.raw_target AS raw
    FROM edges e JOIN nodes s ON s.id = e.source_id LEFT JOIN nodes t ON t.id = e.target_id WHERE e.kind <> 'contains'`).all() as unknown as { kind: string; confidence: string; s: string; t: string | null; raw: string | null }[];
  return rows.map((r) => ({ kind: r.kind, source: r.s, target: r.t ?? (r.raw ? `?${r.raw}` : null), confidence: r.confidence }))
    .sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
}

export async function hashTree(root: string): Promise<Map<string, string>> {
  const { createHash } = await import("node:crypto");
  const out = new Map<string, string>();
  async function walk(dir: string) {
    for (const ent of await fs.readdir(dir, { withFileTypes: true })) {
      if (ent.name === ".skein") continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) await walk(p); else out.set(path.relative(root, p), createHash("sha256").update(await fs.readFile(p)).digest("hex"));
    }
  }
  await walk(root);
  return out;
}
