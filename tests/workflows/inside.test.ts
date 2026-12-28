import { describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CODE_LANGUAGES, indexWorkspace } from "../../src/application/index.js";
import { guideInside, type GuideInside } from "../../src/application/guide.js";
import { flat, inWords, type Bit, type InsideStep } from "../../src/application/inside.js";
import { GraphStore } from "../../src/graph/store.js";
// @ts-expect-error plain JS module of the viewer
import { flatten, relations } from "../../viewer/src/inside.js";

const say = (b: Bit[]) => b.map((x) => (typeof x === "string" ? x : x.code)).join("");
/** The steps as an indented list, the way a person reads them. */
const told = (steps: InsideStep[], d = 0): string[] => steps.flatMap((s) => [`${"  ".repeat(d)}${s.n} ${say(s.say)}`, ...s.arms.flatMap((a) => [...(a.title ? [`${"  ".repeat(d)}~ ${say(a.title)}`] : []), ...told(a.steps, d + 1)])]);
async function project(files: Record<string, string>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-inside-")); const root = path.join(dir, "project"); const indexFile = path.join(dir, "index.db");
  const write = async (p: string, t: string) => { const f = path.join(root, p); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, t); }; for (const [p, t] of Object.entries(files)) await write(p, t); await indexWorkspace(root, { indexFile });
  const inside = async (name: string, at?: string): Promise<GuideInside> => { const s = await GraphStore.open(indexFile); try { const n = s.findNodes({ name }).find((x) => ["function", "method", "module_code"].includes(x.kind) && (!at || x.anchor?.path === at))!; return (await guideInside(s, CODE_LANGUAGES, root, `n:${n.id}`))!; } finally { s.db.close(); } };
  return { root, indexFile, write, inside };
}

const DRIVE = `from b import clamp

def drive(robot, speeds, limit=3.0):
    """Drives the robot."""
    total = 0
    if robot is None:
        raise ValueError("no robot")
    elif not speeds:
        return None
    else:
        total += 1
    for i, s in enumerate(speeds):
        v = clamp(s, -limit, limit)  # never too fast
        if v == 0:
            continue
        try:
            robot.send(v)
        except IOError as e:
            break
        finally:
            total += v
    # a robot that stands still is fine too
    while total > 10 and total != 3:
        total = total - 1
    mean = total / 2 if total else 0
    return mean
`;
const B = 'def clamp(v, lo, hi):\n    """Keeps a value inside two limits."""\n    return max(lo, min(v, hi))\n';

describe("the inside of a function in plain words", () => {
  it("tells every step in order, with checks, loops and failures as ways to go", async () => {
    const r = await (await project({ "a.py": DRIVE, "b.py": B })).inside("drive");
    expect(told(r.steps)).toEqual([
      "1 Sets total to 0", "2 If robot is missing", "  3 Stops with an error: ValueError “no robot”", "~ Otherwise, if speeds is empty, zero or false", "  4 Ends here and gives back nothing", "~ Otherwise", "  5 Adds 1 to total",
      "6 For each s in speeds, counting with i", "  7 Runs clamp and keeps the result as v", "  8 If v is 0", "    9 Goes to the next round", "  10 Tries this, because it can fail", "    11 Runs send on robot", "  ~ If that fails with IOError", "    12 Leaves the loop", "  ~ In every case, at the end", "    13 Adds v to total",
      "14 As long as total is more than 10 and total is not 3", "  15 Sets total to total - 1", "16 Sets mean to total / 2 if total is not empty, zero or false, otherwise 0", "17 Gives back mean"]);
    expect(r.total).toBe(17); expect(r.notes).toEqual([]); const all = flatten(r.steps).map((x: { s: InsideStep }) => x.s) as InsideStep[];
    expect(all[6]).toMatchObject({ comment: "never too fast", code: "v = clamp(s, -limit, limit)", line: 13, calls: [{ name: "clamp", note: "Keeps a value inside two limits.", sure: true }] }); expect(all[13]!.comment).toBe("a robot that stands still is fine too");
    expect(r.inputs.map((i) => [i.name, i.usedBy])).toEqual([["robot", [2, 11]], ["speeds", [2, 6]], ["limit", [7]]]);
  });
  it("says which steps rely on a step, also through others, and which a new value cuts off", async () => {
    const r = await (await project({ "a.py": "def f(a):\n    x = a\n    y = x + 1\n    x = 5\n    z = x\n    if y:\n        print(a)\n    return z\n" })).inside("f");
    const to = (n: number) => [...relations(r, n).to.keys()].sort((a: number, b: number) => a - b); expect(to(1)).toEqual([2, 5, 6]); expect(to(3)).toEqual([4, 7]); expect([...relations(r, 2).from]).toEqual([[1, ["x"]]]);
  });
  it("a value that is changed bit by bit still counts, and a value kept on the object names who else uses it", async () => {
    const p = await project({ "n.py": "from rclpy.node import Node\n\nclass Avoid(Node):\n    def __init__(self):\n        super().__init__('avoid')\n        self.pub = self.create_publisher(Twist, '/cmd_vel', 10)\n        self.sub = self.create_subscription(Scan, '/scan', self.on_scan, 10)\n        self.timer = self.create_timer(0.1, self.tick)\n        self.near = None\n\n    def on_scan(self, msg):\n        self.near = min(msg.ranges)\n\n    def tick(self):\n        cmd = Twist()\n        cmd.linear.x = 0.2\n        self.pub.publish(cmd)\n",
      "m.cpp": "struct M {\n  double last_;\n  void tick() {\n    Twist t;\n    t.linear.x = 1.0;\n    pub_->publish(t);\n  }\n  void cb(double v) { last_ = v; }\n  double get() { return last_; }\n};\n" });
    expect(told((await p.inside("__init__")).steps)).toEqual(["1 Sets up what this is built on first, with the name avoid", "2 Gets ready to send messages on the topic /cmd_vel, kept as self.pub", "3 Listens for messages on the topic /scan, and runs on_scan for each one, kept as self.sub", "4 Runs tick again and again, every 0.1 seconds, kept as self.timer", "5 Sets self.near to None"]);
    const py = await p.inside("tick", "n.py"); expect(told(py.steps)).toEqual(["1 Makes cmd, a new Twist", "2 Sets cmd.linear.x to 0.2", "3 Sends cmd out through self.pub"]); expect([...relations(py, 1).to.keys()]).toEqual([2, 3]); expect([...relations(py, 2).to.keys()]).toEqual([3]);
    const near = (await p.inside("on_scan")).steps[0]!.kept!; expect(near.name).toBe("self.near"); expect(near.usedBy.map((x) => [x.name, x.sure])).toEqual([["Avoid.__init__", false]]);
    const cpp = await p.inside("tick", "m.cpp"); expect([...relations(cpp, 1).to.keys()]).toEqual([2, 3]); expect((await p.inside("cb")).steps[0]!.kept!.usedBy.map((x) => x.name)).toEqual(["M.get"]);
  });
  it("works the same for languages with braces, and a break in a switch does not leave the loop", async () => {
    const r = await (await project({ "c.ts": 'export async function load(url: string, tries = 3) {\n  let out: number[] = [];\n  for (let i = 0; i < tries; i++) {\n    const r = await fetch(url);\n    if (!r.ok) { continue; }\n    else if (tries) out.push(1);\n    else { out = [2]; }\n    switch (r.status) { case 200: out = await r.json(); break; default: throw new Error("bad"); }\n  }\n  return out.length ? out : null;\n}\n' })).inside("load");
    expect(told(r.steps)).toEqual(["1 Starts out empty", "2 Repeats, counting i from 0, as long as i is less than tries", "  3 Gets r from fetch", "  4 If r.ok is not true", "    5 Goes to the next round", "  ~ Otherwise, if tries has a value", "    6 Runs push on out", "  ~ Otherwise", "    7 Sets out to [2]", "  8 Looks at r.status and chooses", "  ~ When it is 200", "    9 Gets out from r.json", "    10 Done with this case", "  ~ In any other case", "    11 Stops with an error: Error “bad”", "12 Gives back out if out.length has a value, otherwise null"]);
    // every way from step 6 to the end puts something else in `out` first, or stops with an error
    expect([...relations(r, 6).to.keys()]).toEqual([]); expect([...relations(r, 9).to.keys()].sort((a, b) => a - b)).toEqual([6, 12]); // 6: in the next round
  });
  it("shows no code of a file of keys, and says so when the file changed after it was read", async () => {
    const p = await project({ "a.py": DRIVE, "b.py": B, "credentials.py": "def key():\n    token = 'hunter2'\n    return token\n" }); const k = await p.inside("key");
    expect(JSON.stringify(k)).not.toContain("hunter2"); await p.write("a.py", "\n\n" + DRIVE); const r = await p.inside("drive"); expect(r.notes.join(" ")).toMatch(/changed after Skein read it/);
  });
  it("marks the steps that changed since the last look", async () => {
    const p = await project({ "b.py": "def f(a):\n    x = 1\n    return a + x\n" }); await p.write("b.py", "def f(a):\n    x = 2\n    return a + x\n"); await indexWorkspace(p.root, { indexFile: p.indexFile }); expect((await p.inside("f")).steps.map((s) => s.changed)).toEqual([true, false]);
  });
  it("finds the steps again when a file was read again with the same content", async () => {
    const p = await project({ "b.py": B }); expect((await p.inside("clamp")).total).toBe(1); const s = await GraphStore.open(p.indexFile); s.db.exec("DELETE FROM edges WHERE kind IN ('flows_to','reads_local','writes_local'); DELETE FROM nodes WHERE kind IN ('statement','branch','loop','exit','parameter','local')"); s.db.close(); expect((await p.inside("clamp")).total).toBe(1);
  });
});

describe("conditions in words", () => {
  it.each([
    ["not speeds", "python", "speeds is empty, zero or false"], ["!items", "typescript", "items has no value, or is zero or false"], ["!done", "java", "done is not true"], ["a in b", "python", "a is in b"], ["not (a == b)", "python", "a is not b"], ["x != nil", "go", "x has a value"], ["isinstance(a, B)", "python", "a is a B"], ["a >= 1 || b", "c", "a is at least 1 or b has a value"],
    ["(a && b)", "java", "a is true and b is true"], ["rclcpp::ok()", "cpp", "the robot system is running"], ["not rospy.is_shutdown()", "python", "the robot system is running"], ['[ -z "$1" ]', "shell", "$1 is empty"], ['[[ "$a" -gt 3 ]]', "shell", "$a is more than 3"], ["! make", "shell", "make does not work"], ["f(a < b)", "c", "f(a < b) has a value"], ["p->next", "c", "p->next has a value"], ['s == "a and b"', "python", 's is "a and b"'],
  ])("%s (%s)", (c, l, w) => { expect(say(inWords(c, l))).toBe(w); });
  it("stays fast on hostile text", () => {
    const t0 = performance.now(); for (const x of ["(".repeat(5000), "not ".repeat(3000) + "a", "a and ".repeat(3000) + "a", "[ ".repeat(3000), '"'.repeat(5001), "a.".repeat(3000), "<".repeat(5000), "a ? ".repeat(2000)]) for (const l of ["python", "typescript", "shell"]) { flat(x); inWords(x, l); } expect(performance.now() - t0).toBeLessThan(1500);
  });
});
