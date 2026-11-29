import type { LocalNode, RawImport, RawReference } from "../../adapters/contract.js";
import type { Confidence } from "../../domain/kinds.js";
import type { FileInfo, Res } from "../generic.js";
import type { ImportStrategy, ModuleTarget, StrategyEnv } from "../generic-imports.js";
import type { ResolveContext } from "../types.js";
import { adjustConfidence } from "./include.js";
import type { ClassHit, ScopeApi, ScopeExtension } from "./index.js";

/**
 * Java / Kotlin / Scala / C# (`package-directory` strategy, D23). Names resolve by the package each file *declares*
 * (meta.namespace written by the adapter from `package a.b;`), never by folder names.
 *
 *  certain  — same-file definitions; an explicit single-name import (or static import, or a fully qualified name) that
 *             resolves to exactly one project definition; a method of the enclosing class called through `this` or
 *             implicitly, directly in the class body.
 *  probable — same-package lookup (any file of the package could contribute), wildcard imports, base classes, declared
 *             types ("an override may run instead"), calls from a local/anonymous class or a Kotlin lambda, overload sets.
 *  unknown  — untyped receivers, several candidates, anything not found.
 */

interface Def { file: string; node: LocalNode }
interface Index {
  filePkg: Map<string, string | null>;
  byPkg: Map<string, Map<string, Def[]>>;
  fqn: Map<string, Def[]>;
  filesByPkg: Map<string, string[]>;
  pkgRoots: Set<string>;
}
const INDEX = new WeakMap<ResolveContext, Map<string, Index>>();

function index(ctx: ResolveContext, family: readonly string[]): Index {
  let m = INDEX.get(ctx);
  if (!m) { m = new Map(); INDEX.set(ctx, m); }
  const key = [...family].sort().join(",");
  const hit = m.get(key);
  if (hit) return hit;
  const ix: Index = { filePkg: new Map(), byPkg: new Map(), fqn: new Map(), filesByPkg: new Map(), pkgRoots: new Set() };
  const fam = new Set(family);
  const push = <T>(mm: Map<string, T[]>, k: string, v: T) => { const l = mm.get(k); if (l) l.push(v); else mm.set(k, [v]); };
  for (const f of ctx.files.values()) {
    if (!fam.has(f.language)) continue;
    const pkg = (f.result.nodes.find((n) => n.parentQualifiedName === null && typeof n.meta?.namespace === "string")?.meta?.namespace as string | undefined) ?? null;
    ix.filePkg.set(f.relPath, pkg);
    if (pkg) { push(ix.filesByPkg, pkg, f.relPath); const segs = pkg.split("."); for (let i = 1; i <= segs.length; i++) ix.pkgRoots.add(segs.slice(0, i).join(".")); }
    for (const n of f.result.nodes) {
      if (n.kind === "module_code") continue;
      const ns = (n.meta?.namespace as string | undefined) ?? pkg;
      if (n.parentQualifiedName === null) {
        let byName = ix.byPkg.get(ns ?? ""); if (!byName) { byName = new Map(); ix.byPkg.set(ns ?? "", byName); }
        push(byName, n.name, { file: f.relPath, node: n });
      }
      if (n.parentQualifiedName === null || n.kind === "class") push(ix.fqn, ns ? `${ns}.${n.qualifiedName}` : n.qualifiedName, { file: f.relPath, node: n });
    }
  }
  m.set(key, ix);
  return ix;
}

/**
 * Is a dotted import path inside this project's own packages (so a miss is unknown, not an external library)? It must share
 * three leading segments with a project package (`org.springframework.samples.petclinic.rest.dto.VetDto` in a project of
 * `org.springframework.samples.petclinic.*`), or sit under a declared one- or two-segment package. Sharing only the
 * organisation prefix (`org.springframework.dao`, `com.google.common` from `com.google.android.app`) is not enough.
 */
function underProjectPackage(ix: Index, p: string): boolean {
  const segs = p.split(".");
  if (segs.length < 2) return false;
  if (segs.length >= 3 && ix.pkgRoots.has(segs.slice(0, 3).join("."))) return true;
  return ix.filesByPkg.has(segs[0]!) || ix.filesByPkg.has(segs.slice(0, 2).join("."));
}

function commonDir(files: string[]): string {
  const split = files.map((f) => f.split("/").slice(0, -1));
  const out: string[] = [];
  for (let i = 0; ; i++) { const seg = split[0]?.[i]; if (seg === undefined || split.some((s) => s[i] !== seg)) break; out.push(seg); }
  return out.join("/");
}

function wallFor(fromPath: string, path: string, env: StrategyEnv): ModuleTarget {
  const top = path.split(".")[0]!;
  if (env.spec.resolve.stdlibModules?.has(top)) return { kind: "wall", nodeId: env.stdlibWall(), confidence: "certain", reason: null };
  return env.externalWall(fromPath, path.split(".").slice(0, 2).join("."), path);
}

export const packageDirectoryStrategy: ImportStrategy = {
  id: "package-directory",
  resolve(fromPath: string, imp: RawImport, env: StrategyEnv): ModuleTarget {
    const ix = index(env.ctx, env.spec.family);
    const p = imp.module;
    if (imp.style === "star") {
      const files = ix.filesByPkg.get(p);
      if (files?.length) return { kind: "package", dir: commonDir(files), files: [...files].sort() };
      const cls = ix.fqn.get(p);
      if (cls?.length === 1) return { kind: "file", relPath: cls[0]!.file };
    } else {
      const defs = ix.fqn.get(p);
      if (defs?.length === 1) return { kind: "file", relPath: defs[0]!.file };
      if (defs && defs.length > 1) { const files = [...new Set(defs.map((d) => d.file))].sort(); return files.length === 1 ? { kind: "file", relPath: files[0]! } : { kind: "package", dir: commonDir(files), files }; }
      const owner = ix.fqn.get(p.slice(0, p.lastIndexOf(".")));
      if (owner?.length === 1) return { kind: "file", relPath: owner[0]!.file }; // static import of a member
    }
    if (underProjectPackage(ix, p) && !env.spec.resolve.stdlibModules?.has(p.split(".")[0]!)) {
      return { kind: "unresolved", reason: `'${p}' is under a package of this project but no such declaration was found` };
    }
    return wallFor(fromPath, p, env);
  },
};

// ---------------------------------------------------------------------------------------------------------------

interface Look { ix: Index; fi: FileInfo; api: ScopeApi; ctx: ResolveContext; pkg: string | null; explicit: Map<string, string>; stars: string[] }

/** Definitions of one name in the namespaces visible without import: the file's own, and for C# also every enclosing one (A.B.C sees A.B and A). */
function samePackage(L: Look, name: string): Def[] {
  const pkgs = [L.pkg ?? ""];
  if (L.api.spec.language === "c_sharp" && L.pkg) { const segs = L.pkg.split("."); for (let i = segs.length - 1; i >= 0; i--) pkgs.push(segs.slice(0, i).join(".")); }
  for (const p of pkgs) { const d = L.ix.byPkg.get(p)?.get(name)?.filter((x) => x.file !== L.fi.rec.relPath); if (d?.length) return onePerPartial(d); }
  return [];
}

/** C# partial classes are one class defined in several files: keep one part (members are searched in all parts). */
function onePerPartial(defs: Def[]): Def[] {
  return defs.length > 1 && defs.every((d) => d.node.kind === "class" && d.node.meta?.partial) ? [[...defs].sort((a, b) => (a.file < b.file ? -1 : 1))[0]!] : defs;
}

/** C# `global using X;` lines of the project (the folder of the nearest .csproj, else the whole run) a file belongs to. */
function globalUsings(path: string, ctx: ResolveContext, family: readonly string[]): string[] {
  let byDir = GLOBALS.get(ctx);
  if (!byDir) {
    byDir = new Map();
    const projects = [...ctx.filePaths].filter((p) => p.endsWith(".csproj")).map((p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ""));
    const projectOf = (p: string) => projects.filter((d) => d === "" || p.startsWith(d + "/")).sort((a, b) => b.length - a.length)[0] ?? "";
    const fam = new Set(family);
    for (const f of ctx.files.values()) {
      if (!fam.has(f.language)) continue;
      for (const imp of f.result.imports) if (imp.reason === GLOBAL_USING) { const d = projectOf(f.relPath); const l = byDir.get(d) ?? []; if (!l.includes(imp.module)) l.push(imp.module); byDir.set(d, l); }
    }
    byDir.set("\u0000projects", projects);
    GLOBALS.set(ctx, byDir);
  }
  const projects = byDir.get("\u0000projects") ?? [];
  const d = projects.filter((x) => x === "" || path.startsWith(x + "/")).sort((a, b) => b.length - a.length)[0] ?? "";
  return byDir.get(d) ?? [];
}
const GLOBALS = new WeakMap<ResolveContext, Map<string, string[]>>();
const GLOBAL_USING = "global using: applies to every file of the project";

function look(fi: FileInfo, ctx: ResolveContext, api: ScopeApi): Look {
  const ix = index(ctx, api.spec.family);
  const explicit = new Map<string, string>(); const stars: string[] = api.spec.language === "c_sharp" ? [...globalUsings(fi.rec.relPath, ctx, api.spec.family)] : [];
  for (const imp of fi.rec.result.imports) {
    if (imp.style === "star") { if (!stars.includes(imp.module)) stars.push(imp.module); continue; }
    for (const n of imp.names ?? []) {
      let local = n;
      for (const [a, o] of Object.entries(imp.aliases)) if (o === n) local = a;
      explicit.set(local, imp.module);
    }
  }
  return { ix, fi, api, ctx, pkg: ix.filePkg.get(fi.rec.relPath) ?? null, explicit, stars };
}

const nodeRes = (d: Def, confidence: Confidence, reason: string | null, fi: FileInfo): Res =>
  ({ kind: "node", file: d.file, node: d.node, confidence, authority: confidence === "certain" && d.file === fi.rec.relPath ? "static-syntax" : "static-inference", reason });
const CALLABLE = new Set(["function", "method", "class"]);

type ClassFound = { def: Def; conf: Confidence; reason: string | null } | { wall: string; conf: Confidence; reason: string } | { ambiguous: string };

/** A type / class name as written in this file. */
function findClass(L: Look, name: string, enclosing: string[]): ClassFound | null {
  const parts = name.split(".");
  const head = parts[0]!;
  const fi = L.fi;
  for (const e of enclosing) { const n = fi.nodes.get(`${e}.${name}`); if (n?.kind === "class") return { def: { file: fi.rec.relPath, node: n }, conf: "certain", reason: null }; }
  const own = fi.nodes.get(name);
  if (own?.kind === "class") return { def: { file: fi.rec.relPath, node: own }, conf: "certain", reason: null };
  const imp = L.explicit.get(head);
  if (imp) {
    const full = [imp, ...parts.slice(1)].join(".");
    const defs = L.ix.fqn.get(full)?.filter((d) => d.node.kind === "class");
    if (defs?.length === 1) return { def: defs[0]!, conf: "certain", reason: null };
    if (defs && defs.length > 1) return { ambiguous: `${full} is defined in ${defs.length} files (${defs.slice(0, 3).map((d) => d.file).join(", ")})` };
    if (!L.ix.fqn.has(full)) { const t = wallFor(fi.rec.relPath, imp, L.api.env); if (t.kind === "wall") return { wall: t.nodeId, conf: t.confidence, reason: `${name} is imported from ${imp}, outside the project` }; }
    return null;
  }
  const hits: Def[] = [];
  const samePkg = samePackage(L, head).filter((d) => d.node.kind === "class");
  if (samePkg.length) {
    const full = samePkg.length === 1 ? samePkg : [];
    if (full.length === 1) { const d = parts.length === 1 ? full[0]! : nested(L, full[0]!, parts.slice(1)); if (d) return { def: d, conf: "probable", reason: `${name} is found by same-package lookup in ${d.file} (package ${(d.node.meta?.namespace as string | undefined) ?? L.pkg ?? "(default)"})` }; }
    return { ambiguous: `${head} is defined in ${samePkg.length} files of package ${L.pkg ?? "(default)"}` };
  }
  let wallStar: string | null = null;
  for (const s of L.stars) {
    const fromPkg = L.ix.byPkg.get(s)?.get(head)?.filter((d) => d.node.kind === "class") ?? [];
    hits.push(...fromPkg);
    const inner = L.ix.fqn.get(`${s}.${head}`)?.filter((d) => d.node.kind === "class" && !fromPkg.some((x) => x.node === d.node)) ?? [];
    hits.push(...inner);
    if (!L.ix.byPkg.has(s) && !L.ix.fqn.has(s)) wallStar ??= s;
  }
  { const u = [...onePerPartial(hits)]; hits.length = 0; hits.push(...u); }
  if (hits.length === 1) { const d = parts.length === 1 ? hits[0]! : nested(L, hits[0]!, parts.slice(1)); if (d) return { def: d, conf: "probable", reason: `${name} comes from a wildcard import (${d.file}); another wildcard or same-package class could shadow it` }; }
  if (hits.length > 1) return { ambiguous: `${head} is provided by ${hits.length} wildcard imports` };
  // fully qualified
  for (let i = parts.length; i >= 2; i--) {
    const defs = L.ix.fqn.get(parts.slice(0, i).join("."))?.filter((d) => d.node.kind === "class");
    if (defs?.length === 1 && i === parts.length) return { def: defs[0]!, conf: "certain", reason: null };
  }
  if (L.api.spec.builtinTypes.has(head)) return null;
  if (parts.length > 1 && L.api.spec.resolve.stdlibModules?.has(head)) return { wall: L.api.env.stdlibWall(), conf: "certain", reason: `${name} is a platform library type` };
  if (wallStar && /^[A-Z]/.test(head)) { const t = wallFor(fi.rec.relPath, wallStar, L.api.env); if (t.kind === "wall") return { wall: t.nodeId, conf: "probable", reason: `${name} is not defined in the project; assumed to come from the wildcard import ${wallStar}.*` }; }
  return null;
}

function nested(L: Look, d: Def, rest: string[]): Def | null {
  const fi = L.api.info(d.file);
  const n = fi?.nodes.get([d.node.qualifiedName, ...rest].join("."));
  return n ? { file: d.file, node: n } : null;
}

/** Members of a class: its own (in every file that defines it, for C# partial classes), then its bases. */
function member(L: Look, cls: Def, name: string, depth = 0): { def: Def; inherited: boolean; partial?: boolean } | { wall: string; reason: string } | null {
  if (depth > 8) return null;
  const fi = L.api.info(cls.file);
  const own = fi?.nodes.get(`${cls.node.qualifiedName}.${name}`);
  if (own && CALLABLE.has(own.kind)) return { def: { file: cls.file, node: own }, inherited: depth > 0 };
  if (cls.node.meta?.partial) {
    const ns = (cls.node.meta?.namespace as string | undefined) ?? L.ix.filePkg.get(cls.file) ?? null;
    for (const d of L.ix.fqn.get(ns ? `${ns}.${cls.node.qualifiedName}` : cls.node.qualifiedName) ?? []) {
      if (d.file === cls.file) continue;
      const n = L.api.info(d.file)?.nodes.get(`${cls.node.qualifiedName}.${name}`);
      if (n && CALLABLE.has(n.kind)) return { def: { file: d.file, node: n }, inherited: true, partial: true };
    }
  }
  const bases = [...((cls.node.meta?.bases as string[] | undefined) ?? []), ...((cls.node.meta?.implements as string[] | undefined) ?? [])];
  let external: { wall: string; reason: string } | null = null;
  for (const b of bases) {
    const L2 = cls.file === L.fi.rec.relPath ? L : look(L.api.info(cls.file)!, L.ctx, L.api);
    const c = findClass(L2, b, [cls.node.qualifiedName]);
    if (c && "def" in c) { const r = member(L2, c.def, name, depth + 1); if (r && "def" in r) return r; if (r) external ??= r; }
    else if (c && "wall" in c) external ??= { wall: c.wall, reason: `'${name}' is not defined on ${cls.node.name}; assumed to be inherited from ${b}, which is outside the project` };
    else if (!c && L.api.spec.builtinTypes.has(b)) external ??= { wall: L.api.env.stdlibWall(), reason: `'${name}' is assumed to be inherited from ${b}` };
  }
  return external;
}

/** A field with a declared type on a project base class of cls (not on cls itself), with the Look of the base's file. */
function inheritedField(L: Look, cls: Def, name: string, depth = 0): { type: string; L: Look; owner: string; ownerQn: string } | null {
  if (depth > 8) return null;
  const bases = [...((cls.node.meta?.bases as string[] | undefined) ?? []), ...((cls.node.meta?.implements as string[] | undefined) ?? [])];
  for (const b of bases) {
    const L2 = cls.file === L.fi.rec.relPath ? L : look(L.api.info(cls.file)!, L.ctx, L.api);
    const c = findClass(L2, b, [cls.node.qualifiedName]);
    if (!c || !("def" in c)) continue;
    const L3 = c.def.file === L2.fi.rec.relPath ? L2 : look(L.api.info(c.def.file)!, L.ctx, L.api);
    const t = (c.def.node.meta?.fieldTypes as Record<string, string> | undefined)?.[name];
    if (t) return { type: t, L: L3, owner: c.def.node.name, ownerQn: c.def.node.qualifiedName };
    const deeper = inheritedField(L3, c.def, name, depth + 1);
    if (deeper) return deeper;
  }
  return null;
}

/** Kotlin extension functions `fun T.name()` visible here (same file, same package, imported by name, wildcard). */
function extensionFor(L: Look, type: string, name: string, what: string): Res | null {
  const simple = type.slice(type.lastIndexOf(".") + 1);
  const cands = new Map<LocalNode, Def>();
  const add = (ds: Def[] | undefined) => { for (const d of ds ?? []) { const rt = d.node.meta?.receiverType as string | undefined; if (d.node.kind === "function" && rt && rt.slice(rt.lastIndexOf(".") + 1) === simple) cands.set(d.node, d); } };
  const top = L.fi.top.get(name); if (top) add([{ file: L.fi.rec.relPath, node: top }]);
  add(L.ix.byPkg.get(L.pkg ?? "")?.get(name));
  const imp = L.explicit.get(name); if (imp) add(L.ix.fqn.get(imp));
  for (const s of L.stars) add(L.ix.byPkg.get(s)?.get(name));
  if (cands.size === 1) { const d = [...cands.values()][0]!; return nodeRes(d, "probable", `extension function ${simple}.${name} (${d.file}), chosen by the declared type ${type} of ${what}; a member of ${simple} with the same name would win`, L.fi); }
  if (cands.size > 1) return { kind: "unresolved", reason: `${cands.size} extension functions ${simple}.${name} are visible here` };
  return null;
}

function typed(L: Look, type: string, name: string, what: string, enclosing: string[]): Res {
  const ext = L.api.spec.language === "kotlin" ? extensionFor(L, type, name, what) : null;
  if (ext && (ext.kind === "unresolved" || L.api.spec.builtinTypes.has(type))) return ext;
  if (L.api.spec.builtinTypes.has(type)) return { kind: "builtin" };
  const c = findClass(L, type, enclosing);
  if (!c) return ext ?? { kind: "unresolved", reason: `${what} is declared as ${type}, which could not be resolved to a class in the project` };
  if ("ambiguous" in c) return { kind: "unresolved", reason: `${what} is declared as ${type}, but ${c.ambiguous}` };
  if ("wall" in c) return ext ?? { kind: "wall", id: c.wall, confidence: "probable", reason: `${what} is declared as ${type}, a type from outside the project` };
  const m = member(L, c.def, name);
  if (!m) return ext ?? { kind: "unresolved", reason: `${what} is declared as ${type}, which has no member '${name}' in the project` };
  if ("wall" in m) return { kind: "wall", id: m.wall, confidence: "probable", reason: m.reason };
  return nodeRes(m.def, "probable", `resolved through the declared type ${type} of ${what}; an override in a subclass may run instead`, L.fi);
}

/** Enclosing classes of a unit in this file, innermost first, and whether a function lies between the unit and each. */
function enclosingClasses(fi: FileInfo, unit: string): { qn: string; direct: boolean }[] {
  const parts = unit.split(".");
  const out: { qn: string; direct: boolean }[] = [];
  let sawFn = false;
  for (let i = parts.length - 1; i >= 1; i--) {
    const qn = parts.slice(0, i).join(".");
    const n = fi.nodes.get(qn);
    if (!n) continue;
    if (n.kind === "class") out.push({ qn, direct: !sawFn && i === parts.length - 1 });
    else if (n.kind === "function" || n.kind === "method") sawFn = true;
  }
  return out;
}

function throughDef(L: Look, d: Def, rest: string[], conf: Confidence, reason: string | null): Res {
  if (rest.length === 0) return CALLABLE.has(d.node.kind) ? nodeRes(d, conf, reason, L.fi) : { kind: "unresolved", reason: `'${d.node.name}' is a variable; the function it holds is decided at runtime` };
  if (rest.length === 1) {
    if (d.node.kind === "class") {
      const m = member(L, d, rest[0]!);
      if (m && "def" in m) return nodeRes(m.def, m.inherited ? "probable" : conf, m.inherited ? `'${rest[0]}' is inherited by ${d.node.name}` : reason, L.fi);
      if (m) return { kind: "wall", id: m.wall, confidence: "probable", reason: m.reason };
      return { kind: "unresolved", reason: `${d.node.name} has no member '${rest[0]}' in the project` };
    }
    const t = d.node.meta?.type as string | undefined;
    if (t) return typed(L, t, rest[0]!, `'${d.node.name}'`, []);
  }
  return { kind: "unresolved", reason: `'${[d.node.name, ...rest].join(".")}' is nested too deep to resolve from source` };
}

function resolveJvm(ref: RawReference, fi: FileInfo, ctx: ResolveContext, api: ScopeApi): Res | null {
  if (ref.dynamic) return null;
  const L = look(fi, ctx, api);
  const parts = ref.target.split(".");
  const head = parts[0]!;
  const unit = ref.fromQualifiedName;
  const encl = enclosingClasses(fi, unit);
  const enclQns = encl.map((e) => e.qn);

  if (ref.kind === "inherit") {
    const c = findClass(L, ref.target, enclQns.filter((q) => q !== unit));
    if (c && "def" in c) return nodeRes(c.def, c.conf, c.reason, fi);
    if (c && "wall" in c) return { kind: "wall", id: c.wall, confidence: c.conf, reason: c.reason };
    if (c) return { kind: "unresolved", reason: c.ambiguous };
    if (api.spec.builtinTypes.has(head)) return { kind: "wall", id: api.env.stdlibWall(), confidence: "certain", reason: null };
    return { kind: "unresolved", reason: `base type ${ref.target} is not defined in the project and not imported` };
  }

  if (ref.receiver === "self" || ref.receiver === "super") {
    const cls = encl[0];
    if (!cls) return { kind: "unresolved", reason: `'${head}' is used outside a class` };
    const clsDef: Def = { file: fi.rec.relPath, node: fi.nodes.get(cls.qn)! };
    if (ref.receiver === "super") {
      const bases = (clsDef.node.meta?.bases as string[] | undefined) ?? [];
      if (parts.length === 1) {
        const b = bases[0];
        const c = b ? findClass(L, b, []) : null;
        if (c && "def" in c) return nodeRes(c.def, "probable", `super(...) runs the constructor of ${c.def.node.name}`, fi);
        if (c && "wall" in c) return { kind: "wall", id: c.wall, confidence: "probable", reason: c.reason };
        return { kind: "unresolved", reason: "the base class is not in the project" };
      }
      for (const b of [...bases, ...((clsDef.node.meta?.implements as string[] | undefined) ?? [])]) {
        const c = findClass(L, b, []);
        if (c && "def" in c) { const m = member(L, c.def, parts[1]!); if (m && "def" in m) return nodeRes(m.def, "probable", `resolved through the base class of ${clsDef.node.name}`, fi); if (m) return { kind: "wall", id: m.wall, confidence: "probable", reason: m.reason }; }
        if (c && "wall" in c) return { kind: "wall", id: c.wall, confidence: "probable", reason: c.reason };
      }
      return { kind: "unresolved", reason: `'${parts[1]}' was not found in the base classes of ${clsDef.node.name} in the project` };
    }
    if (parts.length === 2) {
      const m = member(L, clsDef, parts[1]!);
      if (m && "def" in m && !m.inherited && m.def.node.meta?.abstract) return nodeRes(m.def, "probable", `${m.def.node.qualifiedName} is abstract (declared without a body); an override runs`, fi);
      if (m && "def" in m) return nodeRes(m.def, m.inherited ? "probable" : "certain", m.inherited ? `'${parts[1]}' is not defined in ${clsDef.node.name}'s body; found in ${m.def.node.qualifiedName.split(".").slice(0, -1).join(".")} (a subclass override may run instead)` : null, fi);
      if (m) return { kind: "wall", id: m.wall, confidence: "probable", reason: m.reason };
      return { kind: "unresolved", reason: `'${parts[1]}' was not found on ${clsDef.node.name} or its bases in the project` };
    }
    if (parts.length === 3) {
      const ft = (clsDef.node.meta?.fieldTypes as Record<string, string> | undefined)?.[parts[1]!];
      return ft ? typed(L, ft, parts[2]!, `the field this.${parts[1]}`, enclQns) : { kind: "unresolved", reason: `field '${parts[1]}' of ${clsDef.node.name} has no declared type, so '${parts[2]}' cannot be resolved from source` };
    }
    return { kind: "unresolved", reason: `'${ref.target}' is nested too deep to resolve from source` };
  }
  if (ref.receiver) return null;

  if (ref.localHead) {
    if (parts.length !== 2) return null;
    const t = ((fi.nodes.get(unit)?.meta?.types as Record<string, string> | undefined) ?? {})[head];
    return t ? typed(L, t, parts[1]!, `'${head}'`, enclQns) : null;
  }

  // a unit nested in an enclosing function (Scala `val f = () => ...`): the default rules link it (certain: an immutable binding)
  if (parts.length === 1 && unit !== "<module>") {
    const chain = unit.split(".");
    for (let i = chain.length; i >= 1; i--) {
      const pre = chain.slice(0, i).join(".");
      const p = fi.nodes.get(pre);
      if (p && (p.kind === "function" || p.kind === "method") && fi.nodes.get(`${pre}.${head}`)) return null;
    }
  }

  // implicit this: members of the enclosing classes, innermost first
  for (const [i, e] of encl.entries()) {
    const def: Def = { file: fi.rec.relPath, node: fi.nodes.get(e.qn)! };
    if (parts.length === 1 && head !== def.node.name) {
      const m = member(L, def, head);
      if (m && "def" in m) {
        const abstract = !!m.def.node.meta?.abstract;
        const direct = i === 0 && e.direct && !ref.inClosure && !m.inherited && !abstract;
        const why = m.partial ? `'${head}' is defined in another part of partial class ${def.node.name} (${m.def.file})`
          : m.inherited ? `'${head}' is inherited by ${def.node.name}; a subclass override may run instead`
          : ref.inClosure ? `called inside a lambda; a lambda with a receiver (apply/with/run) could bind '${head}' to another object`
          : abstract ? `${m.def.node.qualifiedName} is abstract (declared without a body); an override runs`
          : !direct ? `called from a nested or anonymous class or function inside ${def.node.name}; its own members or supertypes could bind '${head}' first` : null;
        return nodeRes(m.def, direct ? "certain" : "probable", why, fi);
      }
    } else if (parts.length === 2) {
      const ft = (def.node.meta?.fieldTypes as Record<string, string> | undefined)?.[head];
      if (ft) return typed(L, ft, parts[1]!, `the field ${head}`, enclQns);
      // a field declared with its type on a project base class (`protected Vehicle vehicle;` in ControlsFragment, used
      // by its subclasses): the type is read in the base's own file, where its imports apply
      const inh = inheritedField(L, def, head);
      if (inh) {
        const r = typed(inh.L, inh.type, parts[1]!, `the field ${head} inherited from ${inh.owner}`, [inh.ownerQn]);
        return r.kind === "node" ? { ...r, reason: `resolved through the declared type ${inh.type} of the field ${head}, inherited from ${inh.owner}; an override in a subclass may run instead` } : r;
      }
    }
  }

  // same file: default rules (top-level definitions are certain)
  if (fi.top.has(head)) return null;

  // explicit import
  const imp = L.explicit.get(head);
  if (imp) {
    const defs = onePerPartial(L.ix.fqn.get(imp) ?? []);
    if (defs.length === 1) return throughDef(L, defs[0]!, parts.slice(1), "certain", `imported from ${imp}`);
    if (defs.length > 1) return { kind: "unresolved", reason: `${imp} is defined in ${defs.length} files (${defs.slice(0, 3).map((d) => d.file).join(", ")})` };
    const owner = L.ix.fqn.get(imp.slice(0, imp.lastIndexOf(".")));
    if (owner?.length === 1 && owner[0]!.node.kind === "class") {
      // static import of a member
      const m = member(L, owner[0]!, imp.slice(imp.lastIndexOf(".") + 1));
      if (m && "def" in m && parts.length === 1) return nodeRes(m.def, m.inherited ? "probable" : "certain", `statically imported from ${imp}`, fi);
      if (m && "def" in m) return { kind: "unresolved", reason: `'${ref.target}' goes through a statically imported member; its value is decided at runtime` };
      return { kind: "unresolved", reason: `${imp} was not found in the project` };
    }
    const t = wallFor(fi.rec.relPath, imp, api.env);
    if (t.kind === "wall") return { kind: "wall", id: t.nodeId, confidence: t.confidence, reason: t.reason };
    return { kind: "unresolved", reason: `${imp} is under a package of this project but no such declaration was found` };
  }

  // same package (other files)
  const same = samePackage(L, head);
  if (same.length === 1) {
    const r = throughDef(L, same[0]!, parts.slice(1), "probable", `found by same-package lookup in ${same[0]!.file} (package ${(same[0]!.node.meta?.namespace as string | undefined) ?? L.pkg ?? "(default)"}); every file of the package could contribute this name`);
    return r.kind === "node" ? { ...r, confidence: "probable", reason: r.reason ?? `found by same-package lookup in ${same[0]!.file}` } : r;
  }
  if (same.length > 1) return { kind: "unresolved", reason: `'${head}' is defined in ${same.length} files of package ${L.pkg ?? "(default)"} (${same.slice(0, 3).map((d) => d.file).join(", ")})` };

  // wildcard imports (packages, or static `Class.*`)
  const hits: Def[] = [];
  let wallStar: string | null = null;
  for (const s of L.stars) {
    hits.push(...(L.ix.byPkg.get(s)?.get(head) ?? []));
    const cls = L.ix.fqn.get(s);
    if (cls?.length === 1 && cls[0]!.node.kind === "class" && parts.length === 1) { const m = member(L, cls[0]!, head); if (m && "def" in m) hits.push(m.def); }
    if (!L.ix.byPkg.has(s) && !cls) wallStar ??= s;
  }
  { const u = [...onePerPartial(hits)]; hits.length = 0; hits.push(...u); }
  if (hits.length === 1) { const r = throughDef(L, hits[0]!, parts.slice(1), "probable", `comes from a wildcard import (${hits[0]!.file}); another wildcard or same-package name could shadow it`); return r.kind === "node" ? { ...r, confidence: "probable" } : r; }
  if (hits.length > 1) return { kind: "unresolved", reason: `'${head}' is provided by ${hits.length} wildcard imports` };

  // fully qualified name (`a.b.C.m()`, or `new a.b.C()` / a static `a.b.C` itself)
  for (let i = parts.length; i >= 2; i--) {
    const defs = L.ix.fqn.get(parts.slice(0, i).join("."));
    if (defs?.length === 1) return throughDef(L, defs[0]!, parts.slice(i), "certain", "fully qualified name");
  }
  if (api.spec.builtins.has(head)) return { kind: "builtin" };
  if (wallStar && (/^[A-Z]/.test(head) || parts.length === 1)) { const t = wallFor(fi.rec.relPath, wallStar, api.env); if (t.kind === "wall") return { kind: "wall", id: t.nodeId, confidence: "probable", reason: `'${head}' is not defined in the project; assumed to come from the wildcard import ${wallStar}.*` }; }
  if (parts.length === 1 && encl.length) {
    const m = member(L, { file: fi.rec.relPath, node: fi.nodes.get(encl[0]!.qn)! }, head);
    if (m && "wall" in m) return { kind: "wall", id: m.wall, confidence: "probable", reason: m.reason };
  }
  const root = parts[0]!;
  if (api.spec.resolve.stdlibModules?.has(root) && parts.length > 1) return { kind: "wall", id: api.env.stdlibWall(), confidence: "certain", reason: null };
  return { kind: "unresolved", reason: `'${head}' is not defined in this file, its package or its imports` };
}

export const packageScope: ScopeExtension = {
  resolve: resolveJvm,
  typedMember(typeName, name, what, fi, ctx, api) { return typed(look(fi, ctx, api), typeName, name, what, []); },
  resolveClass(name, fi, ctx, api): ClassHit | null {
    const c = findClass(look(fi, ctx, api), name, []);
    if (c && "def" in c) return { kind: "class", file: c.def.file, node: c.def.node };
    if (c && "wall" in c) return { kind: "wall", id: c.wall };
    return null;
  },
  adjust: (ref, r, fi) => {
    // Kotlin: inside a lambda that may have a receiver (with/apply/run), a bare name binds to the receiver's members first
    const recvT = fi.nodes.get(ref.fromQualifiedName)?.meta?.receiverType as string | undefined;
    if (recvT && !ref.receiver && r.kind === "node" && r.confidence === "certain" && !ref.target.includes(".")) {
      r = { ...r, confidence: "probable", authority: "static-inference", reason: [r.reason, `called inside an extension function of ${recvT}; a member of ${recvT} with this name would be called instead`].filter(Boolean).join("; ") };
    }
    if (ref.inClosure && !ref.receiver && r.kind === "node" && r.confidence === "certain" && !ref.target.includes(".")) {
      r = { ...r, confidence: "probable", authority: "static-inference", reason: [r.reason, `called inside a lambda; a lambda with a receiver (apply/with/run) could bind '${ref.target}' to a member of another object`].filter(Boolean).join("; ") };
    }
    return adjustConfidence(ref, r, false);
  },
};
