import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { indexWorkspace } from "../../src/application/index.js";
import { GraphStore } from "../../src/graph/store.js";
import { fixture } from "../helpers.js";
import { dumpIndex, diffDumps } from "../../scripts/compare-index.mts";

/**
 * Property: an incremental index (re-run on the same index file after edits) equals a fresh index of the same tree:
 * nodes, edges with confidence/authority/reason/meta, facts, failures, file records, and language-server data merged the
 * same way. Random edit sequences (modify, add, delete, rename, swap) over a polyglot workspace built from fixtures, with
 * fixed seeds so a failure is reproducible. Also covers the parse cache (unchanged files are not parsed again) and the
 * no-change path (an unchanged tree re-indexes without parsing or resolving).
 */

const FIXTURES = ["f2_multi_python", "f9_bridges", "f51_django", "f11_c_project", "f26_ros_mixed", "f13_typescript", "f12_javascript", "f22_java", "f24_kotlin", "f30_go", "f32_rust", "f40_ruby"];
const SOURCE = /\.(py|c|h|cpp|ino|ts|tsx|js|jsx|cjs|java|kt|go|rs|rb)$/;
// Two files never edited: language-server edges between them are merged after every index, into both indexes.
const LSP_FROM = "f2_multi_python/robot/main.py";
const LSP_TO = "f2_multi_python/robot/util.py";

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string) {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      if (e.name === ".skein") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p); else out.push(path.relative(root, p).split(path.sep).join("/"));
    }
  }
  await walk(root);
  return out.sort();
}

/** A definition plus a call to an existing name, in the file's language, so edits change both units and references. */
function addition(rel: string, n: number): string {
  const ext = rel.slice(rel.lastIndexOf(".") + 1);
  switch (ext) {
    case "py": return `\n\ndef added_${n}():\n    return helper()\n`;
    case "c": case "h": case "cpp": case "ino": return `\nint added_${n}(void) { return helper(); }\n`;
    case "ts": case "tsx": case "js": case "jsx": case "cjs": return `\nexport function added${n}() { return helper(); }\n`;
    case "go": return `\nfunc added${n}() int { return helper() }\n`;
    case "rs": return `\nfn added_${n}() -> i32 { helper() }\n`;
    case "rb": return `\ndef added_${n}\n  helper\nend\n`;
    default: return `\n// edit ${n}\n`; // Java / Kotlin: top-level code is not valid in every position; a comment still changes the hash
  }
}

async function edit(root: string, r: () => number, step: number): Promise<string> {
  const files = (await listFiles(root)).filter((f) => SOURCE.test(f) && f !== LSP_FROM && f !== LSP_TO);
  const pick = () => files[Math.floor(r() * files.length)]!;
  const op = Math.floor(r() * 6);
  const a = pick(); const abs = (p: string) => path.join(root, p);
  if (op === 0) { await fs.appendFile(abs(a), addition(a, step)); return `modify ${a}`; }
  if (op === 1) { // drop one line (may break the syntax: failures must match too)
    const lines = (await fs.readFile(abs(a), "utf8")).split("\n"); if (lines.length > 2) lines.splice(Math.floor(r() * lines.length), 1);
    await fs.writeFile(abs(a), lines.join("\n")); return `drop-line ${a}`;
  }
  if (op === 2) { // add: copy a file next to another one under a new name
    const dir = path.posix.dirname(pick()); const dest = `${dir === "." ? "" : dir + "/"}added_${step}${a.slice(a.lastIndexOf("."))}`;
    await fs.copyFile(abs(a), abs(dest)); return `add ${dest} (copy of ${a})`;
  }
  if (op === 3) { await fs.rm(abs(a)); return `delete ${a}`; }
  if (op === 4) { // rename into another folder
    const dir = path.posix.dirname(pick()); const dest = `${dir === "." ? "" : dir + "/"}renamed_${step}_${path.posix.basename(a)}`;
    await fs.rename(abs(a), abs(dest)); return `rename ${a} -> ${dest}`;
  }
  const b = pick(); // swap two files' contents
  const ta = await fs.readFile(abs(a)); const tb = await fs.readFile(abs(b));
  await fs.writeFile(abs(a), tb); await fs.writeFile(abs(b), ta); return `swap ${a} <-> ${b}`;
}

async function mergeLsp(indexFile: string): Promise<void> {
  const s = await GraphStore.open(indexFile);
  try { s.mergeLspEdges([{ kind: "calls", fromPath: LSP_FROM, fromLine: 11, toPath: LSP_TO, toLine: 11 }]); } finally { s.close(); }
}

describe("incremental index equals a fresh index", () => {
  const seeds = Number(process.env.SKEIN_INCR_SEEDS ?? 3); // more for a soak run: SKEIN_INCR_SEEDS=30
  for (let seed = 1; seed <= seeds; seed++) {
    it(`random edit sequence, seed ${seed}`, async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-incr-"));
      const root = path.join(dir, "ws");
      for (const f of FIXTURES) await fs.cp(fixture(f), path.join(root, f), { recursive: true, filter: (src) => { const b = path.basename(src); return b !== "expected-graph.json" && b !== ".skein"; } });
      // A head named like an Object.prototype member (VS Code: `hasOwnProperty.call`). The adapter once looked it up on a
      // plain object and put a function into the result; through the parse cache incremental then differed from fresh.
      await fs.mkdir(path.join(root, "proto"), { recursive: true });
      await fs.writeFile(path.join(root, "proto", "registry.ts"), "const hasOwnProperty = Object.prototype.hasOwnProperty;\nexport class Registry {\n  has(o: object, k: string) { return hasOwnProperty.call(o, k) && toString.call(o) !== ''; }\n}\n");
      const incr = path.join(dir, "incr.db");
      const r = rng(seed);
      const first = await indexWorkspace(root, { indexFile: incr });
      expect(first.counts.parsed).toBeGreaterThan(50);
      await mergeLsp(incr);
      const log: string[] = [];
      for (let step = 1; step <= 8; step++) {
        const n = 1 + Math.floor(r() * 3);
        for (let k = 0; k < n; k++) log.push(await edit(root, r, step * 10 + k));
        const rep = await indexWorkspace(root, { indexFile: incr });
        await mergeLsp(incr);
        // unchanged files come from the parse cache, never from the parser
        expect(rep.counts.parsed, log.join("\n")).toBeLessThanOrEqual(2 * n);
        const fresh = path.join(dir, `fresh-${step}.db`);
        const freshRep = await indexWorkspace(root, { indexFile: fresh, reset: true });
        await mergeLsp(fresh);
        const d = diffDumps(dumpIndex(incr), dumpIndex(fresh));
        if (Object.keys(d).length) console.log(JSON.stringify(d, null, 1).slice(0, 3000));
        expect(d, `seed ${seed}, after:\n${log.join("\n")}`).toEqual({});
        expect({ ...rep, durationMs: 0, indexFile: "", counts: { ...rep.counts, parsed: 0, reused: 0 } }).toEqual({ ...freshRep, durationMs: 0, indexFile: "", counts: { ...freshRep.counts, parsed: 0, reused: 0 } });
        // no change since the last index (the language-server merge turned the no-change path off, so this is a full
        // run from the parse cache): nothing is parsed, the graph is the same
        if (step % 3 === 0) {
          const again = await indexWorkspace(root, { indexFile: fresh });
          expect(again.counts.parsed).toBe(0);
          expect(diffDumps(dumpIndex(incr), dumpIndex(fresh))).toEqual({});
          expect({ ...again, durationMs: 0, counts: { ...again.counts, parsed: 0, reused: 0 } }).toEqual({ ...freshRep, durationMs: 0, counts: { ...freshRep.counts, parsed: 0, reused: 0 } });
          // and with nothing written since: the no-change path, nothing parsed
          const third = await indexWorkspace(root, { indexFile: fresh });
          expect(third.counts.parsed).toBe(0);
          expect(diffDumps(dumpIndex(incr), dumpIndex(fresh))).toEqual({});
        }
      }
      await fs.rm(dir, { recursive: true, force: true });
    }, 180_000);
  }

  it("a language-server merge turns the no-change path off until the next full index", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-incr-"));
    const root = path.join(dir, "ws");
    await fs.cp(fixture("f2_multi_python"), path.join(root, "f2_multi_python"), { recursive: true, filter: (src) => path.basename(src) !== "expected-graph.json" });
    const idx = path.join(dir, "i.db");
    await indexWorkspace(root, { indexFile: idx });
    let s = await GraphStore.open(idx);
    expect(s.getMeta("input_fingerprint")).not.toBeNull();
    s.close();
    await mergeLsp(idx);
    s = await GraphStore.open(idx);
    expect(s.getMeta("input_fingerprint")).toBeNull();
    s.close();
    await indexWorkspace(root, { indexFile: idx });
    s = await GraphStore.open(idx);
    expect(s.getMeta("input_fingerprint")).not.toBeNull();
    s.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
});
