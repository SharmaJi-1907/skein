import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { indexFixture } from "../helpers.js";
import { level3Slice } from "../../src/application/query.js";
import { indexWorkspace } from "../../src/application/index.js";
import { GraphStore } from "../../src/graph/store.js";
import type { GraphNode } from "../../src/domain/kinds.js";

/**
 * QA3 regressions for Level 3 (docs/level3.md), found on real code. Fixture f90_level3_flow: one small function per bug,
 * each expectation checked by reading its source. Steps are keyed `line:label`, variables `name@line`.
 */

let fx: { store: GraphStore; root: string };
beforeAll(async () => { const r = await indexFixture("f90_level3_flow"); fx = { store: r.store, root: r.root }; });
afterAll(() => fx.store.close());

type L3 = NonNullable<Awaited<ReturnType<typeof level3Slice>>>;
function unit(store: GraphStore, file: string, name: string): GraphNode {
  const u = store.findNodes({ path: file }).find((n) => (n.kind === "function" || n.kind === "method") && n.name === name);
  if (!u) throw new Error(`no unit ${name} in ${file}`);
  return u;
}
function sig(v: L3) {
  const by = new Map(v.nodes.map((n) => [n.id, n]));
  const key = (id: string) => { if (id === v.focus.id) return "start"; const n = by.get(id)!; return n.kind === "parameter" || n.kind === "local" ? `${n.name}@${n.anchor!.startLine}` : `${n.anchor!.startLine}:${n.name}`; };
  return {
    vars: v.nodes.filter((n) => n.kind === "parameter" || n.kind === "local").map((n) => `${n.name}@${n.anchor!.startLine}`),
    flows: v.edges.filter((e) => e.kind === "flows_to").map((e) => `${key(e.sourceId)} > ${key(e.targetId!)} [${e.meta?.label}]`).sort(),
    reads: v.edges.filter((e) => e.kind === "reads_local").map((e) => `${key(e.sourceId)} : ${key(e.targetId!)}`).sort(),
    writes: v.edges.filter((e) => e.kind === "writes_local").map((e) => `${key(e.sourceId)} : ${key(e.targetId!)}`).sort(),
  };
}
async function l3(file: string, name: string) { const v = await level3Slice(fx.store, fx.root, unit(fx.store, file, name).id); expect(v).not.toBeNull(); return sig(v!); }

describe("QA3 Level 3: labelled break / continue leave the labelled loop, not the innermost one", () => {
  it("JavaScript `continue outer` / `break outer`", async () => {
    const s = await l3("a.js", "labeled");
    expect(s.flows).toContain("5:continue outer; > 3:for (const x of xs) [back]");
    expect(s.flows).toContain("6:break outer; > 11:return n; [exit]");
    expect(s.flows).not.toContain("5:continue outer; > 4:for (let i = 0; i < x; i++) [back]");
  });
  it("Java labelled statement around a for-each", async () => {
    const s = await l3("T.java", "labeled");
    expect(s.flows).toContain("7:continue outer; > 5:for (int[] row : m) [back]");
    expect(s.flows).toContain("8:break outer; > 13:return n; [exit]");
  });
  it("Rust `'outer:` loop label", async () => {
    const s = await l3("lib.rs", "labeled");
    expect(s.flows).toContain("5:continue 'outer > 3:'outer: for row in m [back]");
    expect(s.flows).toContain("6:break 'outer > 11:n [exit]");
  });
  it("Kotlin `continue@outer` is an exit with no fall-through, and `n++` writes n", async () => {
    const s = await l3("t.kt", "labeled");
    expect(s.flows).toContain("5:continue@outer > 3:outer@ for (row in xs) [back]");
    expect(s.flows.filter((f) => f.startsWith("5:continue@outer >"))).toHaveLength(1);
    expect(s.writes).toContain("6:n++ : n@2");
    expect(s.writes).toContain("8:n-- : n@2");
  });
});

describe("QA3 Level 3: finally, try/else, switch arms", () => {
  it("finally is entered from the try when the body and every handler return", async () => {
    const s = await l3("a.js", "tryBoth");
    expect(s.flows).toContain("15:try > 20:cleanup(a); [finally]");
  });
  it("Python try/except/else/finally: the else block follows the body, not the try step", async () => {
    const s = await l3("t.py", "tryelse");
    expect(s.flows).toContain("3:v = int(a) > 7:v += 1 [else]");
    expect(s.flows).toContain("7:v += 1 > 9:print(v) [finally]");
    expect(s.flows).not.toContain("2:try > 7:v += 1 [else]");
    expect(s.flows).not.toContain("3:v = int(a) > 9:print(v) [finally]");
  });
  it("Python for-else: the else block's writes are not the loop header's", async () => {
    const s = await l3("t.py", "forelse");
    expect(s.writes).not.toContain("15:for i, x in enumerate(items): : total@14");
    expect(s.writes).toContain("19:total = -1 : total@14");
  });
  it("Java arrow switch rules never fall through", async () => {
    const s = await l3("T.java", "arrow");
    for (const r of ["18:r = 10;", "19:r = 20;", "20:r = 30;"]) expect(s.flows).toContain(`${r} > 22:return r; [next]`);
    expect(s.flows).not.toContain("18:r = 10; > 19:r = 20; [next]");
  });
  it("Go: break inside a switch leaves the switch, not the loop", async () => {
    const s = await l3("t.go", "sw");
    expect(s.flows).toContain("9:break > 13:k-- [exit]");
    expect(s.flows).not.toContain("9:break > 15:return r [exit]");
  });
  it("Go: if initialiser binds a new x seen by the condition and the arm; the parameter x is not read there", async () => {
    const s = await l3("t.go", "shadow");
    expect(s.vars).toEqual(["x@18", "y@19", "x@20"]);
    expect(s.reads).toContain("20:x > 2 : x@20");
    expect(s.reads).toContain("21:y = x : x@20");
    expect(s.reads).not.toContain("21:y = x : x@18");
  });
  it("Go: a switch with no condition does not take its arms' writes", async () => {
    const s = await l3("t.go", "noCond");
    expect(s.writes).not.toContain("28:switch { : acc@27");
    expect(s.writes).toContain("30:acc = 1 : acc@27");
  });
});

describe("QA3 Level 3: variables", () => {
  it("a subscript assignment reads the container and the index, writes neither", async () => {
    const s = await l3("a.js", "places");
    expect(s.writes).toEqual([]);
    expect(s.reads).toEqual(expect.arrayContaining(["25:obj[key] = 1; : obj@24", "25:obj[key] = 1; : key@24", "26:list[key + 1] = obj; : list@24", "26:list[key + 1] = obj; : obj@24"]));
  });
  it("Rust `let` in the same block shadows: a new local, the old one is read", async () => {
    const s = await l3("lib.rs", "sh");
    expect(s.vars).toEqual(["s@14", "s@15", "n@16", "n@17"]);
    expect(s.reads).toContain("15:let s = s.trim(); : s@14");
    expect(s.writes).toContain("15:let s = s.trim(); : s@15");
    expect(s.reads).toContain("17:let n = n * 2; : n@16");
    expect(s.writes).toContain("17:let n = n * 2; : n@17");
  });
});

describe("QA3 Level 3: Go fallthrough, Rust patterns", () => {
  it("Go `fallthrough` flows into the next case, not past the switch", async () => {
    const s = await l3("t.go", "ft");
    expect(s.flows).toContain("40:fallthrough > 42:r += 2 [next]");
    expect(s.flows.filter((f) => f.startsWith("40:fallthrough >"))).toHaveLength(1);
  });
  it("Rust: a match inside a let binds no pattern locals (no `None` local); `if let` reads its value", async () => {
    const s = await l3("lib.rs", "mt");
    expect(s.vars).toEqual(["x@21", "y@22"]);
    expect(s.writes).toEqual(["22:let y = match x { Some(v) => v + 1, None => 0 }; : y@22"]);
    expect(s.reads).toContain("23:let Some(n) = x.map(|q| q * y) : x@21");
  });
});

describe("QA3 Level 3: Ruby and Python scopes", () => {
  it("Ruby: every statement of an else arm is a step; `b.x` does not read local x; `total += x` reads total", async () => {
    const s = await l3("r.rb", "rr");
    expect(s.flows).toContain("7:total = 2 > 8:total += x [next]");
    expect(s.flows).toContain("8:total += x > 10:total [next]");
    expect(s.reads).not.toContain("2:x = b.x : x@2");
    expect(s.reads).toContain("5:total += 1 : total@3");
    expect(s.reads).toContain("8:total += x : total@3");
  });
  it("Python: a nested def or class assigning x binds its own x, not the outer local", async () => {
    const s = await l3("t.py", "outer2");
    expect(s.writes).toEqual(["24:x = 1 : x@24"]);
    expect(s.reads).toEqual(["33:return x + inner() : x@24"]);
  });
});

describe("QA3 Level 3: the right unit, the right source", () => {
  it("several functions on one line (minified): each gets its own body", async () => {
    const r = await indexFixture("f91_level3_oneline");
    try {
      const a = await level3Slice(r.store, r.root, unit(r.store, "min.js", "isNull").id);
      const b = await level3Slice(r.store, r.root, unit(r.store, "min.js", "isElement").id);
      expect(a!.nodes.filter((n) => n.kind !== "parameter").map((n) => n.name)).toEqual(["return null===e"]);
      expect(b!.nodes.filter((n) => n.kind === "branch").map((n) => n.name)).toEqual(["!e"]);
    } finally { r.store.close(); }
  });
  it("a file edited after indexing is not parsed with the old lines, and nothing wrong is cached", async () => {
    const r = await indexFixture("f90_level3_flow");
    try {
      const u = unit(r.store, "t.go", "noCond");
      const file = path.join(r.root, "t.go");
      await fs.writeFile(file, "// shifted\n// shifted\n" + await fs.readFile(file, "utf8"));
      const stale = await level3Slice(r.store, r.root, u.id);
      expect(stale!.coverage.limitations).toContain("the file changed since it was indexed; re-index to see its current inside");
      expect(stale!.nodes.every((n) => n.kind === "parameter")).toBe(true);
      r.store.close();
      await indexWorkspace(r.root, { indexFile: r.indexFile });
      r.store = await GraphStore.open(r.indexFile);
      const fresh = await level3Slice(r.store, r.root, unit(r.store, "t.go", "noCond").id);
      expect(fresh!.coverage.status).toBe("complete");
      expect(fresh!.nodes.filter((n) => n.kind === "branch").map((n) => `${n.anchor!.startLine}:${n.name}`)).toEqual(["30:switch {"]);
    } finally { r.store.close(); }
  });
});
