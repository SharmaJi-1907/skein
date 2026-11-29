import { edgeId } from "../domain/ids.js";
import type { Confidence, GraphEdge } from "../domain/kinds.js";
import { ensureSyntheticWall, fileNodeId, wallNodeId } from "../graph/build.js";
import type { FileRecord, LanguageResolver, ResolveContext, ResolveStats } from "./types.js";

/**
 * C resolver, tier B. Includes become import edges; calls resolve through same-file definitions, then headers the file
 * includes (transitively), then unique project-wide definitions. Preprocessor-conditional code is `probable` (D15).
 */

const LIBC = new Set(("printf fprintf sprintf snprintf puts putchar getchar scanf fscanf sscanf fopen fclose fread fwrite fgets fputs fseek ftell fflush perror " +
  "malloc calloc realloc free exit abort atexit atoi atol atof strtol strtoul strtod rand srand qsort bsearch abs labs getenv system " +
  "memcpy memmove memset memcmp strcpy strncpy strcat strncat strcmp strncmp strlen strchr strrchr strstr strtok strdup strerror " +
  "isalpha isdigit isspace isupper islower toupper tolower sin cos tan sqrt pow fabs floor ceil round log exp fmod " +
  "time clock difftime localtime gmtime strftime mktime sleep usleep nanosleep assert signal raise setjmp longjmp " +
  "open close read write lseek ioctl select poll fork execv execvp waitpid pipe dup dup2 socket bind listen accept connect send recv " +
  "pthread_create pthread_join pthread_mutex_lock pthread_mutex_unlock pthread_mutex_init va_start va_end va_arg errno").split(/\s+/));

interface Def { id: string; name: string; file: string; isStatic: boolean; macro: boolean; kind: "function" | "global" | "class"; conditional: boolean }

export class CResolver implements LanguageResolver {
  readonly language = "c";
  readonly stats: ResolveStats = { edges: 0, certain: 0, probable: 0, unknown: 0, builtinCallsSkipped: 0 };
  private defsByName: Map<string, Def[]> | null = null;
  /** Each header's exports as a set: scanning the export arrays of every transitive header for every call was a third of index time on the Linux drivers. */
  private exportSets = new Map<string, Set<string> | undefined>();
  private exportSet(path: string, ctx: ResolveContext): Set<string> | undefined {
    if (!this.exportSets.has(path)) { const r = ctx.files.get(path)?.result; this.exportSets.set(path, r ? new Set(r.exports) : undefined); }
    return this.exportSets.get(path);
  }
  private includesOf = new Map<string, { path: string; conditional: boolean }[]>();
  private missingIncludes = new Map<string, string[]>();
  private sysIncludes = new Map<string, Set<string>>();
  private includeDirs: string[] | null = null;
  private defsByFile: Map<string, Def[]> | null = null;
  private byBaseName: Map<string, string[]> | null = null;
  private closure = new Map<string, { path: string; conditional: boolean }[]>();
  private missingClosure = new Map<string, string[]>();
  private sysClosure = new Map<string, Set<string>>();

  resolveImports(file: FileRecord, ctx: ResolveContext): void {
    const list: { path: string; conditional: boolean }[] = [];
    const sys = new Set<string>();
    const missing: string[] = [];
    for (const imp of file.result.imports) {
      const conf: Confidence = imp.conditional ? "probable" : "certain";
      const local = this.findHeader(file.relPath, imp.module, ctx, imp.style === "include_local");
      if (local) {
        list.push({ path: local, conditional: imp.conditional });
        this.emit(ctx, { kind: "imports", sourceId: file.fileNodeId, targetId: fileNodeId(local), rawTarget: `#include ${imp.style === "include_system" ? "<" : '"'}${imp.module}${imp.style === "include_system" ? ">" : '"'}`, confidence: conf, authority: "static-syntax", reason: imp.reason, path: file.relPath, line: imp.line, conditional: imp.conditional });
      } else if (imp.style === "include_system") {
        sys.add(imp.module);
        const wall = ensureSyntheticWall(ctx.store, "c-stdlib", "C standard library and system headers");
        this.emit(ctx, { kind: "uses_library", sourceId: file.fileNodeId, targetId: wall, rawTarget: `#include <${imp.module}>`, confidence: conf, authority: "static-syntax", reason: imp.reason, path: file.relPath, line: imp.line, conditional: imp.conditional });
      } else {
        // "foo.h" not found in the project: a wall folder may hold it, else unknown
        const wall = ctx.wallPaths.find((w) => imp.module.startsWith(w + "/") || imp.module.split("/")[0] === w.split("/").pop());
        if (wall) this.emit(ctx, { kind: "uses_library", sourceId: file.fileNodeId, targetId: wallNodeId(wall), rawTarget: `#include "${imp.module}"`, confidence: "probable", authority: "static-inference", reason: `header lives under the library folder ${wall}`, path: file.relPath, line: imp.line, conditional: imp.conditional });
        else { missing.push(imp.module); this.emit(ctx, { kind: "imports", sourceId: file.fileNodeId, targetId: null, rawTarget: `#include "${imp.module}"`, confidence: "unknown", authority: "static-syntax", reason: `header '${imp.module}' was not found in the project`, path: file.relPath, line: imp.line, conditional: imp.conditional }); }
      }
    }
    this.includesOf.set(file.relPath, list);
    this.missingIncludes.set(file.relPath, missing);
    this.sysIncludes.set(file.relPath, sys);
  }

  resolveReferences(file: FileRecord, ctx: ResolveContext): void {
    const defs = this.index(ctx);
    const own = new Map<string, Def>();
    for (const x of this.defsByFile!.get(file.relPath) ?? []) own.set(x.name, x);
    const unitNode = (qn: string): string => file.unitIds.get(qn) ?? file.fileNodeId;
    const seenWall = new Set<string>();
    const headers = this.transitiveHeaders(file.relPath, ctx);
    for (const ref of file.result.references) {
      const source = unitNode(ref.fromQualifiedName);
      const kind: GraphEdge["kind"] = ref.kind === "call" ? "calls" : ref.kind === "read_global" ? "reads_global" : "writes_global";
      const base = { kind, sourceId: source, rawTarget: ref.target, path: file.relPath, line: ref.line, conditional: ref.conditional };
      const condConf: Confidence = ref.conditional ? "probable" : "certain";
      const condReason = ref.conditional ? "inside a preprocessor conditional; which branch is compiled depends on build flags" : null;
      if (ref.dynamic) { this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-syntax", reason: dynamicReason(ref.target) }); continue; }
      if (ref.localHead) { this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-syntax", reason: `'${ref.target}' is a local variable (a function pointer); its target is decided at runtime` }); continue; }
      // 1. same file
      const local = own.get(ref.target) ?? (file.unitIds.get(ref.target) ? { id: file.unitIds.get(ref.target)!, file: file.relPath, isStatic: false, macro: false, kind: "function" as const, conditional: false } : undefined);
      if (local) { this.emit(ctx, { ...base, targetId: local.id, confidence: local.conditional ? "probable" : condConf, authority: "static-syntax", reason: local.conditional ? CONDITIONAL_DEF : condReason }); continue; }
      if (kind !== "calls") { this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-syntax", reason: `'${ref.target}' is not defined in this file` }); continue; }
      // 2. declared in an included header (transitively) → definition elsewhere
      const declaring = headers.filter((h) => this.exportSet(h.path, ctx)?.has(ref.target));
      const candidates = (defs.get(ref.target) ?? []).filter((d) => !d.isStatic || d.file === file.relPath);
      // Several headers declare it: an unconditionally included one wins. If every one is reached only under some
      // #if (FreeRTOS includes each port's portmacro.h under its own #ifdef), the build decides: unknown, never the first one.
      let declaringHeader = declaring.find((h) => !h.conditional) ?? declaring[0];
      if (declaring.length > 1 && declaring.every((h) => h.conditional)) {
        const defining = [...new Set(declaring.filter((h) => candidates.some((d) => d.file === h.path)).map((h) => h.path))];
        if (defining.length > 1) {
          this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-inference", reason: `'${ref.target}' is defined in ${defining.length} headers that are each included only under a preprocessor condition (${defining.slice(0, 3).join(", ")}${defining.length > 3 ? ", …" : ""}); which one applies depends on the build` });
          continue;
        }
      }
      if (declaringHeader) {
        const headerDef = candidates.find((d) => d.file === declaringHeader.path); // static inline / macro in the header
        if (headerDef) { this.emit(ctx, { ...base, targetId: headerDef.id, confidence: weakest(condConf, declaringHeader.conditional || headerDef.conditional ? "probable" : "certain"), authority: "static-inference", reason: `defined in ${declaringHeader.path}${headerDef.conditional ? "; " + CONDITIONAL_DEF : ""}` }); continue; }
        const impl = candidates.filter((d) => d.kind === "function" && !d.macro);
        if (impl.length === 1) { this.emit(ctx, { ...base, targetId: impl[0]!.id, confidence: weakest(condConf, declaringHeader.conditional || impl[0]!.conditional ? "probable" : "certain"), authority: "static-inference", reason: `declared in ${declaringHeader.path}, defined in ${impl[0]!.file}${impl[0]!.conditional ? "; " + CONDITIONAL_DEF : ""}` }); continue; }
        if (impl.length > 1) {
          const base_ = declaringHeader.path.replace(/\.[^.]+$/, "").split("/").pop();
          const match = impl.find((d) => d.file.replace(/\.[^.]+$/, "").split("/").pop() === base_);
          if (match) { this.emit(ctx, { ...base, targetId: match.id, confidence: "probable", authority: "static-inference", reason: `${impl.length} definitions exist; chose ${match.file} because it matches the header name` }); continue; }
          this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-inference", reason: `'${ref.target}' is declared in ${declaringHeader.path} but has ${impl.length} definitions in the project (${impl.map((d) => d.file).join(", ")}); which one is linked depends on the build` }); continue;
        }
        this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-inference", reason: `'${ref.target}' is declared in ${declaringHeader.path} but no definition was found in the project` }); continue;
      }
      // 3. no declaration seen: a unique project definition is probable
      const impl = candidates.filter((d) => d.kind === "function");
      if (impl.length === 1) { this.emit(ctx, { ...base, targetId: impl[0]!.id, confidence: "probable", authority: "static-inference", reason: `no declaration is visible from this file; the only definition in the project is in ${impl[0]!.file}` }); continue; }
      if (impl.length > 1) { this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-inference", reason: `'${ref.target}' has ${impl.length} definitions in the project and no declaration is visible from this file` }); continue; }
      // 4. a header that could not be found may declare it: say so rather than guessing the system library
      const missingHeaders = this.transitiveMissing(file.relPath, ctx);
      if (!LIBC.has(ref.target) && missingHeaders.length) { this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-inference", reason: `'${ref.target}' is not defined in the project; it may be declared in ${missingHeaders.join(", ")}, which could not be found` }); continue; }
      // 5. system library
      const sys = this.transitiveSys(file.relPath, ctx);
      if (LIBC.has(ref.target) || sys.size > 0) {
        const wall = ensureSyntheticWall(ctx.store, "c-stdlib", "C standard library and system headers");
        const key = `${source}|${wall}`;
        if (seenWall.has(key)) continue; seenWall.add(key);
        this.emit(ctx, { ...base, targetId: wall, confidence: LIBC.has(ref.target) ? condConf : "probable", authority: "static-inference", reason: LIBC.has(ref.target) ? "C standard library function" : `not defined in the project; assumed to come from a system header (${[...sys].slice(0, 3).join(", ")})` });
        continue;
      }
      this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-inference", reason: `'${ref.target}' is not defined anywhere in the project and no system header is included` });
    }
  }

  // ----- helpers -----
  private index(ctx: ResolveContext): Map<string, Def[]> {
    if (this.defsByName) return this.defsByName;
    const m = new Map<string, Def[]>(); const byFile = new Map<string, Def[]>();
    for (const f of ctx.files.values()) {
      if (f.language !== "c" && f.language !== "cpp") continue;
      for (const n of f.result.nodes) {
        if (n.kind !== "function" && n.kind !== "global" && n.kind !== "class") continue;
        const id = f.unitIds.get(n.qualifiedName); if (!id) continue;
        const def: Def = { id, name: n.name, file: f.relPath, isStatic: !!n.meta?.static, macro: !!n.meta?.macro, kind: n.kind, conditional: !!n.meta?.conditional };
        (m.get(n.name) ?? m.set(n.name, []).get(n.name)!).push(def);
        (byFile.get(f.relPath) ?? byFile.set(f.relPath, []).get(f.relPath)!).push(def);
      }
    }
    this.defsByName = m; this.defsByFile = byFile;
    return m;
  }
  private dirs(ctx: ResolveContext): string[] {
    if (this.includeDirs) return this.includeDirs;
    this.includeDirs = includeDirs(ctx);
    return this.includeDirs;
  }
  private findHeader(from: string, mod: string, ctx: ResolveContext, localFirst: boolean): string | null {
    // (indexed by base name once: scanning every path per include was quadratic on large trees)
    this.byBaseName ??= baseNameIndex(ctx);
    return findHeader(from, mod, ctx, localFirst, this.dirs(ctx), this.byBaseName);
  }
  private transitiveHeaders(file: string, ctx: ResolveContext): { path: string; conditional: boolean }[] {
    const cached = this.closure.get(file); if (cached) return cached;
    const out: { path: string; conditional: boolean }[] = []; const seen = new Set<string>([file]);
    const walk = (f: string, cond: boolean, depth: number) => {
      if (depth > 12) return;
      for (const inc of this.includesOf.get(f) ?? []) { if (seen.has(inc.path)) continue; seen.add(inc.path); out.push({ path: inc.path, conditional: cond || inc.conditional }); walk(inc.path, cond || inc.conditional, depth + 1); }
    };
    walk(file, false, 0); void ctx;
    this.closure.set(file, out);
    return out;
  }
  private transitiveMissing(file: string, ctx: ResolveContext): string[] {
    const cached = this.missingClosure.get(file); if (cached) return cached;
    const out = new Set<string>(this.missingIncludes.get(file) ?? []);
    for (const h of this.transitiveHeaders(file, ctx)) for (const x of this.missingIncludes.get(h.path) ?? []) out.add(x);
    const r = [...out]; this.missingClosure.set(file, r); return r;
  }
  private transitiveSys(file: string, ctx: ResolveContext): Set<string> {
    const cached = this.sysClosure.get(file); if (cached) return cached;
    const s = new Set<string>(this.sysIncludes.get(file) ?? []);
    for (const h of this.transitiveHeaders(file, ctx)) for (const x of this.sysIncludes.get(h.path) ?? []) s.add(x);
    this.sysClosure.set(file, s); return s;
  }
  private emit(ctx: ResolveContext, e: { kind: GraphEdge["kind"]; sourceId: string; targetId: string | null; rawTarget: string | null; confidence: Confidence; authority: GraphEdge["authority"]; reason: string | null; path: string; line: number; conditional: boolean }): void {
    if (e.confidence === "unknown") e.targetId = null;
    if (e.confidence !== "unknown" && !e.targetId) { e.confidence = "unknown"; e.reason ??= "target missing"; }
    if (e.confidence === "unknown" && !e.rawTarget) e.rawTarget = "?";
    const edge: GraphEdge = { id: edgeId(e.kind, e.sourceId, e.targetId, e.rawTarget, e.path, e.line), kind: e.kind, sourceId: e.sourceId, targetId: e.targetId, rawTarget: e.rawTarget, confidence: e.confidence, authority: e.authority, reason: e.reason, anchor: { path: e.path, startLine: e.line, endLine: e.line }, conditional: e.conditional };
    ctx.store.insertEdge(edge);
    this.stats.edges++; this.stats[e.confidence]++;
  }
}

/** FreeRTOS's `#ifndef configASSERT / #define configASSERT( x ) / #endif` is only a fallback for the user's config. */
const CONDITIONAL_DEF = "the definition is inside a preprocessor conditional (often a fallback such as #ifndef X / #define X), so another definition may apply";
function weakest(a: Confidence, b: Confidence): Confidence { const r = { certain: 2, probable: 1, unknown: 0 }; return r[a] <= r[b] ? a : b; }
function dynamicReason(t: string): string {
  if (t.startsWith("(*")) return "call through a function pointer; the target is decided at runtime";
  if (t.includes("->") || t.includes(".")) return "call through a struct member (function pointer); the target is decided at runtime";
  if (t.includes("[...]")) return "call through an array of function pointers";
  return `the callee '${t}' is computed at runtime`;
}

// ----- header lookup, shared with the C++ include strategy (src/resolve/strategies/include.ts) -----

/** Folders searched for `#include` paths: the project root plus every folder named include, inc, src, lib or headers. */
export function includeDirs(ctx: ResolveContext): string[] {
  const d = new Set<string>([""]);
  for (const f of ctx.folderPaths) { const base = f.split("/").pop(); if (base === "include" || base === "inc" || base === "src" || base === "lib" || base === "headers") d.add(f); }
  return [...d];
}

/** Own-code paths by base name, for the last-resort header lookup. Build once per run. */
export function baseNameIndex(ctx: ResolveContext): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const p of ctx.filePaths) { const b = p.slice(p.lastIndexOf("/") + 1); (m.get(b) ?? m.set(b, []).get(b)!).push(p); }
  return m;
}

/**
 * The project file an `#include` names, or null. `"x.h"` (localFirst) looks next to the including file first; then the
 * include folders; then, as a last resort, the unique own-code file with that base name.
 */
export function findHeader(from: string, mod: string, ctx: ResolveContext, localFirst: boolean, dirs: string[], byBase: Map<string, string[]>): string | null {
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  const tryPath = (base: string) => { const p = (base ? `${base}/${mod}` : mod).replace(/\/\.\//g, "/").split("/").reduce<string[]>((acc, seg) => { if (seg === "..") acc.pop(); else if (seg !== ".") acc.push(seg); return acc; }, []).join("/"); return ctx.filePaths.has(p) ? p : null; };
  if (localFirst) { const p = tryPath(dir); if (p) return p; }
  for (const d of dirs) { const p = tryPath(d); if (p) return p; }
  // Last resort: the one project file with that name. An include that names directories (`sensor_msgs/msg/imu.hpp`) must
  // match them too: a project header `turtlebot3_node/sensors/imu.hpp` sharing only the file name is another header.
  const tail = mod.replace(/^(\.\.?\/)+/, "");
  const hits = (byBase.get(mod.split("/").pop()!) ?? []).filter((h) => !tail.includes("/") || h === tail || h.endsWith("/" + tail));
  return hits.length === 1 ? hits[0]! : null;
}
