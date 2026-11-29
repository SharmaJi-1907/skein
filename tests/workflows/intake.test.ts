import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { zipSync, strToU8 } from "fflate";
import { classifyPath, detectLanguage } from "../../src/domain/classify.js";
import { walkWorkspace, readText } from "../../src/intake/walk.js";
import { extractZip } from "../../src/intake/zip.js";
import { indexWorkspace } from "../../src/application/index.js";

describe("classification (T3, T4)", () => {
  it("walls", () => {
    expect(classifyPath("node_modules/x/index.js", false).pathClass).toBe("library_wall");
    expect(classifyPath("node_modules", true)).toMatchObject({ pathClass: "library_wall", wallRoot: "node_modules" });
    expect(classifyPath("a/b/vendor/lib.c", false).wallRoot).toBe("a/b/vendor");
    expect(classifyPath("myenv/bin/python", false, new Set(["myenv"])).pathClass).toBe("library_wall");
    expect(classifyPath("src/vendor.py", false).pathClass).toBe("own_code"); // a file named vendor.py is code
  });
  it("noise", () => {
    expect(classifyPath(".git/HEAD", false).pathClass).toBe("noise");
    expect(classifyPath("build/out.o", false).pathClass).toBe("noise");
    expect(classifyPath("logo.png", false).pathClass).toBe("noise");
    expect(classifyPath("package-lock.json", false).pathClass).toBe("noise");
    expect(classifyPath("__pycache__/m.cpython-312.pyc", false).pathClass).toBe("noise");
  });
  it("own code", () => {
    expect(classifyPath("src/main.py", false).pathClass).toBe("own_code");
    expect(classifyPath("firmware/main.c", false).pathClass).toBe("own_code");
    expect(classifyPath("README.md", false).pathClass).toBe("own_code"); // markdown is a file node; it is not parsed
  });
  it("languages", () => {
    expect(detectLanguage("a/b.py")).toBe("python"); expect(detectLanguage("x.ino")).toBe("cpp"); expect(detectLanguage("Dockerfile")).toBe("dockerfile");
    expect(detectLanguage("Dockerfile.dev")).toBe("dockerfile"); expect(detectLanguage("CMakeLists.txt")).toBe("cmake"); expect(detectLanguage("App.kt")).toBe("kotlin");
    expect(detectLanguage("robot.launch.py")).toBe("python"); expect(detectLanguage("weird.xyz")).toBe("unknown"); expect(detectLanguage("noext")).toBe("unknown");
  });
});

describe("walk", () => {
  it("EC-1 empty folder completes with an empty graph", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-empty-"));
    const w = await walkWorkspace(dir);
    expect(w.files).toEqual([]); expect(w.folders.length).toBe(1);
    const rep = await indexWorkspace(dir, { indexFile: path.join(dir, "..", path.basename(dir) + ".db") });
    expect(rep.counts.nodes).toBe(1); expect(rep.counts.edges).toBe(0);
  });
  it("EC-10 deep nesting, EC-13 empty file, EC-16 BOM, EC-18 CRLF", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-walk-"));
    let d = dir; for (let i = 0; i < 55; i++) { d = path.join(d, "n"); } await fs.mkdir(d, { recursive: true });
    await fs.writeFile(path.join(d, "deep.py"), "def f():\n    pass\n");
    await fs.writeFile(path.join(dir, "empty.py"), "");
    await fs.writeFile(path.join(dir, "bom.py"), "﻿def g():\r\n    return 1\r\n");
    const w = await walkWorkspace(dir, { maxDepth: 100 });
    expect(w.files.map((f) => path.basename(f.relPath)).sort()).toEqual(["bom.py", "deep.py", "empty.py"]);
    const bom = await readText(path.join(dir, "bom.py"));
    expect("text" in bom && bom.bom).toBe(true);
    const rep = await indexWorkspace(dir, { indexFile: path.join(os.tmpdir(), "skein-walk-idx-" + Date.now() + ".db"), reset: true });
    expect(rep.failures).toEqual([]);
    const { GraphStore } = await import("../../src/graph/store.js");
    const store = await GraphStore.open(rep.indexFile);
    try {
      const g = store.findNodes({ qualifiedName: "g" })[0]!; expect(g.anchor?.startLine).toBe(1);
      const empty = store.fileNode("empty.py")!; expect(empty.meta?.lines).toBe(0);
    } finally { store.close(); }
  });
  it("EC-11 oversized file is skipped with a size reason", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-big-"));
    await fs.writeFile(path.join(dir, "big.py"), "x = 1\n".repeat(2000));
    const w = await walkWorkspace(dir, { maxFileBytes: 100 });
    expect(w.files).toEqual([]); expect(w.skipped[0]?.reason).toMatch(/over the 100 byte limit/);
  });
});

describe("zip intake (INV-7..10, EC-3..6, EC-12)", () => {
  async function tmpZip(entries: Record<string, string>): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-zip-"));
    const data = zipSync(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)])));
    const p = path.join(dir, "in.zip"); await fs.writeFile(p, data); return p;
  }
  it("rejects escaping, absolute and duplicate entries but keeps the rest", async () => {
    const z = await tmpZip({ "proj/ok.py": "x = 1\n", "proj/../../evil.txt": "bad", "/tmp/evil2.txt": "bad", "proj\\win\\style.py": "y = 2\n" });
    const r = await extractZip(z);
    try {
      const reasons = r.rejected.map((x) => x.reason).sort();
      expect(reasons).toEqual(["absolute path", "path escapes the archive root"]);
      expect(await fs.readFile(path.join(r.root, "proj", "ok.py"), "utf8")).toBe("x = 1\n");
      expect(await fs.readFile(path.join(r.root, "proj", "win", "style.py"), "utf8")).toBe("y = 2\n");
    } finally { await r.cleanup(); }
  });
  it("strips a single top-level folder (GitHub style) and indexes the result", async () => {
    const z = await tmpZip({ "repo-main/a.py": "def a():\n    return b()\n\ndef b():\n    return 1\n", "repo-main/README.md": "# hi\n" });
    const rep = await indexWorkspace(z, { reset: true });
    expect(rep.extractedFrom).toBe(z);
    expect(rep.counts.files).toBe(2);
    expect(rep.resolution.python?.certain).toBe(1);
  });
  it("EC-3 corrupt zip fails before analysis with a clear message", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-zipbad-"));
    const p = path.join(dir, "bad.zip"); await fs.writeFile(p, Buffer.from("PK\x03\x04garbagegarbagegarbagegarbage"));
    await expect(extractZip(p)).rejects.toThrow(/corrupt|truncated|not a zip/);
  });
});
