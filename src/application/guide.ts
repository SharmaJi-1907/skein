import type { GraphStore } from "../graph/store.js";
import type { GraphNode } from "../domain/kinds.js";
import { fmtInt } from "../domain/format.js";
import { changesSinceReview, reviewVersion, setReviewed, type FileChange, type UnitChange } from "./changes.js";
import { codeCard, fileLinks, isTestFile, libraryCards, projectOverview, SIDE_FOLDER, splitParts, startPoints, type LibraryCard, type Ref as CodeRef } from "./explain.js";
import { insideOf, type Inside, type InsideCall } from "./inside.js";
import { level3Slice, readWorkspaceFile } from "./query.js";
import { contentHash } from "../domain/ids.js";
import { isSecretFile } from "../domain/classify.js";
import { documentSays, librarySays, nameSays, roleOf } from "./words.js";

/**
 * The guide: the project as a few blocks at a time, for people who did not write it. `guideMap` answers "what is here and
 * how is it joined" for the project, a folder, a file, a class or a function; `guideCard` explains one block in simple
 * sentences; `guideChanges` says what is different since the last look and what that can reach; `guideTour` is a walk
 * through the project. Every sentence is a template over the graph, a comment in the code, or a guess from a name that
 * says it is one (`from`). No AI writes anything (D4, D29).
 *
 * References: "" the project; "g:<set>:<d|l>:<folder>" a folder (d) or only the files directly in it (l), where set is
 * main, test, side (examples, docs, scripts) or other (not program code); "f:<path>" a file; "n:<id>" a class or
 * function; "lib:<name>" and "std:<name>" a library or a built-in module.
 */

export interface Say { text: string; from: "comment" | "name" | "facts" }
export interface GuideNode {
  ref: string; kind: "folder" | "file" | "document" | "class" | "function" | "code" | "library" | "more"; name: string; say: Say; size: number;
  /** inner: part of what is shown; before / after: outside it, using it or used by it; library. */
  place: "inner" | "before" | "after" | "library"; start: boolean; canOpen: boolean; changed: number; affected: number; layer: number;
  /** Drawn only when selected or on request: tests and examples touch everything. */ quiet: boolean;
  tiles: { ref: string; name: string; size: number }[]; files: number; items?: { ref: string; name: string }[];
}
export interface GuideLink { from: string; to: string; count: number; sure: boolean }
export interface GuideMap { at: string; title: string; kind: string; say: Say; crumbs: { ref: string; name: string }[]; nodes: GuideNode[]; links: GuideLink[]; select: string | null; changedTotal: number; notes: string[] }
export interface GuideItem { ref: string | null; name: string; note: string | null; sure: boolean; path: string | null; line: number | null }
export interface GuideCard {
  ref: string; kind: string; title: string; label: string; say: Say; points: string[]; sections: { title: string; items: GuideItem[]; more: number }[];
  risk: { level: "none" | "few" | "some" | "many"; text: string; tests: string | null; items: GuideItem[]; more: number } | null;
  changed: string | null; unsure: string[]; source: { id: string; path: string; line: number; endLine: number; changedLines: number[] } | null; canOpen: boolean; steps: string | null; ai: string;
}
export interface GuideChanges { since: string | null; /** Send it back with "I have looked at this", so that later edits are not approved unseen. */ version: string; summary: string; files: { path: string; ref: string | null; change: FileChange["change"]; linesAdded: number; linesRemoved: number; approximate: boolean; size: string; units: GuideChangeUnit[] }[]; moreFiles: number; reaches: GuideItem[]; moreReaches: number; ai: string }
export interface GuideChangeUnit { ref: string | null; name: string; kind: string; change: UnitChange["change"]; line: number | null; text: string; warning: string | null; reach: number }
export interface GuideTourStep { at: string; select: string | null; title: string; text: string }

/** What happens inside one function, step by step (inside.ts). */
export interface GuideInside extends Inside { ref: string; title: string; label: string; say: Say; path: string; line: number; /** Why it is not complete, in simple words. */ notes: string[] }

type SetName = "main" | "test" | "side" | "other";
interface File { path: string; language: string; lines: number; doc: string | null; set: SetName }
interface Child { ref: string; name: string; files: File[] }
const MAX_NODES = 16, MAX_NEIGHBOURS = 5, MAX_LIBS = 6, MAX_TILES = 40;
const CODE_KIND: Record<string, string> = { class: "Class", function: "Function", method: "Function", module_code: "Loose code", file: "File" };
/** Language ids as people write them. */
const langName = (l: string) => ({ python: "Python", javascript: "JavaScript", typescript: "TypeScript", c: "C", cpp: "C++", c_sharp: "C#", go: "Go", php: "PHP", sql: "SQL", html: "HTML", css: "CSS" } as Record<string, string>)[l] ?? (l === "unknown" ? "other" : l[0]!.toUpperCase() + l.slice(1));
const plural = (k: number, one: string, many = one + "s") => `${fmtInt(k)} ${k === 1 ? one : many}`;
const base = (p: string) => p.replace(/\/$/, "").split("/").pop() ?? p;
const docOf = (n: GraphNode | null | undefined): string | null => (typeof n?.meta?.doc === "string" && n.meta.doc.trim() ? n.meta.doc.trim() : null);
/** The first sentence, short enough to read at a glance. */
function brief(s: string, max = 160): string {
  const t = s.replace(/\s+/g, " ").trim(); const m = /^(.{8,}?[.!?])(\s|$)/.exec(t); const one = m ? m[1]! : t;
  return one.length > max ? one.slice(0, max - 1).replace(/\s+\S*$/, "") + "…" : one;
}
const and = (xs: string[], max = 3) => (xs.length <= max ? xs.join(", ").replace(/, ([^,]*)$/, " and $1") : `${xs.slice(0, max).join(", ")} and ${fmtInt(xs.length - max)} more`);

/** A sentence for a list, where nothing else says that it is only a guess. */
const told = (s: Say): string => (s.from === "name" && s.text ? `Probably: ${/^[A-Z][A-Z]/.test(s.text) ? s.text : s.text[0]!.toLowerCase() + s.text.slice(1)}` : s.text);
/** The last name in a call as written: `a.b.load(x)` is load. */
const tail = (raw: string) => raw.replace(/\(.*$/s, "").split(/\.|::|->|#/).pop()!.trim();

class Guide {
  readonly files: File[]; readonly byPath = new Map<string, File>();
  readonly links: { from: string; to: string; count: number; sure: boolean }[];
  private kids = new Map<string, Child[]>(); private libs: LibraryCard[] | null = null; private starts: Set<string> | null = null; private diff: ReturnType<typeof changesSinceReview> | null = null; private failed: Map<string, { severity: string; reason: string; line: number | null }[]> | null = null; private loose: Map<string, { id: string; path: string; line: number }[]> | null = null;
  constructor(readonly store: GraphStore, codeLanguages: ReadonlySet<string>) {
    const rows = store.db.prepare("SELECT f.path, f.language, f.line_count lines, json_extract(n.meta,'$.doc') doc FROM files f JOIN nodes n ON n.path = f.path AND n.kind = 'file' ORDER BY f.path").all() as unknown as Omit<File, "set">[];
    // in a ROS package `scripts/` holds the programs themselves, not helpers
    const ros = rows.filter((r) => /(^|\/)package\.xml$/.test(r.path)).map((r) => r.path.slice(0, -"package.xml".length)); const inRos = (p: string) => { const d = ros.find((x) => p.startsWith(x + "scripts/")); return d === undefined ? p : d + p.slice(d.length + "scripts/".length); };
    const set = (r: Omit<File, "set">): SetName => (!codeLanguages.has(r.language) ? "other" : isTestFile(r.path) ? "test" : SIDE_FOLDER.test(inRos(r.path)) ? "side" : "main");
    this.files = rows.map((r) => ({ ...r, set: set(r) }));
    // a project that is all examples or scripts: those are its main code
    if (!this.files.some((f) => f.set === "main")) for (const f of this.files) if (f.set === "side") f.set = "main";
    for (const f of this.files) this.byPath.set(f.path, f);
    this.links = fileLinks(store).filter((l) => this.byPath.has(l.from) && this.byPath.has(l.to));
  }
  get libraries(): LibraryCard[] { return (this.libs ??= libraryCards(this.store)); }
  get changes() { return (this.diff ??= changesSinceReview(this.store)); }
  /** Why a file could not be read, or not completely. */
  failures(p: string) { if (!this.failed) { this.failed = new Map(); for (const f of this.store.listFailures()) { const l = this.failed.get(f.path); if (l) l.push(f); else this.failed.set(f.path, [f]); } } return this.failed.get(p) ?? []; }
  private unread(f: File): string | null { const x = this.failures(f.path).find((y) => y.severity === "skipped" || /^adapter crashed/.test(y.reason)); return x ? x.reason : null; }
  /** Code files that start the program. A file that is only named like one counts when nothing better was found. */
  get startPaths(): Set<string> {
    if (this.starts) return this.starts;
    const all = startPoints(this.store).starts.filter((s) => s.whole && s.path && (!s.side || this.byPath.get(s.path)?.set === "main") && this.byPath.get(s.path)?.set !== "other" && this.byPath.has(s.path)); const real = all.filter((s) => !s.how.startsWith("conventional"));
    return (this.starts = new Set((real.length ? real : all).map((s) => s.path!)));
  }

  groupFiles(ref: string): File[] {
    const m = /^g:(main|test|side|other):([dl]):(.*)$/s.exec(ref); if (!m) return [];
    return this.files.filter((f) => f.set === m[1] && f.path.startsWith(m[3]!) && (m[2] === "d" || !f.path.slice(m[3]!.length).includes("/")));
  }
  /** The blocks directly inside the project or a folder. */
  children(ref: string): Child[] {
    const hit = this.kids.get(ref); if (hit) return hit;
    let out: Child[];
    if (ref === "") {
      out = this.children("g:main:d:");
      const extra: [SetName, string][] = [["test", "Tests"], ["side", "Examples, docs and scripts"], ["other", "Settings and documents"]];
      out = [...out, ...extra.map(([s, name]) => ({ ref: `g:${s}:d:`, name, files: this.files.filter((f) => f.set === s) })).filter((c) => c.files.length)];
    } else {
      const [, set, how, prefix] = /^g:(\w+):([dl]):(.*)$/s.exec(ref) ?? []; const files = this.groupFiles(ref); if (set === undefined || prefix === undefined) return [];
      const one = (f: File): Child => ({ ref: `f:${f.path}`, name: base(f.path), files: [f] });
      if (how === "l") out = files.map(one);
      else {
        const rel = new Map(files.map((f) => [f.path.slice(prefix.length), f])); out = [];
        for (const [k, list] of splitParts([...rel.keys()])) {
          const fs = list.map((p) => rel.get(p)!);
          if (fs.length === 1) { out.push(one(fs[0]!)); continue; }
          const dir = k === "(top folder)" ? "" : k; const whole = dir !== "" && [...rel.keys()].filter((p) => p.startsWith(dir)).length === fs.length;
          if (!whole && dir === "" && files.length === fs.length) { out.push(...fs.map(one)); continue; }
          out.push({ ref: `g:${set}:${whole ? "d" : "l"}:${prefix}${dir}`, name: dir === "" ? `files in ${base(prefix) || "the top folder"}` : whole ? base(dir) : `files in ${base(dir)}`, files: fs });
        }
      }
      // two blocks with one name, and front-door files (index.ts, __init__.py), also show their folder
      const seen = new Map<string, number>(); for (const c of out) seen.set(c.name, (seen.get(c.name) ?? 0) + 1);
      for (const c of out) { const p = c.ref.startsWith("f:") ? c.ref.slice(2) : c.ref.replace(/^g:\w+:[dl]:/, "").replace(/\/$/, ""); const up = p.split("/").slice(-2, -1)[0]; if (up && !c.name.startsWith("files in") && (seen.get(c.name)! > 1 || (how === "d" && /^(__init__|index|mod|lib)\.\w+$/.test(c.name)))) c.name = seen.get(c.name)! > 1 && p.split("/").length > 2 ? p.split("/").slice(-3).join("/") : `${up}/${c.name}`; }
    }
    this.kids.set(ref, out); return out;
  }
  /** The blocks to open, from the project down, to see this file. The last one shows it. */
  wayTo(path: string): { ref: string; name: string }[] {
    const way: { ref: string; name: string }[] = []; let at = "";
    for (let i = 0; i < 40; i++) {
      const c = this.children(at).find((x) => x.files.some((f) => f.path === path)); if (!c || c.ref === `f:${path}` || c.ref === at) return way;
      way.push({ ref: c.ref, name: c.name }); at = c.ref;
    }
    return way;
  }
  /** Where a reference is shown: the map to open and the crumbs down to it. */
  locate(ref: string): { at: string; crumbs: { ref: string; name: string }[] } | null {
    const top = { ref: "", name: "Project" };
    if (ref === "" || ref.startsWith("lib:") || ref.startsWith("std:")) return { at: "", crumbs: [top] };
    if (ref.startsWith("g:")) {
      const fs = this.groupFiles(ref); if (!fs.length) return null;
      const crumbs = [top]; let at = "";
      for (let i = 0; i < 40; i++) { const c = this.children(at).find((x) => x.files.some((f) => f.path === fs[0]!.path)); if (!c || c.ref === ref || c.ref.startsWith("f:")) break; crumbs.push({ ref: c.ref, name: c.name }); at = c.ref; }
      return { at, crumbs };
    }
    if (ref.startsWith("f:")) { const p = ref.slice(2); if (!this.byPath.has(p)) return null; const crumbs = [top, ...this.wayTo(p)]; return { at: crumbs[crumbs.length - 1]!.ref, crumbs }; }
    const n = ref.startsWith("n:") ? this.store.getNode(ref.slice(2)) : null; if (!n?.anchor || n.isWall) return null;
    const file = `f:${n.anchor.path}`; const f = this.locate(file); if (!f) return null;
    const crumbs = [...f.crumbs, { ref: file, name: base(n.anchor.path) }];
    const up: { ref: string; name: string }[] = []; let p = n.parentId ? this.store.getNode(n.parentId) : null;
    while (p && p.kind !== "file") { up.unshift({ ref: `n:${p.id}`, name: p.name }); p = p.parentId ? this.store.getNode(p.parentId) : null; }
    crumbs.push(...up); return { at: crumbs[crumbs.length - 1]!.ref, crumbs };
  }

  // ---- one sentence about each thing
  saysFile(f: File): Say {
    if (f.doc) return { text: brief(f.doc), from: "comment" };
    if (f.set === "other") return { text: documentSays(f.path), from: "name" };
    if (this.unread(f) !== null) return { text: "Skein could not read this file", from: "facts" };
    if (f.lines === 0) return { text: "An empty file", from: "facts" };
    const role = roleOf(base(f.path)); if (role) return { text: role, from: "name" };
    const units = this.topUnits(f.path); if (units.length) return { text: `Holds ${and(units.map((u) => u.name))}`, from: "facts" };
    return { text: "Program code with no functions or classes of its own", from: "facts" };
  }
  saysGroup(ref: string, files: File[]): Say {
    if (ref === "g:test:d:") return { text: "Code that checks the rest of the code works", from: "facts" };
    if (ref === "g:side:d:") return { text: "Not part of the running program: examples, explanations and helper scripts", from: "facts" };
    if (ref === "g:other:d:") return { text: "Files that are not program code: settings, lists of libraries, texts", from: "facts" };
    const prefix = /^g:\w+:[dl]:(.*)$/s.exec(ref)?.[1] ?? "";
    const front = ref.includes(":d:") ? files.find((f) => f.doc && new RegExp(`^(__init__\\.py|index\\.\\w+|mod\\.rs|lib\\.rs|doc\\.go|package-info\\.java)$`).test(f.path.slice(prefix.length))) : undefined;
    if (front) return { text: brief(front.doc!), from: "comment" };
    const role = ref.includes(":d:") ? roleOf(base(prefix)) : null; if (role) return { text: role, from: "name" };
    return { text: `Holds ${and([...files].sort((a, b) => b.lines - a.lines).map((f) => base(f.path)))}`, from: "facts" };
  }
  saysNode(n: GraphNode): Say {
    const doc = docOf(n); if (doc) return { text: brief(doc), from: "comment" };
    if (n.kind === "module_code") return { text: "Code outside any function: it runs as soon as this file is loaded", from: "facts" };
    const owner = n.parentId ? this.store.getNode(n.parentId) : null;
    const g = nameSays(n.name, n.kind, owner?.kind === "class" ? owner.name : null); if (g) return { text: g, from: "name" };
    if (n.kind === "class") { const m = this.store.children(n.id).filter((c) => c.kind === "method" && !/^(__\w+__|constructor)$/.test(c.name)).map((c) => c.name); return { text: m.length ? `Groups ${plural(m.length, "function")}: ${and(m)}` : "Keeps related data together", from: "facts" }; }
    const l = (n.anchor?.endLine ?? 0) - (n.anchor?.startLine ?? 0) + 1; const uses = this.store.edgesFrom(n.id).filter((e) => e.kind === "calls" && e.targetId).map((e) => this.store.getNode(e.targetId!)).filter((x): x is GraphNode => !!x && !x.isWall).map((x) => x.name);
    return { text: uses.length ? `${plural(l, "line")} long. Uses ${and([...new Set(uses)])}` : `${plural(l, "line")} long. It has no comment that explains it`, from: "facts" };
  }
  topUnits(path: string): GraphNode[] { const f = this.store.fileNode(path); return f ? this.store.children(f.id).filter((c) => c.kind === "class" || c.kind === "function").sort((a, b) => (a.anchor?.startLine ?? 0) - (b.anchor?.startLine ?? 0)) : []; }
  within(id: string): string[] { const out = [id]; for (let i = 0; i < out.length; i++) for (const c of this.store.children(out[i]!)) out.push(c.id); return out; }

  // ---- what a change can reach
  private gather(all: string[], files: Set<string>, direct: Set<string>, ids: Set<string>, units: { node: GraphNode; direct: boolean; sure: boolean }[]): boolean {
    let limited = all.length > 400; const own = new Set(all.slice(0, 400)); const at = new Map<string, (typeof units)[number]>();
    for (const id of own) {
      const r = this.store.impact(id, "backward"); if (!r) continue; limited ||= r.depthLimitReached;
      for (const h of r.hops) {
        if (own.has(h.node.id) || h.node.isWall) continue; if (h.node.anchor) { files.add(h.node.anchor.path); if (h.depth === 1) direct.add(h.node.anchor.path); }
        const u = at.get(h.node.id); if (u) { u.direct ||= h.depth === 1; u.sure ||= h.pathConfidence === "certain"; continue; }
        const x = { node: h.node, direct: h.depth === 1, sure: h.pathConfidence === "certain" }; at.set(h.node.id, x); ids.add(h.node.id); units.push(x);
      }
    }
    return limited;
  }
  /** The classes and functions that rely on anything in these files. */
  private idsRelyingOn(ref: string): Set<string> {
    const ids = new Set<string>(); const fs = ref.startsWith("f:") ? [ref.slice(2)] : this.groupFiles(ref).map((f) => f.path);
    this.gather(fs.flatMap((p) => { const f = this.store.fileNode(p); return f ? this.within(f.id) : []; }), new Set(), new Set(), ids, []); return ids;
  }
  reach(ref: string): { files: Set<string>; direct: Set<string>; ids: Set<string>; units: { node: GraphNode; direct: boolean; sure: boolean }[]; limited: boolean } {
    const files = new Set<string>(), direct = new Set<string>(), ids = new Set<string>(); const units: { node: GraphNode; direct: boolean; sure: boolean }[] = []; let limited = false;
    if (ref.startsWith("n:")) {
      limited = this.gather(this.within(ref.slice(2)), files, direct, ids, units);
      units.sort((a, b) => Number(b.direct) - Number(a.direct));
    } else if (ref.startsWith("f:") || ref.startsWith("g:")) {
      const own = new Set(ref.startsWith("f:") ? [ref.slice(2)] : this.groupFiles(ref).map((f) => f.path));
      const back = new Map<string, string[]>(); for (const l of this.links) { const b = back.get(l.to); if (b) b.push(l.from); else back.set(l.to, [l.from]); }
      let level = [...own]; for (let d = 0; level.length; d++) { const next: string[] = []; for (const p of level) for (const q of back.get(p) ?? []) if (!own.has(q) && !files.has(q)) { files.add(q); if (d === 0) direct.add(q); next.push(q); } level = next; }
    }
    return { files, direct, ids, units, limited };
  }
  changedFor(ref: string, files: File[] | null): number {
    if (files) { const s = new Set(files.map((f) => f.path)); return this.changes.files.filter((c) => s.has(c.path)).length; }
    const ids = new Set(this.within(ref.slice(2))); return this.changes.files.reduce((a, c) => a + c.units.filter((u) => u.id && ids.has(u.id)).length, 0);
  }

  // ---- maps
  private groupNode(c: Child, place: GuideNode["place"]): GuideNode {
    const isFile = c.ref.startsWith("f:"); const f = c.files[0]!; const units = isFile && f.set !== "other" ? this.topUnits(f.path) : [];
    return { ref: c.ref, kind: isFile ? (f.set === "other" ? "document" : "file") : "folder", name: c.name, say: isFile ? this.saysFile(f) : this.saysGroup(c.ref, c.files), size: c.files.reduce((a, x) => a + x.lines, 0), place,
      start: c.files.some((x) => this.startPaths.has(x.path)), canOpen: !isFile || units.length > 0, changed: this.changedFor(c.ref, c.files), affected: 0, layer: 0, quiet: /^g:(test|side|other):d:$/.test(c.ref) || (isFile && f.set === "other"), files: c.files.length,
      tiles: isFile ? units.slice(0, MAX_TILES).map((u) => ({ ref: `n:${u.id}`, name: u.name, size: (u.anchor?.endLine ?? 0) - (u.anchor?.startLine ?? 0) + 1 })) : [...c.files].sort((a, b) => b.lines - a.lines).slice(0, MAX_TILES).map((x) => ({ ref: `f:${x.path}`, name: base(x.path), size: x.lines })) };
  }
  private codeNode(n: GraphNode, place: GuideNode["place"]): GuideNode {
    if (n.kind === "file" && n.anchor && this.byPath.has(n.anchor.path)) return this.groupNode({ ref: `f:${n.anchor.path}`, name: base(n.anchor.path), files: [this.byPath.get(n.anchor.path)!] }, place);
    const kids = this.store.children(n.id).filter((c) => c.kind === "method" || c.kind === "function" || c.kind === "class");
    const owner = place !== "inner" && n.parentId ? this.store.getNode(n.parentId) : null;
    return { ref: `n:${n.id}`, kind: n.kind === "class" ? "class" : n.kind === "module_code" ? "code" : "function", name: n.kind === "module_code" ? (place === "inner" ? "Loose code" : base(n.anchor?.path ?? "code")) : owner?.kind === "class" ? `${owner.name}.${n.name}` : n.name, say: this.saysNode(n),
      size: (n.anchor?.endLine ?? 0) - (n.anchor?.startLine ?? 0) + 1, place, start: false, canOpen: true, changed: this.changedFor(`n:${n.id}`, null), affected: 0, layer: 0, quiet: false, files: 0,
      tiles: kids.slice(0, MAX_TILES).map((k) => ({ ref: `n:${k.id}`, name: k.name, size: (k.anchor?.endLine ?? 0) - (k.anchor?.startLine ?? 0) + 1 })) };
  }
  private libNode(l: LibraryCard): GuideNode {
    const says = librarySays(l.name, l.standard);
    return { ref: `${l.standard ? "std" : "lib"}:${l.name}`, kind: "library", name: l.name, say: says ? { text: says[0]!.toUpperCase() + says.slice(1), from: "facts" } : { text: "Ready-made code from outside this project", from: "facts" }, size: l.files, place: "library", start: false, canOpen: false, changed: 0, affected: 0, layer: 0, quiet: false, files: l.files, tiles: [] };
  }

  map(at: string, show: string | null, impactOf: string | null): GuideMap | null {
    const spot = this.locate(at); if (!spot) return null;
    const nodes: GuideNode[] = []; const acc = new Map<string, GuideLink>(); const notes: string[] = [];
    const link = (from: string, to: string, count: number, sure: boolean) => { if (from === to) return; const k = `${from}\n${to}`; const l = acc.get(k); if (l) { l.count += count; l.sure ||= sure; } else acc.set(k, { from, to, count, sure }); };
    const weight = new Map<string, number>(); const add = (k: string, n: number) => weight.set(k, (weight.get(k) ?? 0) + n);
    let title = "The whole project", kind = "project", say: Say = { text: "", from: "facts" }; let crumbs = spot.crumbs;
    /** Keep the biggest few of a crowd; the others stay reachable in one block. */
    const keep = (list: GuideNode[], max: number, place: GuideNode["place"], what: string) => {
      if (list.length <= max) { nodes.push(...list); return; }
      const w = (n: GuideNode) => (n.ref === show ? 1e12 : 0) + (n.start ? 1e9 : 0) + (n.changed ? 1e6 : 0) + (weight.get(n.ref) ?? 0) * 50 + n.size;
      const order = [...list].sort((a, b) => w(b) - w(a) || (a.name < b.name ? -1 : 1)); const rest = order.slice(max - 1); const k = `more:${place}`;
      nodes.push(...list.filter((n) => !rest.includes(n)), { ref: k, kind: "more", name: `${fmtInt(rest.length)} more`, say: { text: `${fmtInt(rest.length)} more ${what}. Select this block to list them`, from: "facts" }, size: 1, place, start: false, canOpen: false, changed: rest.reduce((a, n) => a + n.changed, 0), affected: 0, layer: 0, quiet: place === "inner", files: 0, tiles: [], items: rest.map((n) => ({ ref: n.ref, name: n.name })).sort((a, b) => (a.name < b.name ? -1 : 1)) });
      const gone = new Set(rest.map((n) => n.ref)); for (const [key, l] of [...acc]) { const f = gone.has(l.from) ? k : l.from, t = gone.has(l.to) ? k : l.to; if (f !== l.from || t !== l.to) { acc.delete(key); link(f, t, l.count, l.sure); } }
    };

    if (at === "" || at.startsWith("g:")) {
      const kids = this.children(at); const owner = new Map<string, string>(); for (const c of kids) for (const f of c.files) owner.set(f.path, c.ref);
      if (at !== "") { const fs = this.groupFiles(at); title = kids === undefined ? at : this.children(spot.at).find((c) => c.ref === at)?.name ?? base(at); kind = "folder"; say = this.saysGroup(at, fs); crumbs = [...crumbs, { ref: at, name: title }]; }
      else { const o = this.store.listFacts("about")[0]; const code = this.files.filter((f) => f.set !== "other" && f.lines > 0).length; /* as `skein explain` counts */ say = !o && !code ? { text: "No program code was found in this folder", from: "facts" } : o ? { text: brief(o.value, 260), from: "comment" } : { text: `${plural(code, "code file")} in ${plural(kids.filter((c) => !/^g:(test|side|other):d:$/.test(c.ref)).length, "part")}`, from: "facts" }; }
      const outside = new Map<string, Child>(); const side = new Map<string, "before" | "after">();
      const far = (p: string): Child | null => { // the block that holds an outside file, seen from here
        let here = ""; const mine = new Set(crumbs.map((c) => c.ref));
        for (let i = 0; i < 40; i++) { const c = this.children(here).find((x) => x.files.some((f) => f.path === p)); if (!c) return null; if (!mine.has(c.ref)) return c; here = c.ref; }
        return null;
      };
      const farOf = new Map<string, Child | null>();
      for (const l of this.links) {
        const a = owner.get(l.from), b = owner.get(l.to);
        if (a && b) { link(a, b, l.count, l.sure); if (a !== b) { add(a, 1); add(b, 1); } continue; }
        if (!a && !b) continue; const p = a ? l.to : l.from; const set = this.byPath.get(p)!.set; if (set === "test" || set === "side") continue;
        if (!farOf.has(p)) farOf.set(p, far(p)); const o = farOf.get(p); if (!o) continue;
        outside.set(o.ref, o); add(o.ref, l.count); if (a) { link(a, o.ref, l.count, l.sure); if (!side.has(o.ref)) side.set(o.ref, "after"); } else { link(o.ref, b!, l.count, l.sure); side.set(o.ref, side.get(o.ref) ?? "before"); }
      }
      const special = kids.filter((c) => at === "" && /^g:(test|side|other):d:$/.test(c.ref));
      const inner = kids.filter((c) => !special.includes(c));
      // libraries, attached to the blocks that import them
      const libs = this.libraries.filter((l) => !l.standard && (at !== "" || !l.testsOnly)).map((l) => ({ l, by: new Set(l.places.map((p) => owner.get(p.path)).filter((x): x is string => !!x)) })).filter((x) => x.by.size);
      for (const { l, by } of libs) for (const b of by) if (inner.some((c) => c.ref === b)) link(b, `lib:${l.name}`, 1, true);
      keep(inner.map((c) => this.groupNode(c, "inner")), MAX_NODES, "inner", inner.every((c) => c.ref.startsWith("f:")) ? "files" : "folders and files");
      for (const s of ["before", "after"] as const) keep([...outside.values()].filter((c) => side.get(c.ref) === s).map((c) => this.groupNode(c, s)), MAX_NEIGHBOURS, s, "places outside this folder");
      for (const c of special) nodes.push(this.groupNode(c, "inner"));
      libs.sort((a, b) => b.by.size - a.by.size || b.l.files - a.l.files); keep(libs.map(({ l }) => this.libNode(l)), MAX_LIBS, "library", "libraries");
    } else {
      const target = at.startsWith("f:") ? this.store.fileNode(at.slice(2)) : this.store.getNode(at.slice(2)); if (!target?.anchor) return null;
      const isFunction = target.kind !== "file" && target.kind !== "class"; kind = target.kind === "method" ? "function" : target.kind; title = target.kind === "module_code" ? "Loose code" : target.kind === "file" ? base(target.anchor.path) : target.name;
      const file = this.byPath.get(target.anchor.path); say = target.kind === "file" && file ? this.saysFile(file) : this.saysNode(target); crumbs = [...crumbs, { ref: at, name: title }];
      const inner = isFunction ? [target, ...this.store.children(target.id).filter((c) => ["class", "function", "method"].includes(c.kind))] : this.store.children(target.id).filter((c) => ["class", "function", "method"].includes(c.kind) || (c.kind === "module_code" && this.store.edgesFrom(c.id).some((e) => e.kind !== "contains")));
      const home = new Map<string, string>(); for (const n of inner) for (const id of this.within(n.id)) home.set(id, `n:${n.id}`);
      const outer = new Map<string, { node: GraphNode; side: "before" | "after" }>(); let tests = 0;
      const outsideOf = (n: GraphNode, s: "before" | "after"): string | null => {
        if (n.isWall || !n.anchor || n.kind === "folder") return null; const other = this.byPath.get(n.anchor.path)?.set, mineSet = this.byPath.get(target.anchor!.path)?.set; if (mineSet === "main" && other !== "main" && other !== "other") { if (other === "test") tests++; return null; }
        // a file is explained by whole files around it; a class or function by the functions around it
        const x = target.kind === "file" ? this.store.fileNode(n.anchor.path) : n.kind === "global" && n.parentId ? this.store.getNode(n.parentId) : n; if (!x || x.id === target.id) return null;
        const ref = x.kind === "file" ? `f:${n.anchor.path}` : `n:${x.id}`; if (!outer.has(ref)) outer.set(ref, { node: x, side: s }); add(ref, 1); return ref;
      };
      for (const [id, ref] of home) {
        for (const e of this.store.edgesFrom(id)) { if (!e.targetId || e.kind === "contains" || e.kind === "uses_library") continue; const sure = e.confidence === "certain"; const h = home.get(e.targetId); if (h) { link(ref, h, 1, sure); add(ref, 1); add(h, 1); continue; } const t = this.store.getNode(e.targetId); const o = t && outsideOf(t, "after"); if (o) link(ref, o, 1, sure); }
        for (const e of this.store.edgesTo(id)) { if (e.kind === "contains" || home.has(e.sourceId)) continue; const s = this.store.getNode(e.sourceId); const o = s && outsideOf(s, "before"); if (o) link(o, ref, 1, e.confidence === "certain"); }
      }
      if (tests) notes.push(`Also used by tests (${plural(tests, "place")}), not drawn here.`);
      // libraries, by the lines on which each block uses them
      const here = this.libraries.filter((l) => l.places.some((p) => p.path === target.anchor!.path)); const libs: LibraryCard[] = [];
      for (const l of here) {
        let hit = false; for (const u of l.places.find((p) => p.path === target.anchor!.path)!.uses) for (const line of u.lines) { const n = inner.find((x) => (x.anchor?.startLine ?? 0) <= line && (x.anchor?.endLine ?? 0) >= line); if (n) { link(`n:${n.id}`, `${l.standard ? "std" : "lib"}:${l.name}`, 1, true); hit = true; } }
        if (hit) libs.push(l);
      }
      keep(inner.map((n) => this.codeNode(n, "inner")), MAX_NODES, "inner", "functions and classes");
      for (const s of ["before", "after"] as const) keep([...outer.values()].filter((o) => o.side === s).map((o) => this.codeNode(o.node, s)), isFunction ? 7 : MAX_NEIGHBOURS, s, target.kind === "file" ? "files" : "places");
      libs.sort((a, b) => Number(a.standard) - Number(b.standard)); keep(libs.map((l) => this.libNode(l)), MAX_LIBS, "library", "libraries");
    }
    const have = new Set(nodes.map((n) => n.ref)); const links = [...acc.values()].filter((l) => have.has(l.from) && have.has(l.to));
    if (impactOf) {
      const r = this.reach(impactOf); const ids = !impactOf.startsWith("n:") && nodes.some((n) => n.ref.startsWith("n:") || n.items?.some((i) => i.ref.startsWith("n:"))) ? this.idsRelyingOn(impactOf) : r.ids;
      for (const n of nodes) {
        if (n.ref === impactOf || n.kind === "library") continue;
        const refs = n.kind === "more" ? n.items!.map((i) => i.ref) : [n.ref];
        n.affected = refs.reduce((a, ref) => a + (ref.startsWith("f:") ? Number(r.files.has(ref.slice(2))) : ref.startsWith("g:") ? this.groupFiles(ref).filter((f) => r.files.has(f.path)).length : ref.startsWith("n:") ? this.within(ref.slice(2)).filter((id) => ids.has(id)).length : 0), 0);
      }
    }
    layers(nodes, links);
    return { at, title, kind, say, crumbs, nodes, links, select: show && have.has(show) ? show : null, changedTotal: this.changes.files.length, notes };
  }

  // ---- cards
  item(n: GraphNode, sure = true, note: string | null = null): GuideItem {
    const isFile = n.kind === "file"; const own = n.anchor && this.byPath.has(n.anchor.path);
    return { ref: !own ? null : isFile ? `f:${n.anchor!.path}` : n.kind === "module_code" ? `f:${n.anchor!.path}` : `n:${n.id}`, name: isFile || n.kind === "module_code" ? base(n.anchor?.path ?? n.name) : n.parentId && this.store.getNode(n.parentId)?.kind === "class" ? n.qualifiedName : n.name, note: note ?? this.saysNodeOrFile(n), sure, path: n.anchor?.path ?? null, line: isFile ? null : n.anchor?.startLine ?? null };
  }
  private saysNodeOrFile(n: GraphNode): string | null { const f = n.anchor && (n.kind === "file" || n.kind === "module_code") ? this.byPath.get(n.anchor.path) : null; return told(f ? this.saysFile(f) : this.saysNode(n)); }
  fileItem(p: string): GuideItem { const f = this.byPath.get(p); return { ref: f ? `f:${p}` : null, name: base(p), note: f ? told(this.saysFile(f)) : null, sure: true, path: p, line: null }; }

  private risk(ref: string): GuideCard["risk"] {
    const r = this.reach(ref); const app = [...r.files].filter((p) => !isTestFile(p)); const tests = [...r.files].filter(isTestFile);
    const units = r.units.filter((u) => !u.node.anchor || !isTestFile(u.node.anchor.path)).filter((u, _i, l) => u.node.kind !== "file" || !l.some((x) => x !== u && x.node.kind !== "file" && x.node.anchor?.path === u.node.anchor?.path));
    const k = ref.startsWith("n:") ? units.length : app.length; const direct = ref.startsWith("n:") ? units.filter((u) => u.direct).length : [...r.direct].filter((p) => !isTestFile(p)).length;
    const what = ref.startsWith("n:") ? "place" : "file"; const level = k === 0 ? "none" : k <= 3 ? "few" : k <= 15 ? "some" : "many";
    const inFiles = ref.startsWith("n:") && app.length ? ` in ${plural(app.length, "file")}` : "";
    const text = k === 0 ? "Skein found nothing else in the project that relies on this. Some links only show while the program runs, so test it anyway." : `If this breaks, ${plural(k, `other ${what}`)}${inFiles} could break too. ${direct === k ? (k === 1 ? "It uses this directly." : "All of them use this directly.") : `${fmtInt(direct)} ${direct === 1 ? "uses" : "use"} it directly, the rest through others.`}${r.limited ? " There may be more further away." : ""}`;
    const items = ref.startsWith("n:") ? units.slice(0, 12).map((u) => this.item(u.node, u.sure)) : [...app].sort((a, b) => Number(r.direct.has(b)) - Number(r.direct.has(a)) || (a < b ? -1 : 1)).slice(0, 12).map((p) => this.fileItem(p));
    return { level, text, tests: tests.length ? `${plural(tests.length, "test file")} ${tests.length === 1 ? "reaches" : "reach"} this code: ${and(tests.map(base))}. Run ${tests.length === 1 ? "it" : "them"} after a change.` : null, items, more: k - items.length };
  }

  card(ref: string): GuideCard | null {
    const section = (title: string, items: GuideItem[], max = 12, total = items.length) => (items.length ? [{ title, items: items.slice(0, max), more: total - Math.min(items.length, max) }] : []);
    const finish = (c: Omit<GuideCard, "ai">): GuideCard => ({ ...c, ai: aiText(c) });
    if (ref === "") {
      const o = projectOverview(this.store, new Set(this.files.filter((f) => f.set !== "other").map((f) => f.language))); const m = this.map("", null, null)!;
      const starts = [...this.startPaths];
      if (!o.size.files) return finish({ ref, kind: "project", title: o.name, label: "The whole project", say: { text: "No program code was found in this folder", from: "facts" }, points: [this.files.length ? `It has ${plural(this.files.length, "other file")}, such as settings or texts` : "The folder is empty, or everything in it is left out", "Open the folder that holds your code, or come back when there is some"], sections: [], risk: null, changed: this.changes.files.length ? `${plural(this.changes.files.length, "file")} changed since you last looked` : null, unsure: [], source: null, canOpen: false, steps: null });
      const points = [`${plural(o.size.files, "code file")} with ${plural(o.size.lines, "line")}, mostly ${o.languages.filter((l, i) => i === 0 || (i === 1 && l.lines > o.languages[0]!.lines * 0.2)).map((l) => langName(l.language)).join(" and ") || "text"}`];
      const routes = o.routes.filter((r) => !r.side); if (starts.length) points.push(`It starts in ${and(starts)}`); else if (routes.length) points.push("It answers web requests"); else points.push("No starting point was found. It may be a library that other programs use");
      if (routes.length) points.push(`It answers ${plural(routes.length, "web address", "web addresses")}`);
      if (o.libraries.length) points.push(`It uses ${plural(o.libraries.filter((l) => !l.testsOnly).length, "library", "libraries")} from outside`);
      const unsure = o.unclear.calls ? [`${fmtInt(o.unclear.calls)} of ${plural(o.unclear.total, "link")} between pieces of code could not be followed, so some arrows are missing.`] : []; if (o.missingConfig.length) unsure.push(`Settings you probably have to provide yourself, because the project does not define them: ${and(o.missingConfig, 8)}.`);
      return finish({ ref, kind: "project", title: o.name, label: "The whole project", say: m.say, points, sections: [
        ...section("Read these first", o.readFirst.map((r) => ({ ...this.fileItem(r.path), note: r.why }))), ...section("The parts", m.nodes.filter((n) => n.place === "inner" && n.kind !== "more").map((n) => ({ ref: n.ref, name: n.name, note: told(n.say), sure: true, path: null, line: null })), 16),
        ...section("Web addresses", o.routes.filter((r) => !r.side).map((r) => ({ ref: r.path ? `f:${r.path}` : null, name: `${r.how === "any" ? "" : r.how + " "}${r.what}`, note: r.doc ? brief(r.doc) : null, sure: true, path: r.path, line: r.line })), 8)],
        risk: null, changed: this.changes.files.length ? `${plural(this.changes.files.length, "file")} changed since you last looked` : null, unsure, source: null, canOpen: false, steps: null });
    }
    if (ref.startsWith("lib:") || ref.startsWith("std:")) {
      const l = this.libraries.find((x) => x.standard === ref.startsWith("std:") && x.name === ref.slice(4)); if (!l) return null; const n = this.libNode(l);
      const places = l.places.filter((p) => !isTestFile(p.path)); const tests = l.places.length - places.length;
      return finish({ ref, kind: "library", title: l.name, label: l.standard ? "Built into the language" : "Library from outside", say: n.say, points: [l.standard ? "Comes with the programming language, nothing to install" : "Made by other people. This project only uses it", `Used in ${plural(l.files, "file")}${tests ? `, ${fmtInt(tests)} of them tests` : ""}`], sections: [
        ...section("What this project uses from it", l.uses.map((u) => ({ ref: null, name: u.name, note: plural(u.count, "time"), sure: true, path: null, line: null })), 10), ...section("Where it is used", (places.length ? places : l.places).map((p) => ({ ...this.fileItem(p.path), line: p.line, note: p.uses.length ? `Uses ${and(p.uses.map((u) => u.name), 4)}` : "Imports it" })), 12)],
        risk: null, changed: null, unsure: librarySays(l.name, l.standard) ? [] : ["Skein does not know this library. Its own website explains what it is for."], source: null, canOpen: false, steps: null });
    }
    if (ref.startsWith("g:")) {
      const files = this.groupFiles(ref); if (!files.length) return null; const m = this.map(ref, null, null)!;
      const side = (p: "before" | "after") => m.nodes.filter((n) => n.place === p && n.kind !== "more").map((n) => ({ ref: n.ref, name: n.name, note: told(n.say), sure: true, path: null, line: null }));
      const cg = this.changedFor(ref, files); const start = files.filter((f) => this.startPaths.has(f.path));
      return finish({ ref, kind: "folder", title: m.title, label: "Folder", say: m.say, points: [`${plural(files.length, "file")}, ${plural(files.reduce((a, f) => a + f.lines, 0), "line")}`, ...(start.length ? [`The program starts here, in ${and(start.map((f) => base(f.path)))}`] : [])], sections: [
        ...section("What is inside", this.children(ref).map((c) => { const n = this.groupNode(c, "inner"); return { ref: n.ref, name: n.name, note: told(n.say), sure: true, path: null, line: null }; }), 20), ...section("What it uses", side("after")), ...section("Libraries it uses", m.nodes.filter((n) => n.kind === "library").map((n) => ({ ref: n.ref, name: n.name, note: n.say.text, sure: true, path: null, line: null })))],
        risk: /^g:(test|other)/.test(ref) ? null : this.risk(ref), changed: cg ? `${plural(cg, "file")} in here changed since you last looked` : null, unsure: [], source: null, canOpen: true, steps: null });
    }
    const n = ref.startsWith("f:") ? this.store.fileNode(ref.slice(2)) : ref.startsWith("n:") ? this.store.getNode(ref.slice(2)) : null; if (!n?.anchor) return null;
    const file = this.byPath.get(n.anchor.path); if (!file) return null; const isFile = n.kind === "file"; const say = isFile ? this.saysFile(file) : this.saysNode(n);
    const fc = this.changes.files.find((c) => c.path === n.anchor!.path); const mine = new Set(this.within(n.id)); const uc = fc?.units.filter((u) => u.id && mine.has(u.id)) ?? [];
    const changed = isFile ? (fc ? (fc.change === "new" ? "New since you last looked" : `Changed since you last looked: ${changeSize(fc)}`) : null) : uc.length ? (uc.some((u) => u.id === n.id && u.change === "new") ? "New since you last looked" : `Changed since you last looked: ${changeSize({ linesAdded: uc.reduce((a, u) => a + u.linesAdded, 0), linesRemoved: uc.reduce((a, u) => a + u.linesRemoved, 0) })}`) : null;
    const source = { id: n.id, path: n.anchor.path, line: n.anchor.startLine, endLine: n.anchor.endLine, changedLines: fc?.lines.filter((l) => l >= n.anchor!.startLine && l <= n.anchor!.endLine) ?? [] };
    if (isFile && file.set === "other") return finish({ ref, kind: "document", title: base(file.path), label: "Not program code", say, points: [file.path, plural(file.lines, "line")], sections: [], risk: null, changed, unsure: [], source, canOpen: false, steps: null });
    const c = codeCard(this.store, n.id)!; const points: string[] = [];
    points.push(isFile ? `${file.path}, ${plural(file.lines, "line")} of ${langName(c.language)}` : `In ${n.anchor.path}, ${n.anchor.startLine === n.anchor.endLine ? `line ${n.anchor.startLine}` : `lines ${n.anchor.startLine} to ${n.anchor.endLine}`}`);
    if (isFile && this.startPaths.has(file.path)) points.push("The program starts here");
    for (const s of c.startsFrom.filter((x) => !/^conventional/.test(x)).slice(0, 3)) points.push(/^http route/.test(s) ? `Runs when the web address ${s.replace(/^http route ?(\w*): /, "$1 ").replace(/\s*\(.*$/, "").trim()} is opened` : `Started from outside: ${s}`);
    if (c.takes) points.push(c.takes.length ? `You give it: ${c.takes.map((t) => t.name + (t.type ? ` (${t.type})` : "")).join(", ")}` : "You give it: nothing"); if (c.returns) points.push(`You get back: ${c.returns}`); if (c.basedOn.length) points.push(`Built on top of ${and(c.basedOn)}`);
    const via = (r: CodeRef): GuideItem => { const x = r.kind === "file" && r.path ? this.store.fileNode(r.path) : r.path ? this.store.nodesInFile(r.path).find((y) => y.qualifiedName === r.name && y.kind === r.kind) : undefined; const extra = /^(database|setting|web|message|starts the program|names the file)/.test(r.how) ? r.how[0]!.toUpperCase() + r.how.slice(1) : null; return x ? this.item(x, r.sure, extra) : { ref: null, name: r.name, note: extra ?? (r.doc ? brief(r.doc) : null), sure: r.sure, path: r.path, line: r.line }; };
    const inside = this.store.children(n.id).filter((x) => ["class", "function", "method"].includes(x.kind)).sort((a, b) => (a.anchor?.startLine ?? 0) - (b.anchor?.startLine ?? 0));
    const libs = c.libraries.map((l) => { const s = librarySays(l.name, l.standard); return { ref: `${l.standard ? "std" : "lib"}:${l.name}`, name: l.name, note: s ? s[0]!.toUpperCase() + s.slice(1) : l.uses.length ? `Uses ${and(l.uses, 4)}` : null, sure: true, path: null, line: null }; });
    const unsure = c.unclearTotal ? [`${plural(c.unclearTotal, "call")} could not be followed${c.unclear.length ? `, for example ${and(c.unclear.slice(0, 3).map((u) => `${u.what}${u.line ? ` (line ${u.line})` : ""}`))}` : ""}.`] : [];
    if (isFile) { const why = this.unread(file), part = this.failures(file.path)[0]; if (why !== null) unsure.unshift(`Skein could not read this file: ${why}.`); else if (part) unsure.unshift(`Parts of this file could not be read${part.line ? `, first near line ${part.line}` : ""}: ${part.reason}. Something may be missing here.`); }
    return finish({ ref, kind: isFile ? "file" : n.kind === "class" ? "class" : "function", title: isFile ? base(file.path) : n.kind === "module_code" ? "Loose code" : n.name, label: isFile ? "File" : (CODE_KIND[n.kind] ?? "Code") + (n.kind === "method" ? ` of ${this.store.getNode(n.parentId ?? "")?.name ?? "a class"}` : ""), say, points,
      sections: [...section("What is inside", inside.map((x) => this.item(x)), 20), ...section("What it uses", c.uses.filter((r) => !r.path || file.set === "test" || !isTestFile(r.path)).map(via)), ...section("Libraries it uses", libs, 10), ...section("Who uses it", c.usedBy.map(via))],
      risk: this.risk(ref), changed, unsure, source, canOpen: isFile ? inside.length > 0 : true, steps: ["function", "method", "module_code"].includes(n.kind) ? n.id : null });
  }

  // ---- what changed
  /** What happens inside one function, step by step. */
  async inside(root: string, ref: string): Promise<GuideInside | null> {
    const n = ref.startsWith("n:") ? this.store.getNode(ref.slice(2)) : null; if (!n?.anchor || !["function", "method", "module_code"].includes(n.kind)) return null; const file = this.byPath.get(n.anchor.path); if (!file) return null;
    const v = await level3Slice(this.store, root, n.id); if (!v) return null; const path = n.anchor.path; const notes: string[] = [];
    let text = isSecretFile(path) ? null : await readWorkspaceFile(root, path); if (text !== null) text = text.replace(/^\uFEFF/, ""); const stale = text !== null && contentHash(text) !== this.store.getFileHash(path); if (stale) text = null;
    const fc = this.changes.files.find((c) => c.path === path);
    const here = this.libraries.flatMap((l) => l.places.filter((p) => p.path === path).map((p) => ({ l, uses: p.uses })));
    const inside = insideOf(v, { lines: text === null ? null : text.split(/\r?\n/), changedLines: new Set(fc?.lines ?? []), node: (id) => this.store.getNode(id),
      own: (t, sure): InsideCall => { const i = this.item(t, sure); return { ref: t.kind === "file" || t.kind === "module_code" ? i.ref : i.ref && `n:${t.id}`, name: i.name, note: i.note, sure }; },
      mentions: (word, inClass): InsideCall[] => {
        const lines = text?.split(/\r?\n/); if (!lines) return []; const holder = inClass ? n.parentId : null; const w = new RegExp(`(^|[^\\w$.>@])${word.replace(/[$.@]/g, "\\$&")}(?![\\w$])`);
        return this.store.nodesInFile(path).filter((x) => (x.kind === "function" || x.kind === "method") && x.id !== n.id && x.anchor && (holder ? x.parentId === holder : true) && lines.slice(x.anchor.startLine - 1, x.anchor.endLine).some((l) => l.length < 2000 && w.test(l.replace(/^\s*(#|\/\/|\*).*$/, "")))).slice(0, 12).map((x) => ({ ...this.item(x, false), ref: `n:${x.id}`, note: null })).map(({ ref, name, note, sure }) => ({ ref, name, note, sure }));
      },
      libraries: (from, to): InsideCall[] => here.flatMap(({ l, uses }) => { const names = uses.filter((u) => u.lines.some((x) => x >= from && x <= to)).map((u) => u.name); return names.length ? [{ ref: `${l.standard ? "std" : "lib"}:${l.name}`, name: l.name, note: `Uses ${and(names)}`, sure: true }] : []; }) });
    if (stale) notes.push("This file changed after Skein read it. Choose “Read the code again” in the menu to see its steps."); else if (isSecretFile(path)) notes.push("This file looks like it holds keys or passwords, so its code is not shown.");
    else if (!inside.steps.length) notes.push(v.coverage.status === "complete" ? "There are no steps in here." : `Skein cannot show the steps of ${langName(n.language)} code yet, or this part could not be read.`);
    else { if (v.coverage.limitations.some((x) => /syntax|could not be (parsed|read)/i.test(x))) notes.push("Parts of this code could not be read, so steps may be missing."); if (v.coverage.limitations.some((x) => /^the unit has/.test(x))) notes.push("This is very long. Only the first part is shown."); if (Number(n.meta?.overloads ?? 0) > 1) notes.push("Several functions here share this name. Only one of them is shown."); }
    const c = v.focus.meta?.recursive; if (c) notes.push(c === "direct" ? "It runs itself again from inside." : "It runs other code that runs it again.");
    const isCode = n.kind === "module_code";
    return { ref, title: isCode ? "Loose code" : n.name, label: isCode ? "Code outside every function" : "Function", say: this.saysNode(n), path, line: n.anchor.startLine, ...inside, notes };
  }

  /** Names in the code that lead nowhere in this project now, by their last part. */
  private dangling(name: string) {
    if (!this.loose) {
      this.loose = new Map();
      for (const e of this.store.db.prepare(`SELECT e.source_id id, e.raw_target raw, e.path, e.start_line line FROM edges e LEFT JOIN nodes t ON t.id = e.target_id
        WHERE e.path IS NOT NULL AND e.raw_target IS NOT NULL AND (e.confidence = 'unknown' OR (t.is_wall = 1 AND e.confidence = 'probable')) ORDER BY e.path, e.start_line`).iterate() as unknown as Iterable<{ id: string; raw: string; path: string; line: number }>)
        for (const k of new Set(/^(from|import|use|require)\b/.test(e.raw) ? e.raw.match(/[\w$]+/g) ?? [] : [tail(e.raw)])) { const l = this.loose.get(k), x = { id: e.id, path: e.path, line: e.line }; if (l) l.push(x); else this.loose.set(k, [x]); }
    }
    return this.loose.get(name) ?? [];
  }
  /** Who is left without the removed code. sure: it used that code when the person last looked, and nothing took its place. */
  private leftWithout(u: UnitChange): { sure: { id: string; path: string; line: number }[]; maybe: { id: string; path: string; line: number }[] } {
    const last = u.name.split(".").pop()!; const open = this.dangling(last);
    // a stand-in with the same name in a test does not replace what was removed
    const again = this.store.findNodes({ name: last, limit: 20 }).some((x) => ["class", "function", "method", "global"].includes(x.kind) && x.anchor && !isTestFile(x.anchor.path));
    if (u.by === null) return { sure: again ? [] : open, maybe: [] };
    const find = this.store.db.prepare("SELECT id, start_line line FROM nodes WHERE path = ? AND qualified_name = ? AND kind = ?"); const sure = new Map<string, { id: string; path: string; line: number }>(); const users = new Set<string>();
    for (const [path, name, kind] of u.by) {
      const n = find.get(path, name, kind) as { id: string; line: number } | undefined; if (!n) continue; users.add(n.id);
      const hits = open.filter((x) => x.id === n.id); for (const x of hits) sure.set(`${x.id}:${x.line}`, x); if (hits.length) continue;
      const edited = this.changes.files.find((c) => c.path === path); if (edited && (kind === "file" || kind === "module_code" || edited.units.some((x) => x.id === n.id))) continue; // edited: it may have stopped using it
      if (!this.store.edgesFrom(n.id).some((e) => { const t = e.targetId ? this.store.getNode(e.targetId) : null; return !!t && !t.isWall && t.name === last; })) sure.set(n.id, { id: n.id, path, line: n.line });
    }
    const named = new Set([...sure.values()].map((x) => `${x.path}:${x.line}`));
    return { sure: [...sure.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line)), maybe: again ? [] : open.filter((x) => !users.has(x.id) && !named.has(`${x.path}:${x.line}`)) };
  }
  private goneText(last: string, all: { path: string; line: number }[]): string {
    const app = all.filter((x) => !isTestFile(x.path)), tests = all.length - app.length;
    return `It is gone, but ${app.length ? `${and(app.map((x) => `${base(x.path)} line ${x.line}`))} still ${app.length === 1 ? "uses" : "use"} ${last}` : `${last} is still used`}${tests ? `${app.length ? ", and so do" : " in"} ${plural(tests, "place")} in the tests` : ""}. That will probably fail.`;
  }
  changed(): GuideChanges {
    const { since, first, files } = this.changes; let maybes = 0; const own = new Set<string>(); const reaches = new Map<string, GuideItem>(); let budget = 80; let skipped = 0;
    for (const f of files) own.add(f.path);
    const out = files.map((f) => {
      const units = f.units.map((u): GuideChangeUnit => {
        let warning: string | null = null, also = "", reach = 0; const node = u.id ? this.store.getNode(u.id) : null;
        if (node && u.change === "changed") {
          if (budget-- > 0) { const r = this.reach(`n:${node.id}`); const app = r.units.filter((x) => x.node.anchor && !isTestFile(x.node.anchor.path)); reach = app.length;
            for (const x of app) if (x.direct && !reaches.has(x.node.id) && !(own.has(x.node.anchor!.path) && files.some((c) => c.units.some((y) => y.id === x.node.id)))) reaches.set(x.node.id, this.item(x.node, x.sure, `Uses ${u.name}, which changed`));
            const direct = app.filter((x) => x.direct).length; if (u.inputs && direct) warning = `What you give it is different now. Check the ${direct === 1 ? "place that uses" : `${fmtInt(direct)} places that use`} it.`; } else skipped++;
        }
        if (u.change === "removed") {
          const last = u.name.split(".").pop()!; const { sure, maybe } = this.leftWithout(u); maybes += maybe.length; if (sure.length) warning = this.goneText(last, sure);
          if (maybe.length) also = `${and(maybe.map((x) => `${base(x.path)} line ${x.line}`))} ${maybe.length === 1 ? "uses" : "use"} the same name; Skein could not tell if this one was meant`;
          for (const x of sure) { if (isTestFile(x.path)) continue; const n = this.store.getNode(x.id); if (n && !reaches.has(n.id)) reaches.set(n.id, { ...this.item(n, false, `Uses ${last}, which was removed`), line: x.line }); }
        }
        const size = changeSize(u); const text = u.change === "new" ? "New" : u.change === "removed" ? `Removed${also ? `. ${also}` : ""}` : u.inputs ? `Inputs were (${u.inputs.before.join(", ")}), now (${u.inputs.now.join(", ")})${size ? `. ${size}` : ""}` : size;
        return { ref: !u.id ? null : u.kind === "global" ? `f:${f.path}` : `n:${u.id}`, name: u.name, kind: u.kind === "class" ? "class" : u.kind === "global" ? "value" : "function", change: u.change, line: u.line, text, warning, reach };
      });
      // a removed file that other files still ask for by its own name
      const stem = base(f.path).replace(/\.\w+$/, ""); const askers = f.change === "removed" && !units.some((u) => u.warning) ? f.by.filter(([p]) => this.byPath.has(p) && (!own.has(p) || this.dangling(stem).some((x) => x.path === p))) : [];
      if (askers.length) {
        units.unshift({ ref: null, name: base(f.path), kind: "file", change: "removed", line: null, text: "Removed", warning: `It is gone, but ${and(askers.map(([p]) => p))} still ${askers.length === 1 ? "uses" : "use"} this file. That will probably fail.`, reach: askers.length });
        for (const [p] of askers) if (!isTestFile(p) && !reaches.has(p)) reaches.set(p, { ...this.fileItem(p), sure: false, note: `Uses ${base(f.path)}, which was removed` });
      }
      return { path: f.path, ref: f.change === "removed" || !this.byPath.has(f.path) ? null : `f:${f.path}`, change: f.change, linesAdded: f.linesAdded, linesRemoved: f.linesRemoved, approximate: f.approximate, size: changeSize(f), units };
    });
    const k = (c: string) => out.filter((f) => f.change === c).length; const parts = [k("new") && plural(k("new"), "new file"), k("changed") && plural(k("changed"), "changed file"), k("removed") && plural(k("removed"), "removed file")].filter((x): x is string => !!x);
    const reach = [...reaches.values()]; const summary = !out.length ? (first ? "Nothing changed since Skein first read this project. There is no earlier point to compare with." : "Nothing changed since you last looked.") : `${and(parts)} since ${first ? "Skein first read this project" : "you last looked"}.${reach.length ? ` ${plural(reach.length, "other place")} ${reach.length === 1 ? "uses" : "use"} code that changed.` : ` Skein found no other code that uses what changed.${files.some((f) => f.loose && this.byPath.get(f.path)?.set !== "other") ? " Some changed lines are outside every function, so their effect was not worked out." : ""}`}${maybes ? ` ${plural(maybes, "place")} ${maybes === 1 ? "uses" : "use"} the name of something removed, and Skein could not tell if it was meant.` : ""}${skipped ? ` The reach of ${plural(skipped, "function")} was not worked out, because so much changed.` : ""}`;
    const L = ["Here is what changed in this project, found by reading the code (Skein). Please check it.", "", summary, ""];
    for (const f of out.slice(0, 40)) { L.push(`- ${f.path} (${f.change}, +${f.linesAdded} -${f.linesRemoved} lines)`); for (const u of f.units.slice(0, 15)) L.push(`  - ${u.name}: ${u.text}${u.warning ? ` WARNING: ${u.warning}` : ""}`); } if (out.length > 40) L.push(`- and ${out.length - 40} more files`);
    if (reach.length) { L.push("", "Code that uses what changed and was not changed itself:"); for (const r of reach.slice(0, 30)) L.push(`- ${r.name} in ${r.path}${r.line ? ":" + r.line : ""} (${r.note}${r.sure ? "" : "; probably"})`); }
    L.push("", "For each of these, tell me in simple words: is it still correct, what could break, and how do I test it?");
    return { since, version: reviewVersion(this.store), summary, files: out.slice(0, 200), moreFiles: Math.max(0, out.length - 200), reaches: reach.slice(0, 40), moreReaches: Math.max(0, reach.length - 40), ai: L.join("\n") };
  }

  tour(): GuideTourStep[] {
    const o = projectOverview(this.store, new Set(this.files.filter((f) => f.set !== "other").map((f) => f.language))); const steps: GuideTourStep[] = [];
    const main = this.map("", null, null)!; const parts = main.nodes.filter((n) => n.place === "inner" && !n.quiet);
    const here = (ref: string) => this.locate(ref)?.at ?? "";
    steps.push({ at: "", select: null, title: "This is the whole project", text: `${o.about ? brief(o.about.text, 220) + " " : ""}Each block is one part of the code. Taller blocks hold more code. An arrow means "uses".` });
    if (!o.size.files) return [];
    const start = o.starts.find((s) => s.whole && s.path && this.startPaths.has(s.path)); const seen = new Set<string>();
    if (start) { seen.add(start.path!); steps.push({ at: here(`f:${start.path}`), select: `f:${start.path}`, title: `It starts here: ${base(start.path!)}`, text: `When the program is started, this file runs first. ${this.sentence(this.saysFile(this.byPath.get(start.path!)!))}` }); }
    for (const r of o.readFirst) { if (seen.has(r.path) || steps.length >= 7) continue; seen.add(r.path); steps.push({ at: here(`f:${r.path}`), select: `f:${r.path}`, title: base(r.path), text: `${this.sentence(this.saysFile(this.byPath.get(r.path)!))} Worth reading early: ${r.why}.` }); }
    const ins = new Map<string, number>(); for (const l of main.links) if (!main.nodes.find((n) => n.ref === l.from)?.quiet) ins.set(l.to, (ins.get(l.to) ?? 0) + 1);
    const hub = parts.filter((p) => p.kind === "folder").sort((a, b) => (ins.get(b.ref) ?? 0) - (ins.get(a.ref) ?? 0))[0];
    if (hub && (ins.get(hub.ref) ?? 0) > 1) steps.push({ at: "", select: hub.ref, title: `Many parts lean on ${hub.name}`, text: `${this.sentence(hub.say)} ${plural(ins.get(hub.ref)!, "other part")} use it, so be careful when it changes.` });
    const lib = main.nodes.find((n) => n.kind === "library"); if (lib) steps.push({ at: "", select: lib.ref, title: `Ready-made help: ${lib.name}`, text: `${this.sentence(lib.say)} Blocks like this were made by other people. This project only uses them.` });
    steps.push({ at: "", select: null, title: "Now look around", text: "Click a block to read about it, double-click to go inside. After an AI changes your code, press \"What changed\" to see what is different and what it can break." });
    return steps;
  }
  private sentence(s: Say): string { const t = s.text.replace(/[.…]?$/, (m) => (m === "…" ? "…" : ".")); return s.from === "name" ? `Judging by its name: ${t[0]!.toLowerCase()}${t.slice(1)}` : t; }
}

function changeSize(c: { linesAdded: number; linesRemoved: number }): string { return [c.linesAdded && `${plural(c.linesAdded, "line")} new or different`, c.linesRemoved && `${plural(c.linesRemoved, "old line")} gone`].filter(Boolean).join(", "); }

function aiText(c: Omit<GuideCard, "ai">): string {
  const L = [`I am looking at ${c.kind === "project" ? "the project" : c.kind} "${c.title}"${c.source ? ` (${c.source.path}:${c.source.line})` : ""}. These facts come from reading the code (Skein):`, ""];
  L.push(`- ${c.say.text}${c.say.from === "comment" ? " (its own comment)" : c.say.from === "name" ? " (a guess from its name)" : ""}`); for (const p of c.points) L.push(`- ${p}`);
  for (const s of c.sections) if (!/^What is inside/.test(s.title)) L.push(`- ${s.title}: ${s.items.map((i) => `${i.name}${i.path && i.line ? ` (${i.path}:${i.line})` : ""}${i.sure ? "" : " (probably)"}`).join(", ")}${s.more ? `, and ${s.more} more` : ""}`);
  if (c.risk) { L.push(`- ${c.risk.text}`); if (c.risk.items.length) L.push(`- Could be affected: ${c.risk.items.map((i) => `${i.name}${i.path ? ` (${i.path}${i.line ? ":" + i.line : ""})` : ""}`).join(", ")}${c.risk.more ? `, and ${c.risk.more} more` : ""}`); if (c.risk.tests) L.push(`- ${c.risk.tests}`); }
  for (const u of c.unsure) L.push(`- Not known: ${u}`);
  L.push("", c.kind === "library" ? "Explain in simple words what this library does for this project." : "Explain in simple words what it does and why it is there. If you change it, keep everything listed above working and tell me what to test.");
  return L.join("\n");
}

/** Left to right: who uses comes before what is used. Loops are cut at the link that goes against the flow. */
function layers(nodes: GuideNode[], links: GuideLink[]): void {
  const main = nodes.filter((n) => n.place === "inner" && !n.quiet); const ids = new Set(main.map((n) => n.ref)); const out = new Map<string, string[]>(), ins = new Map<string, number>(), outs = new Map<string, number>();
  for (const l of links) if (ids.has(l.from) && ids.has(l.to)) { const o = out.get(l.from); if (o) o.push(l.to); else out.set(l.from, [l.to]); ins.set(l.to, (ins.get(l.to) ?? 0) + 1); outs.set(l.from, (outs.get(l.from) ?? 0) + 1); }
  const flow = (n: GuideNode) => (n.start ? 1000 : 0) + (outs.get(n.ref) ?? 0) - (ins.get(n.ref) ?? 0); const order = [...main].sort((a, b) => flow(b) - flow(a) || (a.ref < b.ref ? -1 : 1));
  const done: string[] = []; const state = new Map<string, number>(); const back = new Set<string>();
  const visit = (r: string) => { state.set(r, 1); for (const t of out.get(r) ?? []) { if (state.get(t) === 1) back.add(`${r}\n${t}`); else if (!state.get(t)) visit(t); } state.set(r, 2); done.unshift(r); };
  for (const n of order) if (!state.get(n.ref)) visit(n.ref);
  const depth = new Map<string, number>(); for (const r of done) for (const t of out.get(r) ?? []) if (!back.has(`${r}\n${t}`)) depth.set(t, Math.max(depth.get(t) ?? 0, (depth.get(r) ?? 0) + 1));
  const before = nodes.some((n) => n.place === "before") ? 1 : 0; const deepest = Math.max(0, ...main.map((n) => depth.get(n.ref) ?? 0)); const squeeze = deepest > 5 ? 5 / deepest : 1; let last = 0;
  for (const n of main) { n.layer = before + Math.round((depth.get(n.ref) ?? 0) * squeeze); last = Math.max(last, n.layer); }
  for (const n of nodes) if (n.place === "before") n.layer = 0; else if (n.place === "after") n.layer = last + 1; else if (n.place === "library") n.layer = last + 1 + Number(nodes.some((x) => x.place === "after"));
}

export type GuideQuery = { ask: "map" | "card" | "changes" | "tour" | "find"; ref?: string | undefined; show?: string | undefined; impactOf?: string | undefined };
/** The one door to the guide, for the viewer, the editor and MCP. Null when the reference is not in the index. */
export function guide(store: GraphStore, codeLanguages: ReadonlySet<string>, q: GuideQuery): GuideMap | GuideCard | GuideChanges | { steps: GuideTourStep[] } | null {
  const g = new Guide(store, codeLanguages);
  // "at:<path>:<line>": whatever is at that line of that file (the editor's cursor)
  const real = (r: string | undefined) => { const m = r === undefined ? null : /^at:(.*):(\d+)$/s.exec(r); if (!m) return r; const u = store.unitAt(m[1]!, Number(m[2])); return u && u.kind !== "file" && u.kind !== "module_code" ? `n:${u.id}` : `f:${m[1]}`; };
  q = { ...q, ref: real(q.ref), show: real(q.show), impactOf: real(q.impactOf) };
  switch (q.ask) {
    case "map": return g.map(q.ref ?? "", q.show ?? null, q.impactOf ?? null);
    case "find": { const s = q.show === undefined ? null : g.locate(q.show); return s ? g.map(s.at, q.show!, q.impactOf ?? null) : null; }
    case "card": return g.card(q.ref ?? "");
    case "changes": return g.changed();
    case "tour": return { steps: g.tour() };
  }
}
/** guide "inside": the steps of one function. Apart from `guide` because it reads the file again. */
export async function guideInside(store: GraphStore, codeLanguages: ReadonlySet<string>, root: string, ref: string): Promise<GuideInside | null> { return new Guide(store, codeLanguages).inside(root, ref); }
export { setReviewed };

/** `skein changes`: the same answer as text. */
export function changesText(c: GuideChanges): string {
  const L = ["# What changed", "", c.summary, ""];
  for (const f of c.files) { L.push(`${f.path}: ${f.change}${f.change === "changed" ? `, ${changeSize(f) || "only blank lines or settings that are not shown"}` : f.change === "new" ? `, ${plural(f.linesAdded, "line")}` : ""}`); for (const u of f.units.slice(0, 20)) L.push(`  - ${u.name}${u.line ? ` (line ${u.line})` : ""}: ${u.text}${u.reach ? `. ${plural(u.reach, "place")} can be affected` : ""}${u.warning ? `\n    CHECK: ${u.warning}` : ""}`); if (f.units.length > 20) L.push(`  - and ${f.units.length - 20} more`); }
  if (c.moreFiles) L.push(`and ${plural(c.moreFiles, "more file")}`);
  if (c.reaches.length) { L.push("", "## Not changed, but uses code that changed", ""); for (const r of c.reaches) L.push(`- ${r.name} in ${r.path}${r.line ? ":" + r.line : ""}. ${r.note}${r.sure ? "" : " (probably)"}`); if (c.moreReaches) L.push(`- and ${fmtInt(c.moreReaches)} more`); }
  L.push("", c.files.length ? "When you have looked at it: `skein changes --reviewed` starts again from here." : "Skein compares with the last time you said you had looked.", "");
  return L.join("\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
}
