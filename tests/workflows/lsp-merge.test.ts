import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/mcp/server.js";
import { fixture } from "../helpers.js";

/**
 * The language-server tier through the 12th MCP tool (merge_lsp_edges): symbols for files Skein cannot parse, call edges
 * with authority lsp, staleness when a file changes, and the rule that syntax-derived data is never overwritten.
 */

const HS = `module Geometry where\n\ndata Shape = Circle Double\n\narea :: Shape -> Double\narea (Circle r) = 3.14 * r * r\n\nreport :: Shape -> String\nreport s = show (area s)\n`;

async function workspace(): Promise<string> {
  const dest = await fs.mkdtemp(path.join(os.tmpdir(), "skein-lsp-"));
  await fs.cp(fixture("f2_multi_python"), dest, { recursive: true, filter: (s) => path.basename(s) !== ".skein" && path.basename(s) !== "expected-graph.json" });
  await fs.mkdir(path.join(dest, "hs"), { recursive: true });
  await fs.writeFile(path.join(dest, "hs", "Geometry.hs"), HS);
  return dest;
}

type Sc<T> = { structuredContent: T; isError?: boolean };
async function connect() {
  const server = createServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(ct);
  const call = async <T>(name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args }) as Sc<T>);
  return { client, server, call };
}

interface MergeOut { added: number; replacedUnknown: number; unmatched: number; alreadyKnown: number; symbolsAdded: number; symbolsSkipped: number; skippedStale: number; removedStale: number; counts: { lspNodes: number; lspEdges: number; nodes: number; edges: number } }
interface Match { id: string; qualifiedName: string; name: string; path: string | null; kind: string }

const symbols = [
  { path: "hs/Geometry.hs", kind: "class", name: "Shape", startLine: 3, endLine: 3 },
  { path: "hs/Geometry.hs", kind: "function", name: "area", startLine: 5, endLine: 6 },
  { path: "hs/Geometry.hs", kind: "function", name: "report", startLine: 8, endLine: 9 },
];

describe("merge_lsp_edges: language-server tier", () => {
  it("keeps the catalog at exactly twelve tools and advertises the new fields", async () => {
    const { client, server } = await connect();
    const tools = (await client.listTools()).tools;
    expect(tools.length).toBe(12);
    const merge = tools.find((t) => t.name === "merge_lsp_edges")!;
    const props = Object.keys((merge.inputSchema as { properties: Record<string, unknown> }).properties);
    for (const k of ["root", "edges", "symbols", "refreshFiles", "fileHashes", "clear", "plan"]) expect(props).toContain(k);
    await client.close(); await server.close();
  });

  it("stores symbols for an unparsed file, links lsp edges to them, drops them when the file changes", async () => {
    const root = await workspace();
    const { client, server, call } = await connect();
    await call("index_workspace", { root });

    const plan = await call<{ files: { path: string; parsed: boolean; language: string }[] }>("merge_lsp_edges", { root, edges: [], plan: true });
    expect(plan.structuredContent.files.find((f) => f.path === "hs/Geometry.hs")).toMatchObject({ parsed: false });
    expect(plan.structuredContent.files.find((f) => f.path === "robot/util.py")).toMatchObject({ parsed: true, language: "python" });
    expect(plan.structuredContent.files.some((f) => f.path.includes("site-packages") || f.path.includes("node_modules"))).toBe(false);

    const m = await call<MergeOut>("merge_lsp_edges", { root, symbols, edges: [{ kind: "calls", fromPath: "hs/Geometry.hs", fromLine: 9, toPath: "hs/Geometry.hs", toLine: 5, callee: "area" }] });
    expect(m.isError).toBeFalsy();
    expect(m.structuredContent).toMatchObject({ symbolsAdded: 3, symbolsSkipped: 0, added: 1 });
    expect(m.structuredContent.counts).toMatchObject({ lspNodes: 3, lspEdges: 1 });

    const found = await call<{ matches: Match[] }>("find_symbol", { root, query: "area" });
    const area = found.structuredContent.matches.find((x) => x.path === "hs/Geometry.hs" && x.name === "area")!;
    expect(area.kind).toBe("function");
    const node = await call<{ node: { meta?: { source?: string } }; incoming: { edge: { authority: string; confidence: string } }[] }>("get_node", { root, nodeId: area.id });
    expect(node.structuredContent.node.meta?.source).toBe("lsp");
    expect(node.structuredContent.incoming.filter((i) => i.edge.authority === "lsp" && i.edge.confidence === "certain").length).toBeGreaterThanOrEqual(1);
    const imp = await call<{ hops: { node: { qualifiedName: string }; via: { authority: string } }[] }>("impact_of", { root, nodeId: area.id });
    expect(imp.structuredContent.hops.map((h) => h.node.qualifiedName)).toContain("report");

    // Re-index with the file unchanged: lsp data survives.
    await call("index_workspace", { root });
    let again = await call<{ matches: Match[] }>("find_symbol", { root, query: "report" });
    expect(again.structuredContent.matches.some((x) => x.path === "hs/Geometry.hs")).toBe(true);

    // Edit the file and re-index: its lsp symbols and edges are stale and disappear.
    await fs.writeFile(path.join(root, "hs", "Geometry.hs"), HS + "\nextra = 1\n");
    await call("index_workspace", { root });
    again = await call<{ matches: Match[] }>("find_symbol", { root, query: "report" });
    expect(again.structuredContent.matches.some((x) => x.path === "hs/Geometry.hs")).toBe(false);
    const after = await call<{ lspNodes: number; lspEdges: number }>("merge_lsp_edges", { root, edges: [], plan: true });
    expect(after.structuredContent).toMatchObject({ lspNodes: 0, lspEdges: 0 });
    await client.close(); await server.close();
  });

  it("never stores symbols for a file Skein parsed, and never duplicates a syntax-derived edge", async () => {
    const root = await workspace();
    const { client, server, call } = await connect();
    await call("index_workspace", { root });
    const before = await call<{ matches: Match[] }>("find_symbol", { root, query: "set_speed" });
    const m = await call<MergeOut>("merge_lsp_edges", { root, symbols: [{ path: "robot/control/driver.py", kind: "function", name: "set_speed", startLine: 12, endLine: 14 }], edges: [
      // driver.py:13 `clamp(value, ...)` is already a certain static edge to util.clamp
      { kind: "calls", fromPath: "robot/control/driver.py", fromLine: 13, toPath: "robot/util.py", toLine: (await clampLine(root)), callee: "clamp" },
    ] });
    expect(m.structuredContent).toMatchObject({ symbolsAdded: 0, symbolsSkipped: 1, added: 0, alreadyKnown: 1 });
    const after = await call<{ matches: Match[] }>("find_symbol", { root, query: "set_speed" });
    expect(after.structuredContent.matches.map((x) => x.id).sort()).toEqual(before.structuredContent.matches.map((x) => x.id).sort());
    await client.close(); await server.close();
  });

  it("supersedes the unknown edge at the call site, keeps it superseded across re-index, restores it on refresh", async () => {
    const root = await workspace();
    const { client, server, call } = await connect();
    await call("index_workspace", { root });
    const unknownAtMain19 = async () => {
      const f = await call<{ matches: Match[] }>("find_symbol", { root, query: "main", kind: "function" });
      const main = f.structuredContent.matches.find((x) => x.path === "robot/main.py" && x.name === "main")!;
      const d = await call<{ outgoing: { edge: { confidence: string; anchor: { startLine: number } | null; authority: string } }[] }>("get_node", { root, nodeId: main.id });
      return { unknown: d.structuredContent.outgoing.filter((o) => o.edge.confidence === "unknown" && o.edge.anchor?.startLine === 19).length, lsp: d.structuredContent.outgoing.filter((o) => o.edge.authority === "lsp").length };
    };
    expect(await unknownAtMain19()).toEqual({ unknown: 1, lsp: 0 });
    const edge = { kind: "calls", fromPath: "robot/main.py", fromLine: 19, toPath: "robot/control/driver.py", toLine: 12, callee: "handler" };
    const m = await call<MergeOut>("merge_lsp_edges", { root, edges: [edge] });
    expect(m.structuredContent).toMatchObject({ added: 1, replacedUnknown: 1 });
    expect(await unknownAtMain19()).toEqual({ unknown: 0, lsp: 1 });
    await call("index_workspace", { root }); // unchanged files re-emit their static edges; the superseded unknown must stay superseded
    expect(await unknownAtMain19()).toEqual({ unknown: 0, lsp: 1 });
    await call("merge_lsp_edges", { root, edges: [], refreshFiles: ["robot/main.py"] });
    expect(await unknownAtMain19()).toEqual({ unknown: 1, lsp: 0 });
    await client.close(); await server.close();
  });

  it("a callee token that does not match the unknown's raw target leaves the unknown in place (no name inference)", async () => {
    const root = await workspace();
    const { client, server, call } = await connect();
    await call("index_workspace", { root });
    const m = await call<MergeOut>("merge_lsp_edges", { root, edges: [{ kind: "calls", fromPath: "robot/main.py", fromLine: 19, toPath: "robot/control/driver.py", toLine: 12, callee: "somethingElse" }] });
    expect(m.structuredContent).toMatchObject({ added: 1, replacedUnknown: 0 });
    await client.close(); await server.close();
  });

  it("skips results computed from text that no longer matches the index", async () => {
    const root = await workspace();
    const { client, server, call } = await connect();
    await call("index_workspace", { root });
    const good = createHash("sha256").update(HS).digest("hex");
    const bad = await call<MergeOut>("merge_lsp_edges", { root, symbols, edges: [], fileHashes: { "hs/Geometry.hs": "0".repeat(64) } });
    expect(bad.structuredContent).toMatchObject({ symbolsAdded: 0, skippedStale: 1 });
    const ok = await call<MergeOut>("merge_lsp_edges", { root, symbols, edges: [], fileHashes: { "hs/Geometry.hs": good } });
    expect(ok.structuredContent.symbolsAdded).toBe(3);
    const cleared = await call<MergeOut>("merge_lsp_edges", { root, edges: [], clear: true });
    expect(cleared.structuredContent.counts).toMatchObject({ lspNodes: 0, lspEdges: 0 });
    await client.close(); await server.close();
  });
});

async function clampLine(root: string): Promise<number> {
  const text = await fs.readFile(path.join(root, "robot", "util.py"), "utf8");
  return text.split("\n").findIndex((l) => /def clamp/.test(l)) + 1;
}
