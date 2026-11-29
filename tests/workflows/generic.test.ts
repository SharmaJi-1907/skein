import { describe, it, expect } from "vitest";
import { promises as fs, existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { indexFixture, edgeSignatures, FIXTURES, type EdgeSig } from "../helpers.js";
import { impactReport, findSymbol } from "../../src/application/query.js";
import { GenericAdapter } from "../../src/adapters/generic/index.js";
import { GENERIC_LANGUAGES, genericSpecFor } from "../../src/adapters/generic/languages/index.js";
import { grammarPath, loadGrammar } from "../../src/adapters/grammar.js";
import type { GraphStore } from "../../src/graph/store.js";

/**
 * Generic language tier (D23): JavaScript and TypeScript fixtures, tripwires, impact, grammar vendoring.
 * Goldens: regenerate deliberately with SKEIN_WRITE_EXPECTED=1 npx vitest run tests/workflows/generic.test.ts
 * (never to make a failing test pass). Each golden is backed by a hand-written list of the edges that matter.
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
function edgeMeta(store: GraphStore, source: string, target: string): Record<string, unknown> | null {
  const r = store.db.prepare("SELECT e.meta m FROM edges e JOIN nodes s ON s.id=e.source_id JOIN nodes t ON t.id=e.target_id WHERE s.qualified_name=? AND t.qualified_name=? AND e.kind='calls'").get(source, target) as { m: string | null } | undefined;
  return r?.m ? JSON.parse(r.m) : null;
}
function reasonOf(store: GraphStore, source: string, target: string): string | null {
  const r = store.db.prepare("SELECT e.reason r FROM edges e JOIN nodes s ON s.id=e.source_id JOIN nodes t ON t.id=e.target_id WHERE s.qualified_name=? AND t.qualified_name=?").get(source, target) as { r: string | null } | undefined;
  return r?.r ?? null;
}

describe("F12 JavaScript (ESM, CommonJS, JSX, barrel re-exports, node_modules wall)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f12_javascript"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store, report } = await indexFixture("f12_javascript");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        // imports
        sig("imports", "src/server.js", "src/lib/index.js", "certain"),
        sig("imports", "src/server.js", "src/legacy/compat.cjs", "certain"),
        sig("uses_library", "src/server.js", "node_modules", "certain"),            // declared in package.json, real wall folder
        sig("uses_library", "src/server.js", "<node-builtins>", "certain"),         // node:fs
        sig("uses_library", "src/legacy/compat.cjs", "<node-builtins>", "certain"), // require("path")
        // named re-export through the barrel: certain; star re-export: probable
        sig("calls", "listItems", "formatPrice", "certain"),
        sig("calls", "listItems", "Cart", "probable"),
        // namespace import, default import, CommonJS module.exports object, ESM → CJS named import
        sig("calls", "listItems", "applyDiscount", "certain"),
        sig("calls", "health", "log", "certain"),
        sig("calls", "start", "legacyTotal", "certain"),
        sig("calls", "legacyTotal", "sum", "certain"),
        sig("calls", "describe", "applyDiscount", "certain"),
        // typed by a constructor initialiser: probable
        sig("calls", "listItems", "Cart.add", "probable"),
        sig("calls", "listItems", "Cart.total", "probable"),
        // this.m() in the same class body: certain; through the base class: probable
        sig("calls", "Cart.add", "Cart.touch", "certain"),
        sig("calls", "DiscountCart.addAll", "Cart.add", "probable"),
        sig("calls", "DiscountCart.total", "Cart.total", "probable"),
        sig("inherits", "DiscountCart", "Cart", "certain"),
        // callbacks passed by name, and JSX components
        sig("calls", "<module>", "listItems", "certain"),
        sig("calls", "<module>", "health", "certain"),
        sig("calls", "Basket", "Price", "certain"),
        // a browser script: unique definition elsewhere is only probable
        sig("calls", "boot", "render", "probable"),
        // untyped receivers stay unknown
        sig("calls", "listItems", "?res.send", "unknown"),
        sig("calls", "<module>", "?app.get", "unknown"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(edgeMeta(store, "<module>", "listItems")).toEqual({ form: "value" });
      expect(edgeMeta(store, "Basket", "Price")).toEqual({ form: "jsx" });
      expect(edgeMeta(store, "listItems", "Cart")).toEqual({ form: "construct" });
      expect(reasonOf(store, "listItems", "Cart.add")).toMatch(/declared type Cart .*override/);
      // calls into an external package produce one edge per unit to the wall, never unknowns
      expect(e.filter((x) => x.source === "<module>" && x.target === "node_modules")).toHaveLength(1);
      // builtins are skipped and counted; coverage is reported per language
      expect(report.resolution.javascript!.builtinCallsSkipped).toBeGreaterThan(0);
      expect(report.resolution.javascript!.certain).toBeGreaterThan(report.resolution.javascript!.unknown);
      const cov = store.listFacts("coverage").find((f) => f.key === "javascript.static");
      expect(JSON.parse(cov!.value)).toMatchObject({ edges: report.resolution.javascript!.edges });
      // the wall has no internals
      expect(store.findNodes({ path: "node_modules/express/index.js" })).toEqual([]);
    } finally { store.close(); }
  });

  it("records exports precisely: export default, re-exports, module.exports and exports.x", async () => {
    const adapter = new GenericAdapter(genericSpecFor("javascript")!);
    await adapter.init();
    const read = (p: string) => adapter.parse(p, readFileSync(path.join(FIXTURES, "f12_javascript", p), "utf8"));
    const logger = read("src/lib/logger.js");
    expect(logger.exports).toEqual(["default"]);
    expect(logger.nodes.find((n) => n.name === "log")?.meta?.exportedAs).toEqual(["default"]);
    const compat = read("src/legacy/compat.cjs");
    expect(compat.exports.sort()).toEqual(["describe", "legacyTotal"]);
    expect(compat.imports.map((i) => [i.module, i.names, i.aliases])).toEqual([
      ["path", null, { path: "path" }], ["../lib/pricing.js", ["applyDiscount"], {}], ["./helpers.cjs", null, { helpers: "./helpers.cjs" }]]);
    const helpers = read("src/legacy/helpers.cjs");
    expect(helpers.exports.sort()).toEqual(["price", "sum", "unused"]);
    expect(helpers.nodes.map((n) => n.qualifiedName).sort()).toEqual(["price", "sum", "unused"]);
    const barrel = read("src/lib/index.js");
    expect(barrel.imports.map((i) => i.style)).toEqual(["from", "star"]);
    expect(barrel.exports).toEqual(["formatPrice"]);
    const server = read("src/server.js");
    const appGet = server.references.filter((r) => r.target === "app.get");
    expect(appGet.map((r) => r.literalArgs)).toEqual([["/api/items"], ["/health"]]); // bridge detection reads these
  });

  it("impact of applyDiscount reaches the hand-verified dependents across files", async () => {
    const { store } = await indexFixture("f12_javascript");
    try {
      const target = findSymbol(store, "applyDiscount", "function")[0]!;
      const r = impactReport(store, target.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => `${h.node.qualifiedName}@${h.node.anchor?.path}:${h.pathConfidence}`).sort()).toEqual([
        "<module>@src/server.js:certain", "describe@src/legacy/compat.cjs:certain", "listItems@src/server.js:certain",
      ]);
    } finally { store.close(); }
  });
});

describe("F13 TypeScript (interfaces, typed receivers, tsconfig paths, TSX, decorators)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f13_typescript"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store } = await indexFixture("f13_typescript");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        // tsconfig paths with comments and trailing commas
        sig("imports", "src/services/userService.ts", "src/core/repo.ts", "certain"),
        sig("imports", "src/services/userService.ts", "src/core/user.ts", "certain"),
        sig("uses_library", "src/app.tsx", "<external-packages>", "certain"),
        // declared types: field, parameter property, annotated local → probable
        sig("calls", "UserService.get", "Repo.find", "probable"),
        sig("calls", "UserService.create", "Repo.save", "probable"),
        sig("calls", "UserService.create", "User.isAdmin", "probable"),
        sig("calls", "UsersController.find", "UserService.get", "probable"),
        // explicit imports and constructors: certain
        sig("calls", "UserService.get", "audit", "certain"),
        sig("calls", "UserService.create", "User", "certain"),
        sig("calls", "makeService", "MemoryRepo", "certain"),
        sig("calls", "makeService", "UserService", "certain"),
        sig("calls", "MemoryRepo.save", "MemoryRepo.key", "certain"),
        sig("inherits", "MemoryRepo", "Repo", "certain"),
        // TSX components and callbacks inside JSX
        sig("calls", "App", "UserCard", "certain"),
        sig("calls", "UserCard", "Badge", "certain"),
        sig("calls", "UserCard", "audit", "certain"),
        sig("calls", "Panel.render", "UserCard", "certain"),
        // decorators are calls with literal arguments
        sig("calls", "UsersController", "Controller", "certain"),
        sig("calls", "UsersController.find", "Get", "certain"),
        // a local whose initialiser is a call result has no declared type
        sig("calls", "UserService.get", "?u.isAdmin", "unknown"),
        sig("calls", "UserCard", "?service.get", "unknown"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(edgeMeta(store, "UsersController.find", "Get")).toEqual({ decorator: true });
      expect(reasonOf(store, "UsersController.find", "UserService.get")).toMatch(/declared type UserService .*override/);
      // Map is a builtin type: this.cache.set(...) and this.items.get(...) are skipped, not unknown
      expect(e.some((x) => String(x.target).includes("cache.set") || String(x.target).includes("items.get"))).toBe(false);
    } finally { store.close(); }
  });

  it("reports decorator literal arguments and declared types in the adapter output", async () => {
    const adapter = new GenericAdapter(genericSpecFor("typescript")!);
    await adapter.init();
    const ctl = adapter.parse("src/http/controller.ts", readFileSync(path.join(FIXTURES, "f13_typescript", "src/http/controller.ts"), "utf8"));
    const decos = ctl.references.filter((r) => r.kind === "decorate").map((r) => [r.fromQualifiedName, r.target, r.literalArgs]);
    expect(decos).toEqual([["UsersController", "Controller", ["/users"]], ["UsersController.find", "Get", ["/:id"]]]);
    expect(ctl.nodes.find((n) => n.qualifiedName === "UsersController")?.meta?.fieldTypes).toEqual({ service: "UserService" });
    const svc = adapter.parse("src/services/userService.ts", readFileSync(path.join(FIXTURES, "f13_typescript", "src/services/userService.ts"), "utf8"));
    expect(svc.nodes.find((n) => n.qualifiedName === "UserService.create")?.meta?.types).toEqual({ checked: "User", id: "string", user: "User" });
    expect(svc.nodes.find((n) => n.qualifiedName === "UserService")?.meta?.fieldTypes).toEqual({ cache: "Map", repo: "Repo" });
  });

  it("impact of audit reaches the hand-verified dependents across files", async () => {
    const { store } = await indexFixture("f13_typescript");
    try {
      const target = findSymbol(store, "audit", "function")[0]!;
      const r = impactReport(store, target.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => `${h.node.qualifiedName}:${h.pathConfidence}`).sort()).toEqual([
        "App:certain", "Panel.render:certain", "UserCard:certain", "UserService.get:certain", "UsersController.find:probable",
      ]);
    } finally { store.close(); }
  });
});

describe("generic tripwires: unresolvable calls never become certain", () => {
  for (const [name, allowedCertain, mustBeUnknown] of [
    ["f14_js_tripwire", ["dispatch→dispatch.nested", "twice→twice.pick"], ["?shared", "?local", "?pick", "?obj.method", "?table[...]", "?obj[...]", "?factory", "?factory(...)", "?helper", "?handler", "?reassigned", "?m.run", "?x.go", "?mod[...]", "?fn", "?this.notAClass"]],
    ["f15_ts_tripwire", ["run→Circle"], ["?s.area", "?shapes[...].area", "?cb", "?maybe.area", "?f", "?compute2", "?c.area", "?compute", "?eval(...)"]],
  ] as const) {
    it(`${name}: only syntax-determined edges are certain`, async () => {
      const { store } = await indexFixture(name);
      try {
        const calls = edgeSignatures(store).filter((e) => e.kind === "calls");
        const certain = calls.filter((e) => e.confidence === "certain" && !String(e.target).startsWith("<")).map((e) => `${e.source}→${e.target}`);
        expect([...new Set(certain)], "something started guessing: " + JSON.stringify(certain)).toEqual([...allowedCertain]);
        const unknown = calls.filter((e) => e.confidence === "unknown").map((e) => e.target);
        expect(unknown).toEqual(expect.arrayContaining([...mustBeUnknown]));
        // the only probable edge allowed: D25 dispatch from the interface method to the class that implements it
        const dispatch = name === "f15_ts_tripwire" ? [{ kind: "calls", source: "Shape.area", target: "Circle.area", confidence: "probable" }] : [];
        expect(calls.filter((e) => e.confidence === "probable")).toEqual(dispatch);
      } finally { store.close(); }
    });
  }
});

describe("generic tier wiring and grammar vendoring", () => {
  it("every registered language has a vendored grammar listed in the manifest with a matching sha256", () => {
    const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "..", "..", "grammars", "manifest.json"), "utf8")) as { grammars: Record<string, { file: string; sha256: string; license: string; package: string }> };
    const all = ["python", "c", "javascript", "typescript", "tsx", "cpp", "java", "kotlin", "go", "rust", "c_sharp", "ruby", "php", "bash", "lua", "scala", "zig"];
    expect(Object.keys(manifest.grammars).sort()).toEqual([...all].sort());
    for (const [name, g] of Object.entries(manifest.grammars)) {
      const p = grammarPath(name);
      expect(createHash("sha256").update(readFileSync(p)).digest("hex"), name).toBe(g.sha256);
      expect(g.package).toMatch(/^(tree-sitter-[a-z-]+|@tree-sitter-grammars\/tree-sitter-[a-z]+)$/); // supply-chain rule
      expect(g.license).toBe("MIT");
    }
    for (const spec of GENERIC_LANGUAGES) for (const g of [spec.grammar, ...Object.values(spec.grammarByExtension ?? {})]) expect(all).toContain(g);
  });

  it("every vendored grammar loads offline", async () => {
    for (const g of ["javascript", "typescript", "tsx", "cpp", "java", "kotlin", "go", "rust", "c_sharp", "ruby", "php", "bash", "lua", "scala", "zig"]) {
      const lang = await loadGrammar(g);
      expect(lang.abiVersion, g).toBeGreaterThanOrEqual(14);
    }
  });

  it("a missing grammar fails with a sentence naming it and the fix", async () => {
    expect(() => grammarPath("cobol")).toThrow(/grammar 'cobol' is not vendored.*copy-grammars/);
    await expect(loadGrammar("cobol")).rejects.toThrow(/grammar 'cobol' is not vendored/);
  });

  it("THIRD_PARTY_NOTICES.md lists every vendored grammar and the package ships it", () => {
    const root = path.resolve(__dirname, "..", "..");
    const notices = readFileSync(path.join(root, "THIRD_PARTY_NOTICES.md"), "utf8");
    const manifest = JSON.parse(readFileSync(path.join(root, "grammars", "manifest.json"), "utf8")) as { grammars: Record<string, { package: string; version: string }> };
    for (const g of Object.values(manifest.grammars)) expect(notices).toContain(`${g.package}@${g.version}`);
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { files: string[]; dependencies: Record<string, string> };
    expect(pkg.files).toEqual(expect.arrayContaining(["grammars", "THIRD_PARTY_NOTICES.md"]));
    expect(Object.keys(pkg.dependencies).filter((d) => d.includes("tree-sitter-"))).toEqual([]); // grammars are build-time only
    expect(existsSync(path.join(root, ".npmrc")) ? readFileSync(path.join(root, ".npmrc"), "utf8") : "").not.toMatch(/legacy-peer-deps/);
  });

  it("a language with an extension but no spec stays file-only and is listed as having no adapter", async () => {
    const dir = await fs.mkdtemp(path.join((await import("node:os")).tmpdir(), "skein-nospec-"));
    await fs.writeFile(path.join(dir, "schema.sql"), "select 1;\n"); // go now has a spec (f30-f33); sql has an extension but no spec
    const { store, report } = await indexFixture("x", { root: dir });
    try {
      expect(store.findNodes({ path: "schema.sql" }).map((n) => n.kind)).toEqual(["file"]);
      expect(report.coverage.limitations.join(" ")).toMatch(/no adapter yet for: .*sql/);
      expect(Object.keys(report.resolution).sort()).toEqual(["c", "python"]); // generic resolvers only for languages present with a spec
    } finally { store.close(); }
  });
});
