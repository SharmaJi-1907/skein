import { describe, it, expect } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FIXTURES, fixture } from "../helpers.js";

/**
 * INV-1 / INV-6, by test rather than by reading: every fixture, a full MCP session, the viewer server and the extension's
 * bundled engine run with every network API (and for the bundle, every child process) replaced by a thrower that counts.
 */
const repo = path.resolve(__dirname, "..", "..");
const blocker = path.join(__dirname, "net-blocker.cjs");
const attempts = (stderr: string) => Number(/NET_ATTEMPTS=(\d+)/.exec(stderr)?.[1] ?? NaN);

async function copy(name: string): Promise<string> {
  const dest = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "skein-nonet-")), name);
  await fs.cp(fixture(name), dest, { recursive: true, filter: (s) => path.basename(s) !== ".skein" && path.basename(s) !== "expected-graph.json" });
  return dest;
}

/** A full session against a stdio server: every tool once, source text included. Returns the child's stderr. */
async function session(command: string, args: string[], env: Record<string, string>, root: string): Promise<{ stderr: string; tools: number }> {
  const baseEnv: Record<string, string> = {}; for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "NODE_OPTIONS") baseEnv[k] = v;
  const t = new StdioClientTransport({ command, args, env: { ...baseEnv, ...env }, cwd: repo, stderr: "pipe" });
  let stderr = ""; t.stderr?.on("data", (d) => { stderr += String(d); });
  const c = new Client({ name: "nonet", version: "0" }); await c.connect(t);
  const call = async (name: string, a: Record<string, unknown>) => { const r = await c.callTool({ name, arguments: { root, ...a } }) as { isError?: boolean; structuredContent: Record<string, unknown> }; expect(r.isError, `${name}: ${JSON.stringify(r.structuredContent).slice(0, 300)}`).toBeFalsy(); return r.structuredContent; };
  const tools = (await c.listTools()).tools.length;
  await call("index_workspace", { reset: true });
  const m = (await call("find_symbol", { query: "set_speed" })).matches as { id: string; qualifiedName: string }[];
  const id = m[0]!.id;
  await call("get_node", { nodeId: id, includeSource: true });
  await call("impact_of", { nodeId: id }); await call("depends_on", { nodeId: id }); await call("trace_entry_point", { nodeId: id });
  const d = await call("get_node", { nodeId: id }) as { outgoing: { edge: { id: string } }[]; incoming: { edge: { id: string } }[] };
  const e = d.outgoing[0]?.edge.id ?? d.incoming[0]?.edge.id; if (e) await call("explain_edge", { edgeId: e });
  await call("get_project_facts", {}); await call("export_facts_markdown", {}); await call("list_bridges", { dynamic: true });
  await call("get_view", { level: 1 }); await call("get_view", { level: 1, scope: "overview" });
  await call("merge_lsp_edges", { plan: true, edges: [] });
  await call("index_workspace", {}); // incremental
  await c.close();
  await new Promise((r) => setTimeout(r, 300)); // let the child print its exit line
  return { stderr, tools };
}

describe("security: no network, by test", () => {
  it("indexes every fixture directory with the network disabled", async () => {
    const names = readdirSync(FIXTURES, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.length).toBeGreaterThan(30);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-nonet-"));
    for (const name of names) {
      let stderr = "";
      try {
        execFileSync(process.execPath, ["--import", "tsx", "--require", blocker, path.join(__dirname, "net-child.ts"), fixture(name), path.join(dir, `${name}.db`)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], cwd: repo });
      } catch (e) { stderr = String((e as { stderr?: string }).stderr); throw new Error(`${name}: ${stderr.slice(0, 500)}`); }
    }
  }, 300_000);

  it("a full MCP stdio session (all twelve tools) opens no connection", async () => {
    const root = await copy("f2_multi_python");
    const r = await session(process.execPath, ["--import", "tsx", "--require", blocker, path.join(__dirname, "net-mcp-child.ts")], {}, root);
    expect(r.tools).toBe(12);
    expect(attempts(r.stderr), r.stderr).toBe(0);
  }, 120_000);

  it.skipIf(!existsSync(path.join(repo, "extension", "engine", "dist", "mcp", "skein.mjs")))("the extension's bundled engine: full session, no connection and no child process", async () => {
    const root = await copy("f2_multi_python");
    const r = await session(process.execPath, ["--require", blocker, path.join(repo, "extension", "engine", "dist", "mcp", "skein.mjs"), "mcp"], { SKEIN_BLOCK_CHILD: "1", NODE_NO_WARNINGS: "1" }, root);
    expect(r.tools).toBe(12);
    expect(attempts(r.stderr), r.stderr).toBe(0);
  }, 120_000);

  it.skipIf(!existsSync(path.join(repo, "viewer", "dist", "index.html")))("the viewer server makes no outbound connection while serving the viewer and its API", async () => {
    const root = await copy("f2_multi_python");
    execFileSync(process.execPath, ["--import", "tsx", path.join(__dirname, "net-child.ts"), root, path.join(root, ".skein", "index.db")], { cwd: repo, stdio: "ignore" });
    // the index must be the folder's own (the CLI stores it in <root>/.skein/index.db)
    const child = spawn(process.execPath, ["--import", "tsx", "--require", blocker, path.join(__dirname, "net-view-child.ts"), root], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    let err = ""; child.stderr.on("data", (d) => { err += String(d); });
    const base = await new Promise<string>((resolve, reject) => {
      let out = ""; const t = setTimeout(() => reject(new Error("no url: " + out + err)), 20_000);
      const look = () => { const m = /http:\/\/127\.0\.0\.1:\d+/.exec(out + err); if (m) { clearTimeout(t); resolve(m[0]); } };
      child.stdout.on("data", (d) => { out += String(d); look(); }); child.stderr.on("data", look);
    });
    const same = { origin: base, "sec-fetch-site": "same-origin" };
    for (const p of ["/", "/app.js", "/style.css", "/api/meta", "/api/view?scope=overview", "/api/facts", "/api/facts.md", "/api/find?q=set_speed"]) expect((await fetch(base + p, { headers: same })).status, p).toBe(200);
    const node = ((await (await fetch(`${base}/api/find?q=set_speed`, { headers: same })).json()) as { id: string }[])[0]!.id;
    expect((await fetch(`${base}/api/node?id=${encodeURIComponent(node)}&source=1`, { headers: same })).status).toBe(200);
    expect((await fetch(`${base}/api/impact?node=${encodeURIComponent(node)}`, { headers: same })).status).toBe(200);
    expect((await fetch(`${base}/api/reindex`, { method: "POST", headers: { ...same, "content-type": "application/json" }, body: "{}" })).status).toBe(200);
    const exited = new Promise((r) => child.on("exit", r)); child.kill("SIGTERM"); await exited;
    expect(attempts(err), err).toBe(0);
  }, 120_000);
});
