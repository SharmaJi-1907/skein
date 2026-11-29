import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/mcp/server.js";
import { runCli } from "../../src/cli/index.js";
import { fixture, indexFixture } from "../helpers.js";
import { impactReport, type findSymbol } from "../../src/application/query.js";

/**
 * QA 2026-11-29, bug 5: a route whose router prefix is not a literal showed "0 dependents" with no word that its HTTP
 * callers could not be matched. impactReport (MCP impact_of/depends_on, CLI impact/deps, viewer /api/impact panel) now
 * says so, and also when the node is a bridge side whose identifier is built at runtime.
 */
const idOf = (store: Parameters<typeof findSymbol>[0], name: string) => store.searchNodes(name, 50).find((n) => n.name === name)!.id;

describe("qafix 5: impact names bridge links it could not match", () => {
  it("report (viewer /api/impact returns it as is): prefix-unknown route backward, dynamic consumer forward, nothing elsewhere", async () => {
    const { store } = await indexFixture("f104_route_limits");
    const lim = (name: string, dir: "backward" | "forward") => { const r = impactReport(store, idOf(store, name), dir)!; if ("refused" in r) throw new Error(r.refused); return r; };
    const route = lim("list_orders", "backward");
    expect(route.hops).toHaveLength(0);
    expect(route.coverage.status).toBe("partial");
    expect(route.coverage.limitations.some((l) => /^HTTP callers are not counted: .*GET \/orders \('router' is mounted at api\/main\.py:6 under a prefix built at runtime; api\/orders\.py:6\)/.test(l))).toBe(true);
    // its own dependencies are not hidden by its prefix
    expect(lim("list_orders", "forward").coverage.limitations.some((l) => /HTTP callers/.test(l))).toBe(false);
    const client = lim("fetch_orders", "forward");
    expect(client.coverage.limitations.some((l) => l.startsWith("dependencies across http links are not listed") && l.includes('`f"{base}/orders"` (client/app.py:5)'))).toBe(true);
    expect(lim("fetch_orders", "backward").coverage.limitations.some((l) => /built at runtime/.test(l))).toBe(false);
    // a matched route and a literal client get no such note
    for (const [n, d] of [["health", "backward"], ["fetch_health", "forward"]] as const) expect(lim(n, d).coverage.limitations.some((l) => /HTTP callers|built at runtime/.test(l))).toBe(false);
    store.close();
  });

  it("MCP impact_of/depends_on and CLI impact/deps carry the note", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "skein-qafix5-"));
    await fs.cp(fixture("f104_route_limits"), root, { recursive: true });
    const server = createServer(); const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
    const client = new Client({ name: "test", version: "0" }); await client.connect(ct);
    await client.callTool({ name: "index_workspace", arguments: { root } });
    const find = async (q: string) => ((await client.callTool({ name: "find_symbol", arguments: { root, query: q } })) as { structuredContent: { matches: { id: string; name: string }[] } }).structuredContent.matches.find((m) => m.name === q)!.id;
    const imp = await client.callTool({ name: "impact_of", arguments: { root, nodeId: await find("list_orders") } }) as { structuredContent: { coverage: { limitations: string[] } } };
    expect(imp.structuredContent.coverage.limitations.some((l) => l.startsWith("HTTP callers are not counted"))).toBe(true);
    const dep = await client.callTool({ name: "depends_on", arguments: { root, nodeId: await find("fetch_orders") } }) as { structuredContent: { coverage: { limitations: string[] } } };
    expect(dep.structuredContent.coverage.limitations.some((l) => l.startsWith("dependencies across http links are not listed"))).toBe(true);
    const lines: string[] = []; const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as unknown as { write: unknown }).write = (s: string) => { lines.push(String(s)); return true; };
    try { expect(await runCli(["impact", "list_orders", root])).toBe(0); expect(await runCli(["deps", "fetch_orders", root])).toBe(0); }
    finally { (process.stdout as unknown as { write: unknown }).write = orig; }
    const out = lines.join("");
    expect(out).toMatch(/no dependents found[\s\S]*note: HTTP callers are not counted/);
    expect(out).toMatch(/note: dependencies across http links are not listed/);
  });
});
