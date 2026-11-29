#!/usr/bin/env node
// Time MCP tool calls on an indexed workspace and report response sizes (bytes of the JSON text an agent receives).
// Usage: node scripts/bench-queries.mjs <skein build root> <workspace>   (the workspace must already be indexed)
// Measurement only: never part of the product.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DatabaseSync } from "node:sqlite";
import * as path from "node:path";
const [build, ws] = process.argv.slice(2);
const root = path.resolve(ws);
const t = new StdioClientTransport({ command: process.execPath, args: [path.join(path.resolve(build), "scripts/skein.mjs"), "mcp"], env: { ...process.env }, stderr: "ignore" });
const c = new Client({ name: "bench", version: "0" }); await c.connect(t);
const call = async (name, args) => {
  const t0 = performance.now(); const r = await c.callTool({ name, arguments: { root, ...args } }, undefined, { timeout: 600000 });
  const ms = Math.round(performance.now() - t0); const text = r.content?.map((x) => x.text ?? "").join("") ?? "";
  let truncated = ""; try { const j = JSON.parse(text); const lim = j.coverage?.limitations ?? []; truncated = lim.filter((l) => /budget|truncat|limit|first|cap|more/i.test(l)).join(" | ").slice(0, 160); } catch {}
  console.log(`${name.padEnd(18)} ${JSON.stringify(args).slice(0, 70).padEnd(72)} ${String(ms).padStart(7)} ms ${String(text.length).padStart(10)} B ${r.isError ? "ERROR " + text.slice(0, 100) : ""} ${truncated}`);
  return text;
};
// the most-depended-on functions, from the index itself
const { indexPathFor } = await import(path.join(path.resolve(build), "dist/application/paths.js"));
const db = new DatabaseSync(indexPathFor(root), { readOnly: true });
const top = db.prepare("SELECT t.id, t.qualified_name qn, count(*) c FROM edges e JOIN nodes t ON t.id = e.target_id WHERE e.kind = 'calls' AND t.kind IN ('function','method') GROUP BY t.id ORDER BY c DESC LIMIT 3").all();
const bigFile = db.prepare("SELECT n.id FROM nodes n WHERE n.kind = 'file' ORDER BY (SELECT count(*) FROM nodes u WHERE u.path = n.path) DESC LIMIT 1").get();
db.close();
await call("find_symbol", { query: top[0].qn.split(".").pop() });
for (const f of top) for (const d of [3, 6, 12]) await call("impact_of", { nodeId: f.id, maxDepth: d });
await call("depends_on", { nodeId: top[0].id, maxDepth: 6 });
await call("get_node", { nodeId: top[0].id });
await call("get_view", { level: 1 });
await call("get_view", { level: 1, scope: "overview" });
await call("get_view", { level: 1, scope: "symbols" });
await call("get_view", { level: 1, scope: "file", focusNodeId: bigFile.id });
await call("get_view", { level: 2, focusNodeId: bigFile.id });
await call("get_project_facts", {});
await call("list_bridges", {});
await call("list_bridges", { unmatchedOnly: true, dynamic: true });
await call("export_facts_markdown", {});
await c.close();
