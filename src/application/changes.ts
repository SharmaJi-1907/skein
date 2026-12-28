import { createHash } from "node:crypto";
import type { GraphStore } from "../graph/store.js";
import type { WalkResult } from "../intake/walk.js";
import { isSecretFile } from "../domain/classify.js";

/**
 * What changed since the user last said "I have looked at this". The point of comparison is kept in the index as one
 * 32-bit number per line, never the text: enough to say which lines and which functions differ, nothing to leak. Files
 * that hold secrets are compared as a whole only. The first index of a folder sets the point by itself.
 */

/** Who used something at the point of comparison: [path, qualified name, kind]. */
export type User = [path: string, name: string, kind: string];
interface Unit { kind: string; name: string; from: number; to: number; params: string | null; /** Lines of each definition when several share one node (overloads, a getter with its setter). */ parts?: [number, number][]; by?: User[] }
/** What is stored per file. An index written before 0.4.1 holds only the list, without values and without users. */
interface Base { units: Unit[]; by: User[] }
const MAX_USERS = 40;
export interface UnitChange { id: string | null; kind: string; name: string; path: string; line: number | null; change: "new" | "changed" | "removed"; linesAdded: number; linesRemoved: number; /** The names of its inputs, when they differ. */ inputs: { before: string[]; now: string[] } | null; /** Removed code: who used it before; null when that was not recorded. */ by: User[] | null }
export interface FileChange { path: string; language: string | null; change: "new" | "changed" | "removed"; linesAdded: number; linesRemoved: number; /** Current line numbers that are new or different. */ lines: number[]; units: UnitChange[]; approximate: boolean; /** Changed lines of code outside every function, class and value. */ loose: number; /** A removed file: which files used it. */ by: User[] }

function hashLine(s: string): number { let x = 2166136261; const n = s.trimEnd().length; for (let i = 0; i < n; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619); } return n ? (x >>> 0) || 1 : 0; }
const pack = (text: string): Uint8Array => { const l = text.split("\n"); const a = new Uint32Array(l.length); l.forEach((s, i) => { a[i] = hashLine(s); }); return new Uint8Array(a.buffer); };
const unpack = (b: Uint8Array | null): Uint32Array | null => (b ? new Uint32Array(new Uint8Array(b).buffer) : null);

/** Called for each readable file of an index run (inside its transaction). */
export function noteFile(store: GraphStore, path: string, hash: string, text: string | null): void {
  const row = store.db.prepare("SELECT hash FROM review WHERE path = ?").get(path) as { hash: string | null } | undefined;
  if (row?.hash === hash || (text === null && !row)) return; // text null: a file that can no longer be read; one that never could is not followed
  store.db.prepare("INSERT INTO review(path,hash,lines) VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET hash=excluded.hash, lines=excluded.lines").run(path, hash, text === null || isSecretFile(path) ? null : pack(text));
}
/** Called at the end of an index run: files that are gone, and the first point of comparison. */
export function finishReview(store: GraphStore, walk: WalkResult): void {
  const here = new Set(walk.files.map((f) => f.relPath));
  // a folder that is left out now (a build, an environment) was not removed by anybody: its files are no longer followed
  const out = new Set([...walk.noise, ...walk.walls].map((x) => x.relPath)); const drop = store.db.prepare("DELETE FROM review WHERE path = ?");
  for (const r of store.db.prepare("SELECT path FROM review").all() as { path: string }[]) if (!here.has(r.path)) for (let i = r.path.indexOf("/"); i >= 0; i = r.path.indexOf("/", i + 1)) if (out.has(r.path.slice(0, i))) { drop.run(r.path); break; }
  for (const r of store.db.prepare("SELECT path FROM review WHERE hash IS NOT NULL").all() as { path: string }[]) if (!here.has(r.path)) store.db.prepare("UPDATE review SET hash = NULL, lines = NULL WHERE path = ?").run(r.path);
  if (!store.getMeta("reviewed_at")) { setReviewed(store); store.setMeta("review_first", "1"); }
}
/** A rebuilt index (`--reset`) keeps the point of comparison: it is the person's, not a cache. */
export function saveReview(store: GraphStore): (to: GraphStore) => void {
  const at = store.getMeta("reviewed_at"), first = store.getMeta("review_first"); const rows = at === null ? [] : store.db.prepare("SELECT path, base_hash, base_lines, base_units, hash, lines FROM review").all();
  return (to) => {
    if (at === null) return; const put = to.db.prepare("INSERT OR REPLACE INTO review(path,base_hash,base_lines,base_units,hash,lines) VALUES(?,?,?,?,?,?)");
    for (const r of rows) put.run(r.path!, r.base_hash!, r.base_lines!, r.base_units!, r.hash!, r.lines!);
    to.setMeta("reviewed_at", at); if (first) to.setMeta("review_first", first);
  };
}
/** Names one state of the list of changes, so that a click cannot approve edits that came after the list was shown. */
export function reviewVersion(store: GraphStore): string {
  const h = createHash("sha256"); for (const r of store.db.prepare("SELECT path, hash FROM review WHERE base_hash IS NOT hash ORDER BY path").all()) h.update(`${String(r.path)}\0${String(r.hash)}\0`);
  return h.digest("hex").slice(0, 16);
}

function unitsNow(store: GraphStore): Map<string, (Unit & { id: string })[]> {
  const m = new Map<string, (Unit & { id: string })[]>();
  for (const r of store.db.prepare("SELECT id, kind, qualified_name name, path, start_line f, end_line t, json_extract(meta,'$.params') params, json_extract(meta,'$.parts') parts FROM nodes WHERE kind IN ('class','function','method','global') AND is_wall = 0 AND path IS NOT NULL ORDER BY path, start_line, id").all() as unknown as { id: string; kind: string; name: string; path: string; f: number; t: number; params: string | null; parts: string | null }[]) {
    const u: Unit & { id: string } = { id: r.id, kind: r.kind, name: r.name, from: r.f, to: r.t, params: r.params, ...(r.parts ? { parts: JSON.parse(r.parts) as [number, number][] } : {}) }; const l = m.get(r.path); if (l) l.push(u); else m.set(r.path, [u]);
  }
  return m;
}
/** "I have looked at everything": the code as indexed now becomes the point of comparison. */
export function setReviewed(store: GraphStore, seen?: string): { reviewedAt: string | null; stale: boolean } {
  if (seen !== undefined && seen !== reviewVersion(store)) return { reviewedAt: store.getMeta("reviewed_at"), stale: true };
  const units = unitsNow(store); const at = new Date().toISOString(); const users = new Map<string, User[]>(); const ofFile = new Map<string, User[]>();
  for (const r of store.db.prepare(`SELECT DISTINCT t.id, t.kind, t.path tp, s.path, s.qualified_name name, s.kind sk FROM edges e JOIN nodes t ON t.id = e.target_id JOIN nodes s ON s.id = e.source_id
    WHERE e.kind IN ('imports','calls','inherits','reads_global','writes_global') AND e.confidence <> 'unknown' AND t.is_wall = 0 AND t.kind IN ('class','function','method','global','file') AND s.path IS NOT NULL`).iterate() as unknown as Iterable<{ id: string; kind: string; tp: string; path: string; name: string; sk: string }>) {
    if (r.kind === "file" && r.path === r.tp) continue; const m = r.kind === "file" ? ofFile : users, k = r.kind === "file" ? r.tp : r.id;
    const l = m.get(k); if (!l) m.set(k, [[r.path, r.name, r.sk]]); else if (l.length < MAX_USERS) l.push([r.path, r.name, r.sk]);
  }
  store.db.prepare("DELETE FROM review WHERE hash IS NULL").run();
  store.db.prepare("UPDATE review SET base_hash = hash, base_lines = lines, base_units = NULL").run();
  const put = store.db.prepare("UPDATE review SET base_units = ? WHERE path = ?");
  for (const p of new Set([...units.keys(), ...ofFile.keys()])) put.run(JSON.stringify({ units: (units.get(p) ?? []).map(({ id, ...u }) => ({ ...u, by: users.get(id) ?? [] })), by: ofFile.get(p) ?? [] } satisfies Base), p);
  store.setMeta("reviewed_at", at); store.setMeta("review_first", "");
  return { reviewedAt: at, stale: false };
}

/** Lines of `b` that are not in `a` in order, and the reverse, as 1-based numbers. Blank lines are left out. */
export function diffLines(a: Uint32Array, b: Uint32Array): { added: number[]; removed: number[]; approximate: boolean } {
  let s = 0; while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length; while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const n = ea - s, m = eb - s; const added: number[] = [], removed: number[] = []; let approximate = false;
  if (n * m <= 6_000_000) {
    const w = m + 1; const t = new Uint32Array((n + 1) * w); // longest common run of lines, from the end
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i * w + j] = a[s + i] === b[s + j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[s + i] === b[s + j]) { i++; j++; }
      else if (j < m && (i === n || t[i * w + j + 1]! >= t[(i + 1) * w + j]!)) added.push(s + ++j);
      else removed.push(s + ++i);
    }
  } else { // very large rewrite: lines that do not occur on the other side at all
    approximate = true; const A = new Set(a.subarray(s, ea)), B = new Set(b.subarray(s, eb));
    for (let j = s; j < eb; j++) if (!A.has(b[j]!)) added.push(j + 1);
    for (let i = s; i < ea; i++) if (!B.has(a[i]!)) removed.push(i + 1);
  }
  return { added: added.filter((l) => b[l - 1] !== 0), removed: removed.filter((l) => a[l - 1] !== 0), approximate };
}

const inner = <T extends Unit>(units: T[], line: number): T | null => { let best: T | null = null; for (const u of units) if ((u.parts ?? [[u.from, u.to]]).some(([a, b]) => a! <= line && b! >= line) && (!best || u.to - u.from <= best.to - best.from)) best = u; return best; };
const names = (p: string | null): string[] => { try { const v = JSON.parse(p ?? "[]") as unknown; return Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : String((x as { name?: unknown })?.name ?? ""))) : []; } catch { return []; } };

export function changesSinceReview(store: GraphStore): { since: string | null; first: boolean; files: FileChange[] } {
  const rows = store.db.prepare("SELECT r.path, r.base_hash bh, r.base_lines bl, r.base_units bu, r.hash h, r.lines l, f.language lang FROM review r LEFT JOIN files f ON f.path = r.path WHERE r.base_hash IS NOT r.hash ORDER BY r.path").all() as unknown as { path: string; bh: string | null; bl: Uint8Array | null; bu: string | null; h: string | null; l: Uint8Array | null; lang: string | null }[];
  const now = rows.length ? unitsNow(store) : new Map<string, (Unit & { id: string })[]>(); const files: FileChange[] = [];
  for (const r of rows) {
    const saved = JSON.parse(r.bu ?? "{}") as Base | Unit[]; const early = Array.isArray(saved); const old = early ? saved : saved.units ?? [];
    const cur = (r.h === null ? [] : now.get(r.path) ?? []).filter((u) => !early || u.kind !== "global");
    const change = r.bh === null ? "new" : r.h === null ? "removed" : "changed";
    const a = unpack(r.bl) ?? new Uint32Array(0), b = unpack(r.l) ?? new Uint32Array(0); const d = diffLines(a, b);
    const key = (u: Unit) => `${u.kind}|${u.name}`; const before = new Map(old.map((u) => [key(u), u])), have = new Map(cur.map((u) => [key(u), u]));
    const units = new Map<string, UnitChange>();
    const entry = (u: Unit, c: UnitChange["change"], id: string | null): UnitChange => { let e = units.get(key(u)); if (!e) units.set(key(u), e = { id, kind: u.kind, name: u.name, path: r.path, line: id ? u.from : null, change: c, linesAdded: 0, linesRemoved: 0, inputs: null, by: c === "removed" && !early ? u.by ?? [] : null }); return e; };
    for (const u of cur) { const o = before.get(key(u)); if (!o) entry(u, "new", u.id); else if (o.params !== u.params) entry(u, "changed", u.id).inputs = { before: names(o.params), now: names(u.params) }; }
    for (const u of old) if (!have.has(key(u))) entry(u, "removed", null);
    let loose = 0;
    for (const l of d.added) { const u = inner(cur, l); if (u) entry(u, "changed", u.id).linesAdded++; else loose++; }
    for (const l of d.removed) { const u = inner(old, l); if (u) { const c = have.get(key(u)); entry(c ?? u, c ? "changed" : "removed", c?.id ?? null).linesRemoved++; } else loose++; }
    files.push({ path: r.path, language: r.lang, change, linesAdded: d.added.length, linesRemoved: d.removed.length, lines: change === "new" ? [] : d.added, units: [...units.values()].sort((x, y) => (x.line ?? 1e9) - (y.line ?? 1e9)), approximate: d.approximate, loose, by: change === "removed" && !early ? saved.by ?? [] : [] });
  }
  return { since: store.getMeta("reviewed_at"), first: !!store.getMeta("review_first"), files };
}
