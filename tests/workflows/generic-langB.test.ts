import { describe, it, expect } from "vitest";
import { promises as fs, readFileSync } from "node:fs";
import * as path from "node:path";
import { indexFixture, edgeSignatures, FIXTURES, type EdgeSig } from "../helpers.js";
import { impactReport, findSymbol } from "../../src/application/query.js";
import { GenericAdapter } from "../../src/adapters/generic/index.js";
import { genericSpecFor } from "../../src/adapters/generic/languages/index.js";
import type { GraphStore } from "../../src/graph/store.js";

/**
 * Generic language tier (D23), languages Go (and later Rust, Zig): fixtures f30-f39, tripwires, impact.
 * Goldens: regenerate deliberately with SKEIN_WRITE_EXPECTED=1 npx vitest run tests/workflows/generic-langB.test.ts
 * (never to make a failing test pass). Each golden is backed by a hand-written list of the edges that matter,
 * written from reading the fixture source before the golden was generated.
 */
async function checkGolden(name: string) {
  const { store, report } = await indexFixture(name);
  try {
    const actual = edgeSignatures(store);
    const nodes = store.db.prepare("SELECT kind, qualified_name q, path FROM nodes WHERE kind NOT IN ('folder') ORDER BY path, kind, q").all() as unknown as { kind: string; q: string; path: string }[];
    const golden = path.join(FIXTURES, name, "expected-graph.json");
    const payload = { nodes, edges: actual };
    if (process.env.SKEIN_WRITE_EXPECTED) { await fs.writeFile(golden, JSON.stringify(payload, null, 1) + "\n"); return { store, report }; }
    const expected = JSON.parse(await fs.readFile(golden, "utf8"));
    expect(payload.nodes).toEqual(expected.nodes);
    expect(payload.edges).toEqual(expected.edges);
    return { store, report };
  } catch (e) { store.close(); throw e; }
}

const sig = (kind: string, source: string, target: string | null, confidence: string): EdgeSig => ({ kind, source, target, confidence });
function edgeRow(store: GraphStore, source: string, target: string): { meta: Record<string, unknown> | null; reason: string | null } | null {
  const r = store.db.prepare("SELECT e.meta m, e.reason r FROM edges e JOIN nodes s ON s.id=e.source_id JOIN nodes t ON t.id=e.target_id WHERE s.qualified_name=? AND t.qualified_name=? AND e.kind='calls'").get(source, target) as { m: string | null; r: string | null } | undefined;
  return r ? { meta: r.m ? JSON.parse(r.m) : null, reason: r.r } : null;
}

describe("F30 Go (two packages, nested modules, receivers, embedding, interfaces, build constraints)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f30_go"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store, report } = await indexFixture("f30_go");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        // imports: own module packages are directories; replace directive proves the nested module; a version-only nested module is a wall
        sig("imports", "cmd/server/main.go", "internal/server", "certain"),
        sig("imports", "cmd/server/main.go", "internal/store", "certain"),
        sig("imports", "internal/server/server.go", "tools/fmtx", "certain"),
        sig("uses_library", "internal/server/server.go", "<external-packages>", "certain"),   // gin, required in go.mod
        sig("uses_library", "internal/server/server.go", "<external-packages>", "probable"),  // example.com/legacy: nested module, not wired
        sig("uses_library", "cmd/server/main.go", "<go-stdlib>", "certain"),
        sig("uses_library", "internal/server/server_test.go", "<go-stdlib>", "certain"),        // a _test.go file is not conditional compilation (only go test builds it; nothing in it is an alternative)
        // explicit package-qualified calls
        sig("calls", "main", "Open", "certain"),
        sig("calls", "main", "New", "certain"),
        sig("calls", "Server.Run", "Pretty", "certain"),
        // same package, other file, no import
        sig("calls", "Open", "NewMemory", "certain"),
        sig("calls", "Memory.Put", "helper", "certain"),
        // composite literals construct the type
        sig("calls", "New", "Server", "certain"),
        sig("calls", "NewMemory", "Memory", "certain"),
        // receiver variable inside the type's own method: certain, also across files of the package and with defer/go
        sig("calls", "Memory.Get", "Memory.touch", "certain"),
        sig("calls", "Server.routes", "Server.register", "certain"),
        sig("calls", "Server.Run", "Server.close", "certain"),
        sig("calls", "Server.Run", "Server.worker", "certain"),
        // declared types (constructor-typed local, interface-typed field) and embedding: probable
        sig("calls", "New", "Server.routes", "probable"),
        sig("calls", "NewMemory", "Memory.init", "probable"),
        sig("calls", "Memory.init", "Base.Name", "probable"),
        sig("calls", "Server.Run", "DB.Get", "probable"),
        sig("calls", "Server.listItems", "DB.Put", "probable"),
        sig("inherits", "Memory", "Base", "certain"),
        // callbacks: a function name and a method value
        sig("calls", "Server.routes", "health", "certain"),
        sig("calls", "Server.routes", "Server.listItems", "certain"),
        // build constraints and test files
        sig("calls", "Server.worker", "platformInit", "probable"),
        sig("calls", "platformInit", "tune", "probable"),
        sig("calls", "TestRun", "New", "certain"),
        // locals typed from their initialiser: the declared result of a resolved callee, or new(T)
        sig("calls", "main", "Server.Run", "probable"),
        sig("calls", "TestRun", "Server.Run", "probable"),
        sig("calls", "Fresh", "Memory.touch", "probable"),
        // a module required only by another module of the same go.work workspace
        sig("calls", "Server.worker", "<external-packages>", "certain"),
        // untyped locals stay unknown; external packages are walls
        sig("calls", "Server.routes", "<external-packages>", "certain"),
        sig("calls", "Server.Run", "<external-packages>", "probable"),
        sig("calls", "Open", "<go-stdlib>", "certain"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(edgeRow(store, "Server.routes", "health")?.meta).toEqual({ form: "value" });
      expect(edgeRow(store, "New", "Server")?.meta).toEqual({ form: "construct" });
      expect(edgeRow(store, "Server.Run", "DB.Get")?.reason).toMatch(/interface .*runtime/);
      expect(edgeRow(store, "Memory.init", "Base.Name")?.reason).toMatch(/promoted from the embedded field Base/);
      expect(edgeRow(store, "Server.worker", "platformInit")?.reason).toMatch(/build constraint 'linux'/);
      expect(edgeRow(store, "main", "Server.Run")?.reason).toMatch(/assigned from server\.New, declared to return Server/);
      expect(edgeRow(store, "Fresh", "Memory.touch")?.reason).toMatch(/new\(Memory\)/);
      expect(e.some((x) => x.source === "Fresh" && x.target === "Memory")).toBe(false); // new(T)'s argument is a type, not a callback
      // one wall edge per unit, never per call
      expect(e.filter((x) => x.source === "Server.Run" && x.target === "<external-packages>")).toHaveLength(1);
      expect(report.resolution.go!.certain).toBeGreaterThan(report.resolution.go!.unknown);
    } finally { store.close(); }
  });

  it("reports literal arguments, method values, entry points and the package in the adapter output", async () => {
    const adapter = new GenericAdapter(genericSpecFor("go")!);
    await adapter.init();
    const read = (p: string) => adapter.parse(p, readFileSync(path.join(FIXTURES, "f30_go", p), "utf8"));
    const srv = read("internal/server/server.go");
    expect(srv.references.filter((r) => r.target === "http.HandleFunc").map((r) => r.literalArgs)).toEqual([["/health"], ["/items"]]);
    expect(srv.references.find((r) => r.target === "r.GET")?.literalArgs).toEqual(["/api/items"]);
    expect(srv.references.filter((r) => r.form === "value").map((r) => r.target).sort()).toEqual(["health", "s.listItems", "s.listItems"]);
    expect(srv.nodes.find((n) => n.qualifiedName === "Server.Run")?.meta?.params).toEqual(["s"]);
    expect(srv.nodes.find((n) => n.qualifiedName === "Server")?.meta).toMatchObject({ classKind: "struct", fieldTypes: { db: "store.DB", router: "gin.Engine" }, namespace: "server" });
    const main = read("cmd/server/main.go");
    expect(main.nodes.filter((n) => n.meta?.entryPoint).map((n) => [n.name, n.meta!.entryPoint])).toEqual([["main", "main"], ["init", "init"]]);
    const test = read("internal/server/server_test.go");
    expect(test.nodes.find((n) => n.name === "TestRun")?.meta).toMatchObject({ entryPoint: "test", testOnly: true });
    expect(test.nodes.find((n) => n.name === "TestRun")?.meta?.conditional).toBeUndefined();
    expect(test.imports.some((i) => i.conditional)).toBe(false);
    expect(main.nodes.find((n) => n.name === "main")?.meta?.initCalls).toEqual({ db: "call:store.Open#0", srv: "call:server.New#0" });
    const linux = read("internal/server/server_linux.go");
    expect(linux.nodes.find((n) => n.name === "platformInit")?.meta?.buildConstraint).toMatch(/build constraint 'linux'/);
  });

  it("impact of health reaches the hand-verified dependents", async () => {
    const { store } = await indexFixture("f30_go");
    try {
      const target = findSymbol(store, "health", "function")[0]!;
      const r = impactReport(store, target.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => `${h.node.qualifiedName}:${h.pathConfidence}`).sort()).toEqual([
        "New:probable", "Server.routes:certain", "TestRun:probable", "main:probable",
      ]);
    } finally { store.close(); }
  });
});

describe("F32 Rust (two-crate workspace, mod tree, use/pub use, impl blocks, traits, macros, cfg)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f32_rust"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store, report } = await indexFixture("f32_rust");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        // `mod x;` decides the module files; a path dependency is a project crate; other crates are walls
        sig("imports", "app/src/main.rs", "app/src/config.rs", "certain"),
        sig("imports", "app/src/main.rs", "app/src/handlers.rs", "certain"),
        sig("imports", "shapes/src/lib.rs", "shapes/src/util.rs", "certain"),
        sig("imports", "app/src/main.rs", "shapes/src/geo.rs", "certain"),           // shapes::Circle through `pub use geo::Circle`
        sig("imports", "app/src/handlers.rs", "app/src/config.rs", "certain"),       // use super::config::Settings
        sig("uses_library", "app/src/main.rs", "<external-packages>", "certain"),     // axum, declared in Cargo.toml
        // cross-crate paths and re-exports, associated functions, module paths
        sig("calls", "main", "Circle.new", "certain"),
        sig("calls", "main", "total", "certain"),
        sig("calls", "main", "square!", "certain"),
        sig("calls", "main", "load", "certain"),
        sig("calls", "main", "run", "certain"),
        sig("calls", "total", "sum", "certain"),
        sig("calls", "run", "Settings.default", "certain"),
        sig("calls", "load", "Settings.default", "certain"),
        sig("calls", "load", "helper", "certain"),
        // self in an inherent impl: certain; Self { } constructs the type
        sig("calls", "Circle.check", "Circle.diameter", "certain"),
        sig("calls", "Circle.area", "Circle.check", "certain"),
        sig("calls", "Circle.new", "Circle", "certain"),
        sig("inherits", "Circle", "Shape", "certain"),
        // declared types, trait objects, glob imports, cfg: probable
        sig("calls", "main", "Circle.diameter", "probable"),
        sig("calls", "run", "Shape.area", "probable"),
        sig("calls", "run", "Shape.describe", "probable"),
        sig("calls", "tests.it_works", "Circle.new", "probable"),
        sig("calls", "extra", "helper", "probable"),
        // callbacks, walls for attributes, unknowns
        sig("calls", "main", "health", "certain"),
        sig("calls", "main", "<external-packages>", "certain"),                     // #[tokio::main]
        // locals typed from the callee's declared return type (`let c = Circle::new(..)`, `-> Self`)
        sig("calls", "main", "Circle.area", "probable"),
        sig("calls", "load", "Settings.validate", "probable"),
        sig("calls", "load", "Mode", "certain"),                                    // an enum variant used as a value
        sig("calls", "main", "?Router.new(...).route", "unknown"),
        sig("calls", "total", "?s.area", "unknown"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(e.some((x) => x.source === "shapes/src/geo.rs" && x.target === "shapes/src/geo.rs")).toBe(false); // `use super::*` in an inline test module is no file dependency
      expect(edgeRow(store, "load", "Mode")?.reason).toMatch(/^named as a value/);
      expect(edgeRow(store, "main", "Circle.area")?.reason).toMatch(/bound to Circle::new\(…\), declared to return Circle/);
      expect(edgeRow(store, "main", "health")?.meta).toEqual({ form: "value" });
      expect(edgeRow(store, "run", "Shape.area")?.reason).toMatch(/trait Shape/);
      expect(edgeRow(store, "tests.it_works", "Circle.new")?.reason).toMatch(/glob import/);
      expect(edgeRow(store, "extra", "helper")?.reason).toMatch(/cfg\(feature = "extra"\)/);
      // #[test] and #[derive] are builtins, not walls
      expect(e.some((x) => x.source === "tests.it_works" && String(x.target).startsWith("<"))).toBe(false);
      expect(report.resolution.rust!.certain).toBeGreaterThan(report.resolution.rust!.unknown);
    } finally { store.close(); }
  });

  it("reports attributes, macro calls, route literals, entry points and cfg in the adapter output", async () => {
    const adapter = new GenericAdapter(genericSpecFor("rust")!);
    await adapter.init();
    const read = (p: string) => adapter.parse(p, readFileSync(path.join(FIXTURES, "f32_rust", p), "utf8"));
    const main = read("app/src/main.rs");
    expect(main.references.filter((r) => r.kind === "decorate").map((r) => [r.fromQualifiedName, r.target])).toEqual([["main", "tokio.main"]]);
    expect(main.references.find((r) => r.target === "Router.new(...).route")?.literalArgs).toEqual(["/health"]);
    expect(main.references.find((r) => r.target === "shapes.square!")).toBeTruthy();
    expect(main.nodes.find((n) => n.name === "main")?.meta?.entryPoint).toBe("tokio.main");
    expect(main.imports.map((i) => i.module)).toEqual(["mod config", "mod handlers", "axum::routing::get", "axum::Router", "shapes::Circle", "shapes::Shape"]);
    const geo = read("shapes/src/geo.rs");
    expect(geo.nodes.find((n) => n.qualifiedName === "tests")?.meta).toMatchObject({ classKind: "module", conditional: true, cfg: "(test)" });
    expect(geo.nodes.find((n) => n.qualifiedName === "tests.it_works")?.meta?.entryPoint).toBe("test");
    expect(geo.nodes.find((n) => n.qualifiedName === "Circle.area")?.meta?.traitImpl).toBe("Shape");
    const lib = read("shapes/src/lib.rs");
    expect(lib.nodes.find((n) => n.qualifiedName === "square!")?.meta).toMatchObject({ macro: true, macroExport: true });
  });

  it("impact of helper reaches the hand-verified dependents", async () => {
    const { store } = await indexFixture("f32_rust");
    try {
      const target = findSymbol(store, "helper", "function")[0]!;
      const r = impactReport(store, target.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => `${h.node.qualifiedName}:${h.pathConfidence}`).sort()).toEqual(["extra:probable", "load:certain", "main:certain"]);
    } finally { store.close(); }
  });
});

describe("F34 Zig (@import files and members, structs with methods, test blocks, extern, build modules)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f34_zig"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store } = await indexFixture("f34_zig");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        sig("imports", "src/main.zig", "src/vec.zig", "certain"),
        sig("uses_library", "src/main.zig", "<zig-stdlib>", "certain"),
        sig("uses_library", "src/main.zig", "<external-packages>", "probable"),  // build_options: a build-system module
        sig("calls", "main", "Vec.init", "certain"),                             // const Vec = @import("vec.zig").Vec
        sig("calls", "main", "dot", "certain"),                                  // vec.dot through the module binding
        sig("calls", "main", "apply", "certain"),
        sig("calls", "main", "helper", "certain"),                               // a direct call and a callback by name
        sig("calls", "main", "puts", "certain"),                                 // extern "c" declaration in this file
        sig("calls", "main", "<zig-stdlib>", "certain"),
        sig("calls", 'test "vec adds"', "Vec.init", "certain"),
        sig("calls", 'test "vec adds"', "helper", "certain"),
        sig("uses_library", "src/main.zig", "<external-packages>", "certain"),   // clap: a dependency in build.zig.zon
        sig("calls", "main", "<external-packages>", "certain"),
        sig("calls", "main", "Vec.add", "probable"),                             // `var a = Vec.init(...)`: typed by init's declared return type
        sig("calls", 'test "vec adds"', "Vec.add", "probable"),
        sig("calls", "Vec.add", "Vec.normalize", "certain"),                     // `self: *Self` with `const Self = @This()`: the receiver rule
        sig("calls", "Counter.bump", "Counter.reset", "certain"),                // `c: *@This()`
        sig("calls", "apply", "?f", "unknown"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(edgeRow(store, "main", "helper")).not.toBeNull();
      expect(edgeRow(store, "main", "Vec.add")?.reason).toMatch(/bound to Vec\.init\(…\), declared to return Vec\); Zig dispatches struct methods statically/);
    } finally { store.close(); }
  });

  it("reports entry points, extern functions, struct methods and literal arguments in the adapter output", async () => {
    const adapter = new GenericAdapter(genericSpecFor("zig")!);
    await adapter.init();
    const read = (p: string) => adapter.parse(p, readFileSync(path.join(FIXTURES, "f34_zig", p), "utf8"));
    const main = read("src/main.zig");
    expect(main.nodes.find((n) => n.name === "main")?.meta?.entryPoint).toBe("main");
    expect(main.nodes.find((n) => n.name === 'test "vec adds"')?.meta?.entryPoint).toBe("test");
    expect(main.nodes.find((n) => n.name === "puts")?.meta).toMatchObject({ extern: true, abstract: true });
    expect(main.references.find((r) => r.target === "puts")?.literalArgs).toEqual(["hi"]);
    // the callee is never its own argument: no value reference duplicates a call at the same place
    const calls = new Set(main.references.filter((r) => !r.form).map((r) => `${r.target}@${r.line}`));
    expect(main.references.filter((r) => r.form === "value" && calls.has(`${r.target}@${r.line}`))).toEqual([]);
    expect(main.references.filter((r) => r.form === "value").map((r) => r.target)).toEqual(["helper"]);
    expect(main.imports.map((i) => [i.module, i.names, i.aliases])).toEqual([["std", null, { std: "std" }], ["vec.zig", null, { vec: "vec.zig" }], ["vec.zig", ["Vec"], {}], ["build_options", null, { opts: "build_options" }], ["clap", null, { clap: "clap" }]]);
    const vec = read("src/vec.zig");
    expect(vec.nodes.map((n) => n.qualifiedName).sort()).toEqual(["Counter", "Counter.bump", "Counter.reset", "Vec", "Vec.add", "Vec.init", "Vec.normalize", "dot"]);
  });

  it("impact of helper reaches the hand-verified dependents", async () => {
    const { store } = await indexFixture("f34_zig");
    try {
      const target = findSymbol(store, "helper", "function")[0]!;
      const r = impactReport(store, target.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => `${h.node.qualifiedName}:${h.pathConfidence}`).sort()).toEqual(["main:certain", 'test "vec adds":certain']);
    } finally { store.close(); }
  });
});

describe("langB tripwires: unresolvable calls never become certain", () => {
  for (const [name, allowedCertain, allowedProbable, mustBeUnknown] of [
    ["f31_go_tripwire", ["Dispatch→getF"], ["Dispatch→Shape.Area", "Shape.Area→Sq.Area"], ["?handlers[name]", "?f", "?hook", "?h.cb", "?getF(...)", "?x.(Shape).Area", "?run", "?v.Area", "?reflect.ValueOf(...).MethodByName"]],
    ["f35_zig_tripwire", ["dispatch→getF"], ["P.a→P.b"], ["?v.run", "?op.run", "?table[i]", "?alias", '?@field(op, "run")', "?getF()", "?helper"]],
    ["f33_rust_tripwire", ["dispatch→make"], ["Op.run→A.run", "dispatch→Op.run"], ["?h.cb", "?table[0]", "?helper", "?f", "?make(...)", "?t.run"]],
  ] as const) {
    it(`${name}: only syntax-determined edges are certain`, async () => {
      const { store } = await indexFixture(name);
      try {
        const calls = edgeSignatures(store).filter((e) => e.kind === "calls");
        const certain = calls.filter((e) => e.confidence === "certain" && !String(e.target).startsWith("<")).map((e) => `${e.source}→${e.target}`);
        expect([...new Set(certain)], "something started guessing: " + JSON.stringify(certain)).toEqual([...allowedCertain]);
        const probable = calls.filter((e) => e.confidence === "probable" && !String(e.target).startsWith("<")).map((e) => `${e.source}→${e.target}`);
        expect([...new Set(probable)]).toEqual([...allowedProbable]);
        const unknown = calls.filter((e) => e.confidence === "unknown").map((e) => e.target);
        expect(unknown).toEqual(expect.arrayContaining([...mustBeUnknown]));
      } finally { store.close(); }
    });
  }
});
