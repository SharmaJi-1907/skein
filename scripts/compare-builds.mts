#!/usr/bin/env node
// Prove two Skein builds give the same graph: index each workspace with build A and build B (fresh, into throwaway
// index files outside the workspace), compare with compare-index.mts, then re-index with build B (warm, no change) and
// compare again. Workspaces are copied first when --copy is given (fixtures: the golden file is left out).
// Usage: node scripts/compare-builds.mts <build A root> <build B root> [--copy] [--keep <dir>] <workspace>...
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { pathToFileURL } from "node:url";
import { dumpIndex, diffDumps } from "./compare-index.mts";

const args = process.argv.slice(2);
const [a, b] = args; const copy = args.includes("--copy");
const keepAt = args.indexOf("--keep"); const keep = keepAt >= 0 ? args[keepAt + 1] : undefined;
const spaces = args.slice(2).filter((x, i, all) => !x.startsWith("--") && all[i - 1] !== "--keep");
if (!a || !b || !spaces.length) { console.error("usage: compare-builds.mts <build A> <build B> [--copy] [--keep dir] <workspace>..."); process.exit(2); }
const load = async (root: string) => (await import(pathToFileURL(path.join(path.resolve(root), "dist/application/index.js")).href)) as { indexWorkspace: (p: string, o: object) => Promise<{ durationMs: number }> };
const A = await load(a); const B = await load(b);
const tmp = keep ?? await fs.mkdtemp(path.join(os.tmpdir(), "skein-cmp-"));
let failed = 0;
for (const ws of spaces) {
  const name = path.basename(ws);
  let root = path.resolve(ws);
  if (copy) { root = path.join(tmp, "ws", name); await fs.cp(ws, root, { recursive: true, filter: (s) => !["expected-graph.json", ".skein"].includes(path.basename(s)) }); }
  const ia = path.join(tmp, `${name}.a.db`); const ib = path.join(tmp, `${name}.b.db`);
  const ra = await A.indexWorkspace(root, { reset: true, indexFile: ia });
  const rb = await B.indexWorkspace(root, { reset: true, indexFile: ib });
  const da = dumpIndex(ia);
  const cold = diffDumps(da, dumpIndex(ib));
  const rb2 = await B.indexWorkspace(root, { indexFile: ib });
  const warm = diffDumps(da, dumpIndex(ib));
  const sizes = Object.entries(da).map(([t, xs]) => `${t}=${xs.length}`).join(" ");
  const ok = !Object.keys(cold).length && !Object.keys(warm).length;
  if (!ok) failed++;
  console.log(`${ok ? "EQUAL    " : "DIFFERENT"} ${name}  ${sizes}  A ${ra.durationMs} ms, B cold ${rb.durationMs} ms, B warm ${rb2.durationMs} ms`);
  for (const [phase, d] of [["cold", cold], ["warm", warm]] as const) for (const [t, x] of Object.entries(d)) {
    console.log(`  ${phase} ${t}: ${x.onlyA.length} only in A, ${x.onlyB.length} only in B`);
    for (const l of [...x.onlyA.slice(0, 3).map((s) => "  - " + s), ...x.onlyB.slice(0, 3).map((s) => "  + " + s)]) console.log("  " + l.slice(0, 300));
  }
  if (!keep) for (const f of [ia, ib]) for (const s of ["", "-wal", "-shm"]) await fs.rm(f + s, { force: true });
}
if (!keep) await fs.rm(tmp, { recursive: true, force: true });
console.log(failed ? `${failed} workspace(s) differ` : `all ${spaces.length} workspace(s) equal`);
process.exit(failed ? 1 : 0);
