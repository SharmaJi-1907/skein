import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { indexFixture, edgeSignatures, FIXTURES } from "../helpers.js";
import { impactReport, findSymbol, listBridges } from "../../src/application/query.js";

/**
 * Golden expected graphs. `expected-graph.json` beside each fixture is the hand-reviewed truth.
 * Never edit an expected graph to make a failing test pass: decide whether the code or the expectation is wrong (verification.md §6).
 * Regenerate deliberately with: SKEIN_WRITE_EXPECTED=1 npx vitest run tests/workflows/fixtures.test.ts
 */
async function checkGolden(name: string) {
  const { store, report } = await indexFixture(name);
  try {
    const actual = edgeSignatures(store);
    const nodes = (store.db.prepare("SELECT kind, qualified_name q, path FROM nodes WHERE kind NOT IN ('folder') ORDER BY path, kind, q").all() as unknown as { kind: string; q: string; path: string }[]);
    const golden = path.join(FIXTURES, name, "expected-graph.json");
    const payload = { nodes, edges: actual };
    if (process.env.SKEIN_WRITE_EXPECTED) { await fs.writeFile(golden, JSON.stringify(payload, null, 1) + "\n"); return { store, report }; }
    const expected = JSON.parse(await fs.readFile(golden, "utf8"));
    expect(payload.nodes).toEqual(expected.nodes);
    expect(payload.edges).toEqual(expected.edges);
    return { store, report };
  } catch (e) { store.close(); throw e; }
}

describe("F1 single Python file", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f1_single_python"); store.close(); });
});

describe("F2 multi-file Python package", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f2_multi_python"); store.close(); });

  it("answers the impact query for clamp with the hand-verified set", async () => {
    const { store } = await indexFixture("f2_multi_python");
    try {
      const clamp = findSymbol(store, "clamp", "function")[0]!;
      const r = impactReport(store, clamp.id, "backward", 12)!;
      expect("refused" in r).toBe(false);
      if ("refused" in r) return;
      const names = r.hops.map((h) => `${h.node.qualifiedName}:${h.pathConfidence}`).sort();
      expect(names).toEqual([
        // run → robot.util.unused_helper() → clamp is an all-certain path (main.py:11, util.py:12), so run, main and <module>
        // are certain dependents. (Before the QA pass the recursive CTE picked an arbitrary shortest path and reported them probable.)
        "<module>:certain", "MotorDriver.set_speed:certain", "SafeDriver.set_speed:certain", "detect:certain", "main:certain", "run:certain", "unused_helper:certain",
        "Dockerfile:probable", // CMD ["python", "-m", "robot.main"] starts main (0.6.0)
      ].sort());
      // EC-61: unresolved edges are reported as a frontier, never silently dropped
      expect(r.frontier.map((f) => f.rawTarget)).toContain("handler");
      expect(r.coverage.status).toBe("partial");
    } finally { store.close(); }
  });

  it("EC-57 impact of a node nothing depends on is empty, not an error", async () => {
    const { store } = await indexFixture("f2_multi_python");
    try {
      const main = store.findNodes({ qualifiedName: "main", kind: "function" })[0]!;
      const r = impactReport(store, main.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => `${h.node.qualifiedName}:${h.pathConfidence}`).sort()).toEqual(["<module>:certain", "Dockerfile:probable"]); // its own file, and the container that starts it
    } finally { store.close(); }
  });

  it("EC-64 impact on a wall is refused with an explanation", async () => {
    const { store } = await indexFixture("f2_multi_python");
    try {
      const wall = store.findNodes({ kind: "library_wall" })[0]!;
      const r = impactReport(store, wall.id, "backward", 12)!;
      expect("refused" in r && r.refused).toMatch(/wall/);
    } finally { store.close(); }
  });

  it("EC-63 contains edges are never followed by impact", async () => {
    const { store } = await indexFixture("f2_multi_python");
    try {
      const file = store.fileNode("robot/util.py")!;
      const r = impactReport(store, file.id, "forward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.every((h) => h.via.kind !== "contains")).toBe(true);
    } finally { store.close(); }
  });

  it("walls: the venv and node_modules are single nodes with nothing inside", async () => {
    const { store, report } = await indexFixture("f2_multi_python");
    try {
      expect(report.counts.wallFolders).toBe(2); // .venv and node_modules on disk
      expect(report.counts.walls).toBe(3); // plus the synthetic Python standard library wall the viewer also draws (qafix bug 4)
      expect(store.findNodes({ path: ".venv/pyvenv.cfg" })).toEqual([]);
      expect(store.findNodes({ path: "node_modules/leftpad/index.js" })).toEqual([]);
    } finally { store.close(); }
  });

  it("facts: languages, venv version, docker, entry points, AI usage", async () => {
    const { store } = await indexFixture("f2_multi_python");
    try {
      const facts = store.listFacts();
      const get = (c: string, k: string) => facts.find((f) => f.category === c && f.key === k)?.value;
      expect(get("environments", ".venv")).toMatch(/Python 3\.12\.3/);
      expect(get("docker", "base_image")).toBe("python:3.12-slim");
      expect(facts.filter((f) => f.category === "entry_points").map((f) => f.key)).toContain("python __main__");
      expect(get("ai_usage", "OpenAI")).toBe("cloud");
      expect(get("languages", "python_version_required")).toBe(">=3.11");
      expect(get("git", "present")).toBe("no");
    } finally { store.close(); }
  });
});

describe("F11 C project", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f11_c_project"); store.close(); });

  it("resolves headers, conditionals, function pointers and missing headers honestly", async () => {
    const { store } = await indexFixture("f11_c_project");
    try {
      const sigs = edgeSignatures(store);
      // a. cross-file call through the header declaration
      expect(sigs).toContainEqual({ kind: "calls", source: "robot_set_speed", target: "pwm_write", confidence: "certain" });
      // b. D15: call inside #ifdef DEBUG is probable
      expect(sigs.some((e) => e.source === "robot_set_speed" && e.target === "log_speed" && e.confidence === "probable")).toBe(true);
      // c. function-pointer struct member
      expect(sigs.some((e) => e.source === "robot_set_speed" && e.confidence === "unknown" && e.target === "?r->on_update")).toBe(true);
      // d. local function pointer
      expect(sigs.some((e) => e.source === "main" && e.confidence === "unknown" && e.target === "?step")).toBe(true);
      // e. a symbol from a missing header stays unknown, and is not attributed to the C standard library
      expect(sigs.some((e) => e.source === "pwm_write" && e.confidence === "unknown" && e.target === "?hal_timer_set")).toBe(true);
      expect(sigs.some((e) => e.source === "pwm_write" && e.target === "<c-stdlib>")).toBe(false);
      // f. an include guard is not a conditional
      const guard = sigs.find((e) => e.kind === "uses_library" && e.source === "include/robot.h" && e.target === "<c-stdlib>");
      expect(guard?.confidence).toBe("certain");
      // g. global writes
      expect(sigs).toContainEqual({ kind: "writes_global", source: "robot_set_speed", target: "g_tick", confidence: "certain" });
    } finally { store.close(); }
  });
});

describe("F3 tripwire: unresolvable calls stay unknown", () => {
  it("produces only unknown call edges and never a certain one (verification.md §7)", async () => {
    const { store } = await indexFixture("f3_tripwire");
    try {
      const calls = edgeSignatures(store).filter((e) => e.kind === "calls");
      expect(calls.length).toBeGreaterThanOrEqual(6);
      const certain = calls.filter((e) => e.confidence === "certain" && !String(e.target).startsWith("<"));
      expect(certain, "something started guessing: " + JSON.stringify(certain)).toEqual([]);
      // the star import itself is a real, certain dependency on the stdlib wall (EC-27)
      expect(edgeSignatures(store).some((e) => e.kind === "uses_library" && e.confidence === "certain")).toBe(true);
      const unknown = calls.filter((e) => e.confidence === "unknown");
      expect(unknown.map((e) => e.target)).toEqual(expect.arrayContaining(["?table[...]", "?factory", "?factory(...)()", "?obj.method", "?mod.run", "?fn", "?getcwd"]));
      expect(unknown.map((e) => e.target)).not.toContain("?getattr"); // the builtin call itself is not an edge
    } finally { store.close(); }
  });
});

describe("F9 bridges (phase 5)", () => {
  it("matches its expected graph", async () => { const { store } = await checkGolden("f9_bridges"); store.close(); });

  it("reports bridge counts", async () => {
    const { store, report } = await indexFixture("f9_bridges");
    // consumers and unmatched include os.getenv("API_BASE") in app/client.py: a configuration key read and defined nowhere (config_undefined fact)
    try { expect(report.bridges).toEqual({ edges: 4, providers: 6, consumers: 7, unmatched: 5 }); expect(store.listFacts("config_undefined").map((f) => f.key)).toEqual(["API_BASE"]); }
    finally { store.close(); }
  });

  it("matches HTTP, ROS and MQTT across files and languages, always probable", async () => {
    const { store } = await indexFixture("f9_bridges");
    try {
      const b = listBridges(store);
      expect(b.length).toBe(4);
      for (const x of b) { expect(x.edge.confidence).toBe("probable"); expect(x.edge.authority).toBe("identifier-match"); }
      expect(b.map((x) => x.edge.meta?.bridge as string).sort()).toEqual(["http", "http", "queue", "ros"]);
      const has = (kind: string, src: string, dst: string, raw: string, dstPath?: string, srcPath?: string) =>
        b.some((x) => x.edge.meta?.bridge === kind && x.source.qualifiedName === src && x.target?.qualifiedName === dst && x.edge.rawTarget === raw
          && (!dstPath || x.target?.path === dstPath) && (!srcPath || x.source.path === srcPath));
      expect(has("http", "send", "receive_frame", "/api/frames")).toBe(true);                // EC-69 trailing slash
      expect(has("http", "poll", "status", "/api/robot/7/status")).toBe(true);               // EC-68 parameter route
      expect(has("queue", "on_connect", "report", "sensors/+", "fw/mqtt.c", "app/dashboard.py")).toBe(true); // MQTT wildcard, C → Python
      // the subscription is attributed to its callback (create_subscription's handler argument), not to __init__ which registers it
      expect(has("ros", "Motion.on_detection", "<module>", "/camera/detections", "ros/vision_node.py")).toBe(true);
      expect(listBridges(store, "http").length).toBe(2);
      expect(listBridges(store, "ros").length).toBe(1);
      for (const x of b) {
        const raw = x.edge.rawTarget ?? "";
        expect(raw).not.toMatch(/BASE|\{/);                                                   // EC-70 runtime-built URL
        expect(["/Camera/Detections", "/api/missing", "/api/unused"]).not.toContain(raw);    // EC-75 case, unmatched sides
      }
    } finally { store.close(); }
  });

  it("lists unmatched sides as entry and exit points", async () => {
    const { store } = await indexFixture("f9_bridges");
    try {
      const entry = store.listFacts("entry_points").map((f) => f.value);
      const exit = store.listFacts("exit_points").map((f) => f.value);
      expect(entry.some((v) => v.startsWith("/api/unused"))).toBe(true);
      expect(entry.some((v) => v.startsWith("/cmd_vel"))).toBe(true);
      expect(exit.some((v) => v.startsWith("/api/missing"))).toBe(true);
      expect(exit.some((v) => v.startsWith("/Camera/Detections"))).toBe(true);
    } finally { store.close(); }
  });

  it("PG-5 impact travels across a bridge", async () => {
    const { store } = await indexFixture("f9_bridges");
    try {
      const rf = findSymbol(store, "receive_frame")[0]!;
      const r = impactReport(store, rf.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.some((h) => h.node.qualifiedName === "send" && h.pathConfidence === "probable" && h.via.kind === "bridges_to")).toBe(true);
    } finally { store.close(); }
  });
});
