import { describe, it, expect } from "vitest";
import { promises as fs, readFileSync } from "node:fs";
import * as path from "node:path";
import { indexFixture, edgeSignatures, FIXTURES, type EdgeSig } from "../helpers.js";
import { impactReport, findSymbol } from "../../src/application/query.js";
import { GenericAdapter } from "../../src/adapters/generic/index.js";
import { genericSpecFor } from "../../src/adapters/generic/languages/index.js";
import type { GraphStore } from "../../src/graph/store.js";

/**
 * Generic tier, dynamic languages (D23): Ruby (F40, tripwire F41), PHP (F42, tripwire F43), Lua (F44, tripwire F45),
 * shell (F46, tripwire F47).
 * Goldens: regenerate deliberately with SKEIN_WRITE_EXPECTED=1 npx vitest run tests/workflows/generic-langC.test.ts
 * (never to make a failing test pass). Each golden is backed by a hand-written list of the edges that matter,
 * written from the fixture source before the golden was generated.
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
function reasonOf(store: GraphStore, source: string, target: string): string | null {
  const r = store.db.prepare("SELECT e.reason r FROM edges e JOIN nodes s ON s.id=e.source_id JOIN nodes t ON t.id=e.target_id WHERE s.qualified_name=? AND t.qualified_name=? AND e.kind='calls'").get(source, target) as { r: string | null } | undefined;
  return r?.r ?? null;
}
async function parse(lang: string, fixture: string, rel: string) {
  const adapter = new GenericAdapter(genericSpecFor(lang)!);
  await adapter.init();
  return adapter.parse(rel, readFileSync(path.join(FIXTURES, fixture, rel), "utf8"));
}
async function impactOf(fixture: string, name: string, kind: string): Promise<string[]> {
  const { store } = await indexFixture(fixture);
  try {
    const target = findSymbol(store, name, kind).find((n) => n.qualifiedName === name) ?? findSymbol(store, name, kind)[0]!;
    const r = impactReport(store, target.id, "backward", 12)!;
    if ("refused" in r) throw new Error("refused");
    return r.hops.map((h) => `${h.node.qualifiedName}:${h.pathConfidence}`).sort();
  } finally { store.close(); }
}

describe("F40 Ruby (require_relative, load path, modules, mixins, reopening, Sinatra/Rails DSL)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f40_ruby"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store, report } = await indexFixture("f40_ruby");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        // require_relative: certain; require through the lib/ load path: probable; stdlib and gems: walls
        sig("imports", "lib/shop/cart.rb", "lib/shop/base.rb", "certain"),
        sig("imports", "lib/shop/cart.rb", "lib/shop/pricing.rb", "probable"),
        sig("imports", "app.rb", "lib/shop.rb", "certain"),
        sig("uses_library", "lib/shop.rb", "<ruby-stdlib>", "probable"),
        sig("uses_library", "app.rb", "<external-packages>", "probable"),
        // superclass and mixin, both in required files
        sig("inherits", "Shop.Cart", "Shop.Base", "certain"),
        sig("inherits", "Shop.Cart", "Shop.Loggable", "certain"),
        // Pricing.new from a file reached through `require` (the load path): probable; @pricer typed by it: probable
        sig("calls", "Shop.Cart.initialize", "Shop.Pricing", "probable"),
        sig("calls", "Shop.Cart.total", "Shop.Pricing.sum", "probable"),
        // explicit same-class call: certain; bare name without parentheses: probable (could be a local)
        sig("calls", "Shop.Cart.save", "Shop.Cart.validate!", "certain"),
        sig("calls", "Shop.Cart.add", "Shop.Cart.touch", "probable"),
        // mixin method and super: probable
        sig("calls", "Shop.Cart.add", "Shop.Loggable.log", "probable"),
        sig("calls", "Shop.Cart.save", "Shop.Base.save", "probable"),
        // Pricing.price_of from inside Pricing (same file, class defined once): certain
        sig("calls", "Shop.Pricing.sum", "Shop.Pricing.price_of", "certain"),
        // constants found by name only (autoload-style, not required): probable
        sig("calls", "Shop.Report.render", "Shop.Cart", "probable"),
        sig("calls", "Shop.Report.render", "Shop.Cart.build", "probable"),
        sig("calls", "Shop.Report.render", "Formatter.fmt", "probable"),
        sig("calls", "<module>", "Shop.Cart.build", "probable"),
        // gems and the standard library: one wall edge per unit, never unknown
        sig("calls", "fetch_remote", "<ruby-stdlib>", "probable"),
        sig("calls", "Shop.summary", "<ruby-stdlib>", "probable"),
        // untyped locals and call results stay unknown
        sig("calls", "Shop.Cart.build", "?cart.add", "unknown"),
        sig("calls", "<module>", "?Shop.Cart.build(...).total", "unknown"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(reasonOf(store, "Shop.Cart.add", "Shop.Cart.touch")).toMatch(/without receiver, arguments or parentheses/);
      expect(reasonOf(store, "Shop.Report.render", "Formatter.fmt")).toMatch(/found by name, not through a require/);
      expect(report.resolution.ruby!.builtinCallsSkipped).toBeGreaterThan(0); // puts, raise, attr_reader
      // the Sinatra script is an entry point
      expect(store.listFacts("entry_points").some((f) => f.path === "app.rb" && f.key === "ruby __FILE__ == $0 guard")).toBe(true);
    } finally { store.close(); }
  });

  it("reports route literals of Sinatra and Rails calls in the adapter output", async () => {
    const app = await parse("ruby", "f40_ruby", "app.rb");
    expect(app.references.filter((r) => r.target === "get" || r.target === "post").map((r) => [r.target, r.literalArgs])).toEqual([["get", ["/cart"]], ["post", ["/cart/items", "json"]]]);
    const routes = await parse("ruby", "f40_ruby", "config/routes.rb");
    expect(routes.references.find((r) => r.target === "get")?.literalArgs).toEqual(["/users/:id", "users#show"]);
    const cart = await parse("ruby", "f40_ruby", "lib/shop/cart.rb");
    expect(cart.nodes.find((n) => n.qualifiedName === "Shop.Cart.build")?.meta?.static).toBe(true);
    expect(cart.nodes.find((n) => n.qualifiedName === "Shop.Cart")?.meta?.fieldTypes).toEqual({ pricer: "Pricing" });
    expect(cart.imports.map((i) => [i.module, i.style])).toEqual([["base", "import"], ["loggable", "import"], ["shop/pricing", "dynamic"]]);
  });

  it("impact of Shop::Base#persist reaches the hand-verified dependents", async () => {
    expect(await impactOf("f40_ruby", "Shop.Base.persist", "method")).toEqual(["Shop.Base.save:probable", "Shop.Cart.save:probable"]);
  });
});

describe("F42 PHP (namespaces, use, composer PSR-4, traits, attributes, typed properties, Laravel routes)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f42_php"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store } = await indexFixture("f42_php");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        // use → the file declaring that namespace and class; grouped use with alias; vendor packages → walls
        sig("imports", "src/Http/Controllers/UserController.php", "src/Models/User.php", "certain"),
        sig("imports", "src/Http/Controllers/UserController.php", "src/Models/Model.php", "certain"),
        sig("uses_library", "src/Http/Controllers/UserController.php", "<external-packages>", "probable"),
        // require_once __DIR__ . '/..': relative to the file, certain; a bare path that is missing: unknown
        sig("imports", "public/index.php", "src/Support/helpers.php", "certain"),
        sig("imports", "public/index.php", "?bootstrap.php", "unknown"),
        // class, trait
        sig("inherits", "User", "Model", "certain"),
        sig("inherits", "User", "HasTimestamps", "certain"),
        // $this->m() / self::m() in the same class: certain
        sig("calls", "UserController.show", "UserController.audit", "certain"),
        sig("calls", "UserController.show", "UserController.log", "certain"),
        sig("calls", "Model.save", "Model.persist", "certain"),
        // typed property, typed parameter, typed local: probable
        sig("calls", "UserController.show", "UserRepo.find", "probable"),
        sig("calls", "UserController.store", "Model.save", "probable"),
        sig("calls", "UserController.store", "HasTimestamps.touch", "probable"),
        sig("calls", "<module>", "UserController.show", "probable"),
        // static call found in the base class; new static: probable (late static binding)
        sig("calls", "UserController.store", "Model.make", "probable"),
        sig("calls", "Model.make", "Model", "probable"),
        // new by fully qualified name: certain
        sig("calls", "UserRepo.find", "User", "certain"),
        sig("calls", "<module>", "UserController", "certain"),
        // a function guarded by function_exists, and one not included by this file: probable
        sig("calls", "<module>", "money", "probable"),
        sig("calls", "UserController.show", "money", "probable"),
        // facades, Guzzle, attributes from packages: walls
        sig("calls", "UserController.show", "<external-packages>", "probable"),
        // a variable callable
        sig("calls", "UserController.store", "?$cb", "unknown"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(reasonOf(store, "Model.make", "Model")).toMatch(/late static binding/);
      expect(reasonOf(store, "UserController.show", "UserRepo.find")).toMatch(/declared type App\\Http\\Controllers\\UserRepo/);
    } finally { store.close(); }
  });

  it("qualifies names and reports route and attribute literals in the adapter output", async () => {
    const web = await parse("php", "f42_php", "routes/web.php");
    expect(web.references.filter((r) => r.literalArgs).map((r) => [r.target, r.literalArgs])).toEqual([
      ["\\Illuminate\\Support\\Facades\\Route.get", ["/users/{id}", "App\\Http\\Controllers\\UserController@show"]],
      ["\\Illuminate\\Support\\Facades\\Route.post", ["/users", "App\\Http\\Controllers\\UserController@store"]],
    ]);
    const ctl = await parse("php", "f42_php", "src/Http/Controllers/UserController.php");
    const decos = ctl.references.filter((r) => r.kind === "decorate").map((r) => [r.fromQualifiedName, r.target, r.literalArgs]);
    expect(decos).toEqual([["UserController", "\\App\\Http\\Controllers\\Controller", ["/users"]], ["UserController.show", "\\Illuminate\\Routing\\Attributes\\Get", ["/users/{id}"]]]);
    expect(ctl.references.find((r) => r.target === "$this.http.get")?.literalArgs).toEqual(["https://billing.example.com/api/invoices"]);
    expect(ctl.nodes.find((n) => n.qualifiedName === "UserController")?.meta?.fieldTypes).toEqual({ http: "\\GuzzleHttp\\Client", repo: "\\App\\Http\\Controllers\\UserRepo" });
    expect(ctl.exports).toEqual(["UserController", "App\\Http\\Controllers\\UserController"]);
  });

  it("impact of the HasTimestamps::touch trait method reaches the hand-verified dependents", async () => {
    expect(await impactOf("f42_php", "HasTimestamps.touch", "method")).toEqual(["Model.persist:probable", "Model.save:probable", "User.persist:probable", "UserController.store:probable"]); // Model.save calls the abstract persist() that User.persist implements (D25)
  });
});

describe("F44 Lua (require, module tables, metatable classes, globals, OpenResty-style routes)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f44_lua"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store } = await indexFixture("f44_lua");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        // require "a.b" → a/b.lua or a/b/init.lua when exactly one project file matches; LuaRocks module → wall
        sig("imports", "app/main.lua", "app/util.lua", "certain"),
        sig("imports", "app/main.lua", "app/models/init.lua", "certain"),
        sig("uses_library", "app/main.lua", "<external-packages>", "probable"),
        // through the required module's returned table: certain
        sig("calls", "handler", "M.join", "certain"),
        sig("calls", "handler", "M.trim", "certain"),
        // module table and local function of the same file: certain
        sig("calls", "M.join", "M.trim", "certain"),
        sig("calls", "M.trim", "clean", "certain"),
        // a global defined in exactly one other file: probable
        sig("calls", "handler", "log_line", "probable"),
        // self in a ':' method, and a method reached through setmetatable __index: probable
        sig("calls", "Animal.speak", "Animal.sound", "probable"),
        sig("calls", "Dog.fetch", "Animal.speak", "probable"),
        sig("inherits", "Dog", "Animal", "probable"),
        // a callback passed by name
        sig("calls", "<module>", "handler", "certain"),
        // untyped locals, loadstring: unknown
        sig("calls", "<module>", "?d.fetch", "unknown"),
        sig("calls", "<module>", "?loadstring", "unknown"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(reasonOf(store, "Dog.fetch", "Animal.speak")).toMatch(/metatable __index/);
    } finally { store.close(); }
  });

  it("reports route literals and module structure in the adapter output", async () => {
    const main = await parse("lua", "f44_lua", "app/main.lua");
    expect(main.references.find((r) => r.target === "app.get")?.literalArgs).toEqual(["/api/items"]);
    expect(main.imports.map((i) => [i.module, i.aliases])).toEqual([["app.util", { util: "app.util" }], ["app.models", { models: "app.models" }], ["cjson", { cjson: "cjson" }]]);
    const util = await parse("lua", "f44_lua", "app/util.lua");
    expect(util.exports).toEqual(["default"]);
    expect(util.nodes.find((n) => n.qualifiedName === "clean")?.meta?.local).toBe(true);
    expect(util.nodes.find((n) => n.qualifiedName === "M.trim")?.meta?.static).toBe(true);
  });

  it("impact of util's M.trim reaches the hand-verified dependents across files", async () => {
    expect(await impactOf("f44_lua", "M.trim", "method")).toEqual(["<module>:certain", "M.join:certain", "handler:certain"]);
  });
});

describe("F46 shell (functions, source, scripts run by path, trap, shebang-only scripts, curl literals)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f46_shell"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store, report } = await indexFixture("f46_shell");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        // source with a literal relative path: probable (relative to the working directory)
        sig("imports", "deploy", "lib/common.sh", "probable"),
        sig("imports", "scripts/build.sh", "lib/common.sh", "probable"),
        // a function of the same file: certain; of a sourced file: probable
        sig("calls", "<module>", "publish", "certain"),
        sig("calls", "die", "log", "certain"),
        sig("calls", "publish", "log", "probable"),
        sig("calls", "compile", "log", "probable"),
        // trap handler named as a value
        sig("calls", "<module>", "cleanup", "certain"),
        // project scripts run by path: their module code, probable
        sig("calls", "<module>", "<module>", "probable"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      const runs = store.db.prepare("SELECT t.path p FROM edges e JOIN nodes s ON s.id=e.source_id JOIN nodes t ON t.id=e.target_id WHERE s.path='deploy' AND t.kind='module_code' AND e.kind='calls'").all() as { p: string }[];
      expect(runs.map((r) => r.p).sort()).toEqual(["scripts/build.sh", "tools/report.py"]);
      // external commands (rm, curl, make, git, date) are skipped and counted, never edges
      expect(e.some((x) => /\?(rm|curl|make|git)$/.test(String(x.target)))).toBe(false);
      expect(report.resolution.shell!.builtinCallsSkipped).toBeGreaterThan(3);
      expect(report.resolution.shell!.unknown).toBe(0);
      // the extension-less script is shell because of its #! line; both scripts are entry points, the library is not
      expect(store.findNodes({ path: "deploy" }).some((n) => n.kind === "module_code")).toBe(true);
      expect(store.listFacts("entry_points").filter((f) => f.key === "shell script").map((f) => f.path).sort()).toEqual(["deploy", "scripts/build.sh"]);
    } finally { store.close(); }
  });

  it("keeps literal URLs of curl calls in the adapter output", async () => {
    const d = await parse("shell", "f46_shell", "deploy");
    expect(d.references.find((r) => r.target === "curl")?.literalArgs).toEqual(["-fsS", "-X", "POST", "http://deploy.internal/api/releases", "-d"]);
    expect(d.imports.map((i) => [i.module, i.style])).toEqual([["./lib/common.sh", "dynamic"]]);
  });

  it("impact of log reaches the hand-verified dependents across sourced files", async () => {
    expect(await impactOf("f46_shell", "log", "function")).toEqual(["<module>:probable", "<module>:probable", "compile:probable", "die:certain", "publish:probable"]); // module code of deploy and of scripts/build.sh
  });
});

describe("F48 dynamic-language details (include vs extend, ::Foo, helpers blocks, Gemfile, multi-namespace PHP, Lua overwrites, shell order)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f48_dynamic_more"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store } = await indexFixture("f48_dynamic_more");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        // Ruby: `extend Finders` gives class methods, `include Greeting` instance methods
        sig("calls", "Account.lookup", "Finders.find_current", "probable"),
        sig("calls", "current_user", "Finders.find_current", "probable"),
        sig("calls", "Account.hello", "Greeting.greet", "probable"),
        sig("calls", "Account.bad", "?find_current", "unknown"),
        sig("inherits", "Account", "Finders", "certain"),
        // `::Finders` is the top-level module even where a nested Finders is visible; plain `Finders` is the nested one
        sig("calls", "Account.top_level", "Finders.version", "certain"),
        sig("calls", "Account2.Probe.check", "Finders.version", "certain"),
        sig("calls", "Account2.Probe.check", "Account2.Finders.version", "certain"),
        // Sinatra `helpers do def ... end end`: a method callable from route blocks
        sig("calls", "<module>", "current_user", "probable"),
        sig("uses_library", "rb/app.rb", "<external-packages>", "probable"),
        // PHP: two classes named Invoice in two namespace blocks of one file stay distinct
        sig("calls", "Billing\\Invoice.total", "Billing\\Invoice.sum", "certain"),
        sig("calls", "Shipping\\Invoice.total", "Shipping\\Invoice.weight", "certain"),
        sig("calls", "Shipping\\make", "Shipping\\Invoice", "certain"),
        // Lua: a member overwritten with nil, and functions swapped by a multi-assignment
        sig("calls", "M.run", "M.step", "certain"),
        sig("calls", "M.go", "M.patched", "probable"),
        sig("calls", "M.swap", "?a", "unknown"),
        // shell: a call before the definition runs no function; a redefined function is not fixed
        sig("calls", "<module>", "?early", "unknown"),
        sig("calls", "main", "early", "certain"),
        sig("calls", "main", "twice", "probable"),
        sig("calls", "<module>", "main", "certain"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(reasonOf(store, "Account.lookup", "Finders.find_current")).toMatch(/extended module/);
      const r = store.db.prepare("SELECT reason FROM edges WHERE kind='uses_library' AND path='rb/app.rb' AND raw_target LIKE 'net/ssh%'").get() as { reason: string } | undefined;
      expect(r).toBeTruthy();
    } finally { store.close(); }
  });
});

describe("dynamic-language tripwires: unresolvable calls never become certain", () => {
  for (const [name, allowedCertain, mustBeUnknown] of [
    ["f41_ruby_tripwire", ["Dyn.run→Ghost"], ["?obj.go", "?send", "?public_send", "?obj.send", "?method", "?m.call", "?instance_eval", "?eval", "?helper", "?registry", "?build", "?spooky", "?define_method", "?Dyn.class_eval", "?Object.const_get", "?klass", "?Point", "?helper.call"]],
    ["f45_lua_tripwire", ["<module>→run"], ["?obj.go", "?helper", "?obj[name]", "?_G[name]", "?loadstring", "?fn", "?load", "?dofile", "?mod.thing", "?twice", "?a.call", "?self.go", "?swapped"]],
    ["f47_shell_tripwire", [], ["?dup_helper", "?$CMD", "?\"$@\"", "?eval", "?${RUNNER:-bash}", "?./not-here.sh"]],
    ["f43_php_tripwire", ["<module>→twice"], ["?$obj.go", "?$this.$method", "?$obj.$method", "?$f", "?$helper", "?Trip\\call_user_func", "?Trip\\call_user_func_array", "?$cls.create", "?$cls", "?$this.magic", "?Trip\\eval"]],
  ] as const) {
    it(`${name}: only syntax-determined edges are certain`, async () => {
      const { store } = await indexFixture(name);
      try {
        const calls = edgeSignatures(store).filter((e) => e.kind === "calls");
        const certain = calls.filter((e) => e.confidence === "certain" && !String(e.target).startsWith("<")).map((e) => `${e.source}→${e.target}`);
        expect([...new Set(certain)], "something started guessing: " + JSON.stringify(certain)).toEqual([...allowedCertain]);
        const unknown = calls.filter((e) => e.confidence === "unknown").map((e) => e.target);
        expect(unknown).toEqual(expect.arrayContaining([...mustBeUnknown]));
      } finally { store.close(); }
    });
  }
});
