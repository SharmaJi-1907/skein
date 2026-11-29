import type { LocalNode, RawImport, RawReference } from "../../adapters/contract.js";
import type { Confidence } from "../../domain/kinds.js";
import { wallNodeId } from "../../graph/build.js";
import { baseNameIndex, findHeader, includeDirs } from "../c.js";
import type { FileInfo, Res } from "../generic.js";
import type { ImportStrategy, ModuleTarget, StrategyEnv } from "../generic-imports.js";
import type { FileRecord, ResolveContext } from "../types.js";
import type { ClassHit, ScopeApi, ScopeExtension } from "./index.js";

/**
 * C++ (`include` strategy, D23). Imports: `#include` resolved with the C resolver's header lookup (src/resolve/c.ts), so a
 * C++ file and a C file including the same header find the same file. Names: C++ unqualified lookup approximated from
 * syntax — members of the enclosing class (implicit `this`), then the enclosing namespaces outward, then `using
 * namespace` directives, then the global namespace — over the declarations visible through this file's transitive
 * includes. Definitions are found project-wide by qualified name, in C and C++ files alike (the linker joins them).
 *
 * Confidence (product rules):
 *  certain  — the name is declared in this file or a header it includes and exactly one definition exists; a member of
 *             the enclosing class called through `this` / implicitly.
 *  probable — through a declared type ("an override may run instead"), a base class, a macro, an overload set, code or a
 *             definition inside a preprocessor conditional (D15), a unique definition with no visible declaration.
 *  unknown  — several definitions, untyped / `auto` receivers, function pointers, std::function, anything not found.
 */

const CPP_STD_HEADERS = new Set(("algorithm any array atomic barrier bit bitset cassert ccomplex cctype cerrno cfenv cfloat charconv chrono cinttypes ciso646 climits clocale cmath " +
  "codecvt compare complex concepts condition_variable coroutine csetjmp csignal cstdalign cstdarg cstdbool cstddef cstdint cstdio cstdlib cstring ctgmath ctime cuchar cwchar cwctype " +
  "deque exception execution expected filesystem format forward_list fstream functional future initializer_list iomanip ios iosfwd iostream istream iterator latch limits list locale " +
  "map memory memory_resource mutex new numbers numeric optional ostream print queue random ranges ratio regex scoped_allocator semaphore set shared_mutex source_location span " +
  "sstream stack stacktrace stdexcept stop_token streambuf string string_view strstream syncstream system_error thread tuple type_traits typeindex typeinfo unordered_map " +
  "unordered_set utility valarray variant vector version").split(" "));
const C_SYSTEM_HEADERS = /^(assert|complex|ctype|errno|fenv|float|inttypes|iso646|limits|locale|math|setjmp|signal|stdalign|stdarg|stdatomic|stdbool|stddef|stdint|stdio|stdlib|stdnoreturn|string|tgmath|threads|time|uchar|wchar|wctype|unistd|fcntl|pthread|dirent|dlfcn|termios|poll|sched|semaphore|netdb|getopt|syslog|strings|libgen|malloc|memory|alloca|windows|winsock2|io|direct|conio)\.h$|^(sys|linux|arpa|netinet|net|asm|bits|mach)\//;

export function isStdHeader(mod: string): boolean { return CPP_STD_HEADERS.has(mod) || C_SYSTEM_HEADERS.test(mod); }

// ---------------------------------------------------------------------------------------------------------------
// per-run index over C and C++ files

interface Def { file: string; node: LocalNode }
interface Inc { path: string; conditional: boolean }
interface Index {
  includes: Map<string, Inc[]>;
  missing: Map<string, string[]>;
  external: Map<string, string[]>;     // system / library headers not in the project
  closure: Map<string, Map<string, boolean>>; // file → included file → conditional
  defs: Map<string, Def[]>;             // qualified name → definitions (functions, methods, classes, globals)
  classes: Map<string, Def[]>;
  declFiles: Map<string, Set<string>>;  // qualified name → files declaring it (definitions, prototypes, member declarations)
  usings: Map<string, string[]>;
  namespaces: Map<string, Set<string>>; // namespace → files declaring something in it
  byLast: Map<string, Def[]>;           // last name segment → function / class definitions (unique-name fallback)
}
const INDEX = new WeakMap<ResolveContext, Index>();

function header(ctx: ResolveContext): { dirs: string[]; byBase: Map<string, string[]> } {
  const k = HEADER.get(ctx);
  if (k) return k;
  const v = { dirs: includeDirs(ctx), byBase: baseNameIndex(ctx) };
  HEADER.set(ctx, v);
  return v;
}
const HEADER = new WeakMap<ResolveContext, { dirs: string[]; byBase: Map<string, string[]> }>();

const isCFamily = (f: FileRecord) => f.language === "c" || f.language === "cpp";

/** Key of a definition: qualified name, with the namespace for globals (their qualified name is the bare name). */
function keyOf(n: LocalNode): string {
  const ns = n.meta?.namespace as string | undefined;
  return n.kind === "global" && ns && !n.qualifiedName.startsWith(ns + ".") ? `${ns}.${n.qualifiedName}` : n.qualifiedName;
}

function index(ctx: ResolveContext): Index {
  let ix = INDEX.get(ctx);
  if (ix) return ix;
  ix = { includes: new Map(), missing: new Map(), external: new Map(), closure: new Map(), defs: new Map(), classes: new Map(), declFiles: new Map(), usings: new Map(), namespaces: new Map(), byLast: new Map() };
  const push = <T>(m: Map<string, T[]>, k: string, v: T) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
  const decl = (qn: string, file: string) => { let s = ix!.declFiles.get(qn); if (!s) { s = new Set(); ix!.declFiles.set(qn, s); } s.add(file); };
  const { dirs, byBase } = header(ctx);
  for (const f of ctx.files.values()) {
    if (!isCFamily(f)) continue;
    const inc: Inc[] = []; const miss: string[] = []; const ext: string[] = []; const us: string[] = [];
    for (const imp of f.result.imports) {
      if (imp.style === "star") { us.push(imp.module); continue; }
      if (imp.style !== "include_local" && imp.style !== "include_system") continue;
      const hit = findHeader(f.relPath, imp.module, ctx, imp.style === "include_local", dirs, byBase);
      if (hit) inc.push({ path: hit, conditional: imp.conditional });
      else if (imp.style === "include_system" || isStdHeader(imp.module)) ext.push(imp.module);
      else if (ctx.wallPaths.some((w) => imp.module.startsWith(w + "/") || imp.module.split("/")[0] === w.split("/").pop())) ext.push(imp.module);
      else if (packageHeader(imp.module, ctx)) ext.push(imp.module);
      else if (!imp.conditional) miss.push(imp.module); // a missing header behind #if is usually another platform's
    }
    ix.includes.set(f.relPath, inc); ix.missing.set(f.relPath, miss); ix.external.set(f.relPath, ext); ix.usings.set(f.relPath, us);
    for (const n of f.result.nodes) {
      if (n.kind === "module_code") continue;
      const k = keyOf(n);
      decl(k, f.relPath);
      if (n.kind === "class") { if (!n.meta?.abstract) push(ix.classes, k, { file: f.relPath, node: n }); }
      push(ix.defs, k, { file: f.relPath, node: n });
      if (n.parentQualifiedName === null && (n.kind === "function" || n.kind === "class")) push(ix.byLast, n.name, { file: f.relPath, node: n });
      const ns = n.meta?.namespace as string | undefined;
      if (ns) { let s = ix.namespaces.get(ns); if (!s) { s = new Set(); ix.namespaces.set(ns, s); } s.add(f.relPath); for (let i = ns.indexOf("."); i > 0; i = ns.indexOf(".", i + 1)) { const p = ns.slice(0, i); let s2 = ix.namespaces.get(p); if (!s2) { s2 = new Set(); ix.namespaces.set(p, s2); } s2.add(f.relPath); } }
    }
    for (const e of f.result.exports) decl(e, f.relPath);
  }
  INDEX.set(ctx, ix);
  return ix;
}

/** Transitive includes of a file: path → conditional (true when every route to it passes a conditional include). */
function closure(file: string, ix: Index): Map<string, boolean> {
  const c = ix.closure.get(file);
  if (c) return c;
  const out = new Map<string, boolean>();
  const stack: [string, boolean, number][] = [[file, false, 0]];
  while (stack.length) {
    const [f, cond, depth] = stack.pop()!;
    if (depth > 24) continue;
    for (const inc of ix.includes.get(f) ?? []) {
      const cd = cond || inc.conditional;
      const prev = out.get(inc.path);
      if (prev === undefined || (prev && !cd)) { out.set(inc.path, cd); stack.push([inc.path, cd, depth + 1]); }
    }
  }
  out.delete(file);
  ix.closure.set(file, out);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// the strategy

export const includeStrategy: ImportStrategy = {
  id: "include",
  resolve(fromPath: string, imp: RawImport, env: StrategyEnv): ModuleTarget {
    const ctx = env.ctx;
    if (imp.style === "star") {
      // using namespace X
      const ns = imp.module;
      if (ns === "std" || ns.startsWith("std.")) return { kind: "wall", nodeId: env.stdlibWall(), confidence: "certain", reason: null };
      const ix = index(ctx);
      const all = [...(ix.namespaces.get(ns) ?? [])].sort();
      if (all.length) {
        // the declarations of X this file can see: its own and those of the headers it includes
        const vis = closure(fromPath, ix);
        const seen = all.filter((f) => f !== fromPath && vis.has(f));
        if (seen.length === 1) return { kind: "file", relPath: seen[0]! };
        const files = seen.length ? seen : all;
        return { kind: "package", dir: commonDir(files), files };
      }
      return env.externalWall(fromPath, ns.split(".")[0]!, ns);
    }
    const { dirs, byBase } = header(ctx);
    const hit = findHeader(fromPath, imp.module, ctx, imp.style === "include_local", dirs, byBase);
    if (hit) return { kind: "file", relPath: hit };
    const wall = ctx.wallPaths.find((w) => imp.module.startsWith(w + "/") || imp.module.split("/")[0] === w.split("/").pop());
    if (wall) return { kind: "wall", nodeId: wallNodeId(wall), confidence: "probable", reason: `header lives under the library folder ${wall}` };
    if (isStdHeader(imp.module)) return { kind: "wall", nodeId: env.stdlibWall(), confidence: "certain", reason: null };
    if (imp.style === "include_system" || packageHeader(imp.module, ctx)) return env.externalWall(fromPath, imp.module.split("/")[0]!.replace(/\.(h|hpp|hh|hxx)$/, ""), imp.module);
    return { kind: "unresolved", reason: `header '${imp.module}' was not found in the project` };
  },
};

/** `"rclcpp/rclcpp.hpp"`: a quoted include with a directory that does not exist in the project names an installed package's header. */
function packageHeader(mod: string, ctx: ResolveContext): boolean {
  const i = mod.indexOf("/");
  if (i <= 0 || mod.startsWith(".")) return false;
  const top = mod.slice(0, i);
  for (const f of ctx.folderPaths) if (f === top || f.endsWith("/" + top)) return false;
  return true;
}

function commonDir(files: string[]): string {
  const split = files.map((f) => f.split("/").slice(0, -1));
  const out: string[] = [];
  for (let i = 0; ; i++) { const seg = split[0]?.[i]; if (seg === undefined || split.some((s) => s[i] !== seg)) break; out.push(seg); }
  return out.join("/");
}

// ---------------------------------------------------------------------------------------------------------------
// name lookup

interface Look { fi: FileInfo; ix: Index; vis: Map<string, boolean>; api: ScopeApi; ctx: ResolveContext; usings: string[] }

const node = (d: Def, confidence: Confidence, reason: string | null, sameFile: boolean): Res =>
  ({ kind: "node", file: d.file, node: d.node, confidence, authority: sameFile && confidence === "certain" ? "static-syntax" : "static-inference", reason });

function visible(L: Look, qn: string): { yes: boolean; conditional: boolean; where: string | null } {
  const files = L.ix.declFiles.get(qn);
  if (!files) return { yes: false, conditional: false, where: null };
  if (files.has(L.fi.rec.relPath)) return { yes: true, conditional: false, where: L.fi.rec.relPath };
  let best: { yes: boolean; conditional: boolean; where: string | null } = { yes: false, conditional: false, where: null };
  for (const f of files) { const c = L.vis.get(f); if (c === undefined) continue; if (!c) return { yes: true, conditional: false, where: f }; best = { yes: true, conditional: true, where: f }; }
  return best;
}

/** Using-directives of this file and of the headers it includes. */
function usingsOf(file: string, ix: Index, vis: Map<string, boolean>): string[] {
  const out = new Set(ix.usings.get(file) ?? []);
  for (const f of vis.keys()) for (const u of ix.usings.get(f) ?? []) out.add(u);
  return [...out];
}

/** The scope chain of a unit, innermost first, excluding the unit itself: "a.C.m" → ["a.C", "a", ""]. */
function scopesOf(unitQn: string): string[] {
  if (unitQn === "<module>") return [""];
  const parts = unitQn.split(".");
  const out: string[] = [];
  for (let i = parts.length - 1; i >= 0; i--) out.push(parts.slice(0, i).join("."));
  return out;
}

/** A class by name as written in scope `scopes` (innermost first), then using-directives, then the global namespace. */
function findClass(L: Look, name: string, scopes: string[]): { qn: string; def: Def } | { ambiguous: string } | null {
  const tried = new Set<string>();
  for (const pre of [...scopes, ...L.usings.map((u) => u), ""]) {
    const qn = pre ? `${pre}.${name}` : name;
    if (tried.has(qn)) continue; tried.add(qn);
    const defs = L.ix.classes.get(qn);
    if (!defs?.length) continue;
    if (defs.length === 1) return { qn, def: defs[0]! };
    const vis = defs.filter((d) => d.file === L.fi.rec.relPath || L.vis.has(d.file));
    if (vis.length === 1) return { qn, def: vis[0]! };
    return { ambiguous: `class ${qn.replace(/\./g, "::")} is defined in ${defs.length} files (${defs.slice(0, 3).map((d) => d.file).join(", ")})` };
  }
  return null;
}

/** The enclosing class of a unit: the innermost scope prefix that is a class of the project. */
function enclosingClass(L: Look, unitQn: string): { qn: string; def: Def } | null {
  const sc = scopesOf(unitQn);
  for (let i = 0; i < sc.length; i++) {
    const pre = sc[i]!;
    if (!pre) break;
    const defs = L.ix.classes.get(pre);
    if (defs?.length) return { qn: pre, def: defs.find((d) => d.file === L.fi.rec.relPath) ?? defs[0]! };
    // `void C::m()` written outside the namespace of C, after `using namespace a;`
    if (i === 0 && L.ix.defs.get(unitQn)?.some((d) => d.node.kind === "method")) {
      const last = pre.split(".").pop()!;
      const c = findClass(L, pre, sc.slice(1)) ?? findClass(L, last, []);
      if (c && "qn" in c) return c;
    }
  }
  return null;
}

/** A member of a class (declared in its body in any file, or defined out of line). */
function memberDefs(L: Look, clsQn: string, member: string): Def[] { return L.ix.defs.get(`${clsQn}.${member}`)?.filter((d) => d.node.kind === "method" || d.node.kind === "class") ?? []; }

function pickMember(defs: Def[], what: string): { def: Def; how: "def" | "decl" } | { reason: string } {
  const bodies = defs.filter((d) => !d.node.meta?.abstract);
  if (bodies.length === 1) return { def: bodies[0]!, how: "def" };
  if (bodies.length > 1) return { reason: `${what} has ${bodies.length} definitions in the project (${bodies.slice(0, 3).map((d) => d.file).join(", ")}); which one is linked depends on the build` };
  return { def: defs[0]!, how: "decl" };
}

function fieldTypeOf(L: Look, clsQn: string, field: string): string | null {
  for (const d of L.ix.classes.get(clsQn) ?? []) { const t = (d.node.meta?.fieldTypes as Record<string, string> | undefined)?.[field]; if (t) return t; }
  return null;
}

/** Member lookup in a class and then its bases. `self`: called through this / implicitly (certain when in the class body). */
function lookupMember(L: Look, clsQn: string, member: string, self: boolean, depth = 0): Res | null {
  if (depth > 8) return null;
  const own = memberDefs(L, clsQn, member);
  const display = `${clsQn.replace(/\./g, "::")}::${member}`;
  if (own.length) {
    const p = pickMember(own, display);
    if ("reason" in p) return { kind: "unresolved", reason: p.reason };
    if (depth > 0) return node(p.def, "probable", `'${member}' is inherited from ${clsQn.replace(/\./g, "::")}; an override in a subclass may run instead`, false);
    if (p.how === "decl") return node(p.def, "probable", `${display} is declared in the class but no definition was found in the project (pure virtual or defined elsewhere); an override may run instead`, false);
    return node(p.def, self ? "certain" : "probable", self ? null : `resolved through the declared type ${clsQn.replace(/\./g, "::")}; an override in a subclass may run instead`, p.def.file === L.fi.rec.relPath);
  }
  const cls = L.ix.classes.get(clsQn)?.[0];
  const bases = (cls?.node.meta?.bases as string[] | undefined) ?? [];
  let external: string | null = null;
  for (const b of bases) {
    const c = findClass(L, b, scopesOf(clsQn));
    if (!c || !("qn" in c)) { external = b; continue; }
    const r = lookupMember(L, c.qn, member, self, depth + 1);
    if (r) return r;
  }
  if (external && depth === 0) {
    const why = `'${member}' is not defined on ${clsQn.replace(/\./g, "::")}; it is assumed to be inherited from ${external.replace(/\./g, "::")}, which is outside the project`;
    const w = external.startsWith("std.") ? { kind: "wall" as const, id: L.api.env.stdlibWall(), confidence: "probable" as const, reason: why } : externalWall(L);
    return w ? { ...w, reason: why } : { kind: "unresolved", reason: why };
  }
  return null;
}

/** A call through a declared type: always probable. */
function typed(L: Look, type: string, member: string, what: string, scopes: string[]): Res {
  if (type.startsWith("std.") || L.api.spec.builtinTypes.has(type)) return { kind: "builtin" };
  const c = findClass(L, type, scopes);
  if (c && "ambiguous" in c) return { kind: "unresolved", reason: `${what} is declared as ${type.replace(/\./g, "::")}, but ${c.ambiguous}` };
  if (!c) {
    const head = type.split(".")[0]!;
    if (!L.ix.namespaces.has(head) && !L.ix.classes.has(head)) {
      const w = externalWall(L);
      if (w && w.kind === "wall") return { ...w, reason: `${what} is declared as ${type.replace(/\./g, "::")}, a type from outside the project` };
    }
    return { kind: "unresolved", reason: `${what} is declared as ${type.replace(/\./g, "::")}, which could not be resolved to a class in the project` };
  }
  const r = lookupMember(L, c.qn, member, false);
  if (!r) return { kind: "unresolved", reason: `${what} is declared as ${c.qn.replace(/\./g, "::")}, which has no member '${member}' in the project` };
  if (r.kind === "node" && r.confidence === "certain") return { ...r, confidence: "probable", authority: "static-inference", reason: `resolved through the declared type ${c.qn.replace(/\./g, "::")} of ${what}; an override in a subclass may run instead` };
  if (r.kind === "node") return { ...r, reason: `${what} is declared as ${c.qn.replace(/\./g, "::")}; ${r.reason}` };
  return r;
}

/** One wall edge for "comes from a library header this file includes", or null when it includes none. */
function externalWall(L: Look): Extract<Res, { kind: "wall" }> | null {
  const ext = new Set(L.ix.external.get(L.fi.rec.relPath) ?? []);
  for (const f of L.vis.keys()) for (const e of L.ix.external.get(f) ?? []) ext.add(e);
  if (!ext.size) return null;
  const list = [...ext];
  const allStd = list.every(isStdHeader);
  const id = allStd ? L.api.env.stdlibWall() : (() => { const t = L.api.env.externalWall(L.fi.rec.relPath, "c++ libraries", list[0]!); return t.kind === "wall" ? t.nodeId : L.api.env.stdlibWall(); })();
  return { kind: "wall", id, confidence: "probable", reason: `not defined in the project; assumed to come from an included library header (${list.slice(0, 3).join(", ")}${list.length > 3 ? ", …" : ""})` };
}

/** A qualified name (as found by scope lookup): definitions project-wide, visibility through includes. */
function byName(L: Look, qn: string, display: string): Res | null {
  const defs = L.ix.defs.get(qn);
  if (!defs?.length) return null;
  const here = L.fi.rec.relPath;
  const classes = defs.filter((d) => d.node.kind === "class" && !d.node.meta?.abstract);
  const fns = defs.filter((d) => (d.node.kind === "function" || d.node.kind === "method") && !d.node.meta?.macro);
  const macros = defs.filter((d) => d.node.meta?.macro);
  const globals = defs.filter((d) => d.node.kind === "global");
  const vis = visible(L, qn);
  const visReason = vis.conditional ? `declared in ${vis.where}, which is included inside a preprocessor conditional` : null;
  if (macros.length) {
    const m = macros.find((d) => d.file === here || L.vis.has(d.file)) ?? (macros.length === 1 ? macros[0]! : null);
    if (m) return node(m, "probable", `'${display}' is a function-like macro (${m.file}); its expansion is textual and may differ by build flags`, false);
  }
  if (classes.length) {
    const own = classes.filter((d) => d.file === here || L.vis.has(d.file));
    const pick = own.length === 1 ? own[0]! : classes.length === 1 ? classes[0]! : null;
    if (!pick) return { kind: "unresolved", reason: `class ${display} is defined in ${classes.length} files (${classes.slice(0, 3).map((d) => d.file).join(", ")})` };
    if (pick.file === here) return node(pick, "certain", null, true);
    if (vis.yes) return node(pick, vis.conditional ? "probable" : "certain", visReason ?? `defined in ${pick.file}`, false);
    return node(pick, "probable", `class ${display} is not declared in this file or the headers it includes; the only definition in the project is in ${pick.file}`, false);
  }
  if (fns.length) {
    const bodies = fns.filter((d) => !d.node.meta?.abstract);
    const sameFile = bodies.filter((d) => d.file === here);
    if (sameFile.length === 1) return node(sameFile[0]!, "certain", null, true);
    if (bodies.length === 1) {
      const d = bodies[0]!;
      if (vis.yes) return node(d, vis.conditional ? "probable" : "certain", visReason ?? (d.file === vis.where ? `defined in ${d.file}` : `declared in ${vis.where}, defined in ${d.file}`), false);
      return node(d, "probable", `no declaration of '${display}' is visible from this file; the only definition in the project is in ${d.file}`, false);
    }
    if (bodies.length > 1) {
      const visBodies = bodies.filter((d) => L.vis.has(d.file));
      if (visBodies.length === 1 && visBodies[0]!.node.meta?.static) return node(visBodies[0]!, "certain", `static definition in ${visBodies[0]!.file}`, false);
      return { kind: "unresolved", reason: `'${display}' has ${bodies.length} definitions in the project (${bodies.slice(0, 3).map((d) => d.file).join(", ")}${bodies.length > 3 ? ", …" : ""}); which one is linked depends on the build` };
    }
    const d = fns[0]!;
    return node(d, "probable", `${display} is declared in ${d.file} but no definition was found in the project (pure virtual or defined outside the project)`, false);
  }
  if (globals.length) return { kind: "unresolved", reason: `'${display}' is a variable; the function it holds is decided at runtime` };
  return null;
}

function resolveCpp(ref: RawReference, fi: FileInfo, ctx: ResolveContext, api: ScopeApi): Res | null {
  if (ref.dynamic) return null;
  const ix = index(ctx);
  const vis = closure(fi.rec.relPath, ix);
  const L: Look = { fi, ix, vis, api, ctx, usings: usingsOf(fi.rec.relPath, ix, vis) };
  const parts = ref.target.split(".");
  const display = ref.target.replace(/\./g, "::");
  const unit = ref.fromQualifiedName;

  if (ref.kind === "inherit") {
    const c = findClass(L, ref.target, scopesOf(unit));
    if (c && "qn" in c) { const r = byName(L, c.qn, display); if (r) return r; }
    if (c && "ambiguous" in c) return { kind: "unresolved", reason: c.ambiguous };
    return (parts[0] === "std" ? { kind: "wall", id: api.env.stdlibWall(), confidence: "certain", reason: null } : externalWall(L)) ?? { kind: "unresolved", reason: `base class ${display} is not defined in the project` };
  }

  // this->m(), this->field->m()
  if (ref.receiver === "self") {
    const cls = enclosingClass(L, unit);
    if (!cls) return { kind: "unresolved", reason: "'this' is used outside a class" };
    if (parts.length === 2) return lookupMember(L, cls.qn, parts[1]!, true) ?? { kind: "unresolved", reason: `'${parts[1]}' was not found on ${cls.qn.replace(/\./g, "::")} or its bases in the project` };
    if (parts.length === 3) {
      const ft = fieldTypeOf(L, cls.qn, parts[1]!);
      return ft ? typed(L, ft, parts[2]!, `the field this->${parts[1]}`, scopesOf(cls.qn + ".x")) : { kind: "unresolved", reason: `field '${parts[1]}' of ${cls.qn.replace(/\./g, "::")} has no declared class type, so '${parts[2]}' cannot be resolved from source` };
    }
    return { kind: "unresolved", reason: `'${display}' is nested too deep to resolve from source` };
  }
  if (ref.receiver) return null;

  const scopes = scopesOf(unit);
  // a parameter or local with a declared type
  if (ref.localHead) {
    if (parts.length !== 2) return null;
    const t = ((fi.nodes.get(unit)?.meta?.types as Record<string, string> | undefined) ?? {})[parts[0]!];
    return t ? typed(L, t, parts[1]!, `'${parts[0]}'`, scopes) : null;
  }

  // members of the enclosing class (implicit this): `m()`, `field_->m()`
  const cls = unit === "<module>" ? null : enclosingClass(L, unit);
  if (cls) {
    // `C(...)` inside C names the class (a constructor call), not the constructor method
    if (parts.length === 1 && parts[0] !== cls.qn.split(".").pop()) { const r = lookupMember(L, cls.qn, parts[0]!, true); if (r && r.kind === "node") return r; }
    else if (parts.length === 2) {
      const ft = fieldTypeOf(L, cls.qn, parts[0]!);
      if (ft) return typed(L, ft, parts[1]!, `the field ${parts[0]}`, scopes);
    }
  }

  // namespaces outward, then using-directives
  const tried = new Set<string>();
  for (const pre of [...scopes, ...L.usings]) {
    const qn = pre ? `${pre}.${ref.target}` : ref.target;
    if (tried.has(qn)) continue; tried.add(qn);
    if (pre && pre.slice(pre.lastIndexOf(".") + 1) === parts[0] && ix.classes.has(pre)) continue; // `C` inside C is the class
    const r = byName(L, qn, display);
    if (r) return r;
    const v = visible(L, qn);
    if (v.yes) return { kind: "unresolved", reason: `'${display}' is declared in ${v.where} but no definition was found in the project` };
    // `Class::staticMember()` / `Base::method()` relative to this scope
    if (parts.length >= 2) {
      const ownerQn = pre ? `${pre}.${parts.slice(0, -1).join(".")}` : parts.slice(0, -1).join(".");
      if (L.ix.classes.has(ownerQn)) {
        const m = lookupMember(L, ownerQn, parts[parts.length - 1]!, cls !== null);
        if (m) return m.kind === "node" && m.confidence === "certain" && !(cls && (cls.qn === ownerQn || isBaseOf(L, ownerQn, cls.qn))) ? { ...m, confidence: "certain", reason: `static member of ${ownerQn.replace(/\./g, "::")}` } : m;
      }
      // a global object: `g_motor.spin()`
      const g = L.ix.defs.get(pre ? `${pre}.${parts[0]}` : parts[0]!)?.find((d) => d.node.kind === "global");
      if (g && parts.length === 2) { const t = g.node.meta?.type as string | undefined; if (t) return typed(L, t, parts[1]!, `the global '${parts[0]}'`, scopes); }
    }
  }

  // not in the project
  if (parts[0] === "std") return { kind: "wall", id: api.env.stdlibWall(), confidence: "certain", reason: null };
  if (parts.length === 1 && api.spec.builtins.has(parts[0]!)) return { kind: "builtin" };
  if (parts.length > 1 && api.spec.builtins.has(parts[0]!)) return { kind: "builtin" };
  const missing = new Set(ix.missing.get(fi.rec.relPath) ?? []);
  for (const f of vis.keys()) for (const m of ix.missing.get(f) ?? []) missing.add(m);
  if (missing.size) return { kind: "unresolved", reason: `'${display}' is not defined in the project; it may be declared in ${[...missing].slice(0, 3).join(", ")}, which could not be found` };
  if (parts.length === 1) {
    const defs = (ix.byLast.get(parts[0]!) ?? []).filter((d) => d.node.kind === "function" && !d.node.meta?.abstract);
    if (defs.length === 1) return node(defs[0]!, "probable", `'${display}' is not declared in this file or its headers; the only definition with that name in the project is ${defs[0]!.node.qualifiedName.replace(/\./g, "::")} in ${defs[0]!.file}`, false);
    if (defs.length > 1) return { kind: "unresolved", reason: `'${display}' is not declared in this file or its headers and has ${defs.length} definitions in the project` };
  }
  const head = parts[0]!;
  if (!ix.namespaces.has(head) && !ix.classes.has(head)) { const w = externalWall(L); if (w) return w; }
  return { kind: "unresolved", reason: `'${display}' is not defined in the project and not declared in any header this file includes` };
}

function isBaseOf(L: Look, base: string, cls: string, depth = 0): boolean {
  if (depth > 8) return false;
  const bases = (L.ix.classes.get(cls)?.[0]?.node.meta?.bases as string[] | undefined) ?? [];
  for (const b of bases) { const c = findClass(L, b, scopesOf(cls)); if (c && "qn" in c && (c.qn === base || isBaseOf(L, base, c.qn, depth + 1))) return true; }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------

/** Overload sets and preprocessor conditionals are never certain (shared by every overloading language). */
export function adjustConfidence(ref: RawReference, r: Res, preprocessor: boolean): Res {
  if (r.kind !== "node") return r;
  const notes: string[] = [];
  const ov = r.node.meta?.overloads as number | undefined;
  if (ov && ov > 1) notes.push(`${r.node.qualifiedName} is an overload set of ${ov} definitions; which one runs depends on the argument types`);
  if (preprocessor && ref.conditional) notes.push("the call is inside a preprocessor conditional; whether it is compiled depends on build flags");
  if (preprocessor && r.node.meta?.conditional) notes.push(`${r.node.name} is defined inside a preprocessor conditional; whether it exists depends on build flags`);
  if (!notes.length) return r;
  if (r.confidence === "certain") return { ...r, confidence: "probable", authority: "static-inference", reason: [r.reason, ...notes].filter(Boolean).join("; ") };
  return { ...r, reason: [r.reason, ...notes].filter(Boolean).join("; ") };
}

export const includeScope: ScopeExtension = {
  resolve: resolveCpp,
  typedMember(typeName, member, what, fi, ctx, api) {
    const ix = index(ctx); const vis = closure(fi.rec.relPath, ix);
    return typed({ fi, ix, vis, api, ctx, usings: usingsOf(fi.rec.relPath, ix, vis) }, typeName, member, what, [""]);
  },
  resolveClass(name, fi, ctx, api): ClassHit | null {
    const ix = index(ctx); const vis = closure(fi.rec.relPath, ix);
    const c = findClass({ fi, ix, vis, api, ctx, usings: usingsOf(fi.rec.relPath, ix, vis) }, name, [""]);
    return c && "qn" in c ? { kind: "class", file: c.def.file, node: c.def.node } : null;
  },
  adjust: (ref, r) => adjustConfidence(ref, r, true),
};
