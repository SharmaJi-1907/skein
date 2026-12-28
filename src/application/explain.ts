import * as path from "node:path";
import type { GraphStore } from "../graph/store.js";
import type { Fact, GraphNode } from "../domain/kinds.js";
import { fmtInt } from "../domain/format.js";
import { LIBRARY_USAGE, type LibraryUsage } from "../facts/libraries.js";
import { CALLED_HERE, HAS_DEFAULT } from "./query.js";

/**
 * `skein explain`: the project, a library or one piece of code in plain words, for someone who did not write it.
 * Every sentence is a template filled from the graph, the facts and the comments in the code. No AI writes anything
 * (D4), guesses are never stated as facts (D9), and what could not be determined is said.
 */

const DEPENDS = "('imports','calls','inherits','reads_global','writes_global','bridges_to')";
export const SIDE_FOLDER = /(^|\/)(examples?|samples?|demos?|docs?|docs_src|benchmarks?|bench|fixtures|scripts|tools|\.[^/]+)\//i;
export function isTestFile(p: string): boolean {
  return /(^|\/)(tests?|__tests__|specs?|testing)\//i.test(p) || /(^|\/)(test_[^/]*|conftest)\.py$|_test\.\w+$|_spec\.rb$|\.(test|spec)\.\w+$|(Test|Tests)\.(java|kt|cs|scala)$/.test(p);
}

interface FileInfo { path: string; language: string; lines: number; doc: string | null; test: boolean; side: boolean }
interface Link { from: string; to: string; count: number; /** At least one of the links behind it is certain (D9). */ sure: boolean }
export interface LibraryPlace { path: string; line: number | null; uses: LibraryUsage["uses"] }
export interface LibraryCard { name: string; standard: boolean; files: number; testsOnly: boolean; uses: { name: string; count: number }[]; places: LibraryPlace[] }
export interface PartCard { name: string; files: number; lines: number; doc: string | null; docFrom: string | null; main: { name: string; kind: string; path: string; line: number | null; doc: string | null; usedBy: number }[]; libraries: string[]; uses: { part: string; links: number }[] }
export interface StartPoint { how: string; what: string; path: string | null; line: number | null; doc: string | null; /** A way the whole program starts, not one command of it. */ whole: boolean; /** In examples, docs or scripts. */ side: boolean }
export interface Overview {
  name: string; about: { text: string; from: string } | null; root: string;
  size: { files: number; lines: number; tests: number }; languages: { language: string; files: number; lines: number }[];
  starts: StartPoint[]; routes: StartPoint[]; parts: PartCard[]; morePart: number; libraries: LibraryCard[]; standard: string[];
  outside: { kind: string; count: number; example: string }[]; missingConfig: string[]; readFirst: { path: string; why: string; doc: string | null }[];
  unclear: { calls: number; total: number; failures: number; unsupported: string[] };
}

const docOf = (n: GraphNode | null | undefined): string | null => (typeof n?.meta?.doc === "string" ? n.meta.doc : null);
const count = <K,>(m: Map<K, number>, k: K, by = 1) => m.set(k, (m.get(k) ?? 0) + by);

function codeFiles(store: GraphStore, codeLanguages: ReadonlySet<string>): FileInfo[] {
  const rows = store.db.prepare(`SELECT f.path, f.language, f.line_count lines, json_extract(n.meta, '$.doc') doc FROM files f JOIN nodes n ON n.path = f.path AND n.kind = 'file' ORDER BY f.path`).all() as unknown as { path: string; language: string; lines: number; doc: string | null }[];
  return rows.filter((r) => codeLanguages.has(r.language) && r.lines > 0).map((r) => ({ ...r, test: isTestFile(r.path), side: SIDE_FOLDER.test(r.path) }));
}

export function fileLinks(store: GraphStore): Link[] {
  return (store.db.prepare(`SELECT s.path "from", t.path "to", count(*) count, max(e.confidence = 'certain') sure FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
    WHERE e.kind IN ${DEPENDS} AND e.confidence <> 'unknown' AND t.is_wall = 0 AND s.path <> t.path GROUP BY 1, 2 ORDER BY 1, 2`).all() as unknown as (Omit<Link, "sure"> & { sure: number })[]).map((l) => ({ ...l, sure: l.sure === 1 }));
}

export function libraryCards(store: GraphStore): LibraryCard[] {
  const by = new Map<string, LibraryCard>();
  for (const f of store.listFacts(LIBRARY_USAGE)) {
    const u = JSON.parse(f.value) as LibraryUsage; const key = `${u.standard}:${f.key}`;
    let c = by.get(key); if (!c) by.set(key, c = { name: f.key, standard: u.standard, files: 0, testsOnly: true, uses: [], places: [] });
    c.files++; if (!isTestFile(f.path!)) c.testsOnly = false;
    c.places.push({ path: f.path!, line: f.line, uses: u.uses });
  }
  for (const c of by.values()) {
    const m = new Map<string, number>(); for (const p of c.places) for (const u of p.uses) count(m, u.name, u.count);
    c.uses = [...m].map(([name, k]) => ({ name, count: k })).sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
    c.places.sort((a, b) => Number(isTestFile(a.path)) - Number(isTestFile(b.path)) || (a.path < b.path ? -1 : 1));
  }
  return [...by.values()].sort((a, b) => Number(a.testsOnly) - Number(b.testsOnly) || b.files - a.files || (a.name < b.name ? -1 : 1));
}

/** Split the code into a handful of parts by folder: open a folder while one part holds most of the files. */
export function splitParts(files: string[]): Map<string, string[]> {
  const open = (dir: string, list: string[]) => {
    const m = new Map<string, string[]>();
    for (const p of list) { const rest = p.slice(dir.length); const i = rest.indexOf("/"); const k = i < 0 ? `${dir}*` : dir + rest.slice(0, i + 1); const l = m.get(k); if (l) l.push(p); else m.set(k, [p]); }
    return m;
  };
  if (files.length <= 8) return new Map(files.map((f) => [f, [f]]));
  let parts = open("", files);
  for (let i = 0; i < 12; i++) {
    const big = [...parts].filter(([k, v]) => k.endsWith("/") && v.some((p) => p.indexOf("/", k.length) >= 0)).sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))[0];
    if (!big || (parts.size > 2 && big[1].length <= files.length * 0.4)) break;
    const inner = open(big[0], big[1]);
    if (parts.size > 1 && parts.size - 1 + inner.size > 14) break;
    parts = new Map([...parts].flatMap(([k, v]) => (k === big[0] ? [...inner] : [[k, v] as [string, string[]]])));
  }
  // loose files of a small folder, or of a project with no folders, are each a part of their own
  return new Map([...parts].flatMap(([k, v]) => (k.endsWith("*") && (parts.size === 1 || v.length === 1 || (v.length <= 4 && parts.size + v.length <= 14)) ? v.map((f) => [f, [f]] as [string, string[]]) : [[k.replace(/\*$/, "") || "(top folder)", v] as [string, string[]]])));
}

const INDEX_FILE = /(^|\/)(__init__\.py|index\.\w+|mod\.rs|lib\.rs|main\.\w+|app\.\w+|package-info\.java|doc\.go)$/;
const MAX_PARTS = 12;

export function projectOverview(store: GraphStore, codeLanguages: ReadonlySet<string>): Overview {
  const root = store.getMeta("root") ?? ""; const files = codeFiles(store, codeLanguages);
  const links = fileLinks(store); const libs = libraryCards(store);
  const own = files.filter((f) => !f.test); let shown = own.filter((f) => !f.side); if (shown.length === 0) shown = own;
  const info = new Map(files.map((f) => [f.path, f]));
  const parts = splitParts(shown.map((f) => f.path)); const partOf = new Map<string, string>();
  for (const [name, list] of parts) for (const p of list) partOf.set(p, name);

  // who uses what, by distinct user, from code that is not a test
  const users = store.db.prepare(`SELECT t.id, t.name, t.kind, t.path, t.start_line line, json_extract(t.meta, '$.doc') doc, s.path sp, count(DISTINCT s.id) k FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
    WHERE e.kind IN ('calls','inherits') AND e.confidence <> 'unknown' AND t.kind IN ('class','function') AND t.is_wall = 0 GROUP BY t.id, s.path`).all() as unknown as { id: string; name: string; kind: string; path: string; line: number; doc: string | null; sp: string; k: number }[];
  const usedBy = new Map<string, number>(); for (const u of users) if (!isTestFile(u.sp)) count(usedBy, u.id, u.k);
  const symbols = store.db.prepare(`SELECT id, name, kind, path, start_line line, end_line - start_line size, json_extract(meta, '$.doc') doc FROM nodes WHERE kind IN ('class','function') AND parent_id IN (SELECT id FROM nodes WHERE kind = 'file') ORDER BY path, start_line`).all() as unknown as { id: string; name: string; kind: string; path: string; line: number; size: number; doc: string | null }[];
  const symbolsOf = new Map<string, typeof symbols>(); for (const s of symbols) { const k = partOf.get(s.path); if (k) { const l = symbolsOf.get(k); if (l) l.push(s); else symbolsOf.set(k, [s]); } }

  const partLinks = new Map<string, Map<string, number>>(); const fanIn = new Map<string, number>(); const outLinks = new Map<string, Link[]>();
  for (const l of links) {
    if (!info.has(l.from) || !info.has(l.to) || info.get(l.from)!.test) continue;
    count(fanIn, l.to); const o = outLinks.get(l.from); if (o) o.push(l); else outLinks.set(l.from, [l]);
    const a = partOf.get(l.from), b = partOf.get(l.to); if (!a || !b || a === b) continue;
    if (!partLinks.has(a)) partLinks.set(a, new Map()); count(partLinks.get(a)!, b, l.count);
  }
  const cards: PartCard[] = [...parts].map(([name, list]) => {
    const at = new Set(list);
    const byDepth = [...list].sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
    const front = list.length === 1 ? list[0] : byDepth.find((p) => INDEX_FILE.test(p) && p.split("/").length === byDepth[0]!.split("/").length && info.get(p)!.doc);
    const main = [...(symbolsOf.get(name) ?? [])].sort((a, b) => (usedBy.get(b.id) ?? 0) - (usedBy.get(a.id) ?? 0) || b.size - a.size).slice(0, 4);
    return { name, files: list.length, lines: list.reduce((a, p) => a + info.get(p)!.lines, 0), doc: front ? info.get(front)!.doc : null, docFrom: front && info.get(front)!.doc ? front : null,
      main: main.map((s) => ({ name: s.name, kind: s.kind, path: s.path, line: s.line, doc: s.doc, usedBy: usedBy.get(s.id) ?? 0 })),
      libraries: libs.filter((l) => !l.standard).map((l) => ({ n: l.name, k: l.places.filter((p) => at.has(p.path)).length })).filter((x) => x.k).sort((a, b) => b.k - a.k).slice(0, 5).map((x) => x.n),
      uses: [...(partLinks.get(name) ?? [])].map(([part, k]) => ({ part, links: k })).sort((a, b) => b.links - a.links || (a.part < b.part ? -1 : 1)) };
  }).sort((a, b) => b.lines - a.lines || (a.name < b.name ? -1 : 1));

  const { starts, routes } = startPoints(store);
  const readFirst = readingOrder(shown, starts, routes, outLinks, fanIn, info);
  const facts = (c: string) => store.listFacts(c).filter((f) => !f.path || !isTestFile(f.path));
  const outside = new Map<string, { count: number; example: string }>();
  for (const f of facts("exit_points")) { const o = outside.get(f.key); if (o) o.count++; else outside.set(f.key, { count: 1, example: `${f.value.replace(/\s{2,}/g, " ")}, ${f.path}${f.line ? ":" + f.line : ""}` }); }
  const about = store.listFacts("about")[0]; const langs = new Map<string, { files: number; lines: number }>();
  for (const f of files) { const l = langs.get(f.language) ?? { files: 0, lines: 0 }; l.files++; l.lines += f.lines; langs.set(f.language, l); }
  const calls = store.db.prepare("SELECT count(*) total, sum(confidence = 'unknown') unknown FROM edges WHERE kind IN ('calls','imports','inherits','uses_library')").get() as { total: number; unknown: number | null };
  const parsed = new Set((store.db.prepare("SELECT DISTINCT language FROM nodes WHERE kind IN ('class','function','method','module_code')").all() as { language: string }[]).map((r) => r.language));
  const name = store.listFacts("manifests").filter((f) => f.key === "project_name" && f.path && !f.path.includes("/"))[0]?.value;
  return {
    name: name ?? (path.basename(root) || root), about: about ? { text: about.value, from: about.path! } : null, root,
    size: { files: files.length, lines: files.reduce((a, f) => a + f.lines, 0), tests: files.length - own.length },
    languages: [...langs].map(([language, l]) => ({ language, ...l })).sort((a, b) => b.lines - a.lines),
    starts, routes, parts: cards.slice(0, MAX_PARTS), morePart: Math.max(0, cards.length - MAX_PARTS), libraries: libs.filter((l) => !l.standard), standard: libs.filter((l) => l.standard && !l.testsOnly).map((l) => l.name),
    outside: [...outside].map(([kind, o]) => ({ kind, ...o })).sort((a, b) => b.count - a.count), missingConfig: [...new Set(facts("config_undefined").filter((f) => !f.value.endsWith(HAS_DEFAULT) && !SYSTEM_SETTING.test(f.key)).map((f) => f.key))], readFirst,
    unclear: { calls: calls.unknown ?? 0, total: calls.total, failures: store.listFailures().length, unsupported: [...langs.keys()].filter((l) => !parsed.has(l)) },
  };
}

/** Set by the operating system, the shell or the tool that starts the program, not by its user. */
const SYSTEM_SETTING = /^(PATH|HOME|USER|USERNAME|LOGNAME|SHELL|PWD|OLDPWD|TMP|TEMP|TMPDIR|LANG|LC_\w+|TERM|COLORTERM|COLUMNS|LINES|NO_COLOR|FORCE_COLOR|EDITOR|VISUAL|PAGER|DISPLAY|HOSTNAME|OS|APPDATA|LOCALAPPDATA|USERPROFILE|PROGRAMFILES|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|XDG_\w+|CI|GITHUB_ACTIONS|NODE_ENV|NODE_OPTIONS|npm_\w+|INIT_CWD|PYTHONPATH|VIRTUAL_ENV|GOPATH|GOROOT|JAVA_HOME)$/;

/** How the program starts, most direct first; routes apart. Tests, CI and linters are not how a program starts. */
export function startPoints(store: GraphStore): { starts: StartPoint[]; routes: StartPoint[] } {
  const WHOLE = /^(python __main__|main function|main method|console script|package bin|docker|Procfile|compose service|systemd|django manage|arduino|cmake exec|android activity|ROS launch|npm run|conventional)/i;
  const found = new Map<string, StartPoint & { r: number }>(); const routes: StartPoint[] = [];
  for (const f of store.listFacts("entry_points")) {
    if ((f.path && isTestFile(f.path)) || /^test |GitHub Actions/.test(f.key) || (f.key.startsWith("npm run ") && !/^npm run (start|dev|serve)$/.test(f.key))) continue;
    const side = !!f.path && SIDE_FOLDER.test(f.path) && !/^(package bin|console script)/.test(f.key);
    if (f.key.startsWith("http route")) {
      const m = /^(.*?)  \((.*?)\)/.exec(f.value);
      // the comment of the function the route names; a route registered inside another function has none of its own
      const handler = m && f.path ? store.nodesInFile(f.path).find((n) => n.qualifiedName === m[2] && (n.anchor?.startLine ?? 0) >= (f.line ?? 0)) : null;
      routes.push({ how: f.key.slice(10).trim() || "any", what: `${m?.[1] ?? f.value.replace(CALLED_HERE, "")}${m ? ` → ${m[2]}` : ""}`, path: f.path, line: f.line, doc: docOf(handler), whole: false, side }); continue;
    }
    // `npm run dev` = `tsx src/cli/index.ts`: the project file the command names
    const named = f.key.startsWith("npm run ") ? f.value.split(/\s+/).map((w) => w.replace(/^\.\//, "")).find((w) => /\.\w+$/.test(w) && store.fileNode(w)) : undefined;
    const where = named ?? f.path; const node = !named && f.path && f.line ? store.unitAt(f.path, f.line) : null;
    const whole = WHOLE.test(f.key);
    const r = (side ? 5 : 0) + (/^conventional/.test(f.key) ? 2 : whole && !f.key.startsWith("npm") ? 0 : 1);
    const s = { how: f.key, what: f.value.replace(/\s{2,}/g, " "), path: where, line: named ? null : f.line, doc: docOf(node) ?? (where ? docOf(store.fileNode(where)) : null), whole, side, r };
    const key = s.path && s.line ? `${s.path}:${s.line}` : `${s.path}|${f.key}|${f.value}`; // one definition, one way in
    const prev = found.get(key); if (!prev || prev.r > s.r || (prev.r === s.r && prev.how.startsWith("main function"))) found.set(key, s);
  }
  const all = [...found.values()]; const known = new Set(all.filter((x) => !x.how.startsWith("conventional")).map((x) => x.path));
  const starts = all.filter((x) => !x.how.startsWith("conventional") || !known.has(x.path))
    .sort((a, b) => a.r - b.r || (a.path ?? "").split("/").length - (b.path ?? "").split("/").length || ((a.path ?? "") < (b.path ?? "") ? -1 : 1)).map(({ r: _r, ...x }) => x);
  return { starts, routes: routes.sort((a, b) => Number(a.side) - Number(b.side) || ((a.path ?? "") < (b.path ?? "") ? -1 : a.path === b.path ? (a.line ?? 0) - (b.line ?? 0) : 1)) };
}

/** Where to start reading: the way in, then what it reaches, the files most others rely on first. */
function readingOrder(files: FileInfo[], starts: StartPoint[], routes: StartPoint[], out: Map<string, Link[]>, fanIn: Map<string, number>, info: Map<string, FileInfo>): Overview["readFirst"] {
  const ok = new Set(files.map((f) => f.path)); for (const s of starts) if (s.whole && !s.side && s.path && info.has(s.path)) ok.add(s.path);
  const picked = new Map<string, string>();
  const relied = (p: string) => { const k = fanIn.get(p) ?? 0; return k ? `${fmtInt(k)} other ${k === 1 ? "file relies" : "files rely"} on it` : ""; };
  for (const s of starts) if (s.whole && !s.side && s.path && ok.has(s.path) && !picked.has(s.path) && picked.size < 2) picked.set(s.path, s.how.startsWith("conventional") ? "named like a starting point" : "the program starts here");
  if (![...picked.keys()].some((p) => out.has(p))) {
    const top = files.filter((f) => !fanIn.get(f.path) && (out.get(f.path)?.length ?? 0) > 1).sort((a, b) => out.get(b.path)!.length - out.get(a.path)!.length)[0];
    if (top) picked.set(top.path, `nothing else uses it and it uses ${fmtInt(out.get(top.path)!.length)} files, so it is probably a way in`);
  }
  let level = [...picked.keys()]; const seen = new Set(level);
  for (let d = 0; d < 3 && picked.size < 7 && level.length; d++) {
    const next = new Set<string>(); for (const p of level) for (const l of out.get(p) ?? []) if (ok.has(l.to) && !seen.has(l.to)) next.add(l.to);
    const order = [...next].sort((a, b) => (fanIn.get(b) ?? 0) - (fanIn.get(a) ?? 0) || (a < b ? -1 : 1)); for (const p of order) seen.add(p);
    for (const p of order.slice(0, d === 0 ? 4 : 3)) if (picked.size < 7) picked.set(p, [d === 0 ? "used directly by the files above" : "used by those files", relied(p)].filter(Boolean).join("; "));
    level = order;
  }
  const routeFiles = new Map<string, number>(); for (const r of routes) if (r.path && ok.has(r.path)) count(routeFiles, r.path);
  for (const [p, k] of [...routeFiles].sort((a, b) => b[1] - a[1]).slice(0, 2)) if (!picked.has(p) && picked.size < 8) picked.set(p, `answers ${fmtInt(k)} web ${k === 1 ? "address" : "addresses"}`);
  for (const [p] of [...fanIn].filter(([p]) => ok.has(p)).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 5)) if (!picked.has(p) && picked.size < 6) picked.set(p, relied(p));
  if (!picked.size) for (const f of [...files].sort((a, b) => b.lines - a.lines).slice(0, 3)) picked.set(f.path, "one of the largest files");
  return [...picked].map(([p, why]) => ({ path: p, why, doc: info.get(p)!.doc }));
}

// ------------------------------------------------------------------ one piece of code

export interface Ref { name: string; kind: string; path: string | null; line: number | null; doc: string | null; sure: boolean; how: string }
export interface CodeCard {
  name: string; kind: string; path: string | null; line: number | null; endLine: number | null; language: string; doc: string | null; id: string;
  takes: { name: string; type: string | null }[] | null; returns: string | null; basedOn: string[]; startsFrom: string[];
  contains: { name: string; kind: string; line: number | null; doc: string | null }[];
  uses: Ref[]; libraries: { name: string; standard: boolean; uses: string[] }[]; usedBy: Ref[]; usedByTests: number; unclear: { line: number | null; what: string; why: string }[]; unclearTotal: number;
}

export function codeCard(store: GraphStore, id: string): CodeCard | null {
  const n = store.getNode(id); if (!n || n.kind === "folder" || n.isWall) return null;
  const p = n.anchor?.path ?? null; const from = n.anchor?.startLine ?? 0, to = n.anchor?.endLine ?? 0; const whole = n.kind === "file";
  const inside: GraphNode[] = []; const todo = [n.id]; while (todo.length) for (const c of store.children(todo.pop()!)) { inside.push(c); todo.push(c.id); }
  const mine = new Set([n.id, ...inside.map((x) => x.id)]);
  const libs: CodeCard["libraries"] = []; const explained = new Set<number>();
  if (p) for (const f of store.listFacts(LIBRARY_USAGE)) {
    if (f.path !== p) continue; const u = JSON.parse(f.value) as LibraryUsage;
    // decorators sit above the definition they belong to
    const top = whole ? 0 : from - (Array.isArray(n.meta?.decorators) ? n.meta.decorators.length : 0);
    const uses = u.uses.filter((x) => whole || x.lines.some((l) => l >= top && l <= to)); if (!uses.length && !whole) continue;
    for (const x of uses) for (const l of x.lines) explained.add(l);
    libs.push({ name: f.key, standard: u.standard, uses: uses.map((x) => x.name) });
  }
  const ref = (other: GraphNode, how: string, sure: boolean): Ref => ({ name: other.name === "<module>" || other.kind === "file" ? other.anchor?.path ?? other.name : other.qualifiedName, kind: other.name === "<module>" ? "file" : other.kind, path: other.anchor?.path ?? null, line: other.anchor?.startLine ?? null, doc: docOf(other), sure, how });
  const uses = new Map<string, Ref>(); const usedBy = new Map<string, Ref>(); const unclear: CodeCard["unclear"] = [];
  const out = [...mine].flatMap((x) => store.edgesFrom(x)).sort((a, b) => (a.anchor?.startLine ?? 0) - (b.anchor?.startLine ?? 0) || (a.id < b.id ? -1 : 1));
  for (const e of out) {
    if (e.kind === "contains") continue;
    if (!e.targetId) { if (!explained.has(e.anchor?.startLine ?? -1)) unclear.push({ line: e.anchor?.startLine ?? null, what: e.rawTarget ?? "?", why: e.reason ?? "" }); continue; }
    if (mine.has(e.targetId)) continue;
    const t = store.getNode(e.targetId); if (!t || t.isWall) continue;
    if (e.kind === "imports" && whole === false) continue;
    const prev = uses.get(t.id); if (!prev) uses.set(t.id, ref(t, howOf(e.kind, e.rawTarget, e.meta), e.confidence === "certain")); else if (e.confidence === "certain") prev.sure = true;
  }
  for (const x of mine) for (const e of store.edgesTo(x)) {
    if (e.kind === "contains" || mine.has(e.sourceId)) continue;
    const s = store.getNode(e.sourceId); if (!s) continue;
    const prev = usedBy.get(s.id); if (!prev) usedBy.set(s.id, ref(s, howOf(e.kind, e.rawTarget, e.meta), e.confidence === "certain")); else if (e.confidence === "certain") prev.sure = true;
  }
  const params = Array.isArray(n.meta?.params) ? (n.meta.params as unknown[]) : null; const types = (n.meta?.annotations ?? {}) as Record<string, string>;
  // a file importing this file says nothing more when one of its functions is already listed
  const dropFiles = (l: Ref[]) => { const units = new Set(l.filter((r) => r.kind !== "file").map((r) => r.path)); return l.filter((r) => r.kind !== "file" || !units.has(r.path)); };
  const by = dropFiles([...usedBy.values()]); const app = by.filter((r) => !r.path || !isTestFile(r.path));
  const starts = p ? store.listFacts("entry_points").filter((f: Fact) => f.path === p && (whole || (f.line !== null && f.line <= to && f.line >= from - 5 && store.unitAt(p, Math.max(f.line, from))?.id === n.id))).map((f) => `${f.key}: ${f.value.replace(CALLED_HERE, "").replace(/\s{2,}/g, " ")}`) : [];
  return {
    name: n.qualifiedName, kind: n.kind, path: p, line: n.anchor?.startLine ?? null, endLine: n.anchor?.endLine ?? null, language: n.language, doc: docOf(n), id: n.id,
    takes: params ? params.map((x) => { const s = typeof x === "string" ? x : String((x as { name?: unknown })?.name ?? ""); return { name: s, type: types[s.replace(/^\*+/, "")] ?? types[s] ?? null }; }).filter((x) => x.name && x.name !== "self" && x.name !== "cls") : null,
    returns: typeof n.meta?.returns === "string" ? n.meta.returns : null, basedOn: Array.isArray(n.meta?.bases) ? (n.meta.bases as unknown[]).filter((x): x is string => typeof x === "string") : [], startsFrom: [...new Set(starts)],
    contains: store.children(n.id).filter((c) => c.kind !== "module_code" && c.kind !== "global").sort((a, b) => (a.anchor?.startLine ?? 0) - (b.anchor?.startLine ?? 0)).map((c) => ({ name: c.name, kind: c.kind, line: c.anchor?.startLine ?? null, doc: docOf(c) })),
    uses: dropFiles([...uses.values()]), libraries: libs, usedBy: app, usedByTests: by.length - app.length, unclear: unclear.slice(0, 200), unclearTotal: unclear.length,
  };
}

function howOf(kind: string, raw: string | null, meta?: Record<string, unknown>): string {
  if (kind === "bridges_to") { const b = String(meta?.bridge ?? ""); return b === "db" ? `database table ${raw ?? ""}` : b === "http" ? `web request to ${raw ?? ""}` : b === "config" ? `setting ${raw ?? ""}` : b === "launch" ? (meta?.how === "uses" ? `names the file ${raw ?? ""}` : `starts the program ${raw ?? ""}`) : `message on ${raw ?? ""}`; }
  return { calls: "calls", imports: "imports", inherits: "is based on", reads_global: "reads", writes_global: "changes" }[kind] ?? kind;
}

// ------------------------------------------------------------------ plain-words text (Markdown)

const s = (k: number, one: string, many = one + "s") => `${fmtInt(k)} ${k === 1 ? one : many}`;
const at = (p: string | null, l: number | null) => (p ? `${p}${l ? ":" + l : ""}` : "");
const list = (xs: string[], max: number) => xs.slice(0, max).join(", ") + (xs.length > max ? ` and ${fmtInt(xs.length - max)} more` : "");
const code = (x: string) => "`" + x.replace(/`/g, "'") + "`";
const KIND: Record<string, string> = { method: "function of a class", module_code: "top-level code", global: "shared variable", file: "file", class: "class", function: "function" };
/** Everything printed comes from someone else's files: no control characters reach the terminal. */
const safe = (lines: string[]) => lines.join("\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "").replace(/\n{3,}/g, "\n\n");

export function overviewText(o: Overview): string {
  const L: string[] = [`# ${o.name}, explained`, ""];
  if (o.about) L.push(`> ${o.about.text}`, `> (from ${o.about.from})`, "");
  if (!o.size.files) { L.push("No source code was found in this folder.", ""); return safe(L); }
  L.push(`${s(o.size.files, "code file")}, ${s(o.size.lines, "line")}${o.size.tests ? `, of which ${s(o.size.tests, "file is a test", "files are tests")}` : ""}. Written in ${list(o.languages.map((l) => `${l.language} (${s(l.files, "file")})`), 5)}.`, "");
  L.push("## How it starts", "");
  if (!o.starts.length && !o.routes.length) L.push("No starting point was found. This may be a library that other programs import.");
  for (const x of o.starts.slice(0, 8)) L.push(`- **${x.how}**: ${code(x.what)}${x.path && !x.what.includes(x.path) ? ` in ${at(x.path, x.line)}` : ""}${x.doc ? `. "${x.doc}"` : ""}`);
  if (o.starts.length > 8) L.push(`- and ${fmtInt(o.starts.length - 8)} more (skein facts lists them)`);
  L.push("");
  if (o.routes.length) {
    L.push(`### Web addresses it answers (${fmtInt(o.routes.length)})`, "");
    const own = o.routes.filter((r) => !r.side); const shown = own.length ? own : o.routes;
    for (const r of shown.slice(0, 15)) L.push(`- ${r.how === "any" ? "" : r.how + " "}${code(r.what)} in ${at(r.path, r.line)}${r.doc ? `. "${r.doc}"` : ""}`);
    if (shown.length > 15) L.push(`- and ${fmtInt(shown.length - 15)} more (skein facts lists them)`);
    if (shown.length < o.routes.length) L.push(`- and ${fmtInt(o.routes.length - shown.length)} in examples, docs or scripts`);
    else if (!own.length) L.push("", "All of these are in examples, docs or scripts, not in the main code.");
    L.push("");
  }
  L.push("## The main parts", "");
  for (const p of o.parts) {
    L.push(`### ${p.name}`, `${s(p.files, "file")}, ${s(p.lines, "line")}.${p.doc ? ` "${p.doc}"` : ""}`, "");
    for (const m of p.main) L.push(`- ${m.kind} ${code(m.name)}${p.files > 1 ? ` (${at(m.path, m.line)})` : ""}${m.usedBy ? `, used in ${s(m.usedBy, "place")}` : ""}${m.doc ? `: "${m.doc}"` : ""}`);
    if (p.libraries.length) L.push(`- libraries: ${p.libraries.map(code).join(", ")}`);
    if (p.uses.length) L.push(`- relies on: ${list(p.uses.map((u) => u.part), 5)}`);
    L.push("");
  }
  if (o.morePart) L.push(`and ${s(o.morePart, "smaller part")} not shown.`, "");
  L.push("## Libraries it uses", "");
  const real = o.libraries.filter((l) => !l.testsOnly), tests = o.libraries.filter((l) => l.testsOnly);
  if (!o.libraries.length) L.push("No outside libraries were found.");
  for (const l of real.slice(0, 20)) L.push(`- **${l.name}**, in ${s(l.files, "file")}${l.uses.length ? `. Used for: ${list(l.uses.map((u) => code(u.name)), 6)}` : `. Imported in ${at(l.places[0]!.path, l.places[0]!.line)}; no direct call to it was found`}`);
  if (real.length > 20) L.push(`- and ${fmtInt(real.length - 20)} more: ${list(real.slice(20).map((l) => l.name), 20)}`);
  if (tests.length) L.push(`- only in tests: ${list(tests.map((l) => l.name), 10)}`);
  if (o.standard.length) L.push(`- built into the language: ${list(o.standard, 15)}`);
  L.push("");
  if (o.outside.length || o.missingConfig.length) {
    L.push("## What it touches outside itself", "");
    for (const x of o.outside.slice(0, 8)) L.push(`- ${x.kind}, ${s(x.count, "place")}. For example ${x.example}`);
    if (o.missingConfig.length) L.push(`- settings you probably have to provide (read by the code, no default seen, defined nowhere in the project): ${list(o.missingConfig.map(code), 12)}`);
    L.push("");
  }
  L.push("## Read these first", "");
  o.readFirst.forEach((f, i) => L.push(`${i + 1}. ${code(f.path)}: ${f.why}.${f.doc ? ` "${f.doc}"` : ""}`));
  L.push("", "## What Skein could not tell", "");
  const u = o.unclear;
  if (u.calls) L.push(`- ${fmtInt(u.calls)} of ${s(u.total, "link")} (${Math.round((u.calls / u.total) * 100)}%) could not be followed, usually because the target is only known while the program runs. There are connections not shown here.`);
  if (u.failures) L.push(`- ${s(u.failures, "file")} could not be read completely (skein facts lists them).`);
  if (u.unsupported.length) L.push(`- not analysed inside: ${u.unsupported.join(", ")} files.`);
  L.push("- Skein shows what the code does and connects to, not why it was written that way. Text in quotes is a comment from the code and may be out of date.", "");
  L.push("Next: `skein explain <name>` explains one file, class, function or library.", "");
  return safe(L);
}

export function libraryText(cards: LibraryCard[]): string {
  const L: string[] = [];
  for (const c of cards) {
    L.push(`# ${c.name}`, "", `${c.standard ? "Built into the language" : "An outside library"}, used in ${s(c.files, "file")}${c.testsOnly ? " (tests only)" : ""}.`, "");
    if (c.uses.length) { L.push("## What this project uses from it", ""); for (const u of c.uses.slice(0, 25)) L.push(`- ${code(u.name)}, ${s(u.count, "time")}`); if (c.uses.length > 25) L.push(`- and ${fmtInt(c.uses.length - 25)} more`); L.push(""); }
    L.push("## Where", "");
    for (const p of c.places.slice(0, 25)) L.push(`- ${at(p.path, p.line)}${p.uses.length ? `: ${list(p.uses.map((u) => `${u.name} (line ${list(u.lines.map(String), 3)})`), 5)}` : ": imported; no direct call to it was found"}`);
    if (c.places.length > 25) L.push(`- and ${s(c.places.length - 25, "more file")}`);
    L.push("");
  }
  L.push("Only calls through the name the file imported are counted; objects passed between functions are not followed.", "");
  return safe(L);
}

export function codeText(c: CodeCard): string {
  const L: string[] = [`# ${c.kind === "file" ? c.name : c.name === "<module>" ? c.path : c.name}`, ""];
  const where = c.kind === "file" ? `A ${c.language} file, ${s(c.endLine ?? 0, "line")}.` : `A ${KIND[c.kind] ?? c.kind} in ${at(c.path, c.line)}${c.endLine && c.line ? `, ${s(c.endLine - c.line + 1, "line")} long` : ""}.`;
  L.push(where, c.doc ? `Its own comment says: "${c.doc}"` : "It has no comment of its own.", "");
  for (const x of c.startsFrom.slice(0, 5)) L.push(`Started by ${x}`);
  if (c.startsFrom.length) L.push("");
  if (c.takes) L.push(c.takes.length ? `**Takes in:** ${c.takes.map((t) => code(t.name) + (t.type ? ` (${t.type})` : "")).join(", ")}` : "**Takes in:** nothing");
  if (c.returns) L.push(`**Gives back:** ${code(c.returns)}`);
  if (c.basedOn.length) L.push(`**Based on:** ${c.basedOn.map(code).join(", ")}`);
  if (c.takes || c.returns || c.basedOn.length) L.push("");
  const sure = (r: Ref) => (r.sure ? "" : " (probably)");
  if (c.contains.length) { L.push("## What is inside", ""); for (const x of c.contains.slice(0, 40)) L.push(`- ${x.kind === "method" ? "function" : x.kind} ${code(x.name)}${x.line ? `, line ${x.line}` : ""}${x.doc ? `: "${x.doc}"` : ""}`); if (c.contains.length > 40) L.push(`- and ${fmtInt(c.contains.length - 40)} more`); L.push(""); }
  L.push("## What it uses", "");
  if (!c.uses.length && !c.libraries.length) L.push("Nothing else that Skein could follow.");
  for (const r of c.uses.slice(0, 25)) L.push(`- ${r.how} ${r.how.startsWith("database") || r.how.startsWith("setting") ? `(${at(r.path, r.line)})` : `${code(r.name)}${r.kind === "file" && r.name === r.path ? "" : ` in ${at(r.path, r.line)}`}`}${sure(r)}${r.doc ? `: "${r.doc}"` : ""}`);
  if (c.uses.length > 25) L.push(`- and ${fmtInt(c.uses.length - 25)} more`);
  for (const l of c.libraries) L.push(`- ${l.standard ? "built-in" : "library"} **${l.name}**${l.uses.length ? `: ${list(l.uses.map(code), 8)}` : ""}`);
  L.push("", "## Who uses it", "");
  if (!c.usedBy.length) L.push(c.startsFrom.length ? "Nothing in the project calls it directly; it is started as shown above." : "Nothing in the project that Skein could follow.");
  for (const r of c.usedBy.slice(0, 20)) L.push(`- ${code(r.name)}${r.kind === "file" && r.name === r.path ? "" : ` in ${at(r.path, r.line)}`}${sure(r)}${r.doc ? `: "${r.doc}"` : ""}`);
  if (c.usedBy.length > 20) L.push(`- and ${fmtInt(c.usedBy.length - 20)} more`);
  if (c.usedByTests) L.push(`- ${s(c.usedByTests, "test")}`);
  L.push("");
  if (c.unclearTotal) { L.push("## What Skein could not tell", "", `${s(c.unclearTotal, "call")} could not be followed:`); for (const x of c.unclear.slice(0, 6)) L.push(`- line ${x.line ?? "?"}: ${code(x.what)}, because ${x.why || "the target is not in the source"}`); if (c.unclearTotal > 6) L.push(`- and ${fmtInt(c.unclearTotal - 6)} more`); L.push(""); }
  if (c.kind !== "file") L.push(`Before changing it: \`skein impact ${c.id}\` lists everything that could break.`, "");
  return safe(L);
}
