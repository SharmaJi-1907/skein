import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { CODE_LANGUAGES, indexWorkspace } from "../../src/application/index.js";
import { setReviewed } from "../../src/application/changes.js";
import { codeCard, projectOverview } from "../../src/application/explain.js";
import { changesText, guide, type GuideCard, type GuideChanges, type GuideMap, type GuideTourStep } from "../../src/application/guide.js";
import { level3Slice, nodeDetail } from "../../src/application/query.js";
import { nameSays } from "../../src/application/words.js";
import { runCli } from "../../src/cli/index.js";
import { GraphStore } from "../../src/graph/store.js";

/** Bugs found on 2026-12-26 by using Skein on small projects made to trip it. One test per bug. */
async function project(files: Record<string, string>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-test-")); const root = path.join(dir, "p"); const indexFile = path.join(dir, "index.db"); await fs.mkdir(root);
  const write = async (more: Record<string, string | null>) => { for (const [p, t] of Object.entries(more)) { const f = path.join(root, p); if (t === null) await fs.rm(f); else { await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, t); } } };
  await write(files);
  const use = async <T>(fn: (s: GraphStore) => T | Promise<T>, opts = {}): Promise<T> => { await indexWorkspace(root, { indexFile, ...opts }); const s = await GraphStore.open(indexFile); try { return await fn(s); } finally { s.close(); } };
  /** Index, then edit, then what changed. */
  const after = async (edit: Record<string, string | null>) => { await use(() => 0); await write(edit); return use(changes); };
  return { root, indexFile, write, use, after };
}
const changes = (s: GraphStore) => guide(s, CODE_LANGUAGES, { ask: "changes" }) as GuideChanges;
const card = (s: GraphStore, ref: string) => guide(s, CODE_LANGUAGES, { ask: "card", ref }) as GuideCard;
const map = (s: GraphStore, ref: string, more = {}) => guide(s, CODE_LANGUAGES, { ask: "map", ref, ...more }) as GuideMap;
const id = (s: GraphStore, name: string) => s.findNodes({ name }).find((n) => n.kind !== "file")!.id;
const warnings = (c: GuideChanges) => c.files.flatMap((f) => f.units).map((u) => u.warning).filter(Boolean).join("\n");

describe("what changed: who is left without the code", () => {
  it("a deleted Python file that is still imported", async () => {
    const p = await project({ "pkg/a.py": "def alpha():\n    return 1\n", "pkg/c.py": "X = 1\n", "main.py": "from pkg.a import alpha\n\n\ndef use():\n    return alpha()\n" });
    const c = await p.after({ "pkg/a.py": null }); expect(warnings(c)).toMatch(/main\.py line \d+.* still uses? alpha\. That will probably fail/); expect(c.reaches.map((r) => r.name)).toContain("use"); expect(c.summary).not.toContain("found no other code");
  });
  it("a removed function whose name another function also has, and a move without fixing the importer", async () => {
    const p = await project({ "a.py": "def load():\n    return 1\n\n\ndef keep():\n    return 2\n", "b.py": "def load():\n    return 3\n", "main.py": "import a\nfrom a import load\n\n\ndef run():\n    return load() + a.load()\n" });
    expect(warnings(await p.after({ "a.py": "def keep():\n    return 2\n" }))).toMatch(/main\.py line 6.* still uses? load/);
    const q = await project({ "pkg/a.py": "def alpha():\n    return 1\n", "main.py": "from pkg.a import alpha\n\n\ndef use():\n    return alpha()\n" });
    expect(warnings(await q.after({ "pkg/a.py": null, "pkg/b.py": "def alpha():\n    return 1\n" }))).toContain("main.py");
  });
  it("no alarm once the importer is fixed", async () => {
    const p = await project({ "a.py": "def alpha():\n    return 1\n", "main.py": "from a import alpha\n\n\ndef use():\n    return alpha()\n" });
    const c = await p.after({ "a.py": null, "b.py": "def alpha():\n    return 1\n", "main.py": "from b import alpha\n\n\ndef use():\n    return alpha()\n" }); expect(warnings(c)).toBe("");
  });
  it("a name that only looks the same is no warning, and capitals count", async () => {
    const p = await project({ "cache.py": "class Cache:\n    def get(self, k):\n        return k\n\n    def save(self):\n        return 1\n\n    def other(self):\n        return 2\n", "app.py": "def conf(options, thing):\n    thing.Save()\n    return options.get('x')\n" });
    const c = await p.after({ "cache.py": "class Cache:\n    def other(self):\n        return 2\n" }); expect(warnings(c)).toBe(""); expect(JSON.stringify(c)).toContain("could not tell if this one was meant"); expect(JSON.stringify(c)).not.toContain("Save");
  });
  it("shared values: changed and removed", async () => {
    const files = { "c.py": "LIMIT = 5\n\n\ndef f():\n    return LIMIT\n" }; const p = await project(files);
    expect((await p.after({ "c.py": files["c.py"].replace("5", "9") })).reaches.map((r) => r.name)).toEqual(["f"]);
    expect(warnings(await (await project(files)).after({ "c.py": "def f():\n    return LIMIT\n" }))).toMatch(/still uses LIMIT/);
  });
  it("a removed file that JavaScript files still import", async () => {
    const p = await project({ "a.js": "export const x = 1;\n", "side.js": "console.log(1);\n", "main.js": "import './side.js';\nimport { x } from './a.js';\nexport function f() { return x; }\n" });
    expect(warnings(await p.after({ "side.js": null }))).toMatch(/main\.js still uses this file/);
  });
  it("an old index without the list of users does not call every value new", async () => {
    const p = await project({ "a.py": "A = 1\n\n\ndef f():\n    return A\n" });
    await p.use((s) => { for (const r of s.db.prepare("SELECT path, base_units u FROM review").all() as { path: string; u: string | null }[]) if (r.u) s.db.prepare("UPDATE review SET base_units = ? WHERE path = ?").run(JSON.stringify((JSON.parse(r.u) as { units: { kind: string }[] }).units.filter((x) => x.kind !== "global")), r.path); });
    await p.write({ "a.py": "A = 1\n\n\ndef f():\n    return A + 1\n" }); expect((await p.use(changes)).files[0]!.units.map((u) => [u.name, u.change])).toEqual([["f", "changed"]]);
  });
});

describe("what changed: the point of comparison", () => {
  it("a click approves only what the list showed", async () => {
    const p = await project({ "a.py": "def f():\n    return 1\n" }); const seen = (await p.after({ "a.py": "def f():\n    return 2\n" })).version;
    await p.write({ "a.py": "def f(x):\n    return 2\n" }); await p.use((s) => { expect(setReviewed(s, seen).stale).toBe(true); const c = changes(s); expect(c.files.length).toBe(1); expect(setReviewed(s, c.version).stale).toBe(false); expect(changes(s).files).toEqual([]); });
  });
  it("--reset keeps it, and a first look says that it is one", async () => {
    const p = await project({ "a.py": "def f():\n    return 1\n" }); expect((await p.use(changes)).summary).toContain("no earlier point");
    await p.write({ "a.py": "def f():\n    return 2\n" }); expect((await p.use(changes, { reset: true })).files.map((f) => f.path)).toEqual(["a.py"]); await p.use((s) => setReviewed(s)); expect((await p.use(changes)).summary).toBe("Nothing changed since you last looked.");
  });
  it("edits that show nothing say so, and a file that became unreadable is listed", async () => {
    const p = await project({ "a.py": "def f():\n    return 1\n" }); expect(changesText(await p.after({ "a.py": "def f():\r\n    return 1\r\n" }))).toContain("a.py: changed, only blank lines");
    await fs.writeFile(path.join(p.root, "a.py"), Buffer.from([0, 1, 2, 0, 255, 0, 7])); expect((await p.use(changes)).files.map((f) => f.path)).toEqual(["a.py"]);
  });
  it("overloads and a getter with its setter keep their own lines", async () => {
    const fields = Array.from({ length: 20 }, (_, i) => `  int f${i};`).join("\n"); const java = `class A {\n  void put(int a) { }\n${fields}\n  void put(int a, int b) { }\n}\n`;
    expect((await (await project({ "A.java": java })).after({ "A.java": java.replace("int f9;", "long f9;") })).files[0]!.units.map((u) => u.name)).toEqual(["A"]);
    const py = "class Box:\n    @property\n    def size(self):\n        return self._s\n\n    x = 1\n\n    @size.setter\n    def size(self, v):\n        self._s = v\n";
    expect((await (await project({ "b.py": py })).after({ "b.py": py.replace("return self._s", "return self._s + 1") })).files[0]!.units.map((u) => u.name)).toEqual(["Box.size"]);
  });
});

describe("explaining", () => {
  it("what could break, asked about a file, marks functions inside another file", async () => {
    const p = await project({ "store.py": "def save(x):\n    return x\n", "web.py": "from store import save\n\n\ndef buy(x):\n    return save(x)\n\n\ndef idle():\n    return 0\n" });
    await p.use((s) => { const m = map(s, "f:web.py", { impactOf: "f:store.py" }); expect(m.nodes.filter((n) => n.affected).map((n) => n.name)).toEqual(["buy"]); });
  });
  it("a function inside a function can be opened and selected", async () => {
    const p = await project({ "a.py": "def outer(x):\n    def inner_helper(y):\n        return y\n    return inner_helper(x)\n" });
    await p.use((s) => { const ref = `n:${id(s, "inner_helper")}`; const m = guide(s, CODE_LANGUAGES, { ask: "find", show: ref }) as GuideMap; expect(m.select).toBe(ref); expect(m.links).toContainEqual(expect.objectContaining({ to: ref })); });
  });
  it("having looked at the steps of a function changes nothing else", async () => {
    const p = await project({ "a.py": "def outer(x):\n    y = x\n    return y\n" });
    await p.use(async (s) => { const o = id(s, "outer"); const before = [JSON.stringify(card(s, `n:${o}`)), JSON.stringify(codeCard(s, o)), JSON.stringify(map(s, `n:${o}`))]; await level3Slice(s, p.root, o); expect([JSON.stringify(card(s, `n:${o}`)), JSON.stringify(codeCard(s, o)), JSON.stringify(map(s, `n:${o}`))]).toEqual(before); });
  });
  it("settings with a default, or set by the system, are not asked for", async () => {
    const p = await project({ "a.py": 'import os\nA = os.environ.get("PORT", "8080")\nB = os.environ.get("HOME")\nC = os.environ["API_KEY_ID"]\nD = os.environ.get("MODE") or "x"\nE = os.environ.get("ZONE")\n', "b.js": 'const l = process.env.LEVEL ?? "info";\nconst m = process.env.OTHER || 1;\nconst n = process.env.NEEDED;\n' });
    await p.use((s) => { expect(projectOverview(s, CODE_LANGUAGES).missingConfig.sort()).toEqual(["API_KEY_ID", "NEEDED", "ZONE"]); });
  });
  it("a file that cannot be read, or not completely, says so", async () => {
    const p = await project({ "a.py": "def f():\n    return 1\n", "bad.py": "def g(:\n    return (\n" }); await fs.writeFile(path.join(p.root, "blob.py"), Buffer.from([0, 1, 2, 0, 255, 0, 7]));
    await p.use((s) => { expect(card(s, "f:blob.py").say.text).toBe("Skein could not read this file"); expect(card(s, "f:blob.py").unsure[0]).toContain("could not read"); expect(card(s, "f:bad.py").unsure.join()).toContain("could not be read"); });
  });
  it("guesses say so in lists, scripts are where a project of scripts starts, and an empty folder is not a library", async () => {
    await (await project({ "web.py": "def a():\n    return 1\n", "x.py": "def b():\n    return 1\n" })).use((s) => { expect(card(s, "").sections.find((x) => x.title === "The parts")!.items.find((i) => i.name === "web.py")!.note).toMatch(/^Probably: /); });
    await (await project({ "scripts/deploy.py": 'def go():\n    return 1\n\n\nif __name__ == "__main__":\n    go()\n' })).use((s) => { expect(card(s, "").points.join()).toContain("It starts in scripts/deploy.py"); });
    await (await project({ "notes.md": "# Notes\n" })).use((s) => { expect(card(s, "").say.text).toBe("No program code was found in this folder"); expect(JSON.stringify(card(s, ""))).not.toContain("library that other"); expect((guide(s, CODE_LANGUAGES, { ask: "tour" }) as { steps: GuideTourStep[] }).steps).toEqual([]); });
  });
  it("small words and line counts", async () => {
    expect(nameSays("waitFor", "function")).toBe("Waits for something"); expect(nameSays("waitForUser", "function")).toBe("Waits for user"); expect(nameSays("log_in", "function")).toBe("Signs someone in"); expect(nameSays("isNaN", "function")).toBe("Answers yes or no: is NaN?");
    await (await project({ "a.py": "x = 1\n", "b.py": "x = 1" })).use((s) => { for (const f of ["a.py", "b.py"]) expect(card(s, `f:${f}`).points[0]).toBe(`${f}, 1 line of Python`); });
  });
});

describe("secrets", () => {
  it("nothing written in a file of keys is stored, whatever its language", async () => {
    const p = await project({ "credentials.py": 'PASSWORD = "SEKRET-1"\n\n\ndef login():\n    return connect("SEKRET-2")\n', "credentials.js": 'export const PASSWORD = "SEKRET-3";\n', "secrets.yaml": "token: SEKRET-4\n", "package.json": '{"name":"x","scripts":{"start":"API_TOKEN=SEKRET-5 node app.js"}}', "app.js": "console.log(1);\n" });
    await p.use(async (s) => { const d = await nodeDetail(s, p.root, id(s, "login"), true); expect(JSON.stringify(d)).not.toContain("SEKRET"); expect(JSON.stringify(await level3Slice(s, p.root, id(s, "login")))).not.toContain("SEKRET"); expect(JSON.stringify(await nodeDetail(s, p.root, s.fileNode("secrets.yaml")!.id, true))).not.toContain("SEKRET"); });
    const raw = Buffer.concat(await Promise.all([p.indexFile, `${p.indexFile}-wal`].map((f) => fs.readFile(f).catch(() => Buffer.alloc(0))))); expect(raw.includes("SEKRET")).toBe(false);
  });
});

describe("one count of code files", () => {
  it("empty files are left out of the sentence and of the list alike", async () => {
    const p = await project({ "pkg/__init__.py": "", "pkg/a.py": "def f():\n    return 1\n", "b.py": "X = 1\n" });
    await p.use((s) => { const c = card(s, ""); expect(c.say.text).toMatch(/^2 code files in /); expect(c.points[0]).toMatch(/^2 code files with /); });
  });
});

describe("command line", () => {
  const run = async (args: string[]) => { let err = ""; const w = process.stderr.write.bind(process.stderr), o = process.stdout.write.bind(process.stdout); process.stderr.write = ((s: string) => { err += s; return true; }) as never; process.stdout.write = (() => true) as never; try { return { code: await runCli(args), err }; } finally { process.stderr.write = w; process.stdout.write = o; } };
  it("a mistyped option is an error, --name=value works, a missing value is an error", async () => {
    const p = await project({ "a.py": "def f():\n    return 1\n" });
    expect(await run(["changes", p.root, "--review"])).toMatchObject({ code: 2, err: expect.stringContaining("unknown option --review") }); expect((await run(["impact", "f", p.root, "--depth"])).err).toContain("--depth needs a value"); expect((await run(["view", p.root, "--port=x"])).err).toContain("whole number");
    await run(["index", p.root]); expect((await run(["find", "f", p.root, "--limit=1"])).code).toBe(0);
  });
  it("a path that does not exist is not taken for a name", async () => { expect(await run(["explain", "./no/such/path"])).toMatchObject({ code: 1, err: expect.stringContaining("path not found") }); });
});
