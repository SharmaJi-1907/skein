import { describe, it, expect, beforeAll } from "vitest";
import { indexFixture } from "../helpers.js";
import { graphSlice, saveViewLayout, LAYOUT_LEVEL } from "../../src/application/query.js";
import type { GraphStore, CompactSlice } from "../../src/graph/store.js";
import { FLAG_COLLAPSED, FLAG_STUB } from "../../src/graph/store.js";

/** Viewer scopes (D24): compact slices over the one store. */
type Slice = NonNullable<ReturnType<typeof graphSlice>>;
const kindOf = (s: CompactSlice, i: number) => s.kinds[s.nodes.kind[i]!]!;
const count = (s: CompactSlice, kind: string) => s.nodes.kind.filter((k) => s.kinds[k] === kind).length;
const nameIdx = (s: CompactSlice, q: string) => s.nodes.id.findIndex((_, i) => (s.nodes.qname[i] || s.nodes.name[i]) === q);

let store: GraphStore;
const db = (sql: string) => (store.db.prepare(sql).get() as { c: number }).c;

describe("viewer slices on F2", () => {
  beforeAll(async () => { ({ store } = await indexFixture("f2_multi_python")); });

  it("overview: every own-code file and folder, walls as boundary nodes, nothing inside a wall, file-level edges", () => {
    const s = graphSlice(store, { scope: "overview" }) as Slice;
    expect(s.format).toBe("skein.slice/1");
    expect(s.scope).toBe("overview");
    expect(s.aggregated).toBe(false);
    expect(count(s, "file")).toBe(db("SELECT count(*) c FROM nodes WHERE kind = 'file'"));
    expect(count(s, "folder")).toBe(db("SELECT count(*) c FROM nodes WHERE kind = 'folder'"));
    expect(count(s, "library_wall")).toBe(db("SELECT count(*) c FROM nodes WHERE kind = 'library_wall'"));
    expect(s.nodes.kind.every((k) => ["folder", "file", "library_wall"].includes(s.kinds[k]!))).toBe(true);
    // walls are not entered: no node of the slice lives inside a wall path
    const wallPaths = s.nodes.path.filter((_, i) => kindOf(s, i) === "library_wall").map((p) => s.paths[p]!);
    for (let i = 0; i < s.nodes.id.length; i++) if (kindOf(s, i) !== "library_wall") for (const w of wallPaths) expect((s.paths[s.nodes.path[i]!] ?? "").startsWith(w + "/")).toBe(false);
    // edges connect file-level nodes only, never a node to itself, and keep a confidence of certain or probable
    expect(s.edges.src.length).toBeGreaterThan(0);
    for (let e = 0; e < s.edges.src.length; e++) {
      expect(s.edges.src[e]).not.toBe(s.edges.dst[e]);
      expect(["file", "library_wall"]).toContain(kindOf(s, s.edges.dst[e]!));
      expect([0, 1]).toContain(s.edges.conf[e]);
    }
    // main.py imports util.py (rolled up from symbol calls too)
    const main = s.nodes.path.findIndex((p) => s.paths[p] === "robot/main.py"), driver = s.nodes.path.findIndex((p, i) => s.paths[p] === "robot/control/driver.py" && kindOf(s, i) === "file");
    expect(s.edges.src.some((a, e) => a === main && s.edges.dst[e] === driver)).toBe(true);
  });

  it("unknown edges are never dropped: counted on their node and in totals", () => {
    const unknown = db("SELECT count(*) c FROM edges WHERE confidence = 'unknown' AND kind <> 'contains'");
    expect(unknown).toBeGreaterThan(0);
    for (const scope of ["overview", "symbols"] as const) {
      const s = graphSlice(store, { scope }) as Slice;
      expect(s.totals.unknownEdges).toBe(unknown);
      expect(s.nodes.unk.reduce((a, b) => a + b, 0)).toBe(unknown);
      expect(s.coverage.status).toBe("partial");
      expect(s.coverage.limitations.join(" ")).toMatch(/unknown/);
    }
  });

  it("symbols: every class, function, method, module block and global, grouped under its file", () => {
    const s = graphSlice(store, { scope: "symbols" }) as Slice;
    expect(s.scope).toBe("symbols");
    const symbols = db("SELECT count(*) c FROM nodes WHERE kind IN ('class','function','method','module_code','global','endpoint','entry_point')");
    expect(s.totals.symbols).toBe(symbols);
    expect(s.nodes.id.length).toBe(symbols + db("SELECT count(*) c FROM nodes WHERE kind IN ('folder','file','library_wall')"));
    // a method's parent is its class, a class's parent is its file
    const m = nameIdx(s, "MotorDriver.set_speed"), c = nameIdx(s, "MotorDriver");
    expect(s.nodes.parent[m]).toBe(c);
    expect(kindOf(s, s.nodes.parent[c]!)).toBe("file");
    // symbol-to-symbol calls are present with their confidence; SafeDriver.set_speed depends on MotorDriver.set_speed
    const safe = nameIdx(s, "SafeDriver.set_speed");
    expect(s.edges.src.some((a, e) => a === safe && s.edges.dst[e] === m)).toBe(true);
    expect(s.nodes.fanIn[m]).toBeGreaterThan(0);
    expect(s.edges.conf.some((x) => x === 1)).toBe(true); // probable edges survive
  });

  it("file scope: one file's symbols, links leaving the file as stubs, each unknown edge listed with its reason", () => {
    const s = graphSlice(store, { scope: "file", focus: "robot/main.py" }) as Slice;
    expect(s.scope).toBe("file");
    expect(s.focus?.anchor?.path).toBe("robot/main.py");
    const stubs = s.nodes.flags.map((f, i) => (f & FLAG_STUB ? i : -1)).filter((i) => i >= 0);
    expect(stubs.length).toBeGreaterThan(0);
    for (const i of stubs) expect(s.paths[s.nodes.path[i]!]).not.toBe("robot/main.py");
    const fileUnknown = db("SELECT count(*) c FROM edges WHERE confidence = 'unknown' AND path = 'robot/main.py' AND kind <> 'contains'");
    expect(s.unknown.length).toBe(fileUnknown);
    for (const u of s.unknown) { expect(u.raw.length).toBeGreaterThan(0); expect(u.reason).toBeTruthy(); }
    expect(s.entryPoints).toBeNull(); // sent with the project scopes only
    expect(graphSlice(store, { scope: "file", focus: "no/such/file.py" })).toBeNull();
  });

  it("entry and exit points come with the node they start from", () => {
    const s = graphSlice(store, { scope: "overview" }) as Slice;
    const eps = s.entryPoints!;
    expect(eps.some((e) => e.category === "exit_points")).toBe(true);
    const main = eps.find((e) => e.key === "main function")!;
    expect(main.nodeName).toBe("main");
    expect(store.getNode(main.nodeId!)?.kind).toBe("function");
  });

  it("budget fallback: above the file budget folders collapse; above the symbols budget the overview is returned", () => {
    const s = graphSlice(store, { scope: "overview", maxFiles: 5 }) as Slice;
    expect(s.scope).toBe("folders");
    expect(s.aggregated).toBe(true);
    expect(s.notice).toMatch(/budget/);
    expect(s.nodes.id.length).toBeLessThanOrEqual(12);
    const collapsed = s.nodes.flags.map((f, i) => (f & FLAG_COLLAPSED ? i : -1)).filter((i) => i >= 0);
    expect(collapsed.length).toBeGreaterThan(0);
    // a collapsed folder carries its file count, and edges still reach it (rolled up)
    const robot = s.nodes.path.findIndex((p) => s.paths[p] === "robot");
    expect(collapsed).toContain(robot);
    expect(s.nodes.weight[robot]).toBe(db("SELECT count(*) c FROM nodes WHERE kind = 'file' AND path LIKE 'robot/%'"));
    expect(s.edges.dst.includes(robot) || s.edges.src.includes(robot)).toBe(true);
    expect(s.totals.unknownEdges).toBeGreaterThan(0);
    // expanding a folder opens it even above budget
    const ex = graphSlice(store, { scope: "overview", maxFiles: 5, expandFolders: [s.nodes.id[robot]!] }) as Slice;
    expect(ex.nodes.id.length).toBeGreaterThan(s.nodes.id.length);
    const sym = graphSlice(store, { scope: "symbols", maxSymbols: 3 }) as Slice;
    expect(sym.scope).toBe("overview");
    expect(sym.aggregated).toBe(true);
    expect(sym.notice).toMatch(/symbols budget/);
    // one folder's symbols
    const folder = graphSlice(store, { scope: "symbols", folder: "robot/control" }) as Slice;
    expect(folder.scope).toBe("symbols");
    for (let i = 0; i < folder.nodes.id.length; i++) if (!["folder", "library_wall"].includes(kindOf(folder, i))) expect(folder.paths[folder.nodes.path[i]!]!.startsWith("robot/control/")).toBe(true);
  });

  it("overview: a file id in expandFolders shows that file's symbols in place, links drawn from them, totals unchanged", () => {
    const base = graphSlice(store, { scope: "overview" }) as Slice;
    const fileId = (store.db.prepare("SELECT id FROM nodes WHERE kind = 'file' AND path = 'robot/main.py'").get() as { id: string }).id;
    const ex = graphSlice(store, { scope: "overview", expandFolders: [fileId] }) as Slice;
    const inMain = (sl: Slice) => sl.nodes.id.map((_, i) => i).filter((i) => sl.paths[sl.nodes.path[i]!] === "robot/main.py" && kindOf(sl, i) !== "file");
    expect(inMain(base).length).toBe(0);
    const syms = inMain(ex);
    expect(syms.length).toBe(db("SELECT count(*) c FROM nodes WHERE path = 'robot/main.py' AND kind NOT IN ('file','folder','library_wall')"));
    expect(ex.totals.unknownEdges).toBe(base.totals.unknownEdges);
    expect(ex.nodes.unk.reduce((a, b) => a + b, 0)).toBe(base.nodes.unk.reduce((a, b) => a + b, 0));
    expect(ex.edges.src.some((a) => syms.includes(a))).toBe(true); // main's functions call out to other files
    for (const i of syms) expect(ex.nodes.parent[i]).toBeGreaterThanOrEqual(0);
  });

  it("saved layout is returned aligned with the nodes and ignores ids that are not nodes", () => {
    const s = graphSlice(store, { scope: "overview" }) as Slice;
    const positions = s.nodes.id.slice(0, 3).map((id, k) => [id, k, k * 2, k * 3] as [string, number, number, number]);
    expect(saveViewLayout(store, LAYOUT_LEVEL.project, [...positions, ["n_not_a_node", 1, 2, 3], ["bad", NaN, 0, 0] as never]).saved).toBe(3);
    const again = graphSlice(store, { scope: "symbols" }) as Slice; // shares the project layout
    const i = again.nodes.id.indexOf(positions[2]![0]);
    expect(again.layout.pos!.slice(i * 3, i * 3 + 3)).toEqual([2, 4, 6]);
    expect(again.layout.pos!.filter((v) => v !== null).length).toBe(9);
  });
});

describe("viewer transports", () => {
  it("MCP get_view: optional scope and saveLayout, still twelve tools", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { createServer } = await import("../../src/mcp/server.js");
    const { root } = await indexFixture("f2_multi_python", { indexFile: undefined as never });
    const { indexWorkspace } = await import("../../src/application/index.js");
    await indexWorkspace(root, {}); // the MCP server opens the index inside the workspace
    const server = createServer(); const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
    const client = new Client({ name: "t", version: "0" }); await client.connect(ct);
    expect((await client.listTools()).tools.length).toBe(12);
    const v = await client.callTool({ name: "get_view", arguments: { root, level: 1, scope: "symbols" } }) as { structuredContent: CompactSlice };
    expect(v.structuredContent.format).toBe("skein.slice/1");
    expect(v.structuredContent.scope).toBe("symbols");
    const old = await client.callTool({ name: "get_view", arguments: { root, level: 1 } }) as { structuredContent: { level: number; nodes: unknown[] } };
    expect(old.structuredContent.level).toBe(1); // unchanged without scope
    const id = v.structuredContent.nodes.id[0]!;
    const saved = await client.callTool({ name: "get_view", arguments: { root, level: 1, saveLayout: { level: 1, positions: [[id, 1, 2, 3]] } } }) as { structuredContent: { saved: number } };
    expect(saved.structuredContent.saved).toBe(1);
  });

  it("HTTP API: scopes, layout save, structured no_index error", async () => {
    const { viewerApi } = await import("../../src/cli/serve.js");
    const { root } = await indexFixture("f2_multi_python");
    const { indexWorkspace } = await import("../../src/application/index.js");
    await indexWorkspace(root, {});
    const q = (o: Record<string, string>) => (k: string) => o[k];
    const s = await viewerApi(root, "view", q({ scope: "file", focus: "robot/main.py" }), null) as CompactSlice;
    expect(s.scope).toBe("file");
    const r = await viewerApi(root, "layout.save", q({}), { level: 2, positions: [[s.nodes.id[1], 4, 5, 6]] }) as { saved: number };
    expect(r.saved).toBe(1);
    const d = await viewerApi(root, "node", q({ id: s.nodes.id[1]!, source: "1" }), null) as { source: { text: string } | null };
    expect(d.source?.text.length).toBeGreaterThan(0); // the store stays open until the async read finishes
    await expect(viewerApi(root + "/nowhere", "view", q({ scope: "overview" }), null)).rejects.toMatchObject({ code: "no_index" });
  });
});
