import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/mcp/server.js";
import { runCli } from "../../src/cli/index.js";
import { fixture } from "../helpers.js";

async function copyFixture(name: string): Promise<string> {
  const dest = await fs.mkdtemp(path.join(os.tmpdir(), "skein-cli-"));
  await fs.cp(fixture(name), dest, { recursive: true });
  await fs.rm(path.join(dest, ".skein"), { recursive: true, force: true });
  return dest;
}

describe("CLI workflow", () => {
  it("index → impact → facts on F2", async () => {
    const root = await copyFixture("f2_multi_python");
    const lines: string[] = []; const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as unknown as { write: unknown }).write = (s: string) => { lines.push(String(s)); return true; };
    try {
      expect(await runCli(["index", root])).toBe(0);
      expect(await runCli(["impact", "clamp", root])).toBe(0);
      expect(await runCli(["facts", root])).toBe(0);
      expect(await runCli(["show", "MotorDriver.set_speed", root, "--source"])).toBe(0);
    } finally { (process.stdout as unknown as { write: unknown }).write = orig; }
    const out = lines.join("");
    expect(out).toMatch(/indexed /);
    expect(out).toMatch(/MotorDriver\.set_speed/);
    expect(out).toMatch(/unknown frontier/);
    expect(out).toMatch(/# Skein project facts/);
    expect(out).toMatch(/def set_speed/);
  });
});

describe("MCP workflow", () => {
  it("lists twelve tools and answers index_workspace → find_symbol → impact_of", async () => {
    const root = await copyFixture("f2_multi_python");
    const server = createServer();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(ct);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["depends_on", "explain_edge", "export_facts_markdown", "find_symbol", "get_node", "get_project_facts", "get_view", "impact_of", "index_workspace", "list_bridges", "merge_lsp_edges", "trace_entry_point"]);
    expect(tools.tools.length).toBeLessThanOrEqual(12);
    const idx = await client.callTool({ name: "index_workspace", arguments: { root } }) as { structuredContent: { counts: { nodes: number } } };
    expect(idx.structuredContent.counts.nodes).toBeGreaterThan(30);
    const found = await client.callTool({ name: "find_symbol", arguments: { root, query: "set_speed" } }) as { structuredContent: { matches: { id: string; qualifiedName: string }[] } };
    const target = found.structuredContent.matches.find((m) => m.qualifiedName === "MotorDriver.set_speed")!;
    const imp = await client.callTool({ name: "impact_of", arguments: { root, nodeId: target.id } }) as { structuredContent: { hops: { node: { qualifiedName: string } }[]; frontier: unknown[]; coverage: { status: string } } };
    expect(imp.structuredContent.hops.map((h) => h.node.qualifiedName)).toContain("SafeDriver.set_speed");
    expect(imp.structuredContent.coverage.status).toBe("partial");
    const missing = await client.callTool({ name: "impact_of", arguments: { root: path.join(root, "nowhere"), nodeId: "x" } }) as { isError?: boolean; structuredContent: { error: { code: string } } };
    expect(missing.structuredContent.error.code).toBe("not_found"); // the folder does not exist (was no_index before QA 2c)
    const bridges = await client.callTool({ name: "list_bridges", arguments: { root } }) as { structuredContent: { bridges: { edge: { path?: string; rawTarget: string; meta: { bridge: string } } }[]; coverage: { status: string } } };
    expect(bridges.structuredContent.bridges.map((b) => `${b.edge.meta.bridge} ${b.edge.rawTarget}`)).toEqual(["launch robot.main"]); // the Dockerfile starts it; the client call has no route here: an exit point, not a bridge
    expect(bridges.structuredContent.coverage.status).toBe("partial");
    // tier A merge: the static resolver left `handler()` unknown; a language server can replace it
    const main = found.structuredContent.matches.find((m) => m.qualifiedName === "MotorDriver.set_speed")!;
    void main;
    const merged = await client.callTool({ name: "merge_lsp_edges", arguments: { root, edges: [{ kind: "calls", fromPath: "robot/main.py", fromLine: 19, toPath: "robot/control/driver.py", toLine: 12 }] } }) as { structuredContent: { added: number; replacedUnknown: number } };
    expect(merged.structuredContent).toMatchObject({ added: 1, replacedUnknown: 1 });
    const imp2 = await client.callTool({ name: "impact_of", arguments: { root, nodeId: target.id } }) as { structuredContent: { hops: { node: { qualifiedName: string }; via: { authority: string } }[] } };
    expect(imp2.structuredContent.hops.find((h) => h.via.authority === "lsp")?.node.qualifiedName).toBe("main");
    await client.close(); await server.close();
  });
});
