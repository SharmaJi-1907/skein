import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { indexFixture, edgeSignatures, hashTree, fixture } from "../helpers.js";
import type { GraphStore } from "../../src/graph/store.js";

let store: GraphStore;
beforeAll(async () => { ({ store } = await indexFixture("f2_multi_python")); });
afterAll(() => store.close());

describe("data honesty invariants on fixture F2", () => {
  it("INV-12 every edge has a confidence of certain, probable or unknown", () => {
    const bad = store.db.prepare("SELECT count(*) c FROM edges WHERE confidence NOT IN ('certain','probable','unknown')").get() as { c: number };
    expect(bad.c).toBe(0);
  });
  it("INV-13 every unknown edge has null target and non-empty raw_target", () => {
    const bad = store.db.prepare("SELECT count(*) c FROM edges WHERE confidence = 'unknown' AND (target_id IS NOT NULL OR raw_target IS NULL OR raw_target = '')").get() as { c: number };
    expect(bad.c).toBe(0);
  });
  it("INV-14 every certain and probable edge has a target", () => {
    const bad = store.db.prepare("SELECT count(*) c FROM edges WHERE confidence <> 'unknown' AND target_id IS NULL").get() as { c: number };
    expect(bad.c).toBe(0);
  });
  it("INV-15 every non-folder node has a path and a line range", () => {
    const bad = store.db.prepare("SELECT count(*) c FROM nodes WHERE kind <> 'folder' AND (path IS NULL OR start_line IS NULL OR end_line IS NULL)").get() as { c: number };
    expect(bad.c).toBe(0);
  });
  it("INV-17 reasons on non-certain edges are sentences, not codes", () => {
    const rows = store.db.prepare("SELECT DISTINCT reason FROM edges WHERE confidence <> 'certain' AND reason IS NOT NULL").all() as unknown as { reason: string }[];
    for (const r of rows) { expect(r.reason).toMatch(/\s/); expect(r.reason).not.toMatch(/^[A-Z_]+$/); }
  });
  it("INV-18 no node from inside a library wall", () => {
    const walls = (store.db.prepare("SELECT path FROM nodes WHERE kind = 'library_wall' AND path NOT LIKE '<%'").all() as unknown as { path: string }[]).map((r) => r.path);
    expect(walls.length).toBeGreaterThan(0);
    for (const w of walls) {
      const inside = store.db.prepare("SELECT count(*) c FROM nodes WHERE path LIKE ? AND kind <> 'library_wall'").get(`${w}/%`) as { c: number };
      expect(inside.c, `nodes found under wall ${w}`).toBe(0);
    }
  });
  it("D20 identifier-match never claims certain (schema constraint)", () => {
    expect(() => store.db.prepare("INSERT INTO edges(id,kind,source_id,target_id,raw_target,confidence,authority,reason,path,start_line,end_line,conditional) SELECT 'x', 'bridges_to', id, id, 'x', 'certain', 'identifier-match', NULL, path, 1, 1, 0 FROM nodes WHERE kind='file' LIMIT 1").run()).toThrow();
  });
  it("INV-16 files that could not be read appear in parse_failures", () => {
    const f = store.listFailures();
    expect(f.find((x) => x.path === "scripts/blob.py")?.severity).toBe("skipped");
    expect(f.find((x) => x.path === "scripts/broken.py")?.severity).toBe("failed");
  });
  it("INV-3 the analysed tree is not modified", async () => {
    const before = await hashTree(fixture("f2_multi_python"));
    await indexFixture("f2_multi_python");
    const after = await hashTree(fixture("f2_multi_python"));
    expect([...after.entries()].sort()).toEqual([...before.entries()].sort());
  });
  it("INV-22 two runs produce the same graph", async () => {
    const a = await indexFixture("f2_multi_python"); const b = await indexFixture("f2_multi_python");
    try { expect(edgeSignatures(a.store)).toEqual(edgeSignatures(b.store)); expect(a.store.countNodes()).toBe(b.store.countNodes()); }
    finally { a.store.close(); b.store.close(); }
  });
  it("EC-84 re-running on an unchanged workspace reuses every file and keeps counts", async () => {
    const first = await indexFixture("f2_multi_python");
    const { indexWorkspace } = await import("../../src/application/index.js");
    const second = await indexWorkspace(first.root, { indexFile: first.indexFile });
    expect(second.counts.parsed).toBe(0);
    expect(second.counts.reused).toBe(first.report.counts.parsed);
    expect(second.counts.nodes).toBe(first.report.counts.nodes);
    expect(second.counts.edges).toBe(first.report.counts.edges);
    first.store.close();
  });
});

/** The same invariants on the generic-tier fixtures (D23): JavaScript and TypeScript. */
describe("data honesty invariants on the generic-tier fixtures", () => {
  for (const name of ["f12_javascript", "f13_typescript", "f14_js_tripwire", "f15_ts_tripwire", "f30_go", "f31_go_tripwire", "f32_rust", "f33_rust_tripwire", "f34_zig", "f35_zig_tripwire", "f40_ruby", "f41_ruby_tripwire", "f42_php", "f43_php_tripwire", "f44_lua", "f45_lua_tripwire", "f46_shell", "f47_shell_tripwire", "f48_dynamic_more", "f20_cpp", "f21_cpp_tripwire", "f26_ros_mixed", "f22_java", "f23_java_tripwire", "f24_kotlin", "f25_scala", "f27_android_mixed", "f28_tripwires", "f29_csharp"]) {
    it(`${name}: INV-12/13/14/15/17 hold`, async () => {
      const { store: s } = await indexFixture(name);
      try {
        const one = (sql: string) => (s.db.prepare(sql).get() as { c: number }).c;
        expect(one("SELECT count(*) c FROM edges WHERE confidence NOT IN ('certain','probable','unknown')")).toBe(0);
        expect(one("SELECT count(*) c FROM edges WHERE confidence = 'unknown' AND (target_id IS NOT NULL OR raw_target IS NULL OR raw_target = '')")).toBe(0);
        expect(one("SELECT count(*) c FROM edges WHERE confidence <> 'unknown' AND target_id IS NULL")).toBe(0);
        expect(one("SELECT count(*) c FROM nodes WHERE kind <> 'folder' AND (path IS NULL OR start_line IS NULL OR end_line IS NULL)")).toBe(0);
        // every probable and unknown edge says why, in a sentence
        expect(one("SELECT count(*) c FROM edges WHERE kind <> 'contains' AND confidence <> 'certain' AND (reason IS NULL OR reason NOT LIKE '% %')")).toBe(0);
        // INV-18: nothing from inside a wall
        expect(one("SELECT count(*) c FROM nodes WHERE path LIKE 'node_modules/%'")).toBe(0);
      } finally { s.close(); }
    });
    it(`${name}: INV-3 tree not modified, INV-22 deterministic`, async () => {
      const before = await hashTree(fixture(name));
      const a = await indexFixture(name); const b = await indexFixture(name);
      try {
        expect(edgeSignatures(a.store)).toEqual(edgeSignatures(b.store));
        expect(a.store.countNodes()).toBe(b.store.countNodes());
      } finally { a.store.close(); b.store.close(); }
      expect([...(await hashTree(fixture(name))).entries()].sort()).toEqual([...before.entries()].sort());
    });
  }
  it("EC-84 re-running an unchanged TypeScript workspace reuses every file and keeps counts", async () => {
    const first = await indexFixture("f13_typescript");
    const { indexWorkspace } = await import("../../src/application/index.js");
    const second = await indexWorkspace(first.root, { indexFile: first.indexFile });
    expect(second.counts.parsed).toBe(0);
    expect(second.counts.nodes).toBe(first.report.counts.nodes);
    expect(second.counts.edges).toBe(first.report.counts.edges);
    first.store.close();
  });
});
