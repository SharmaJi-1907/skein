import { describe, it, expect } from "vitest";
import { promises as fs, readFileSync } from "node:fs";
import * as path from "node:path";
import { indexFixture, edgeSignatures, FIXTURES, type EdgeSig } from "../helpers.js";
import { impactReport, findSymbol } from "../../src/application/query.js";
import { GenericAdapter } from "../../src/adapters/generic/index.js";
import { genericSpecFor } from "../../src/adapters/generic/languages/index.js";
import { headerLanguage } from "../../src/domain/classify.js";
import type { GraphStore } from "../../src/graph/store.js";

/**
 * Generic tier, C++ (F20 C++, F21 C++ tripwire, F26 ROS node + C firmware sharing headers).
 * Goldens: regenerate deliberately with SKEIN_WRITE_EXPECTED=1 npx vitest run tests/workflows/generic-langA.test.ts
 * (never to make a failing test pass). Each golden is backed by a hand-written list of the edges that matter, written
 * from reading the fixture source before the golden was generated.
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
function languageOf(store: GraphStore, p: string): string | null {
  return (store.db.prepare("SELECT language l FROM nodes WHERE kind='file' AND path=?").get(p) as { l: string } | undefined)?.l ?? null;
}

describe("F20 C++ (namespaces, out-of-line members, overloads, templates, macros, virtual, callbacks)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f20_cpp"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store, report } = await indexFixture("f20_cpp");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        sig("imports", "src/scale.cpp", "include/geometry.hpp", "certain"),
        sig("imports", "src/app.cpp", "include/util.h", "certain"),
        sig("uses_library", "src/app.cpp", "<cpp-stdlib>", "certain"),
        // declared in an included header, exactly one definition: certain
        sig("calls", "scaled_distance", "geo.distance", "certain"),     // through `using namespace geo`
        sig("calls", "scaled_distance", "log_value", "certain"),
        sig("calls", "main", "geo.distance", "certain"),                // qualified geo::distance
        sig("calls", "app.Reporter.emit", "log_value", "certain"),
        sig("calls", "scaled_distance", "clamp_value", "certain"),      // same-file template
        // overload set: never certain
        sig("calls", "scaled_distance", "scale", "probable"),
        sig("calls", "scale", "scale", "probable"),
        // implicit this and this-> inside out-of-line members: certain; also from a lambda capturing this
        sig("calls", "app.Reporter.report", "app.Reporter.emit", "certain"),
        sig("calls", "app.Reporter.run", "app.Reporter.report", "certain"),
        sig("calls", "app.Reporter.run", "app.Reporter.emit", "certain"),
        // pure virtual / declared type: probable
        sig("calls", "geo.Shape.describe", "geo.Shape.area", "probable"),
        sig("calls", "geo.total_area", "geo.Shape.area", "probable"),
        sig("calls", "app.Reporter.report", "geo.Shape.area", "probable"),
        sig("calls", "main", "app.Reporter.run", "probable"),
        // constructors name the class
        sig("calls", "geo.Circle.operator+", "geo.Circle", "certain"),
        sig("calls", "main", "geo.Circle", "certain"),
        sig("calls", "main", "geo.Point", "certain"),
        // a function-like macro is probable
        sig("calls", "app.Reporter.report", "SQUARE", "probable"),
        // function names passed as callbacks
        sig("calls", "main", "on_tick", "certain"),
        sig("inherits", "geo.Circle", "geo.Shape", "certain"),
        // function pointers, std::function, auto receivers: unknown
        sig("calls", "every", "?fn", "unknown"),
        sig("calls", "app.Reporter.run", "?cb", "unknown"),
        sig("calls", "main", "?shape.area", "unknown"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(reasonOf(store, "main", "app.Reporter.run")).toMatch(/declared type app::Reporter.*override/);
      expect(reasonOf(store, "scaled_distance", "scale")).toMatch(/overload set of 2/);
      // std:: calls go to the standard-library wall, once per unit
      expect(e.filter((x) => x.source === "main" && x.target === "<cpp-stdlib>")).toHaveLength(1);
      // a .h with C++ constructs (an extension-less standard include) is parsed as C++
      expect(languageOf(store, "include/util.h")).toBe("cpp");
      expect(report.resolution.cpp!.certain).toBeGreaterThan(report.resolution.cpp!.unknown);
    } finally { store.close(); }
  });

  it("reports namespaces, out-of-line members, overloads, entry points and macros in the adapter output", async () => {
    const adapter = new GenericAdapter(genericSpecFor("cpp")!);
    await adapter.init();
    const read = (p: string) => adapter.parse(p, readFileSync(path.join(FIXTURES, "f20_cpp", p), "utf8"));
    const geo = read("src/geometry.cpp");
    expect(geo.nodes.map((n) => n.qualifiedName).sort()).toEqual(["geo.Circle.Circle", "geo.Circle.area", "geo.Circle.operator+", "geo.Shape.describe", "geo.distance", "geo.total_area"]);
    const hdr = read("include/geometry.hpp");
    expect(hdr.exports).toContain("geo.distance"); // prototype: declared, not a node
    expect(hdr.nodes.find((n) => n.qualifiedName === "geo.Shape.area")?.meta).toMatchObject({ abstract: true, virtual: true });
    expect(hdr.nodes.find((n) => n.qualifiedName === "geo.Circle.area")?.meta).toMatchObject({ override: true });
    const scale = read("src/scale.cpp");
    expect(scale.nodes.find((n) => n.qualifiedName === "scale")?.meta?.overloads).toBe(2);
    expect(scale.imports.map((i) => [i.style, i.module])).toEqual([["include_local", "geometry.hpp"], ["include_local", "util.h"], ["star", "geo"]]);
    const app = read("src/app.cpp");
    expect(app.nodes.find((n) => n.qualifiedName === "main")?.meta?.entryPoint).toBe("main");
    expect(read("include/util.h").nodes.find((n) => n.name === "SQUARE")?.meta?.macro).toBe(true);
  });

  it("impact of log_value reaches the hand-verified dependents across files", async () => {
    const { store } = await indexFixture("f20_cpp");
    try {
      const target = store.findNodes({ path: "src/util.cpp" }).find((n) => n.name === "log_value")!;
      const r = impactReport(store, target.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => `${h.node.qualifiedName}:${h.pathConfidence}`).sort()).toEqual([
        "app.Reporter.emit:certain", "app.Reporter.report:certain", "app.Reporter.run:certain", "main:certain", "on_tick:certain", "scaled_distance:certain",
      ]);
    } finally { store.close(); }
  });
});

describe("F26 ROS 2 node in C++ and firmware in C sharing headers", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f26_ros_mixed"); store.close(); });

  it("links C and C++ both ways through shared headers (hand-written)", async () => {
    const { store } = await indexFixture("f26_ros_mixed");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        // C++ → C: declared in a C header with an extern "C" guard, defined in a .c file
        sig("calls", "MotorNode.MotorNode", "motor_init", "certain"),
        sig("calls", "MotorNode.on_cmd", "motor_set_speed", "certain"),
        // C → C++: the C resolver finds the extern "C" definition in a .cpp file
        sig("calls", "firmware_poll", "sensor_read", "certain"),
        sig("calls", "MotorNode.publish_reading", "sensor_read", "certain"),
        // Arduino sketch
        sig("calls", "setup", "motor_init", "certain"),
        sig("calls", "loop", "sensor_read", "certain"),
        // ROS callbacks registered by member pointer and lambda
        sig("calls", "MotorNode.MotorNode", "MotorNode.on_cmd", "certain"),
        sig("calls", "MotorNode.MotorNode", "MotorNode.publish_reading", "certain"),
        // rclcpp is outside the project: wall edges, not unknowns
        sig("uses_library", "ros/src/motor_node.cpp", "<external-packages>", "probable"),
        sig("inherits", "MotorNode", "<external-packages>", "probable"),
        sig("calls", "main", "<external-packages>", "probable"),
        sig("imports", "ros/src/motor_node.cpp", "firmware/motor.h", "certain"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(e.filter((x) => x.source === "main" && x.confidence === "unknown")).toEqual([]);
      // the C header guarded with #ifdef __cplusplus stays C
      expect(languageOf(store, "firmware/motor.h")).toBe("c");
      expect(languageOf(store, "firmware/blink.ino")).toBe("cpp");
    } finally { store.close(); }
  });

  it("keeps ROS topic names and Arduino entry points in the adapter output", async () => {
    const adapter = new GenericAdapter(genericSpecFor("cpp")!);
    await adapter.init();
    const node = adapter.parse("ros/src/motor_node.cpp", readFileSync(path.join(FIXTURES, "f26_ros_mixed", "ros/src/motor_node.cpp"), "utf8"));
    const lits = node.references.filter((r) => r.literalArgs).map((r) => [r.target, r.literalArgs]);
    expect(lits).toEqual(expect.arrayContaining([["this.create_publisher", ["motor/speed"]], ["this.create_subscription", ["motor/cmd"]]]));
    const ino = adapter.parse("firmware/blink.ino", readFileSync(path.join(FIXTURES, "f26_ros_mixed", "firmware/blink.ino"), "utf8"));
    expect(ino.nodes.filter((n) => n.meta?.entryPoint).map((n) => [n.name, n.meta?.entryPoint])).toEqual([["setup", "arduino setup"], ["loop", "arduino loop"]]);
  });

  it("impact of motor_set_speed crosses from C into C++ and the sketch", async () => {
    const { store } = await indexFixture("f26_ros_mixed");
    try {
      const target = findSymbol(store, "motor_set_speed", "function")[0]!;
      const r = impactReport(store, target.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => `${h.node.qualifiedName}@${h.node.anchor?.path}`).sort()).toEqual([
        "MotorNode.on_cmd@ros/src/motor_node.cpp", "loop@firmware/blink.ino", "motor_init@firmware/motor.c", "setup@firmware/blink.ino",
        "MotorNode.MotorNode@ros/src/motor_node.cpp",
      ].sort());
    } finally { store.close(); }
  });
});

describe("generic tripwires (C++): unresolvable calls never become certain", () => {
  it("f21_cpp_tripwire: no call edge to project code is certain", async () => {
    const { store } = await indexFixture("f21_cpp_tripwire");
    try {
      const calls = edgeSignatures(store).filter((e) => e.kind === "calls");
      const certain = calls.filter((e) => e.confidence === "certain" && !String(e.target).startsWith("<"));
      expect(certain, "something started guessing: " + JSON.stringify(certain)).toEqual([]);
      const unknown = calls.filter((e) => e.confidence === "unknown").map((e) => e.target);
      expect(unknown).toEqual(expect.arrayContaining(["?made.act", "?fp", "?cb", "?target", "?dup", "?make", "?helper"]));
      // virtual dispatch, overloads, macros: probable at most
      for (const t of ["Base.act", "helper", "CALL_TWICE"]) expect(calls.filter((c) => c.target === t).every((c) => c.confidence === "probable"), t).toBe(true);
    } finally { store.close(); }
  });
});

describe("the .h rule: C unless the header itself shows C++", () => {
  it("classifies headers by their own text", () => {
    expect(headerLanguage("#pragma once\nint f(int x);\nstruct s { int a; };\n")).toBe("c");
    expect(headerLanguage("#ifdef __cplusplus\nextern \"C\" {\n#endif\nvoid f(void);\n#ifdef __cplusplus\n}\n#endif\n")).toBe("c");
    expect(headerLanguage("#ifdef __cplusplus\nnamespace x { class Y {}; }\n#endif\nvoid f(void);\n")).toBe("c");
    expect(headerLanguage("// class Foo { in a comment\nconst char* s = \"namespace a {\";\n")).toBe("c");
    expect(headerLanguage("namespace robot {\nvoid go();\n}\n")).toBe("cpp");
    expect(headerLanguage("class Motor {\n public:\n  void spin();\n};\n")).toBe("cpp");
    expect(headerLanguage("#include <vector>\nvoid f();\n")).toBe("cpp");
    expect(headerLanguage("template <typename T> T id(T v);\n")).toBe("cpp");
    expect(headerLanguage("void f(std::string s);\n")).toBe("cpp");
  });
});

describe("F22 Java (packages, wildcard and static imports, same-package lookup, annotations, method references)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f22_java"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store } = await indexFixture("f22_java");
    try {
      const e = edgeSignatures(store);
      const P = "src/main/java/com/shop/";
      const expected: EdgeSig[] = [
        sig("imports", `${P}web/CartController.java`, `${P}service/Cart.java`, "certain"),
        sig("imports", `${P}service/Cart.java`, `${P}util/Money.java`, "certain"),       // static import
        sig("uses_library", `${P}service/Cart.java`, "<jvm-stdlib>", "certain"),
        sig("uses_library", `${P}web/CartController.java`, "<external-packages>", "probable"),
        // explicit imports, static imports, constructors: certain
        sig("calls", "CartController.add", "Item", "certain"),
        sig("calls", "CartController", "Cart", "certain"),
        sig("calls", "Cart.describe", "Money.format", "certain"),
        // implicit this in the class body: certain
        sig("calls", "Cart.add", "Cart.touch", "certain"),
        sig("calls", "Cart.describe", "Cart.total", "certain"),
        // declared types, same package, wildcard, base class: probable
        sig("calls", "Cart.add", "Audit.record", "probable"),
        sig("calls", "Cart.add", "Item.getName", "probable"),
        sig("calls", "Cart.total", "Item.getPrice", "probable"),
        sig("calls", "CartController.total", "Cart.total", "probable"),
        sig("calls", "Cart", "Audit", "probable"),
        sig("inherits", "DiscountCart", "Cart", "probable"),
        sig("inherits", "Cart", "Priced", "probable"),
        sig("calls", "DiscountCart.total", "Cart.total", "probable"),               // super.total()
        sig("calls", "DiscountCart.addAll", "Cart.add", "probable"),                // this::add, inherited
        // overload set
        sig("calls", "DiscountCart.total", "Money.add", "probable"),
        sig("calls", "Money.add", "Money.add", "probable"),
        // anonymous class: its supertype could bind the name first
        sig("calls", "CartController.add.run", "CartController.log", "probable"),
        // annotations are references to the library wall
        sig("calls", "CartController.total", "<external-packages>", "probable"),
        sig("calls", "CartController.main", "?CartController(...).total", "unknown"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
    } finally { store.close(); }
  });

  it("reports annotations with literal arguments, packages and entry points in the adapter output", async () => {
    const adapter = new GenericAdapter(genericSpecFor("java")!);
    await adapter.init();
    const p = "src/main/java/com/shop/web/CartController.java";
    const r = adapter.parse(p, readFileSync(path.join(FIXTURES, "f22_java", p), "utf8"));
    const decos = r.references.filter((x) => x.kind === "decorate").map((x) => [x.fromQualifiedName, x.target, x.literalArgs ?? []]);
    expect(decos).toEqual([["CartController", "RestController", []], ["CartController.total", "GetMapping", ["/cart/total"]], ["CartController.add", "PostMapping", ["/cart/{name}"]], ["CartController.add", "PathVariable", ["name"]]]);
    expect(r.nodes.find((n) => n.qualifiedName === "CartController")?.meta?.namespace).toBe("com.shop.web");
    expect(r.nodes.find((n) => n.qualifiedName === "CartController.main")?.meta?.entryPoint).toBe("main");
    const cart = adapter.parse("src/main/java/com/shop/service/Cart.java", readFileSync(path.join(FIXTURES, "f22_java", "src/main/java/com/shop/service/Cart.java"), "utf8"));
    expect(cart.imports.map((i) => [i.style, i.module, i.names])).toEqual([["from", "com.shop.util.Money.format", ["format"]], ["star", "com.shop.model", ["*"]], ["from", "java.util.ArrayList", ["ArrayList"]], ["from", "java.util.List", ["List"]]]);
  });

  it("impact of Item.getPrice reaches the hand-verified dependents", async () => {
    const { store } = await indexFixture("f22_java");
    try {
      const target = findSymbol(store, "getPrice", "method")[0]!;
      const r = impactReport(store, target.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => h.node.qualifiedName).sort()).toEqual(["Cart.describe", "Cart.total", "CartController.total", "DiscountCart.total", "Priced.total"].sort() /* Priced.total: D25 dispatch, a call through the interface may run Cart.total */);
    } finally { store.close(); }
  });
});

describe("generic tripwires (Java): unresolvable calls never become certain", () => {
  it("f23_java_tripwire: only syntax-determined edges are certain", async () => {
    const { store } = await indexFixture("f23_java_tripwire");
    try {
      const calls = edgeSignatures(store).filter((e) => e.kind === "calls");
      const certain = [...new Set(calls.filter((e) => e.confidence === "certain" && !String(e.target).startsWith("<")).map((e) => `${e.source}→${e.target}`))].sort();
      expect(certain, "something started guessing").toEqual(["Tripwire.go→Tripwire.make", "Tripwire.make→Tripwire.Sq"]);
      expect(calls.filter((e) => e.confidence === "unknown").map((e) => e.target)).toEqual(expect.arrayContaining(["?v.area", "?make(...).area", "?Helper.help"]));
      for (const t of ["Tripwire.Shape.area", "Tripwire.over"]) expect(calls.filter((c) => c.target === t).every((c) => c.confidence === "probable"), t).toBe(true);
    } finally { store.close(); }
  });
});

describe("F24 Kotlin (packages, companion objects, extension functions, objects, lambdas, Retrofit annotations)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f24_kotlin"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store } = await indexFixture("f24_kotlin");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        sig("imports", "src/main/kotlin/com/notes/ui/NotesViewModel.kt", "src/main/kotlin/com/notes/data/Sync.kt", "certain"),
        sig("uses_library", "src/main/kotlin/com/notes/data/NotesApi.kt", "<external-packages>", "probable"),
        // explicit import of a top-level function and of a companion member: certain
        sig("calls", "NotesViewModel.add", "syncAll", "certain"),
        sig("calls", "main", "MemoryRepository.create", "certain"),
        // implicit this, same file: certain; callable reference ::onTap
        sig("calls", "NotesViewModel.add", "NotesViewModel.refresh", "certain"),
        sig("calls", "NotesViewModel.onClick", "NotesViewModel.onTap", "certain"),
        sig("calls", "MemoryRepository.save", "MemoryRepository.log", "certain"),
        sig("calls", "MemoryRepository.create", "MemoryRepository", "certain"),
        sig("inherits", "MemoryRepository", "NoteRepository", "certain"),
        // wildcard import, extension function, declared types (incl. a primary-constructor property): probable
        sig("calls", "NotesViewModel.add", "Note", "probable"),
        sig("calls", "NotesViewModel.add", "isEmpty", "probable"),
        sig("calls", "NotesViewModel.add", "NoteRepository.save", "probable"),
        sig("calls", "NotesViewModel.add", "Note.summary", "probable"),
        sig("calls", "syncAll", "NoteRepository.all", "probable"),
        sig("calls", "main", "NotesViewModel.add", "probable"),
        // inside a lambda a receiver could bind the name: probable
        sig("calls", "NotesViewModel.add", "NotesViewModel.render", "probable"),
        sig("calls", "NotesViewModel.handle", "?cb", "unknown"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(reasonOf(store, "NotesViewModel.add", "isEmpty")).toMatch(/extension function Note\.isEmpty/);
    } finally { store.close(); }
  });

  it("reports annotations with literal arguments, extension receivers and entry points in the adapter output", async () => {
    const adapter = new GenericAdapter(genericSpecFor("kotlin")!);
    await adapter.init();
    const read = (p: string) => adapter.parse(p, readFileSync(path.join(FIXTURES, "f24_kotlin", p), "utf8"));
    const api = read("src/main/kotlin/com/notes/data/NotesApi.kt");
    expect(api.references.filter((x) => x.kind === "decorate").map((x) => [x.fromQualifiedName, x.target, x.literalArgs ?? []])).toEqual([["NotesApi.fetch", "GET", ["/notes/{id}"]], ["NotesApi.fetch", "Path", ["id"]]]);
    const note = read("src/main/kotlin/com/notes/model/Note.kt");
    expect(note.nodes.find((n) => n.name === "isEmpty")?.meta).toMatchObject({ receiverType: "Note", namespace: "com.notes.model" });
    const vm = read("src/main/kotlin/com/notes/ui/NotesViewModel.kt");
    expect(vm.nodes.find((n) => n.name === "main")?.meta?.entryPoint).toBe("main");
    expect(vm.nodes.find((n) => n.name === "NotesViewModel")?.meta?.fieldTypes).toEqual({ repo: "NoteRepository" });
    const repo = read("src/main/kotlin/com/notes/data/NoteRepository.kt");
    expect(repo.nodes.map((n) => n.qualifiedName)).toContain("MemoryRepository.create"); // companion member
  });

  it("impact of NoteRepository.save reaches the hand-verified dependents", async () => {
    const { store } = await indexFixture("f24_kotlin");
    try {
      const target = findSymbol(store, "save", "method").find((n) => n.qualifiedName === "NoteRepository.save")!;
      const r = impactReport(store, target.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => h.node.qualifiedName).sort()).toEqual(["NotesViewModel.add", "main"]);
    } finally { store.close(); }
  });
});

describe("F27 Android: Kotlin and Java calling each other", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f27_android_mixed"); store.close(); });

  it("links Java → Kotlin and Kotlin → Java (hand-written)", async () => {
    const { store } = await indexFixture("f27_android_mixed");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        sig("calls", "MainActivity", "UserStore", "certain"),                 // Java → Kotlin class, explicit import
        sig("calls", "MainActivity.onCreate", "UserStore.load", "probable"),  // through the field's declared type
        sig("calls", "MainActivity.onCreate", "Greeter", "probable"),         // same package, Kotlin file
        sig("calls", "MainActivity.onCreate", "Greeter.greet", "probable"),
        sig("calls", "UserStore.load", "Logger.log", "certain"),              // Kotlin → Java class, explicit import
        sig("calls", "Greeter.greet", "format", "certain"),
        sig("calls", "MainActivity.onCreate", "MainActivity.onButton", "certain"), // this::onButton
        sig("calls", "MainActivity.onButton", "Analytics.track", "probable"),
        sig("inherits", "MainActivity", "<jvm-stdlib>", "certain"),
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
    } finally { store.close(); }
  });

  it("impact of Logger.log crosses both languages", async () => {
    const { store } = await indexFixture("f27_android_mixed");
    try {
      const target = findSymbol(store, "log", "method").find((n) => n.qualifiedName === "Logger.log")!;
      const r = impactReport(store, target.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => h.node.qualifiedName).sort()).toEqual(["Analytics.track", "MainActivity.onButton", "MainActivity.onCreate", "UserStore.load"]);
    } finally { store.close(); }
  });
});

describe("generic tripwires (Kotlin, Scala, C#): unresolvable calls never become certain", () => {
  it("f28_tripwires: only syntax-determined edges are certain", async () => {
    const { store } = await indexFixture("f28_tripwires");
    try {
      const calls = edgeSignatures(store).filter((e) => e.kind === "calls");
      const certain = [...new Set(calls.filter((e) => e.confidence === "certain" && !String(e.target).startsWith("<")).map((e) => `${e.source}→${e.target}`))].sort();
      expect(certain, "something started guessing").toEqual(TRIPWIRE_CERTAIN);
      expect(calls.filter((e) => e.confidence === "unknown").map((e) => e.target)).toEqual(expect.arrayContaining(TRIPWIRE_UNKNOWN));
    } finally { store.close(); }
  });
});
// syntax-determined: a same-file top-level function called by name, and a constructor of a same-file class
const TRIPWIRE_CERTAIN = ["Host.go→make", "make→Sq", "Host.Go→Host.Make", "Host.Make→Sq", "Host.go→Factory.make", "Factory.make→Sq", "Host.go→Host.go.f"].sort(); // Scala: a local `val f = () => …` cannot be rebound
const TRIPWIRE_UNKNOWN = ["?v.area", "?make(...).area", "?cb", "?Helper.help", "?f", "?make", "?v.Area", "?Make(...).Area", "?Helper.Help", "?Factory.make(...).area"];

describe("F29 C# (namespaces, file-scoped namespaces, using static, partial classes, attributes, top-level statements)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f29_csharp"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store } = await indexFixture("f29_csharp");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        sig("imports", "src/Shop.Core/Services/OrderService.cs", "src/Shop.Core/Util/Guard.cs", "certain"),     // using static
        sig("uses_library", "src/Shop.Api/Controllers/OrdersController.cs", "<external-packages>", "probable"),
        sig("calls", "OrderService.Find", "Guard.NotNull", "probable"),          // using static is a wildcard over the class
        sig("calls", "OrderService.Find", "Order", "probable"),                  // using namespace
        sig("calls", "OrderService.Find", "OrderService.Audit", "probable"),     // other part of the partial class
        sig("calls", "OrdersController.Get", "IOrderService.Find", "probable"),  // field's declared type
        sig("calls", "OrdersController.Post", "OrdersController.Log", "certain"), // method group
        sig("calls", "OrderService.Audit", "Order.Total", "probable"),
        sig("inherits", "OrderService", "IOrderService", "probable"),           // same namespace, other file
        sig("calls", "<module>", "Run", "certain"),                              // top-level statements → local function
        sig("calls", "<module>", "OrderService.Find", "probable"),
        sig("calls", "OrdersController.Get", "<external-packages>", "probable"), // [HttpGet], Ok(): ASP.NET
        sig("calls", "Receipts.Sum", "Order.Total", "probable"),               // Order visible through `global using` in another file of the project
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
      expect(reasonOf(store, "OrderService.Find", "OrderService.Audit")).toMatch(/another part of partial class/);
    } finally { store.close(); }
  });

  it("reports attributes with literal arguments, namespaces and entry points in the adapter output", async () => {
    const adapter = new GenericAdapter(genericSpecFor("c_sharp")!);
    await adapter.init();
    const read = (p: string) => adapter.parse(p, readFileSync(path.join(FIXTURES, "f29_csharp", p), "utf8"));
    const ctl = read("src/Shop.Api/Controllers/OrdersController.cs");
    expect(ctl.references.filter((x) => x.kind === "decorate").map((x) => [x.fromQualifiedName, x.target, x.literalArgs ?? []])).toEqual([
      ["OrdersController", "ApiController", []], ["OrdersController", "Route", ["api/[controller]"]], ["OrdersController.Get", "HttpGet", ["{id}"]], ["OrdersController.Post", "HttpPost", []]]);
    expect(ctl.nodes.find((n) => n.name === "OrdersController")?.meta?.namespace).toBe("Shop.Api.Controllers");
    expect(read("src/Shop.Core/Util/Guard.cs").nodes.find((n) => n.name === "Guard")?.meta?.namespace).toBe("Shop.Core.Util");
    expect(read("src/Shop.Core/Services/OrderService.cs").nodes.find((n) => n.name === "OrderService")?.meta?.partial).toBe(true);
    expect(read("src/Shop.Api/Program.cs").nodes.find((n) => n.kind === "module_code")?.meta?.entryPoint).toBe("top-level statements");
  });

  it("impact of Order.Total reaches the hand-verified dependents", async () => {
    const { store } = await indexFixture("f29_csharp");
    try {
      const target = findSymbol(store, "Total", "method")[0]!;
      const r = impactReport(store, target.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => h.node.qualifiedName).sort()).toEqual(["<module>", "IOrderService.Find", "OrderService.Audit", "OrderService.Find", "OrderService.Price", "OrdersController.Get", "Receipts.Sum"].sort() /* D25: Get calls IOrderService.Find, which may run OrderService.Find */);
    } finally { store.close(); }
  });
});

describe("F25 Scala (packages, companion objects, traits, case classes, selector imports, JAX-RS annotations)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f25_scala"); store.close(); });

  it("resolves the edges that matter with the right confidence (hand-written)", async () => {
    const { store } = await indexFixture("f25_scala");
    try {
      const e = edgeSignatures(store);
      const expected: EdgeSig[] = [
        sig("imports", "src/main/scala/com/shop/web/Routes.scala", "src/main/scala/com/shop/service/Cart.scala", "certain"),
        sig("calls", "Routes", "Cart", "certain"),                     // `Cart => ShopCart` renamed selector import
        sig("calls", "Routes", "Audit", "certain"),
        sig("calls", "Routes.total", "Cart.checkout", "probable"),     // field declared as the alias ShopCart
        sig("calls", "Item.free", "Item", "certain"),                  // companion object calling the case class
        sig("calls", "Cart.checkout", "Item.free", "probable"),        // wildcard import com.shop.model._
        sig("calls", "Cart.checkout", "Cart.add", "certain"),
        sig("calls", "Cart.checkout", "Cart.log", "certain"),          // from a lambda (does not rebind this)
        sig("calls", "Cart.add", "Audit.record", "probable"),          // class parameter's declared type
        sig("calls", "Cart.total", "Tax", "probable"),                 // same package, other file
        sig("inherits", "Cart", "Pricing", "probable"),
        sig("calls", "Main.main", "Routes", "certain"),
        sig("calls", "Main.main", "Routes.total", "probable"),
        sig("calls", "Routes.total", "<jvm-stdlib>", "certain"),       // @GET / @Path from javax.ws.rs
      ];
      for (const x of expected) expect(e, JSON.stringify(x)).toContainEqual(x);
    } finally { store.close(); }
  });

  it("reports annotations with literal arguments and entry points in the adapter output", async () => {
    const adapter = new GenericAdapter(genericSpecFor("scala")!);
    await adapter.init();
    const p = "src/main/scala/com/shop/web/Routes.scala";
    const r = adapter.parse(p, readFileSync(path.join(FIXTURES, "f25_scala", p), "utf8"));
    expect(r.references.filter((x) => x.kind === "decorate").map((x) => [x.fromQualifiedName, x.target, x.literalArgs ?? []])).toEqual([["Routes", "Path", ["/cart"]], ["Routes.total", "GET", []], ["Routes.total", "Path", ["/total"]]]);
    expect(r.nodes.find((n) => n.qualifiedName === "Main.main")?.meta?.entryPoint).toBe("main");
    expect(r.imports.map((i) => [i.module, i.names, i.aliases])).toEqual([["com.shop.service.Audit", ["Audit"], {}], ["com.shop.service.Cart", ["Cart"], { ShopCart: "Cart" }], ["javax.ws.rs.GET", ["GET"], {}], ["javax.ws.rs.Path", ["Path"], {}]]);
  });

  it("impact of Cart.add reaches the hand-verified dependents", async () => {
    const { store } = await indexFixture("f25_scala");
    try {
      const target = findSymbol(store, "add", "method").find((n) => n.qualifiedName === "Cart.add")!;
      const r = impactReport(store, target.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => h.node.qualifiedName).sort()).toEqual(["Cart.checkout", "Main.main", "Routes.total"]);
    } finally { store.close(); }
  });
});

describe("entry points recorded by the C++/JVM/C# adapters reach the facts", () => {
  it("lists Java, Kotlin, C#, Scala main methods and Arduino setup/loop", async () => {
    const facts = async (name: string) => { const { store } = await indexFixture(name); try { return store.listFacts("entry_points").map((f) => `${f.key}|${f.value}`); } finally { store.close(); } };
    expect(await facts("f22_java")).toContain("main method|src/main/java/com/shop/web/CartController.java:CartController.main");
    expect(await facts("f24_kotlin")).toContain("main function|src/main/kotlin/com/notes/ui/NotesViewModel.kt:main");
    expect(await facts("f25_scala")).toContain("main method|src/main/scala/com/shop/web/Routes.scala:Main.main");
    expect(await facts("f29_csharp")).toEqual(expect.arrayContaining(["top-level statements|src/Shop.Api/Program.cs"]));
    expect(await facts("f26_ros_mixed")).toEqual(expect.arrayContaining(["arduino setup|firmware/blink.ino:setup", "arduino loop|firmware/blink.ino:loop", "main function|ros/src/motor_node.cpp:main"]));
  });
});
