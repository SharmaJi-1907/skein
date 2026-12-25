import type { Fact } from "../domain/kinds.js";
import type { RawImport, RawReference } from "../adapters/contract.js";
import type { FileRecord } from "../resolve/types.js";
import type { GraphStore } from "../graph/store.js";

/**
 * Which library each file uses, and for what. The graph keeps one wall for all external packages (D6); this lists, per
 * library and file, the names of the library the code calls, with their lines. Only imports the resolver placed outside
 * the project are considered, and only names bound by those imports: nothing is inferred from a name alone.
 */
export interface LibraryUse { name: string; count: number; /** First 20. */ lines: number[] }
export interface LibraryUsage { standard: boolean; uses: LibraryUse[] }
export const LIBRARY_USAGE = "library_usage";
const MAX_USES = 60; const MAX_LINES = 20;

export function collectLibraryUsage(store: GraphStore, files: Map<string, FileRecord>): Fact[] {
  const rows = store.db.prepare(`SELECT e.path, e.start_line line, e.raw_target raw, n.qualified_name wall, n.meta FROM edges e JOIN nodes n ON n.id = e.target_id
    WHERE e.kind = 'uses_library' AND e.path IS NOT NULL ORDER BY e.path, e.start_line, e.id`).all() as unknown as { path: string; line: number; raw: string | null; wall: string; meta: string | null }[];
  const packages = new Map<string, string[]>();
  const byFile = new Map<string, typeof rows>();
  for (const r of rows) {
    if (!packages.has(r.wall)) { let p: string[] = []; try { p = (JSON.parse(r.meta ?? "{}") as { packages?: string[] }).packages ?? []; } catch { /* no package list */ } packages.set(r.wall, [...p].sort((a, b) => b.length - a.length)); }
    const l = byFile.get(r.path); if (l) l.push(r); else byFile.set(r.path, [r]);
  }
  const facts: Fact[] = [];
  for (const [path, outside] of byFile) {
    const f = files.get(path); if (!f) continue;
    const libs = new Map<string, { standard: boolean; line: number; uses: Map<string, LibraryUse> }>();
    const bound = new Map<string, { lib: string; original: string | null }>();
    for (const imp of f.result.imports) {
      const hit = outside.find((o) => o.line === imp.line && (o.raw ?? "").includes(imp.module));
      if (!hit || !imp.module) continue;
      const standard = hit.wall.startsWith("<") && hit.wall !== "<external-packages>";
      const lib = libraryName(imp.module, f.language, standard, packages.get(hit.wall)!);
      if (!lib) continue;
      if (!libs.has(lib)) libs.set(lib, { standard, line: imp.line, uses: new Map() });
      for (const [local, original] of bindings(imp, f.language)) bound.set(local, { lib, original });
    }
    if (!libs.size) continue;
    for (const r of f.result.references) {
      const u = usedName(r, bound, f.language, libs); if (!u) continue;
      const uses = libs.get(u.lib)!.uses; const e = uses.get(u.name);
      if (e) { e.count++; if (e.lines.length < MAX_LINES && e.lines[e.lines.length - 1] !== r.line) e.lines.push(r.line); }
      else if (uses.size < MAX_USES) uses.set(u.name, { name: u.name, count: 1, lines: [r.line] });
    }
    for (const [lib, v] of libs) facts.push({ category: LIBRARY_USAGE, key: lib, value: JSON.stringify({ standard: v.standard, uses: [...v.uses.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1)) } satisfies LibraryUsage), path, line: v.line });
  }
  return facts;
}

/** Local name → the library's own name for it (null: the local name is the module itself). */
function bindings(imp: RawImport, language: string): [string, string | null][] {
  const out: [string, string | null][] = [];
  const renamed = new Set(Object.values(imp.aliases));
  for (const [local, original] of Object.entries(imp.aliases)) {
    const last = original.split(/::|\\|\./).pop()!;
    const whole = original === imp.module && imp.names === null && !(language === "rust" && /^[A-Z]|_/.test(last)) || original === "*";
    out.push([local, whole ? null : original === "default" ? local : last]);
  }
  if (imp.names) for (const n of imp.names) if (n !== "*" && n !== "default" && !renamed.has(n)) out.push([n, n]);
  if (!imp.names && !Object.keys(imp.aliases).length && imp.style !== "include_local" && imp.style !== "include_system") {
    if (language === "go") { const s = imp.module.split("/"); let last = s.pop()!; if (/^v\d+$/.test(last) && s.length) last = s.pop()!; out.push([last.replace(/\.v\d+$/, "").replace(/^go-/, ""), null]); }
    else if (language === "python") out.push([imp.module.split(".")[0]!, null]);
  }
  return out;
}

function usedName(r: RawReference, bound: Map<string, { lib: string; original: string | null }>, language: string, libs: Map<string, unknown>): { lib: string; name: string } | null {
  const look = (target: string): { lib: string; name: string } | null => {
    const parts = target.replace(/\(\.\.\.\)/g, "()").replace(/^\\/, "").split(".");
    const written = parts[0]!; const call = written.endsWith("()") ? "()" : "";
    const head = written.replace(/\(\)$/, "").split("\\").pop()!;
    const b = bound.get(head);
    if (b) return { lib: b.lib, name: b.original === null ? parts.slice(1).join(".") || head : [b.original + call, ...parts.slice(1)].join(".") };
    if (libs.has(head) && language === "rust") return { lib: head, name: parts.slice(1).join(".") || head };
    if (language === "ruby" && /^[A-Z]/.test(head)) { const h = head.split("::")[0]!.toLowerCase(); for (const lib of libs.keys()) if (lib.replace(/[-_/]/g, "") === h) return { lib, name: target }; }
    return null;
  };
  let u = r.localHead ? null : look(r.target);
  if (!u && r.recvInit && r.recvInit !== "require") {
    const made = look(r.recvInit);
    if (made) u = { lib: made.lib, name: `${made.name}().${r.target.split(".").pop()}` };
  }
  return u && /^[\w$.():@!?=<>~-]{1,80}$/.test(u.name) ? u : null;
}

/** The library a module belongs to: the package the resolver recorded when there is one, else the language's naming rule. */
export function libraryName(module: string, language: string, standard: boolean, packages: string[]): string | null {
  if (/^([.~#]|@\/)/.test(module)) return null; // a path alias of the project, not a package
  if (!standard) for (const p of packages) if (module === p || (module.startsWith(p) && /^[/.:\\]/.test(module.slice(p.length)))) return p;
  const s = module.replace(/^node:/, "");
  switch (language) {
    case "javascript": case "typescript": return s.startsWith("@") ? s.split("/").slice(0, 2).join("/") : s.split("/")[0]!;
    case "go": return standard || !s.split("/")[0]!.includes(".") ? s : s.split("/").slice(0, 3).join("/");
    case "rust": return s.split("::").slice(0, standard ? 2 : 1).join("::");
    case "java": case "kotlin": case "scala": return s.split(".").slice(0, standard ? 2 : 3).join(".");
    case "c_sharp": return s.split(".").slice(0, 2).join(".");
    case "php": return s.replace(/^\\/, "").split("\\")[0]!;
    case "c": case "cpp": return s;
    default: return s.split(/[./]/)[0]!;
  }
}

/** What the project says it is: the description in its top manifest, else the first paragraph of its top README. */
export function projectAbout(texts: Map<string, string>): Fact | null {
  const depth = (p: string) => p.split("/").length;
  const top = (re: RegExp) => [...texts.keys()].filter((p) => depth(p) <= 2 && re.test(p.split("/").pop()!)).sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1));
  const fact = (value: string, path: string): Fact => { const v = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim(); return { category: "about", key: "description", value: v.length > 400 ? v.slice(0, 400).replace(/\s\S*$/, "") + "…" : v, path, line: null }; };
  for (const p of top(/^(package\.json|pyproject\.toml|Cargo\.toml)$/)) {
    if (depth(p) > 1) continue;
    let d: unknown;
    if (p.endsWith(".json")) { try { d = (JSON.parse(texts.get(p)!) as { description?: unknown }).description; } catch { /* not valid JSON */ } }
    else d = /^description[ \t]*=[ \t]*"([^"\n]+)"/m.exec(texts.get(p)!)?.[1];
    if (typeof d === "string" && d.trim().length > 8 && !/^add your description here/i.test(d.trim())) return fact(d, p);
  }
  for (const p of top(/^readme(\.\w+)?$/i)) {
    const para: string[] = []; let fence = false;
    for (const raw of texts.get(p)!.slice(0, 20_000).split("\n")) {
      if (/^\s*(```|~~~)/.test(raw)) { fence = !fence; if (para.length) break; continue; }
      if (fence) continue;
      const l = raw.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\][]*)\]\([^)]*\)/g, "$1").replace(/<[^<>]*>/g, "").replace(/[*_`]{1,3}/g, "").trim();
      if (!l || /^([#>|=\-+.:]|\d+\.\s|\[)/.test(l)) { if (para.length) break; continue; }
      para.push(l);
    }
    if (para.join(" ").length > 20) return fact(para.join(" "), p);
  }
  return null;
}
