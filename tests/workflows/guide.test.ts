import { describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CODE_LANGUAGES, indexWorkspace } from "../../src/application/index.js";
import { changesSinceReview, diffLines, setReviewed } from "../../src/application/changes.js";
import { changesText, guide, type GuideCard, type GuideChanges, type GuideMap, type GuideTourStep } from "../../src/application/guide.js";
import { nameSays, roleOf } from "../../src/application/words.js";
import { GraphStore } from "../../src/graph/store.js";
// @ts-expect-error plain JS module of the viewer
import { arrange } from "../../viewer/src/guide-scene.js";

const FILES: Record<string, string> = {
  "README.md": "# Shop\n\nA tiny shop that sells socks.\n",
  "main.py": '"""Runs the shop."""\nfrom shop.web import buy\n\nif __name__ == "__main__":\n    buy(1)\n',
  "shop/__init__.py": "",
  "shop/web.py": "import requests\nfrom shop.store import save, first\n\n\ndef buy(item):\n    save(item)\n    first()\n    return requests.get('https://example.org')\n",
  "shop/store.py": "import json\n\n\n# Writes the item to disk.\ndef save(item):\n    return json.dumps(item)\n\n\ndef first():\n    return 1\n\n\nclass Basket:\n    def add_item(self, item):\n        return save(item)\n",
  "shop/a.py": "A = 1\n", "shop/b.py": "B = 1\n", "shop/c.py": "C = 1\n", "shop/d.py": "D = 1\n", "shop/e.py": "E = 1\n", "shop/f.py": "F = 1\n",
  "tests/test_web.py": "from shop.web import buy\n\n\ndef test_buy():\n    buy(2)\n",
  ".env": "TOKEN=very-secret-value\n",
};
async function shop(files = FILES) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-guide-")); const root = path.join(dir, "shop-project"); const indexFile = path.join(dir, "index.db");
  const write = async (more: Record<string, string | null>) => { for (const [p, t] of Object.entries(more)) { const f = path.join(root, p); if (t === null) await fs.rm(f); else { await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, t); } } };
  await write(files);
  const read = async () => { await indexWorkspace(root, { indexFile }); return GraphStore.open(indexFile); };
  return { write, read, indexFile };
}
const map = (s: GraphStore, ref = "", more = {}) => guide(s, CODE_LANGUAGES, { ask: "map", ref, ...more }) as GuideMap;
const card = (s: GraphStore, ref: string) => guide(s, CODE_LANGUAGES, { ask: "card", ref }) as GuideCard;
const id = (s: GraphStore, name: string) => `n:${s.findNodes({ name }).find((n) => n.kind !== "file")!.id}`;

describe("guide: maps", () => {
  it("shows the project as a few parts, tests apart, with where it starts", async () => {
    const s = await (await shop()).read();
    try {
      const m = map(s); const by = new Map(m.nodes.map((n) => [n.name, n]));
      expect(m.say).toEqual({ text: "A tiny shop that sells socks.", from: "comment" });
      expect(by.get("main.py")).toMatchObject({ kind: "file", start: true, layer: 0 }); expect(by.get("shop")).toMatchObject({ kind: "folder", files: 9 });
      expect(by.get("Tests")!.quiet).toBe(true); expect(by.get("requests")).toMatchObject({ kind: "library", say: { text: "Talks to other websites and services" } });
      expect(m.links).toContainEqual(expect.objectContaining({ from: "f:main.py", to: by.get("shop")!.ref })); expect(by.get("shop")!.layer).toBeGreaterThan(0);
    } finally { s.close(); }
  });
  it("every block can be reached again from its reference, down to a function, and every file has a way to it", async () => {
    const s = await (await shop()).read();
    try {
      for (const f of Object.keys(FILES)) { if (f === ".env") continue; const m = guide(s, CODE_LANGUAGES, { ask: "find", show: `f:${f}` }) as GuideMap; expect(m?.select, f).toBe(`f:${f}`); }
      const m = guide(s, CODE_LANGUAGES, { ask: "find", show: id(s, "add_item") }) as GuideMap; expect(m.crumbs.map((c) => c.name)).toEqual(["Project", "shop", "store.py", "Basket"]);
      // the editor's cursor
      expect((guide(s, CODE_LANGUAGES, { ask: "find", show: "at:shop/store.py:6" }) as GuideMap).select).toBe(id(s, "save"));
      const fn = map(s, id(s, "save")); expect(fn.nodes.filter((n) => n.place === "before").map((n) => n.name).sort()).toEqual(["Basket.add_item", "buy"]); expect(fn.nodes.some((n) => n.ref === "std:json")).toBe(true);
      expect(guide(s, CODE_LANGUAGES, { ask: "map", ref: "f:nope.py" })).toBeNull(); expect(guide(s, CODE_LANGUAGES, { ask: "card", ref: "n:nope" })).toBeNull(); expect(guide(s, CODE_LANGUAGES, { ask: "card", ref: "g:main:d:nope/" })).toBeNull();
    } finally { s.close(); }
  });
  it("a crowded folder keeps a few blocks and lists the others", async () => {
    const files: Record<string, string> = {}; for (let i = 0; i < 40; i++) files[`pkg/m${i}.py`] = `def f${i}():\n    return ${i}\n`;
    const s = await (await shop(files)).read();
    try { const m = map(s, "g:main:d:pkg/"); expect(m.nodes.filter((n) => n.place === "inner").length).toBe(16); expect(m.nodes.find((n) => n.kind === "more")!.items!.length).toBe(25); const f = m.nodes.find((n) => n.kind === "more")!.items![0]!.ref; expect((guide(s, CODE_LANGUAGES, { ask: "find", show: f }) as GuideMap).select).toBe(f); } finally { s.close(); }
  });
  it("marks what a change can reach", async () => {
    const s = await (await shop()).read();
    try { const m = map(s, "", { impactOf: id(s, "save") }); expect(m.nodes.find((n) => n.name === "main.py")!.affected).toBe(1); expect(m.nodes.find((n) => n.name === "Tests")!.affected).toBe(1); expect(m.nodes.find((n) => n.name === "Settings and documents")!.affected).toBe(0); } finally { s.close(); }
  });
});

describe("guide: words", () => {
  it("says where a sentence comes from: a comment, or a guess from the name", async () => {
    const s = await (await shop()).read();
    try {
      expect(card(s, id(s, "save")).say).toEqual({ text: "Writes the item to disk.", from: "comment" }); expect(card(s, id(s, "add_item")).say).toEqual({ text: "Adds item", from: "name" });
      const c = card(s, id(s, "save")); expect(c.risk!.text).toMatch(/^If this breaks, 3 other places in 3 files could break too\. 2 use it directly/); expect(c.risk!.tests).toContain("test_web.py"); expect(c.points).toContain("You give it: item"); expect(c.ai).toContain("shop/store.py:5");
      expect(card(s, "lib:requests").sections[1]!.items[0]).toMatchObject({ ref: "f:shop/web.py", note: "Uses get" }); expect(card(s, id(s, "test_buy")).risk!.text).toContain("Skein found nothing else");
      const t = (guide(s, CODE_LANGUAGES, { ask: "tour" }) as { steps: GuideTourStep[] }).steps; expect(t[1]).toMatchObject({ at: "", select: "f:main.py", title: "It starts here: main.py" }); for (const x of t) if (x.select) expect(map(s, x.at, { show: x.select }).select).toBe(x.select);
    } finally { s.close(); }
  });
  it("reads names, and stays silent when a name says nothing", () => {
    expect(nameSays("getUserByID", "function")).toBe("Gets user by ID"); expect(nameSays("is_valid", "function")).toBe("Answers yes or no: is valid?"); expect(nameSays("PaymentError", "class")).toBe("The error raised for: payment");
    for (const n of ["constructor", "toString", "hasOwnProperty", "__proto__", "x", "foo"]) expect(typeof (nameSays(n, "function") ?? "")).toBe("string"); expect(nameSays("foo", "function")).toBeNull(); expect(roleOf("utils.py")).toBe("Small helpers shared by other code"); expect(roleOf("zebra.py")).toBeNull();
  });
});

describe("guide: what changed", () => {
  it("lists new, changed and removed code, changed inputs, and untouched code that is affected", async () => {
    const p = await shop(); let s = await p.read(); expect((guide(s, CODE_LANGUAGES, { ask: "changes" }) as GuideChanges).files).toEqual([]); s.close();
    await p.write({ "shop/store.py": FILES["shop/store.py"]!.replace("def save(item):", "def save(item, where):").replace("def first():\n    return 1\n\n\n", ""), "shop/new.py": "def fresh():\n    return 1\n", "shop/f.py": null });
    s = await p.read();
    try {
      const c = guide(s, CODE_LANGUAGES, { ask: "changes" }) as GuideChanges; expect(c.files.map((f) => [f.path, f.change])).toEqual([["shop/f.py", "removed"], ["shop/new.py", "new"], ["shop/store.py", "changed"]]);
      const units = new Map(c.files.flatMap((f) => f.units).map((u) => [u.name, u])); expect(units.get("fresh")!.change).toBe("new"); expect(units.get("save")).toMatchObject({ change: "changed", text: "Inputs were (item), now (item, where). 1 line new or different, 1 old line gone" }); expect(units.get("save")!.warning).toContain("Check the 2 places");
      expect(units.get("first")).toMatchObject({ change: "removed", ref: null }); expect(units.has("Basket.add_item")).toBe(false);
      expect(c.reaches.map((r) => r.name).sort()).toEqual(["Basket.add_item", "buy"]); expect(map(s).nodes.find((n) => n.name === "shop")!.changed).toBe(2); expect(card(s, id(s, "save")).source!.changedLines).toEqual([5]); expect(changesText(c)).toContain("CHECK: ");
      setReviewed(s); expect((guide(s, CODE_LANGUAGES, { ask: "changes" }) as GuideChanges).files).toEqual([]);
    } finally { s.close(); }
  });
  it("survives an unchanged run and an engine upgrade, and undoing an edit clears it", async () => {
    const p = await shop(); (await p.read()).close(); await p.write({ "main.py": FILES["main.py"] + "print(1)\n" }); (await p.read()).close();
    let s = await p.read(); expect(changesSinceReview(s).files.map((f) => f.path)).toEqual(["main.py"]); s.db.exec("UPDATE parse_cache SET code = 'older engine'"); s.invalidateInputFingerprint(); s.close();
    s = await p.read(); expect(changesSinceReview(s).files.map((f) => f.path)).toEqual(["main.py"]); s.close();
    await p.write({ "main.py": FILES["main.py"]! }); s = await p.read(); expect(changesSinceReview(s).files).toEqual([]); s.close();
  });
  it("keeps no text and no line numbers of files that hold secrets", async () => {
    const p = await shop(); const s = await p.read();
    try { const r = s.db.prepare("SELECT hash, lines FROM review WHERE path = '.env'").get() as { hash: string; lines: unknown } | undefined; if (r) expect(r.lines).toBeNull(); expect(JSON.stringify(s.db.prepare("SELECT path, base_units FROM review").all())).not.toContain("very-secret"); } finally { s.close(); }
  });
  it("compares lines in order, blank lines aside", () => {
    const a = (...x: number[]) => Uint32Array.from(x); expect(diffLines(a(1, 2, 3), a(1, 9, 3, 0))).toMatchObject({ added: [2], removed: [2] }); expect(diffLines(a(1, 2), a(2, 1)).added.length).toBe(1); expect(diffLines(a(), a(5, 6))).toMatchObject({ added: [1, 2], removed: [] });
    const big = Uint32Array.from({ length: 5000 }, (_, i) => i + 1); const other = Uint32Array.from({ length: 5000 }, (_, i) => i + 90000); expect(diffLines(big, other)).toMatchObject({ approximate: true }); expect(diffLines(big, other).added.length).toBe(5000);
  });
});

describe("guide: places in the picture", () => {
  it("gives every block a place of its own", () => {
    const n = (ref: string, layer: number, quiet = false) => ({ ref, layer, quiet }); const nodes = [...Array.from({ length: 13 }, (_, i) => n(`a${i}`, i % 3)), ...Array.from({ length: 9 }, (_, i) => n(`b${i}`, 3)), n("t", 0, true), n("s", 0, true)];
    const pos = arrange(nodes, [{ from: "a0", to: "a1" }, { from: "a1", to: "b2" }]) as Map<string, { x: number; z: number }>; expect(pos.size).toBe(nodes.length); const all = [...pos.values()];
    for (let i = 0; i < all.length; i++) for (let j = 0; j < i; j++) expect(Math.abs(all[i]!.x - all[j]!.x) > 11 || Math.abs(all[i]!.z - all[j]!.z) > 9, `${i} and ${j} overlap`).toBe(true);
  });
});
