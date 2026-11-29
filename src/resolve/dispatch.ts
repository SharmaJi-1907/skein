import { edgeId } from "../domain/ids.js";
import type { GraphEdge } from "../domain/kinds.js";
import type { GraphStore } from "../graph/store.js";

/**
 * Dynamic dispatch edges (D25). One pass over the resolved graph, for every language at once: for each class whose
 * base (an `inherits` edge to a project class: extends / implements / `impl Trait for T` / base list / mixin) declares
 * a method that the class also defines, a `calls` edge from the base method to the overriding method —
 * probable, static-inference, meta.dispatch = "override". Go interfaces are implicit: a struct gets the edges only when
 * it defines every method of a project interface (method-set match).
 *
 * Never on a name match alone (an inheritance edge or a full method set is required), never certain, never into or
 * out of a wall. All previous dispatch edges are removed first, so an incremental re-index equals a fresh one.
 */

interface N { id: string; kind: string; name: string; qn: string; language: string; path: string; parent: string | null; line: number; meta: Record<string, unknown> }

const CTOR = new Set(["constructor", "__init__", "__new__", "initialize", "__construct", "init", "new"]);
const MAX_DEPTH = 12;

export function addDispatchEdges(store: GraphStore): number {
  const db = store.db;
  db.prepare("DELETE FROM edges WHERE kind = 'calls' AND meta LIKE '%\"dispatch\":\"override\"%'").run();
  const rows = db.prepare("SELECT id, kind, name, qualified_name qn, language, path, parent_id parent, start_line line, meta FROM nodes WHERE kind IN ('class','method') AND is_wall = 0 ORDER BY id").all() as unknown as { id: string; kind: string; name: string; qn: string; language: string; path: string; parent: string | null; line: number; meta: string | null }[];
  const nodes = new Map<string, N>();
  for (const r of rows) nodes.set(r.id, { ...r, path: r.path ?? "", line: r.line ?? 1, meta: r.meta ? (JSON.parse(r.meta) as Record<string, unknown>) : {} });
  const classes = [...nodes.values()].filter((n) => n.kind === "class");

  // methods of a class: its children, plus definitions written outside any class body with the class's qualified name
  // (C++ `void C::m() {}` in a .cpp, Go methods in another file of the package), plus the other parts of a C# partial class
  const byParent = new Map<string, N[]>();
  const outOfLine = new Map<string, N[]>(); // language|qn-of-class → methods whose parent is not a class
  for (const n of nodes.values()) {
    if (n.kind !== "method") continue;
    const p = n.parent ? nodes.get(n.parent) : undefined;
    if (p?.kind === "class") push(byParent, p.id, n);
    else { const owner = n.qn.slice(0, n.qn.lastIndexOf(".")); if (owner) push(outOfLine, `${n.language}|${owner}`, n); }
  }
  const partialParts = new Map<string, N[]>();
  for (const c of classes) if (c.meta.partial) push(partialParts, `${c.language}|${c.meta.namespace ?? ""}|${c.qn}`, c);
  const dir = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const methodsOf = (c: N): N[] => {
    const out = [...(byParent.get(c.id) ?? [])];
    for (const m of outOfLine.get(`${c.language}|${c.qn}`) ?? []) if (c.language !== "go" || dir(m.path) === dir(c.path)) out.push(m);
    if (c.meta.partial) for (const part of partialParts.get(`${c.language}|${c.meta.namespace ?? ""}|${c.qn}`) ?? []) if (part.id !== c.id) out.push(...(byParent.get(part.id) ?? []));
    return out;
  };
  const sameType = (c: N): N[] => (c.meta.partial ? partialParts.get(`${c.language}|${c.meta.namespace ?? ""}|${c.qn}`) ?? [c] : [c]);

  // direct bases from inherits edges to project classes
  const bases = new Map<string, string[]>();
  for (const e of db.prepare("SELECT source_id s, target_id t FROM edges WHERE kind = 'inherits' AND target_id IS NOT NULL ORDER BY s, t").all() as unknown as { s: string; t: string }[]) {
    if (nodes.get(e.s)?.kind === "class" && nodes.get(e.t)?.kind === "class" && e.s !== e.t) push(bases, e.s, e.t);
  }

  const out = new Map<string, GraphEdge>();
  const emit = (base: N, over: N, reason: string) => {
    if (base.id === over.id) return;
    const notes: string[] = [];
    for (const x of [base, over]) { const ov = x.meta.overloads as number | undefined; if (ov && ov > 1) notes.push(`${x.qn} is an overload set of ${ov} definitions; the signatures were not matched, so every overload is linked`); }
    const e: GraphEdge = { id: edgeId("calls", base.id, over.id, over.qn, over.path, over.line), kind: "calls", sourceId: base.id, targetId: over.id, rawTarget: over.qn, confidence: "probable", authority: "static-inference",
      reason: [reason, ...notes].join("; "), anchor: { path: over.path, startLine: over.line, endLine: over.line }, conditional: false, meta: { dispatch: "override" } };
    if (!out.has(e.id)) out.set(e.id, e);
  };
  const dispatchable = (m: N, cls: N) => !m.meta.static && !m.meta.macro && !CTOR.has(m.name) && m.name !== cls.name && !m.name.startsWith("~");

  for (const c of classes) {
    // Go has no inheritance: an embedded type's methods are promoted, never overridden (interfaces are handled below)
    if (c.language === "go") continue;
    // ancestors, breadth first, over every part of the type
    const seen = new Set<string>(sameType(c).map((x) => x.id));
    let frontier = sameType(c).flatMap((x) => bases.get(x.id) ?? []);
    const ancestors: { cls: N; direct: boolean }[] = [];
    for (let depth = 0; frontier.length && depth < MAX_DEPTH; depth++) {
      const next: string[] = [];
      for (const id of frontier) {
        if (seen.has(id)) continue; seen.add(id);
        const a = nodes.get(id)!;
        ancestors.push({ cls: a, direct: depth === 0 });
        for (const b of bases.get(id) ?? []) next.push(b);
      }
      frontier = next;
    }
    if (!ancestors.length) continue;
    const mine = methodsOf(c).filter((m) => dispatchable(m, c));
    if (!mine.length) continue;
    // C++ and C#: only virtual (or abstract / interface) methods dispatch; a same-name method in a subclass otherwise hides
    const virtualNames = new Set<string>();
    for (const x of [c, ...ancestors.map((y) => y.cls)]) for (const m of methodsOf(x)) if (m.meta.virtual || m.meta.override || m.meta.abstract) virtualNames.add(m.name);
    const needsVirtual = c.language === "cpp" || c.language === "c_sharp";
    for (const { cls: a, direct } of ancestors) {
      const theirs = methodsOf(a).filter((m) => dispatchable(m, a));
      const kindA = String(a.meta.classKind ?? "class");
      const rel = !direct ? `inherits from ${a.name}` : kindA === "interface" || kindA === "trait" ? `implements ${a.name}` : `extends ${a.name}`;
      for (const m of mine) {
        // Rust: only methods written in `impl Trait for T` implement the trait (an inherent method of the same name does not)
        if (m.language === "rust" && kindA === "trait" && m.meta.traitImpl !== a.name) continue;
        if (needsVirtual && kindA !== "interface" && !virtualNames.has(m.name)) continue;
        for (const b of theirs) if (b.name === m.name) emit(b, m, `a call through ${b.qn} may run ${m.qn} (${c.name} ${rel})`);
      }
    }
  }

  // Go: implicit interfaces — a struct whose method set covers every method of a project interface
  const goTypes = classes.filter((c) => c.language === "go");
  const goInterfaces = goTypes.map((i) => ({ i, ms: methodsOf(i) })).filter((x) => x.i.meta.classKind === "interface" && x.ms.length > 0);
  for (const t of goTypes) {
    if (t.meta.classKind === "interface") continue;
    const mine = methodsOf(t);
    if (!mine.length) continue;
    const byName = new Map<string, N[]>();
    for (const m of mine) push(byName, m.name, m);
    for (const { i, ms } of goInterfaces) {
      if (!ms.every((m) => byName.has(m.name))) continue;
      for (const b of ms) for (const m of byName.get(b.name)!) emit(b, m, `a call through ${b.qn} may run ${m.qn} (${t.name} defines every method of interface ${i.name}, so it satisfies it)`);
    }
  }

  const sorted = [...out.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const e of sorted) store.insertEdge(e);
  return sorted.length;
}

function push<T>(m: Map<string, T[]>, k: string, v: T): void { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); }
