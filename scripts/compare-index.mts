#!/usr/bin/env node
// Compare two Skein index databases for graph equality: nodes, edges (with confidence, authority, reason, meta), facts,
// parse failures and file records. Ignores what is not a result: timestamps, the layout cache, the parse cache and meta.
// Usage: node scripts/compare-index.mts <a.db> <b.db> [--show N]
// Exit 0 when equal, 1 when they differ (the first differences are printed per table).
import { DatabaseSync } from "node:sqlite";

type Row = Record<string, unknown>;
const canon = (v: unknown): unknown => {
  if (typeof v === "string" && (v.startsWith("{") || v.startsWith("["))) { try { return canonJson(JSON.parse(v)); } catch { return v; } }
  return v;
};
const canonJson = (v: unknown): unknown => Array.isArray(v) ? v.map(canonJson)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonJson((v as Row)[k])])) : v;

const QUERIES: Record<string, string> = {
  nodes: "SELECT id, kind, name, qualified_name, language, path, start_line, end_line, parent_id, is_wall, is_own_code, meta FROM nodes",
  edges: "SELECT id, kind, source_id, target_id, raw_target, confidence, authority, reason, path, start_line, end_line, conditional, meta FROM edges",
  facts: "SELECT category, key, value, path, line FROM facts",
  parse_failures: "SELECT path, severity, reason, line FROM parse_failures",
  files: "SELECT path, content_hash, language, size, line_count FROM files",
};

/** Every result table as sorted canonical lines (a multiset: duplicate rows count). */
export function dumpIndex(file: string): Record<string, string[]> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const out: Record<string, string[]> = {};
    for (const [t, q] of Object.entries(QUERIES)) {
      out[t] = (db.prepare(q).all() as Row[]).map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, canon(v)])))).sort();
    }
    return out;
  } finally { db.close(); }
}

/** Differences between two dumps, per table: lines only in a, lines only in b. Empty object when equal. */
export function diffDumps(a: Record<string, string[]>, b: Record<string, string[]>): Record<string, { onlyA: string[]; onlyB: string[] }> {
  const res: Record<string, { onlyA: string[]; onlyB: string[] }> = {};
  for (const t of Object.keys(QUERIES)) {
    const count = (xs: string[]) => { const m = new Map<string, number>(); for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1); return m; };
    const ca = count(a[t] ?? []); const cb = count(b[t] ?? []);
    const onlyA: string[] = []; const onlyB: string[] = [];
    for (const [k, n] of ca) for (let i = cb.get(k) ?? 0; i < n; i++) onlyA.push(k);
    for (const [k, n] of cb) for (let i = ca.get(k) ?? 0; i < n; i++) onlyB.push(k);
    if (onlyA.length || onlyB.length) res[t] = { onlyA, onlyB };
  }
  return res;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [a, b, ...rest] = process.argv.slice(2);
  if (!a || !b) { console.error("usage: compare-index.mts <a.db> <b.db> [--show N]"); process.exit(2); }
  const show = Number(rest[rest.indexOf("--show") + 1] ?? 5) || 5;
  const da = dumpIndex(a); const db = dumpIndex(b);
  const d = diffDumps(da, db);
  const sizes = Object.fromEntries(Object.entries(da).map(([t, xs]) => [t, xs.length]));
  if (!Object.keys(d).length) { console.log(`EQUAL ${JSON.stringify(sizes)}`); process.exit(0); }
  console.log(`DIFFERENT (a: ${JSON.stringify(sizes)})`);
  for (const [t, { onlyA, onlyB }] of Object.entries(d)) {
    console.log(`${t}: ${onlyA.length} only in a, ${onlyB.length} only in b`);
    for (const x of onlyA.slice(0, show)) console.log(`  - ${x.slice(0, 400)}`);
    for (const x of onlyB.slice(0, show)) console.log(`  + ${x.slice(0, 400)}`);
  }
  process.exit(1);
}
