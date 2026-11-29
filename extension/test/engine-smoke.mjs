// MCP smoke test of the engine bundle shipped in the extension, against the engine run from source (tsx).
// Both are driven through the same MCP stdio protocol on copies of the fixtures; the answers must be identical.
// Also runs the bundle under each editor's own runtime (ELECTRON_RUN_AS_NODE=1) when the editor binary exists.
// Usage: node extension/test/engine-smoke.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { promises as fs, existsSync } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const bundle = path.join(repo, "extension", "engine", "dist", "mcp", "skein.mjs");
const fixtures = ["f2_multi_python", "f13_typescript", "f12_javascript", "f11_c_project", "f9_bridges", "f3_tripwire", "f15_ts_tripwire"];

async function copy(name, base) {
  const dest = path.join(base, name);
  await fs.cp(path.join(repo, "tests", "fixtures", name), dest, { recursive: true, filter: (s) => !["expected-graph.json", ".skein"].includes(path.basename(s)) });
  return dest;
}

async function session(command, args, env) {
  const t = new StdioClientTransport({ command, args, env: { ...process.env, NODE_NO_WARNINGS: "1", ...env }, stderr: "pipe" });
  let err = ""; t.stderr?.on("data", (d) => { err += d; });
  const c = new Client({ name: "smoke", version: "0" });
  const t0 = performance.now();
  await c.connect(t);
  const startMs = Math.round(performance.now() - t0);
  const call = async (name, a) => { const r = await c.callTool({ name, arguments: a }); if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.structuredContent)} ${err}`); return r.structuredContent; };
  return { c, call, startMs, tools: (await c.listTools()).tools.map((x) => x.name).sort() };
}

/** Everything that should be identical between two engines for one workspace (timings and absolute paths removed). */
async function fingerprint(call, root) {
  const idx = await call("index_workspace", { root, reset: true });
  const facts = await call("get_project_facts", { root });
  const view = await call("get_view", { root, level: 1, scope: "symbols" });
  const overview = await call("get_view", { root, level: 1, scope: "overview" });
  const funcs = [];
  for (const q of ["clamp", "run", "main", "save", "handle", "compute", "area"]) {
    const m = await call("find_symbol", { root, query: q, limit: 20 });
    for (const x of m.matches.filter((x) => x.kind === "function" || x.kind === "method").slice(0, 3)) {
      const imp = await call("impact_of", { root, nodeId: x.id });
      funcs.push([x.qualifiedName, imp.hops.map((h) => `${h.node.qualifiedName}:${h.pathConfidence}`).sort(), imp.frontier.length]);
    }
  }
  const strip = (o) => JSON.parse(JSON.stringify(o, (k, v) => (k === "durationMs" || k === "indexFile" || k === "root" || k === "indexed_at" ? undefined : typeof v === "string" ? v.split(root).join("<root>") : v)));
  return strip({ counts: idx.counts, resolution: idx.resolution, failures: idx.failures, facts: facts.facts, view, overview, funcs });
}

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "skein-smoke-"));
let failed = 0;
try {
  const src = await session(process.execPath, ["--import", "tsx", "-e", `import(${JSON.stringify(path.join(repo, "src", "mcp", "server.ts"))}).then((m) => m.startMcpServer())`], {});
  const bun = await session(process.execPath, [bundle, "mcp"], {});
  console.log(`bundle: ${bun.tools.length} tools, started in ${bun.startMs} ms (source engine via tsx: ${src.startMs} ms)`);
  if (bun.tools.length !== 12 || JSON.stringify(bun.tools) !== JSON.stringify(src.tools)) { console.log("FAIL tool catalog differs", bun.tools); failed++; }
  for (const fx of fixtures) {
    const a = await copy(fx, path.join(tmp, "a")); const b = await copy(fx, path.join(tmp, "b"));
    const fa = await fingerprint(src.call, a); const fb = await fingerprint(bun.call, b);
    const same = JSON.stringify(fa) === JSON.stringify(fb);
    console.log(`${same ? "ok  " : "FAIL"} ${fx}: ${fb.counts.nodes} nodes, ${fb.counts.edges} edges, ${fb.funcs.length} impact queries${same ? " identical" : " DIFFER"}`);
    if (!same) { failed++; await fs.writeFile(path.join(tmp, `${fx}.src.json`), JSON.stringify(fa, null, 1)); await fs.writeFile(path.join(tmp, `${fx}.bundle.json`), JSON.stringify(fb, null, 1)); console.log(`  diff inputs in ${tmp}`); }
  }
  await src.c.close(); await bun.c.close();

  // The bundle under each editor's own runtime.
  const editors = [["VS Code", "/snap/code/current/usr/share/code/code"], ["Cursor", "/usr/share/cursor/cursor"], ["Antigravity", "/usr/share/antigravity/antigravity"]];
  for (const [name, bin] of editors) {
    if (!existsSync(bin)) { console.log(`skip ${name}: ${bin} not found`); continue; }
    try {
      const s = await session(bin, [bundle, "mcp"], { ELECTRON_RUN_AS_NODE: "1" });
      const root = await copy("f13_typescript", path.join(tmp, name.replace(/\W/g, "")));
      const idx = await s.call("index_workspace", { root });
      console.log(`ok   ${name} runtime: ${s.tools.length} tools, started in ${s.startMs} ms, indexed f13 → ${idx.counts.nodes} nodes in ${idx.durationMs} ms`);
      await s.c.close();
    } catch (e) { failed++; console.log(`FAIL ${name} runtime: ${e.message}`); }
  }
} finally {
  if (!failed) await fs.rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `${failed} failure(s)` : "engine bundle smoke test passed");
process.exit(failed ? 1 : 0);
