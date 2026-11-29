import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { matches, type Side } from "../../src/bridges/index.js";
import { configSides, executableSources, launchNodeCalls, launchNodes, remapPairs, stringLiterals, tableSides, tagAttrValues } from "../../src/bridges/text.js";
import { collectEntryExit } from "../../src/facts/entries.js";
import { indexFixture } from "../helpers.js";

/**
 * Security audit 2: denial of service by analysed text. Route and topic wildcards were compiled to backtracking regular
 * expressions, and several whole-file scans restarted at every unclosed opener (`Node(`, `model {`, `<node`, ...), so a
 * few hundred KB of hostile text took minutes or never finished. Each hostile input below must now finish well under the
 * bound; the positive cases prove the matchers and scanners still find what they found before.
 */

const BOUND_MS = 1500;
function timed<T>(fn: () => T): T {
  const t = performance.now();
  const r = fn();
  expect(performance.now() - t).toBeLessThan(BOUND_MS);
  return r;
}

function side(role: "provider" | "consumer", kind: Side["kind"], identifier: string, extra: Partial<Side> = {}): Side {
  return { kind, role, identifier, method: kind === "http" ? null : "topic", unitId: role, file: `${role}.py`, line: 1, unit: role, framework: "test", ...extra };
}
const route = (r: string, p: string, ci = false) => matches(side("provider", "http", r, ci ? { ci } : {}), side("consumer", "http", p));
const topic = (bus: string, sub: string, pub: string) => matches(side("provider", "queue", pub, { bus }), side("consumer", "queue", sub, { bus }));

describe("security audit 2: route and topic matching is linear", () => {
  it("a route of many <path:> parameters against a long near-miss path (was: never finished)", () => {
    const r = Array.from({ length: 12 }, (_, i) => `/<path:p${i}>`).join("") + "/zz";
    expect(timed(() => route(r, "/a".repeat(60)))).toBe(false);
    expect(timed(() => route(r, "/a".repeat(60), true))).toBe(false);
    const big = Array.from({ length: 200 }, (_, i) => `/<path:p${i}>`).join("") + "/zz";
    expect(timed(() => route(big, "/a".repeat(1000)))).toBe(false);
    expect(timed(() => route(r, "/a".repeat(11) + "/a/zz"))).toBe(true);
  });

  it("a Redis glob of many stars against a long channel (was: exponential)", () => {
    const g = "a*".repeat(99) + "b";
    expect(timed(() => topic("redis", g, "a".repeat(199)))).toBe(false);
    expect(timed(() => topic("redis", g, "a".repeat(198) + "b"))).toBe(true);
  });

  it("an MQTT filter of many `+` and a NATS subject of many `>` against long topics", () => {
    expect(timed(() => topic("mqtt", "+".repeat(100) + "x", "b".repeat(199)))).toBe(false);
    expect(timed(() => topic("nats", "a." + ">.".repeat(90) + "b", "a." + "x.".repeat(95) + "c"))).toBe(false);
  });

  it("identifiers over 2 KB are never matched by pattern", () => {
    expect(timed(() => route("/x/<path:p>", "/x/" + "a".repeat(5000)))).toBe(false);
  });

  it("still matches the legitimate shapes", () => {
    expect(route("/files/<path:rest>", "/files/a/b/c.txt")).toBe(true);    // Flask/Django <path:x> spans segments
    expect(route("/files/<path:rest>", "/files")).toBe(false);
    expect(route("/users/<int:id>", "/users/42")).toBe(true);
    expect(route("/users/<int:id>", "/users/42/x")).toBe(false);
    expect(route("/api/users/:id", "/api/users/7")).toBe(true);             // Express
    expect(route("/api/users/:id", "/api/users/7/posts")).toBe(false);
    expect(route("/items/{item_id}", "/items/42")).toBe(true);              // FastAPI
    expect(route("/items/{item_id}.json", "/items/42.json")).toBe(true);
    expect(route("/items/{item_id}", "/items/")).toBe(false);
    expect(route("/Api/Values", "/api/values", true)).toBe(true);          // ASP.NET is case-insensitive
    expect(route("/Api/Values", "/api/values")).toBe(false);
    expect(route("/v1.0/x", "/v1x0/x")).toBe(false);                        // "." is literal
    expect(topic("redis", "news.*", "news.sport")).toBe(true);
    expect(topic("redis", "news.?", "news.a")).toBe(true);
    expect(topic("redis", "news.*", "weather.today")).toBe(false);
    expect(topic("nats", "a.*.c", "a.b.c")).toBe(true);
    expect(topic("nats", "a.*.c", "a.b.x.c")).toBe(false);
    expect(topic("nats", "a.>", "a.b.c")).toBe(true);
    expect(topic("nats", "a.>", "a")).toBe(false);
    expect(topic("mqtt", "sensors/+/temp", "sensors/k1/temp")).toBe(true);
    expect(topic("mqtt", "sensors/#", "sensors/k1/temp")).toBe(true);
    expect(topic("mqtt", "sensors/+/temp", "sensors/a/b/temp")).toBe(false);
  });
});

describe("security audit 2: whole-file scans are bounded", () => {
  it("ROS 2 launch.py: 240 KB of unclosed `Node(` (was: 64 s)", () => {
    const text = "Node(\n".repeat(40_000);
    timed(() => launchNodes("x_launch.py", text));
    timed(() => collectEntryExit(new Map(), new Map([["x_launch.py", text]])));
    const nested = "Node(".repeat(40_000) + ")".repeat(40_000);
    timed(() => launchNodeCalls(nested));
    timed(() => launchNodeCalls("Node('" + "\\'Node(".repeat(30_000)));
  });

  it("launch.py still yields each Node(...) with its remappings", () => {
    const text = `from launch_ros.actions import Node
def generate_launch_description():
    return LaunchDescription([
        # don't forget the camera
        Node(package='cam', executable='driver', remappings=[('image', '/camera/image_raw')]),
        Node(package="nav", executable="planner", parameters=[{"x": "(1"}]),
    ])
`;
    expect(launchNodes("bringup_launch.py", text).map((n) => [n.pkg, n.exec, n.remaps, n.line])).toEqual([
      ["cam", "driver", [["image", "/camera/image_raw"]], 5],
      ["nav", "planner", [], 6],
    ]);
    expect(launchNodeCalls("Node(a, Node(b), 'x)') tail").map(([at, body]) => [at, body])).toEqual([[0, "a, Node(b), 'x)'"], [8, "b"]]);
  });

  it("ROS launch XML: unclosed `<node` and `<remap` tags (was: 6 s)", () => {
    timed(() => launchNodes("a.launch", "<node \n".repeat(40_000)));
    timed(() => launchNodes("a.launch", "<node>\n".repeat(40_000)));
    timed(() => collectEntryExit(new Map(), new Map([["a.launch", "<node \n".repeat(40_000)]])));
    const remaps = '<launch><node pkg="p" type="t"><remap ' + 'from="a" '.repeat(20_000) + "</node></launch>";
    timed(() => launchNodes("a.launch", remaps));
    timed(() => remapPairs("<remap " + 'from="a" to="" '.repeat(20_000), true));
  });

  it("launch XML still yields nodes and remappings", () => {
    const xml = `<launch>
  <node pkg="cam" type="driver" name="c"><remap from="image" to="/camera/image_raw"/></node>
  <node pkg="nav" type="planner"/>
</launch>`;
    expect(launchNodes("a.launch", xml).map((n) => [n.pkg, n.exec, n.remaps, n.line])).toEqual([["cam", "driver", [["image", "/camera/image_raw"]], 2], ["nav", "planner", [], 3]]);
  });

  it("Prisma: 400 KB of unclosed `model a {` (was: 4 s)", () => {
    timed(() => tableSides("schema.prisma", "model a {\n".repeat(40_000)));
    const ok = tableSides("schema.prisma", 'model User {\n  id Int\n  @@map("users")\n}\nmodel Post {\n  id Int\n}\n');
    expect(ok.sides.map((s) => [s.identifier, s.line])).toEqual([["users", 1], ["Post", 5]]);
  });

  it("string literals, TypeORM options and Dockerfile ENV with no closing delimiter", () => {
    timed(() => tableSides("a.py", '"\\'.repeat(100_000)));
    timed(() => [...stringLiterals("`\\" + "`\\".repeat(100_000))]);
    timed(() => tableSides("a.ts", "@Entity({\n".repeat(30_000)));
    timed(() => configSides("Dockerfile", "ENV " + "a".repeat(200_000)));
    expect(tableSides("a.py", 'q = "SELECT id FROM users WHERE x = 1"\n').sides.map((s) => s.identifier)).toEqual(["users"]);
    expect(tableSides("a.ts", '@Entity({ schema: "s", name: "orders" })\nclass O {}\n').sides.map((s) => s.identifier)).toEqual(["orders"]);
    expect(configSides("Dockerfile", "ENV A=1 B_2=x\n").sides.map((s) => s.identifier)).toEqual(["A", "B_2"]);
  });

  it("CMake add_executable and setup.py entry points with no closer", () => {
    const texts = new Map([["pkg/package.xml", "<package><name>p</name></package>"], ["pkg/CMakeLists.txt", "add_executable(a b\n".repeat(20_000)], ["pkg/setup.py", "a".repeat(200_000)]]);
    expect(timed(() => executableSources("p", "a", texts))).toEqual([]);
    const ok = new Map([["pkg/package.xml", "<package><name>p</name></package>"], ["pkg/CMakeLists.txt", "add_executable(talker src/talker.cpp)\n"], ["pkg/src/talker.cpp", ""],
      ["pkg/setup.py", "entry_points={'console_scripts': ['listener = p.listener:main']}"], ["pkg/p/listener.py", ""]]);
    expect(executableSources("p", "talker", ok)).toEqual(["pkg/src/talker.cpp"]);
    expect(executableSources("p", "listener", ok)).toEqual(["pkg/p/listener.py"]);
  });

  it("AndroidManifest tags with no `>`", () => {
    timed(() => tagAttrValues("<activity \n".repeat(30_000), /<activity/g, 'android:name="'));
    timed(() => collectEntryExit(new Map(), new Map([["AndroidManifest.xml", '<receiver android:name="" '.repeat(20_000)]])));
    expect(tagAttrValues('<receiver android:name=".Boot"/><provider x="1" android:name="a.P">', /<(receiver|provider)\b/g, 'android:name="').map((m) => [m.tag, m.value])).toEqual([["receiver", ".Boot"], ["provider", "a.P"]]);
  });

  it("a GitHub workflow name on a line of blanks", () => {
    timed(() => collectEntryExit(new Map(), new Map([[".github/workflows/ci.yml", "name: a" + " ".repeat(200_000) + "b\non: push\n"]])));
    const facts = collectEntryExit(new Map(), new Map([[".github/workflows/ci.yml", 'name: "CI build"  \non: push\n']]));
    expect(facts.map((f) => f.value)).toEqual(["CI build (on push)"]);
  });

  it("indexing the audit's proofs of concept end to end stays fast", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-dos-"));
    try {
      const R = Array.from({ length: 12 }, (_, i) => `/<path:p${i}>`).join("");
      await fs.writeFile(path.join(dir, "app.py"), `from flask import Flask\nimport requests\napp = Flask(__name__)\n\n@app.route("${R}/zz")\ndef handler():\n    return "x"\n\ndef client():\n    return requests.get("${"/a".repeat(60)}")\n`);
      await fs.writeFile(path.join(dir, "x_launch.py"), "Node(\n".repeat(40_000));
      await fs.writeFile(path.join(dir, "schema.prisma"), "model a {\n".repeat(40_000));
      await fs.writeFile(path.join(dir, "a.launch"), "<node \n".repeat(40_000));
      await fs.writeFile(path.join(dir, "pyproject.toml"), "\n".repeat(200_000) + "[project]\ndependencies = [\n" + "dependencies = [\n".repeat(10_000));
      await fs.writeFile(path.join(dir, "platformio.ini"), "[env:a\n".repeat(30_000));
      await fs.writeFile(path.join(dir, "Dockerfile"), "COPY a /a\n".repeat(5_000) + "CMD python /a/x.py\n".repeat(5_000));
      const t = performance.now();
      const { store } = await indexFixture("dos", { root: dir, indexFile: path.join(dir, ".skein", "index.db") });
      try {
        expect(performance.now() - t).toBeLessThan(15_000);
        expect(store.listFacts("entry_points").filter((f) => f.key.startsWith("docker")).length).toBe(5_000);
      } finally { store.close(); }
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  }, 60_000);
});
