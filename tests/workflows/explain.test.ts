import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { indexFixture } from "../helpers.js";
import { CODE_LANGUAGES } from "../../src/application/index.js";
import { codeCard, codeText, libraryCards, libraryText, overviewText, projectOverview, splitParts } from "../../src/application/explain.js";
import { bridgeSides, groupedFacts, impactReport } from "../../src/application/query.js";
import { cleanDoc } from "../../src/adapters/docs.js";
import { libraryName } from "../../src/facts/libraries.js";

async function project(files: Record<string, string>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-explain-")); const root = path.join(dir, "shop");
  for (const [p, text] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(root, p)), { recursive: true }); await fs.writeFile(path.join(root, p), text); }
  return indexFixture("shop", { root, indexFile: path.join(dir, "index.db") });
}

const SHOP = {
  "README.md": "# Shop\n\n[![badge](x)](y)\n\nA tiny shop that sells **socks**.\n\nMore text.\n",
  "main.py": '"""Runs the shop."""\nfrom shop.web import app\n\nif __name__ == "__main__":\n    app.run()\n',
  "shop/__init__.py": "",
  "shop/web.py": 'import numpy as np\nfrom flask import Flask, jsonify as js\nfrom shop.store import last, first, save\n\napp = Flask(__name__)\n\n\n@app.route("/buy", methods=["POST"])\ndef buy(\n    item: str = "a:b",\n) -> str:\n    """Sell one item.\n\n    Long story.\n    """\n    first()\n    save(item)\n    last()\n    np.zeros(1)\n    return js(item)\n\n\n@app.route("/health")\ndef health():\n    return "ok"\n',
  "shop/store.py": "import json\n\n\n# Writes the item to disk.\ndef save(item):\n    json.dumps(item)\n\n\ndef first():\n    pass\n\n\ndef last():\n    pass\n",
  "tests/test_web.py": 'import pytest\n\n\ndef test_buy(client):\n    client.post("/buy")\n',
};

describe("skein explain", () => {
  it("describes a project: what it is, how it starts, every route, libraries and what to read first", async () => {
    const { store } = await project(SHOP);
    try {
      const o = projectOverview(store, CODE_LANGUAGES);
      expect(o.about).toEqual({ text: "A tiny shop that sells socks.", from: "README.md" });
      expect(o.starts.map((s) => s.path)).toEqual(["main.py"]);
      // the route a test calls is listed like the one nothing calls
      expect(o.routes.map((r) => [r.what, r.doc])).toEqual([["/buy → buy", "Sell one item."], ["/health → health", null]]);
      expect(o.libraries.map((l) => [l.name, l.testsOnly])).toEqual([["flask", false], ["numpy", false], ["pytest", true]]);
      expect(o.standard).toEqual(["json"]);
      expect(o.readFirst.slice(0, 3).map((f) => f.path)).toEqual(["main.py", "shop/web.py", "shop/store.py"]);
      expect(o.size.tests).toBe(1);
      const text = overviewText(o);
      expect(text).toContain("Runs the shop."); expect(text).toContain("could not be followed");
    } finally { store.close(); }
  });

  it("a called route is an entry point but not an unmatched side, and internal facts stay out of the facts panel", async () => {
    const { store } = await project(SHOP);
    try {
      expect(bridgeSides(store, "http").map((s) => s.value.split("  ")[0])).toEqual(["/health"]);
      expect(Object.keys(groupedFacts(store))).not.toContain("library_usage");
    } finally { store.close(); }
  });

  it("explains one function: comment, inputs, uses, library calls, users", async () => {
    const { store } = await project(SHOP);
    try {
      const c = codeCard(store, store.findNodes({ qualifiedName: "buy" })[0]!.id)!;
      expect(c.doc).toBe("Sell one item.");
      expect(c.takes).toEqual([{ name: "item", type: "str" }]); expect(c.returns).toBe("str");
      expect(c.uses.map((u) => u.name)).toEqual(["first", "save", "last"]); // source order
      expect(c.uses[1]!.doc).toBe("Writes the item to disk.");
      expect(Object.fromEntries(c.libraries.map((l) => [l.name, l.uses.sort()]))).toEqual({ flask: ["Flask().route", "jsonify"], numpy: ["zeros"] });
      expect(c.usedByTests).toBe(1); expect(c.startsFrom).toEqual(["http route POST: /buy (buy)"]);
      expect(codeText(c)).toContain("**Takes in:** `item` (str)");
    } finally { store.close(); }
  });

  it("lists where a library is used", async () => {
    const { store } = await project(SHOP);
    try {
      const flask = libraryCards(store).filter((l) => l.name === "flask");
      expect(flask[0]!.places).toEqual([{ path: "shop/web.py", line: 2, uses: expect.arrayContaining([{ name: "jsonify", count: 1, lines: [20] }]) }]);
      expect(libraryText(flask)).toContain("shop/web.py:2");
    } finally { store.close(); }
  });

  it("sees imports nested in a try or if inside a function", async () => {
    const { store } = await project({ "a.py": "def f():\n    try:\n        import dotenv\n        from b import g\n    except ImportError:\n        return\n    if f:\n        from yaml import load as ld\n    dotenv.load()\n    ld()\n    g()\n", "b.py": "def g():\n    pass\n" });
    try {
      expect(libraryCards(store).map((l) => [l.name, l.uses.map((u) => u.name)])).toEqual([["dotenv", ["load"]], ["yaml", ["load"]]]);
      const r = impactReport(store, store.findNodes({ qualifiedName: "g" })[0]!.id, "backward")!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.map((h) => h.node.qualifiedName)).toContain("f");
    } finally { store.close(); }
  });

  it("a function-level import that could mean two things stays unknown", async () => {
    const { store } = await project({ "a.py": "def f():\n    from b import g\n    g()\n\n\ndef h():\n    from c import g\n    g()\n\n\ndef k(other):\n    from b import only\n    only = other\n    only()\n", "b.py": "def g():\n    pass\n\n\ndef only():\n    pass\n", "c.py": "def g():\n    pass\n" });
    try {
      const calls = store.db.prepare("SELECT raw_target raw, confidence c FROM edges WHERE kind = 'calls' AND path = 'a.py' ORDER BY start_line").all();
      expect(calls).toEqual([{ raw: "g", c: "unknown" }, { raw: "g", c: "unknown" }, { raw: "only", c: "unknown" }]);
    } finally { store.close(); }
  });

  it("lists forward results in the order of the calls", async () => {
    const { store } = await project(SHOP);
    try {
      const r = impactReport(store, store.findNodes({ qualifiedName: "buy" })[0]!.id, "forward")!;
      if ("refused" in r) throw new Error("refused");
      expect(r.hops.filter((h) => h.depth === 1 && h.node.kind === "function").map((h) => h.node.name)).toEqual(["first", "save", "last"]);
    } finally { store.close(); }
  });

  it("reads comments and library calls in other languages", async () => {
    const { store } = await project({
      "a.ts": '// Copyright 2026 Someone\n\n/**\n * Reads things.\n * @param x y\n */\nexport function a() { return rf("x"); }\nimport { readFileSync as rf } from "node:fs";\nimport z from "zod";\nz.string();\n',
      "b.go": 'package main\n\nimport "github.com/spf13/pflag"\n\n// Run starts it.\nfunc Run() { pflag.Parse() }\n',
      "Cargo.toml": '[package]\nname = "x"\n[dependencies]\nserde_json = "1"\n',
      "src/lib.rs": "use serde_json::to_string;\n/// Encodes.\n#[inline]\nfn enc() { to_string(1); }\n",
    });
    try {
      const doc = (q: string) => store.findNodes({ qualifiedName: q })[0]!.meta?.doc;
      expect([doc("a"), doc("Run"), doc("enc")]).toEqual(["Reads things.", "Run starts it.", "Encodes."]);
      expect(store.fileNode("a.ts")!.meta?.doc).toBeUndefined();
      expect(Object.fromEntries(libraryCards(store).map((l) => [l.name, l.uses.map((u) => u.name)]))).toEqual({ fs: ["readFileSync"], zod: ["z.string"], "github.com/spf13/pflag": ["Parse"], serde_json: ["to_string"] });
    } finally { store.close(); }
  });

  it("never stores comments of credential files, and strips terminal control characters", async () => {
    const { store } = await project({ "credentials.py": '"""The password is hunter2."""\n\n\ndef load():\n    """Token abc."""\n', "x.py": "" });
    try {
      expect(store.fileNode("credentials.py")!.meta?.doc).toBeUndefined();
      expect(store.findNodes({ qualifiedName: "load" })[0]!.meta?.doc).toBeUndefined();
    } finally { store.close(); }
    expect(cleanDoc(["Clears \u001b[2Jthe screen."])).toBe("Clears [2Jthe screen.");
    for (const x of ["eslint-disable no-console", "return foo;", "-----------", "Licensed under MIT"]) expect(cleanDoc([x])).toBeNull();
  });

  it("drops the comment when it is removed, and says so when there is no code", async () => {
    const { store, root, indexFile } = await project({ "x.py": '"""Old words."""\n\n\ndef f():\n    """Old too."""\n' }); store.close();
    await fs.writeFile(path.join(root, "x.py"), "def f():\n    pass\n");
    const again = await indexFixture("shop", { root, indexFile, reset: false });
    try { expect(again.store.fileNode("x.py")!.meta?.doc).toBeUndefined(); expect(again.store.findNodes({ qualifiedName: "f" })[0]!.meta?.doc).toBeUndefined(); } finally { again.store.close(); }
    const empty = await project({ "notes.txt": "hi" });
    try { expect(overviewText(projectOverview(empty.store, CODE_LANGUAGES))).toContain("No source code was found"); } finally { empty.store.close(); }
  });

  it("splits parts by folder and names packages by each language's rule", () => {
    const many = (d: string, k: number) => Array.from({ length: k }, (_, i) => `${d}f${i}.py`);
    expect([...splitParts([...many("src/app/api/", 9), ...many("src/app/db/", 5), "src/app/run.py"]).keys()].sort()).toEqual(["src/app/api/", "src/app/db/", "src/app/run.py"].sort());
    expect(splitParts(["a.py", "b/c.py"]).size).toBe(2);
    expect(libraryName("@scope/pkg/sub", "typescript", false, [])).toBe("@scope/pkg");
    expect(libraryName("@/components/x", "typescript", false, [])).toBeNull();
    expect(libraryName("os.path", "python", true, [])).toBe("os");
  });
});
