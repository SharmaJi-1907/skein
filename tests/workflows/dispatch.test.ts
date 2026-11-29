import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { indexFixture, edgeSignatures } from "../helpers.js";
import { impactReport } from "../../src/application/query.js";
import { indexWorkspace } from "../../src/application/index.js";
import { GraphStore } from "../../src/graph/store.js";

/**
 * D25: dynamic dispatch edges from a base method to each override, for every language, in one pass after resolution
 * (src/resolve/dispatch.ts). Expected edges written by hand from the fixture sources.
 */
interface D { source: string; target: string; reason: string; confidence: string; authority: string; meta: string | null }
function dispatchEdges(store: GraphStore): D[] {
  return store.db.prepare(`SELECT s.qualified_name source, t.qualified_name target, e.reason, e.confidence, e.authority, e.meta FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
    WHERE e.kind = 'calls' AND e.meta LIKE '%"dispatch":"override"%' ORDER BY source, target, t.path`).all() as unknown as D[];
}
const pairs = (ds: D[]) => ds.map((d) => `${d.source}→${d.target}`);

async function project(files: Record<string, string>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-dispatch-"));
  for (const [p, t] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(dir, "p", p)), { recursive: true }); await fs.writeFile(path.join(dir, "p", p), t); }
  return indexFixture("x", { root: path.join(dir, "p"), indexFile: path.join(dir, "index.db") });
}
async function impactNames(store: GraphStore, qn: string, p?: string): Promise<string[]> {
  const row = store.db.prepare(`SELECT id FROM nodes WHERE qualified_name = ? ${p ? "AND path = ?" : ""} AND kind IN ('method','function')`).get(...(p ? [qn, p] : [qn])) as { id: string };
  const r = impactReport(store, row.id, "backward", 12)!;
  if ("refused" in r) throw new Error("refused");
  return r.hops.map((h) => `${h.node.qualifiedName}:${h.pathConfidence}`).sort();
}

describe("D25 dispatch edges: base method → override, probable, meta.dispatch", () => {
  it("every dispatch edge is probable, static-inference, says why, and never touches a wall", async () => {
    for (const name of ["f2_multi_python", "f12_javascript", "f13_typescript", "f20_cpp", "f22_java", "f24_kotlin", "f25_scala", "f29_csharp", "f30_go", "f32_rust", "f40_ruby", "f42_php"]) {
      const { store } = await indexFixture(name);
      try {
        const ds = dispatchEdges(store);
        expect(ds.length, name).toBeGreaterThan(0);
        for (const d of ds) {
          expect(d.confidence, name).toBe("probable");
          expect(d.authority, name).toBe("static-inference");
          expect(d.reason, name).toMatch(/^a call through \S+ may run \S+ \(/);
          expect(JSON.parse(d.meta!), name).toEqual({ dispatch: "override" });
        }
        const walls = store.db.prepare("SELECT count(*) c FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id WHERE e.meta LIKE '%\"dispatch\"%' AND (s.is_wall = 1 OR t.is_wall = 1 OR t.kind = 'library_wall')").get() as { c: number };
        expect(walls.c, name).toBe(0);
      } finally { store.close(); }
    }
  });

  it("Java: interface method and base-class method each reach the overrides; impact of the implementation includes callers through the interface", async () => {
    const { store } = await indexFixture("f22_java");
    try {
      expect(pairs(dispatchEdges(store))).toEqual(["Cart.total→DiscountCart.total", "Priced.total→Cart.total", "Priced.total→DiscountCart.total"]);
      expect(dispatchEdges(store).find((d) => d.source === "Priced.total" && d.target === "Cart.total")!.reason).toBe("a call through Priced.total may run Cart.total (Cart implements Priced)");
      expect(dispatchEdges(store).find((d) => d.source === "Priced.total" && d.target === "DiscountCart.total")!.reason).toMatch(/DiscountCart inherits from Priced/);
    } finally { store.close(); }
  });

  it("Java: an abstract class; a static method and a constructor never dispatch", async () => {
    const { store } = await project({
      "src/a/Shape.java": "package a;\npublic abstract class Shape {\n  public Shape() {}\n  public abstract double area();\n  public static Shape unit() { return null; }\n  public double twice() { return area() * 2; }\n}\n",
      "src/a/Sq.java": "package a;\npublic class Sq extends Shape {\n  public Sq() {}\n  public double area() { return 1; }\n  public static Shape unit() { return new Sq(); }\n}\n",
      "src/a/Use.java": "package a;\npublic class Use {\n  double go(Shape s) { return s.area(); }\n}\n",
    });
    try {
      expect(pairs(dispatchEdges(store))).toEqual(["Shape.area→Sq.area"]);
      // a caller through the abstract base, and the template method `twice`, now depend on Sq.area
      expect(await impactNames(store, "Sq.area")).toEqual(["Shape.area:probable", "Shape.twice:probable", "Use.go:probable"]);
    } finally { store.close(); }
  });

  it("C#: interface implementation; a non-virtual method of the same name only hides and gets no edge", async () => {
    const { store } = await indexFixture("f29_csharp");
    try {
      expect(pairs(dispatchEdges(store))).toEqual(["IOrderService.Find→OrderService.Find"]);
      expect(await impactNames(store, "OrderService.Find")).toEqual(["<module>:probable", "IOrderService.Find:probable", "OrdersController.Get:probable"]);
    } finally { store.close(); }
    const h = await project({ "A.cs": "namespace N {\n public class B { public void F() {} public virtual void G() {} }\n public class D : B { public new void F() {} public override void G() {} }\n}\n" });
    try { expect(pairs(dispatchEdges(h.store))).toEqual(["B.G→D.G"]); } finally { h.store.close(); }
  });

  it("Kotlin: interface members implemented by a class", async () => {
    const { store } = await indexFixture("f24_kotlin");
    try { expect(pairs(dispatchEdges(store))).toEqual(["NoteRepository.all→MemoryRepository.all", "NoteRepository.save→MemoryRepository.save"]); } finally { store.close(); }
  });

  it("TypeScript and JavaScript: implements / extends", async () => {
    const ts = await indexFixture("f13_typescript");
    try { expect(pairs(dispatchEdges(ts.store))).toEqual(["Repo.find→MemoryRepo.find", "Repo.save→MemoryRepo.save"]); } finally { ts.store.close(); }
    const js = await indexFixture("f12_javascript");
    try { expect(pairs(dispatchEdges(js.store))).toEqual(["Cart.total→DiscountCart.total"]); } finally { js.store.close(); }
  });

  it("Python: SafeDriver.set_speed overrides MotorDriver.set_speed; impact reaches the callers through the base", async () => {
    const { store } = await indexFixture("f2_multi_python");
    try {
      expect(pairs(dispatchEdges(store))).toEqual(["MotorDriver.set_speed→SafeDriver.set_speed"]);
      // run(driver: MotorDriver) calls driver.set_speed(): with the dispatch edge, changing SafeDriver.set_speed reaches run and main
      const hops = await impactNames(store, "SafeDriver.set_speed");
      expect(hops).toEqual(expect.arrayContaining(["MotorDriver.set_speed:probable", "run:probable", "main:probable"]));
    } finally { store.close(); }
  });

  it("Go: method-set match only; a type missing one method gets nothing", async () => {
    const { store } = await indexFixture("f30_go");
    try { expect(pairs(dispatchEdges(store))).toEqual(["DB.Get→Memory.Get", "DB.Put→Memory.Put"]); expect(dispatchEdges(store)[0]!.reason).toMatch(/defines every method of interface DB/); } finally { store.close(); }
    const g = await project({ "go.mod": "module m\n", "a.go": "package a\ntype I interface {\n\tA()\n\tB()\n}\ntype Full struct{}\nfunc (Full) A() {}\nfunc (Full) B() {}\ntype Half struct{}\nfunc (Half) A() {}\n" });
    try { expect(pairs(dispatchEdges(g.store))).toEqual(["I.A→Full.A", "I.B→Full.B"]); } finally { g.store.close(); }
  });

  it("Rust: `impl Trait for T` methods implement the trait; an inherent method of the same name does not", async () => {
    const { store } = await indexFixture("f32_rust");
    try { expect(pairs(dispatchEdges(store))).toEqual(["Shape.area→Circle.area"]); } finally { store.close(); }
    const r = await project({ "Cargo.toml": "[package]\nname = \"x\"\n", "src/lib.rs": "pub trait T {\n    fn run(&self);\n    fn name(&self) -> u8 { 0 }\n}\npub struct A;\nimpl T for A {\n    fn run(&self) {}\n}\npub struct B;\nimpl B {\n    fn run(&self) {}\n}\n" });
    try { expect(pairs(dispatchEdges(r.store))).toEqual(["T.run→A.run"]); } finally { r.store.close(); }
  });

  it("C++: virtual methods dispatch (declaration and out-of-line definition); non-virtual ones only hide", async () => {
    const { store } = await indexFixture("f20_cpp");
    try {
      const ds = dispatchEdges(store);
      expect(pairs(ds)).toEqual(["geo.Shape.area→geo.Circle.area", "geo.Shape.area→geo.Circle.area"]);
      // the overriding definition in the .cpp is now reached from callers through geo::Shape
      expect(await impactNames(store, "geo.Circle.area", "src/geometry.cpp")).toEqual(expect.arrayContaining(["geo.Shape.area:probable", "geo.total_area:probable", "geo.Shape.describe:probable", "app.Reporter.report:probable"]));
    } finally { store.close(); }
    const c = await project({ "a.cpp": "struct B { void f() {} virtual void g() {} };\nstruct D : B { void f() {} void g() override {} };\n" });
    try { expect(pairs(dispatchEdges(c.store))).toEqual(["B.g→D.g"]); } finally { c.store.close(); }
  });

  it("an incremental re-index equals a fresh index, including after a class stops implementing its interface", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-dispatch-inc-"));
    await fs.cp(path.resolve(__dirname, "..", "fixtures", "f22_java"), path.join(dir, "p"), { recursive: true, filter: (s) => path.basename(s) !== "expected-graph.json" });
    const root = path.join(dir, "p");
    const sigOf = async (indexFile: string, reset: boolean) => { await indexWorkspace(root, { indexFile, reset }); const s = await GraphStore.open(indexFile); try { return { e: edgeSignatures(s), d: pairs(dispatchEdges(s)) }; } finally { s.close(); } };
    const inc = path.join(dir, "inc.db");
    const first = await sigOf(inc, true);
    expect((await sigOf(inc, false)).e).toEqual(first.e);
    const cart = path.join(root, "src/main/java/com/shop/service/Cart.java");
    await fs.writeFile(cart, (await fs.readFile(cart, "utf8")).replace("public class Cart implements Priced {", "public class Cart {"));
    const after = await sigOf(inc, false);
    const fresh = await sigOf(path.join(dir, "fresh.db"), true);
    expect(after.e).toEqual(fresh.e);
    expect(after.d).toEqual(["Cart.total→DiscountCart.total"]);
  });

  it("tripwires gain no certain edge", async () => {
    for (const name of ["f3_tripwire", "f14_js_tripwire", "f15_ts_tripwire", "f21_cpp_tripwire", "f23_java_tripwire", "f28_tripwires"]) {
      const { store } = await indexFixture(name);
      try { for (const d of dispatchEdges(store)) expect(d.confidence, name).toBe("probable"); } finally { store.close(); }
    }
  });
});
