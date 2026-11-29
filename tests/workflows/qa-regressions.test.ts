import { describe, it, expect } from "vitest";
import { GraphStore } from "../../src/graph/store.js";
import { edgeId } from "../../src/domain/ids.js";
import type { Confidence } from "../../src/domain/kinds.js";
import { indexFixture, edgeSignatures } from "../helpers.js";
import { indexWorkspace } from "../../src/application/index.js";
import { promises as fs } from "node:fs";
import * as path from "node:path";

/**
 * Regressions found by running Skein on real open-source projects (QA pass 2026-11-28).
 * Each test names the project where the bug showed up.
 */

function fn(store: GraphStore, id: string): void {
  store.insertNode({ id, kind: "function", name: id, qualifiedName: id, language: "python", anchor: { path: "m.py", startLine: 1, endLine: 1 }, parentId: null, isWall: false, isOwnCode: true });
}
function call(store: GraphStore, from: string, to: string, confidence: Confidence = "certain"): void {
  store.insertEdge({ id: edgeId("calls", from, to, null, "m.py", 1), kind: "calls", sourceId: from, targetId: to, rawTarget: to, confidence, authority: "static-syntax", reason: null, anchor: { path: "m.py", startLine: 1, endLine: 1 }, conditional: false });
}

describe("QA: impact query on dense graphs (Flask: the recursive CTE filled the disk)", () => {
  it("walks a layered graph with 8^20 paths in well under a second and visits each node once", () => {
    const store = GraphStore.openInMemory();
    const layers = 21, width = 8;
    store.transaction(() => {
      for (let l = 0; l < layers; l++) for (let i = 0; i < width; i++) fn(store, `L${l}_${i}`);
      // every node of layer l calls every node of layer l+1; the origin is L20_0
      for (let l = 0; l < layers - 1; l++) for (let i = 0; i < width; i++) for (let j = 0; j < width; j++) call(store, `L${l}_${i}`, `L${l + 1}_${j}`);
    });
    const t0 = performance.now();
    const r = store.impact("L20_0", "backward", 30)!;
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(r.hops.length).toBe((layers - 1) * width);
    expect(new Set(r.hops.map((h) => h.node.id)).size).toBe(r.hops.length);
    expect(r.hops.find((h) => h.node.id === "L0_0")!.depth).toBe(20);
    expect(r.depthLimitReached).toBe(false);
    store.close();
  });

  it("reports the strongest confidence among shortest paths and flags the depth limit only when more lies beyond", () => {
    const store = GraphStore.openInMemory();
    store.transaction(() => {
      for (const n of ["o", "a", "b", "top", "far"]) fn(store, n);
      call(store, "a", "o", "probable"); call(store, "b", "o", "certain");
      call(store, "top", "a", "certain"); call(store, "top", "b", "certain"); // top reaches o through a certain path via b
      call(store, "far", "top", "certain");
    });
    const r = store.impact("o", "backward", 2)!;
    const conf = Object.fromEntries(r.hops.map((h) => [h.node.id, `${h.depth}:${h.pathConfidence}`]));
    expect(conf).toEqual({ a: "1:probable", b: "1:certain", top: "2:certain" });
    expect(r.depthLimitReached).toBe(true);
    const full = store.impact("o", "backward", 3)!;
    expect(full.hops.length).toBe(4);
    expect(full.depthLimitReached).toBe(false);
    store.close();
  });
});

describe("QA: HTTP bridges with several matching routes (Flask tests: 24,272 bridge edges)", () => {
  it("records a call that matches several routes as one unknown bridge naming the candidates, and still links a unique match", async () => {
    const { store, report } = await indexFixture("qa_ambiguous_routes");
    try {
      const rows = store.db.prepare(`SELECT e.confidence c, s.qualified_name s, t.qualified_name t, e.raw_target raw, e.reason FROM edges e
        JOIN nodes s ON s.id = e.source_id LEFT JOIN nodes t ON t.id = e.target_id WHERE e.kind = 'bridges_to' ORDER BY s`).all() as unknown as { c: string; s: string; t: string | null; raw: string; reason: string }[];
      expect(rows.map((r) => `${r.s} -> ${r.t ?? "?" + r.raw} ${r.c}`)).toEqual(["test_files -> files probable", "test_only -> only probable", "test_root -> ?/ unknown"]);
      expect(rows.find((r) => r.c === "unknown")!.reason).toMatch(/matches 2 routes .*app_one\.py:6.*app_two\.py:6/);
      expect(report.bridges.edges).toBe(2);
    } finally { store.close(); }
  });
});

describe("QA: Python class scope is not visible from methods (Flask, Django: certain edges to the wrong target)", () => {
  it("resolves bare names in methods to module level or builtins, never to a sibling method", async () => {
    const { store } = await indexFixture("qa_class_scope");
    try {
      const calls = edgeSignatures(store).filter((e) => e.kind === "calls").map((e) => `${e.source} -> ${e.target} ${e.confidence}`);
      expect(calls).toEqual([
        "Box.outer -> Box.outer.inner certain",
        "Box.run -> Box.helper certain",
        "Box.run -> helper certain",
        "Config -> Config.make certain",
      ]);
    } finally { store.close(); }
  });
});

describe("QA: incremental re-index equals a fresh index (stale edges in unchanged files)", () => {
  it("drops the old unknown edge in an unchanged file when the file it imports gains the definition", async () => {
    const first = await indexFixture("qa_incremental");
    first.store.close();
    await fs.writeFile(path.join(first.root, "b.py"), "def bar():\n    return 1\n\n\ndef foo():\n    return 2\n");
    await indexWorkspace(first.root, { indexFile: first.indexFile }); // incremental: a.py is unchanged
    const inc = await GraphStore.open(first.indexFile);
    const incremental = edgeSignatures(inc); inc.close();
    const fresh = await indexFixture("qa_incremental", { root: first.root, indexFile: first.indexFile + ".fresh", reset: true });
    try {
      expect(incremental).toEqual(edgeSignatures(fresh.store));
      expect(incremental.filter((e) => e.source === "run")).toEqual([{ kind: "calls", source: "run", target: "foo", confidence: "certain" }]);
    } finally { fresh.store.close(); }
  });
});

describe("QA: Python scoping and imports (Flask: certain edges to the wrong target, misleading reasons)", () => {
  it("keeps closures, comprehension variables, enclosing-scope decorators and package-internal stdlib imports straight", async () => {
    const { store } = await indexFixture("qa_python_scopes");
    try {
      const sig = edgeSignatures(store).filter((e) => e.kind !== "contains").map((e) => `${e.kind} ${e.source} -> ${e.target} ${e.confidence}`);
      // closure parameter `handler` shadows the module-level function; comprehension variable `item` shadows the class
      expect(sig).toContain("calls make.inner -> ?handler unknown");
      expect(sig).toContain("calls shut -> ?item.close unknown");
      expect(sig.filter((s) => s.includes("-> handler ") || s.includes("-> item.close "))).toEqual([]);
      // `import typing` inside a package is the standard library, never the sibling pkg/typing.py
      expect(sig.filter((s) => s.startsWith("imports pkg/globals.py"))).toEqual([]);
      expect(sig).toContain("uses_library pkg/globals.py -> <python-stdlib> certain");
      // builtin attribute calls are builtins, not unknowns
      expect(sig.filter((s) => s.includes("dict.fromkeys"))).toEqual([]);
      const reason = (raw: string) => (store.db.prepare("SELECT reason FROM edges WHERE raw_target = ?").get(raw) as { reason: string }).reason;
      expect(reason("app.route")).toMatch(/parameter or local variable/);
      expect(reason("Cli.from_settings")).toMatch(/inherited from Group, which is outside the project/);
      expect(reason("cli.list_commands")).toMatch(/inherited from Group, which is outside the project/);
      expect(reason("self.assertEqual")).toMatch(/inherited from unittest\.TestCase, which is outside the project/);
      expect(sig).toContain("calls run -> AlterTable probable");
      // a dynamic import of a variable is unknown, never an "installed package" named after the variable (pip)
      expect(sig).toContain("imports app/plugins.py -> ?import <module_name> unknown");
      const ext = store.findNodes({ qualifiedName: "<external-packages>" })[0];
      expect((ext?.meta?.packages as string[] | undefined) ?? []).not.toContain("module_name");
      // a compiled extension with only a .pyi stub in the tree (Pillow's _imaging)
      expect(sig).toContain("calls make -> version certain");
      expect(reason("core.new")).toMatch(/not declared in the type stub pkg\/_native\.pyi; the module itself is compiled/);
      expect((store.db.prepare("SELECT reason FROM edges WHERE raw_target = ? AND path = 'app/views.py'").get("Release.objects.first") as { reason: string }).reason).toBe("'objects.first' is an attribute of the class Release in pkg/globals.py; its value is decided at runtime");
    } finally { store.close(); }
  });
});

describe("QA: C error recovery and block-scope prototypes (cJSON's Unity tests: phantom functions named after macros)", () => {
  it("creates no function from a signature that only exists because of a parse error, and resolves block-scope prototypes", async () => {
    const { store } = await indexFixture("qa_c_macro_braces");
    try {
      const fns = (store.db.prepare("SELECT name FROM nodes WHERE kind = 'function' AND path = 'test_arrays.c' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
      expect(fns).not.toContain("CHECK_ARRAY");
      const calls = edgeSignatures(store).filter((e) => e.kind === "calls").map((e) => `${e.source} -> ${e.target} ${e.confidence}`);
      expect(calls.filter((c) => c.includes("CHECK_ARRAY")).every((c) => c.endsWith("-> CHECK_ARRAY certain"))).toBe(true);
      expect(calls).toContain("caller -> helper certain");
      expect(store.db.prepare("SELECT count(*) c FROM edges WHERE reason LIKE '%local variable (a function pointer)%'").get()).toEqual({ c: 0 });
      expect(store.listFailures().map((f) => f.path).sort()).toEqual(["cdecl_main.c", "test_arrays.c"]);
    } finally { store.close(); }
  });

  it("reads headers wrapped in `#ifdef __cplusplus extern \"C\" {` and names `int MACRO main(void)` main", async () => {
    const { store } = await indexFixture("qa_c_macro_braces");
    try {
      const calls = edgeSignatures(store).filter((e) => e.kind === "calls").map((e) => `${e.source} -> ${e.target} ${e.confidence}`);
      expect(calls).toContain("main -> API_CALL certain");
      expect(calls).toContain("main -> api certain");
      const main = store.findNodes({ name: "main", kind: "function" });
      expect(main.map((n) => n.meta?.entryPoint)).toEqual(["main"]);
      expect(store.findNodes({ name: "void" })).toEqual([]);
      expect(store.findNodes({ name: "CDECL", kind: "global" }).map((n) => n.anchor?.startLine)).toEqual([3]); // the #define only
      // `#define failf Curl_failf`: callers of the alias depend on the function (curl)
      const failf = store.findNodes({ name: "Curl_failf", kind: "function" })[0]!;
      expect(store.impact(failf.id, "backward", 5)!.hops.map((h) => h.node.qualifiedName).sort()).toEqual(["failf", "use_alias"]);
      expect(store.db.prepare("SELECT count(*) c FROM edges WHERE raw_target IN ('static', 'inline')").get()).toEqual({ c: 0 });
      // each port's portmacro.h is included under its own #ifdef (FreeRTOS): never pick the first one
      const y = store.db.prepare("SELECT confidence, reason FROM edges WHERE raw_target = 'portYIELD'").get() as { confidence: string; reason: string };
      expect(y.confidence).toBe("unknown");
      expect(y.reason).toMatch(/defined in 2 headers that are each included only under a preprocessor condition/);
      // a fallback definition (#ifndef configASSERT / #define configASSERT(x)) is probable, never certain (FreeRTOS)
      const a = store.db.prepare("SELECT confidence, reason FROM edges WHERE raw_target = 'configASSERT'").get() as { confidence: string; reason: string };
      expect(a.confidence).toBe("probable");
      expect(a.reason).toMatch(/definition is inside a preprocessor conditional/);
    } finally { store.close(); }
  });
});

describe("QA: backward unknown frontier lists what could hide a dependent (FreeRTOS configASSERT: 440 irrelevant entries)", () => {
  it("keeps unresolved references that could name the origin or a dependent, and runtime-computed calls from them, not their other unknown calls", () => {
    const store = GraphStore.openInMemory();
    const unknown = (from: string, raw: string, reason: string, line: number) => store.insertEdge({ id: edgeId("calls", from, null, raw, "m.py", line), kind: "calls", sourceId: from, targetId: null, rawTarget: raw, confidence: "unknown", authority: "static-inference", reason, anchor: { path: "m.py", startLine: line, endLine: line }, conditional: false });
    store.transaction(() => {
      for (const n of ["o", "a", "x", "y"]) fn(store, n);
      call(store, "a", "o");
      unknown("o", "form.is_valid", "'form' is a parameter or local variable with no type annotation", 1); // o's own call: cannot hide a dependent of o
      unknown("x", "client.o", "'client' is a parameter or local variable with no type annotation", 2);  // may be a call to o
      unknown("y", "obj.a", "'obj' is a parameter or local variable with no type annotation", 3);        // may be a call to the dependent a
      unknown("a", "handler", "'handler' is a local variable; what it refers to is decided at runtime", 4);
      unknown("y", "other.thing", "'other' is a parameter or local variable with no type annotation", 5);
    });
    const r = store.impact("o", "backward", 12)!;
    expect(r.frontier.map((e) => e.rawTarget)).toEqual(["client.o", "obj.a", "handler"]);
    const f = store.impact("o", "forward", 12)!;
    expect(f.frontier.map((e) => e.rawTarget)).toEqual(["form.is_valid"]);
    store.close();
  });
});

describe("QA: vendored folders are walls (Pillow src/thirdparty, pip src/pip/_vendor)", () => {
  it("treats thirdparty, 3rdparty, _vendor and vendored as library walls", async () => {
    const { classifyPath } = await import("../../src/domain/classify.js");
    for (const p of ["src/thirdparty/raqm/raqm.c", "lib/3rdparty/x.h", "src/pip/_vendor/rich/console.py", "app/vendored/six.py"])
      expect(classifyPath(p, false).pathClass).toBe("library_wall");
  });
});

describe("QA: intake and CLI on bad input (synthetic awkward workspace)", () => {
  async function capture(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const { runCli } = await import("../../src/cli/index.js");
    const out: string[] = []; const err: string[] = [];
    const o = process.stdout.write.bind(process.stdout); const e = process.stderr.write.bind(process.stderr);
    (process.stdout as unknown as { write: unknown }).write = (s: string) => { out.push(String(s)); return true; };
    (process.stderr as unknown as { write: unknown }).write = (s: string) => { err.push(String(s)); return true; };
    try { return { code: await runCli(argv), out: out.join(""), err: err.join("") }; }
    finally { (process.stdout as unknown as { write: unknown }).write = o; (process.stderr as unknown as { write: unknown }).write = e; }
  }
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

  it.skipIf(isRoot)("reports an unreadable file and keeps indexing instead of aborting", async () => {
    const dir = await fs.mkdtemp(path.join((await import("node:os")).tmpdir(), "skein-qa-"));
    await fs.writeFile(path.join(dir, "ok.py"), "def ok():\n    return 1\n");
    await fs.writeFile(path.join(dir, "locked.py"), "def locked():\n    return 1\n");
    await fs.chmod(path.join(dir, "locked.py"), 0);
    try {
      const report = await indexWorkspace(dir, { indexFile: path.join(dir, "..", path.basename(dir) + ".db") });
      expect(report.failures.map((f) => `${f.path} ${f.severity}`)).toEqual(["locked.py skipped"]);
      expect(report.failures[0]!.reason).toMatch(/cannot read file \(EACCES\)/);
      expect(report.counts.nodes).toBeGreaterThan(2);
    } finally { await fs.chmod(path.join(dir, "locked.py"), 0o644); }
  });

  it.skipIf(isRoot)("refuses an unreadable root folder with an error instead of an empty index", async () => {
    const dir = await fs.mkdtemp(path.join((await import("node:os")).tmpdir(), "skein-qa-"));
    await fs.chmod(dir, 0);
    try { await expect(indexWorkspace(dir, { indexFile: dir + ".db" })).rejects.toThrow(/cannot read folder/); }
    finally { await fs.chmod(dir, 0o755); }
  });

  it("rejects a bad --depth instead of answering 'nothing', and lists bridges", async () => {
    const dir = await fs.mkdtemp(path.join((await import("node:os")).tmpdir(), "skein-qa-"));
    await fs.cp(path.join(__dirname, "..", "fixtures", "qa_ambiguous_routes"), dir, { recursive: true });
    const prev = process.env.SKEIN_INDEX_DIR; process.env.SKEIN_INDEX_DIR = dir + "-idx";
    try {
      expect((await capture(["index", dir])).code).toBe(0);
      const bad = await capture(["impact", "only", dir, "--depth", "abc"]);
      expect(bad.code).toBe(2); expect(bad.err).toMatch(/--depth must be a whole number/);
      const ok = await capture(["impact", "only", dir]);
      expect(ok.code).toBe(0); expect(ok.out).toMatch(/what depends on function only .* 1 dependents \(0 certain, 1 probable\)/);
      const br = await capture(["bridges", dir]);
      expect(br.out).toMatch(/probable +http +\/only\/3 +test_only/);
      expect(br.out).toMatch(/unknown +http +\/ +test_root .*matches 2 routes/);
    } finally { if (prev === undefined) delete process.env.SKEIN_INDEX_DIR; else process.env.SKEIN_INDEX_DIR = prev; }
  });
});
