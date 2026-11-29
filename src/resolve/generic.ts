import { edgeId } from "../domain/ids.js";
import type { Confidence, GraphEdge } from "../domain/kinds.js";
import { fileNodeId, folderNodeId } from "../graph/build.js";
import type { LocalNode, RawImport, RawReference } from "../adapters/contract.js";
import type { LanguageSpec } from "../adapters/generic/spec.js";
import { STRATEGIES, makeEnv, type ModuleTarget, type StrategyEnv } from "./generic-imports.js";
import type { FileRecord, LanguageResolver, ResolveContext, ResolveStats } from "./types.js";
import { DYNAMIC_LANGUAGES } from "./dynamic/index.js";
import { SCOPE_EXTENSIONS, type ScopeApi, type ScopeExtension } from "./strategies/index.js";

/**
 * Generic resolver (D23): one resolver for every generic-tier language, parameterised by its LanguageSpec.
 *
 * Confidence rules (fixed product rules; see docs/adding-a-language.md §Confidence):
 *  certain  — a bare-name call to a definition in the same file not shadowed by a parameter/local (static-syntax);
 *             a name bound by an explicit import resolving to one project file that defines/exports it (static-inference);
 *             `this.m()` where the enclosing class body defines m (static-syntax).
 *  probable — through a declared type (annotation or `new T()` initialiser), a method found only in a base class,
 *             a unique definition in the project for an otherwise unknown bare name, star re-exports, conditional imports.
 *  unknown  — everything else, with the raw text and a reason. External packages are walls; builtins are skipped and counted.
 *
 * Scale: every lookup goes through per-run indexes (FileInfo per file, definitions by name per language family),
 * shared by all generic resolvers of one run, so resolution is linear in the number of references.
 */

export interface Binding { target: ModuleTarget; member: string | null; conditional: boolean; dynamic: boolean }

export interface FileInfo {
  rec: FileRecord;
  nodes: Map<string, LocalNode>;
  top: Map<string, LocalNode>;
  exportsByName: Map<string, LocalNode>;
  exported: Set<string>;
  bindings: Map<string, Binding>;
  stars: Binding[];
  isModule: boolean;
}

interface Shared { files: Map<string, FileInfo>; defsByFamily: Map<string, Map<string, { file: string; node: LocalNode }[]>>; cache: Map<string, unknown> }
const SHARED = new WeakMap<ResolveContext, Shared>();

export type Found = { kind: "node"; file: string; node: LocalNode; confidence: Confidence; authority: GraphEdge["authority"]; reason: string | null };
export type Res = Found | { kind: "wall"; id: string; confidence: Confidence; reason: string | null } | { kind: "builtin" } | { kind: "unresolved"; reason: string };

const CALLABLE = new Set(["function", "method", "class"]);

export class GenericResolver implements LanguageResolver {
  readonly language: string;
  readonly stats: ResolveStats = { edges: 0, certain: 0, probable: 0, unknown: 0, builtinCallsSkipped: 0 };
  private env: StrategyEnv | null = null;

  /** Opt-in per import strategy (src/resolve/strategies): name lookup rules of include / package-directory languages. */
  private readonly ext: ScopeExtension | undefined;
  private apiObj: { ctx: ResolveContext; api: ScopeApi } | null = null;

  constructor(readonly spec: LanguageSpec) { this.language = spec.language; this.ext = SCOPE_EXTENSIONS[spec.resolve.strategy]; }

  /** What a scope extension may call back into (the default rules, without the extension). */
  private api(ctx: ResolveContext): ScopeApi {
    if (this.apiObj?.ctx === ctx) return this.apiObj.api;
    const api: ScopeApi = {
      spec: this.spec, env: this.envFor(ctx),
      info: (p) => this.info(p, ctx),
      inBases: (fi, cls, member) => this.inBases(fi, cls, member, 0, false, ctx),
      staticMember: (file, cls, member, conf, fi) => this.staticMember(file, cls, member, conf, fi, ctx),
      typedMember: (t, m, what, fi) => this.typedMember(t, m, what, fi, ctx),
    };
    this.apiObj = { ctx, api };
    return api;
  }

  // ---------- shared per-run state ----------
  private shared(ctx: ResolveContext): Shared {
    let s = SHARED.get(ctx);
    if (!s) { s = { files: new Map(), defsByFamily: new Map(), cache: new Map() }; SHARED.set(ctx, s); }
    return s;
  }
  private info(path: string, ctx: ResolveContext): FileInfo | null {
    const sh = this.shared(ctx);
    let fi = sh.files.get(path);
    if (fi) return fi;
    const rec = ctx.files.get(path);
    if (!rec) return null;
    fi = { rec, nodes: new Map(), top: new Map(), exportsByName: new Map(), exported: new Set(rec.result.exports), bindings: new Map(), stars: [], isModule: rec.result.imports.length > 0 || rec.result.exports.length > 0 };
    for (const n of rec.result.nodes) {
      if (!fi.nodes.has(n.qualifiedName)) fi.nodes.set(n.qualifiedName, n);
      if (n.parentQualifiedName === null && n.kind !== "module_code" && !fi.top.has(n.name)) fi.top.set(n.name, n);
      for (const e of (n.meta?.exportedAs as string[] | undefined) ?? []) if (!fi.exportsByName.has(e)) fi.exportsByName.set(e, n);
    }
    sh.files.set(path, fi);
    return fi;
  }
  private envFor(ctx: ResolveContext): StrategyEnv {
    if (!this.env || this.env.ctx !== ctx) this.env = makeEnv(ctx, this.spec, this.shared(ctx).cache);
    return this.env;
  }
  private familyDefs(ctx: ResolveContext): Map<string, { file: string; node: LocalNode }[]> {
    const sh = this.shared(ctx);
    const key = [...this.spec.family].sort().join(",");
    let m = sh.defsByFamily.get(key);
    if (m) return m;
    m = new Map();
    const fam = new Set<string>(this.spec.family);
    for (const f of ctx.files.values()) {
      if (!fam.has(f.language)) continue;
      for (const n of f.result.nodes) {
        if (n.parentQualifiedName !== null || (n.kind !== "function" && n.kind !== "class") || n.meta?.reassigned || n.name === "default") continue;
        let l = m.get(n.name); if (!l) { l = []; m.set(n.name, l); }
        l.push({ file: f.relPath, node: n });
      }
    }
    sh.defsByFamily.set(key, m);
    return m;
  }
  private idOf(file: string, node: LocalNode, ctx: ResolveContext): string | null { return ctx.files.get(file)?.unitIds.get(node.qualifiedName) ?? null; }

  // ---------- imports ----------
  resolveImports(file: FileRecord, ctx: ResolveContext): void {
    const fi = this.info(file.relPath, ctx)!;
    const env = this.envFor(ctx);
    const strategy = DYNAMIC_LANGUAGES[this.spec.language]?.strategy ?? STRATEGIES[this.spec.resolve.strategy];
    fi.bindings.clear(); fi.stars.length = 0;
    for (const imp of file.result.imports) {
      const target = strategy.resolve(file.relPath, imp, env);
      const dynamic = imp.style === "dynamic";
      const soft = imp.conditional || dynamic;
      const conf: Confidence = soft ? "probable" : "certain";
      const reason = soft ? (imp.reason ?? "the import is conditional") : imp.reason;
      const raw = describeImport(imp);
      const base = { sourceId: file.fileNodeId, rawTarget: raw, path: file.relPath, line: imp.line, conditional: imp.conditional };
      switch (target.kind) {
        case "file": if (target.relPath === file.relPath) break; // a file importing itself (Rust `use super::*` in an inline test module) is no dependency
          this.emit(ctx, { ...base, kind: "imports", targetId: fileNodeId(target.relPath), confidence: conf, authority: "static-syntax", reason }); break;
        case "package": this.emit(ctx, { ...base, kind: "imports", targetId: folderNodeId(target.dir), confidence: conf, authority: "static-syntax", reason }); break;
        case "wall": this.emit(ctx, { ...base, kind: "uses_library", targetId: target.nodeId, confidence: weakest(conf, target.confidence), authority: target.confidence === "certain" ? "static-syntax" : "static-inference", reason: soft ? reason : target.reason }); break;
        case "unresolved": this.emit(ctx, { ...base, kind: "imports", targetId: null, confidence: "unknown", authority: "static-syntax", reason: target.reason }); break;
      }
      if (imp.style === "star") { fi.stars.push({ target, member: null, conditional: imp.conditional, dynamic }); continue; }
      if (imp.names === null) {
        for (const [local] of Object.entries(imp.aliases)) fi.bindings.set(local, { target, member: null, conditional: imp.conditional, dynamic });
      } else {
        for (const name of imp.names) {
          const local = aliasFor(imp.aliases, name);
          fi.bindings.set(local, { target, member: name, conditional: imp.conditional, dynamic });
        }
      }
    }
  }

  // ---------- references ----------
  resolveReferences(file: FileRecord, ctx: ResolveContext): void {
    const fi = this.info(file.relPath, ctx)!;
    const unitNode = (qn: string): string => file.unitIds.get(qn) ?? file.unitIds.get("<module>") ?? file.fileNodeId;
    const seenWall = new Set<string>();
    for (const ref of file.result.references) {
      const source = unitNode(ref.fromQualifiedName);
      const kind: GraphEdge["kind"] = ref.kind === "call" || ref.kind === "decorate" ? "calls" : ref.kind === "inherit" ? "inherits" : ref.kind === "read_global" ? "reads_global" : "writes_global";
      const meta: Record<string, unknown> | undefined = ref.form ? { form: ref.form } : ref.kind === "decorate" ? { decorator: true } : undefined;
      const base = { kind, sourceId: source, rawTarget: ref.target, path: file.relPath, line: ref.line, conditional: ref.conditional, meta };
      if (ref.kind === "read_global" || ref.kind === "write_global") {
        const g = fi.top.get(ref.target);
        if (g && g.kind === "global") { const id = this.idOf(file.relPath, g, ctx); if (id) this.emit(ctx, { ...base, targetId: id, confidence: "certain", authority: "static-syntax", reason: null }); }
        continue;
      }
      const isValue = ref.form === "value";
      if (ref.dynamic) {
        if (!isValue) this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-syntax", reason: dynamicReason(ref) });
        continue;
      }
      const r0 = this.resolveRef(ref, fi, ctx);
      const r = this.ext?.adjust ? this.ext.adjust(ref, r0, fi, ctx) : r0;
      if (isValue) {
        // A name passed as a value is only an edge when it is a function, method or class of the project.
        if (r.kind === "node" && CALLABLE.has(r.node.kind)) { const id = this.idOf(r.file, r.node, ctx); if (id) this.emit(ctx, { ...base, targetId: id, confidence: r.confidence, authority: r.authority, reason: valueReason(r.node.kind, r.reason) }); }
        continue;
      }
      if (r.kind === "builtin") { this.stats.builtinCallsSkipped++; continue; }
      if (r.kind === "node") {
        const id = this.idOf(r.file, r.node, ctx);
        if (id) this.emit(ctx, { ...base, targetId: id, confidence: r.confidence, authority: r.authority, reason: r.reason });
        else this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-inference", reason: `${r.node.qualifiedName} was found in ${r.file} but has no graph node` });
      } else if (r.kind === "wall") {
        const key = `${source}|${r.id}|${kind}`;
        if (seenWall.has(key)) continue; seenWall.add(key);
        this.emit(ctx, { ...base, targetId: r.id, confidence: r.confidence, authority: "static-inference", reason: r.reason });
      } else {
        this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-inference", reason: r.reason });
      }
    }
  }

  private resolveRef(ref: RawReference, fi: FileInfo, ctx: ResolveContext): Res {
    // Ruby, PHP, Lua, shell: name lookup of dynamic languages (src/resolve/dynamic), keyed by language
    const dyn = DYNAMIC_LANGUAGES[this.spec.language]; if (dyn) return dyn.resolveRef(ref, fi.rec, this.envFor(ctx));
    if (this.ext) { const r = this.ext.resolve(ref, fi, ctx, this.api(ctx)); if (r) return r; }
    const parts = ref.target.split(".");
    const head = parts[0]!;
    const rest = parts.slice(1);

    // this / self / super
    if (ref.receiver) {
      const cls = this.enclosingClass(ref.fromQualifiedName, fi);
      if (!cls) return { kind: "unresolved", reason: `'${head}' is used outside a class` };
      if (ref.receiver === "super") {
        const r = this.inBases(fi, cls, rest[0] ?? "constructor", 0, rest.length === 0, ctx);
        if (r.kind === "node") return { ...r, confidence: "probable", reason: rest.length === 0 ? `super() runs the constructor of ${r.node.name}` : `resolved through the base class of ${cls.name}` };
        return r;
      }
      const member = rest[0];
      if (!member) return { kind: "unresolved", reason: `bare '${head}' is not a call target` };
      if (rest.length === 1) {
        const own = fi.nodes.get(`${cls.qualifiedName}.${member}`);
        if (own && CALLABLE.has(own.kind)) return { kind: "node", file: fi.rec.relPath, node: own, confidence: "certain", authority: "static-syntax", reason: null };
        const r = this.inBases(fi, cls, member, 0, false, ctx);
        if (r.kind === "node") return { ...r, confidence: "probable", reason: `'${member}' is not defined on ${cls.name}; found in its base class ${r.node.qualifiedName.split(".")[0]} (a subclass override may run instead)` };
        return r;
      }
      if (rest.length === 2) {
        const ft = (cls.meta?.fieldTypes as Record<string, string> | undefined)?.[rest[0]!];
        if (!ft) return { kind: "unresolved", reason: `field '${rest[0]}' of ${cls.name} has no declared type, so '${rest[1]}' cannot be resolved from source` };
        return this.typedMember(ft, rest[1]!, `the field ${head}.${rest[0]}`, fi, ctx);
      }
      return { kind: "unresolved", reason: `'${rest.join(".")}' is nested too deep on ${head} to resolve from source` };
    }

    // a parameter or local of the enclosing unit (or a module name that is reassigned)
    if (ref.localHead) {
      const t = fi.top.get(head);
      if (t?.meta?.reassigned && !this.unitType(ref.fromQualifiedName, head, fi)) return { kind: "unresolved", reason: `'${head}' is reassigned in this file; which value it holds depends on execution order` };
      const type = this.unitType(ref.fromQualifiedName, head, fi);
      if (type && rest.length === 1) return this.typedMember(type, rest[0]!, `'${head}'`, fi, ctx);
      if (rest.length === 0) return { kind: "unresolved", reason: `'${head}' is a parameter or local variable; the function it holds is decided at runtime` };
      if (type) return { kind: "unresolved", reason: `'${rest.join(".")}' is nested too deep on '${head}' (declared ${type}) to resolve from source` };
      return { kind: "unresolved", reason: `'${head}' is a parameter or local variable with no declared type; '${rest.join(".")}' cannot be resolved from source` };
    }

    // nested units of the enclosing functions (not class scopes: a bare name never means this.name)
    const chain = ref.fromQualifiedName === "<module>" ? [] : ref.fromQualifiedName.split(".");
    for (let i = chain.length; i >= 1; i--) {
      const prefix = chain.slice(0, i).join(".");
      const p = fi.nodes.get(prefix);
      if (!p || (p.kind !== "function" && p.kind !== "method")) continue;
      const cand = fi.nodes.get(`${prefix}.${ref.target}`);
      if (cand && CALLABLE.has(cand.kind)) return { kind: "node", file: fi.rec.relPath, node: cand, confidence: "certain", authority: "static-syntax", reason: null };
    }

    // a definition at the top of this file
    const top = fi.top.get(head);
    if (top) return this.throughTop(top, rest, fi, ctx);

    // an import
    const b = fi.bindings.get(head);
    if (b) return this.throughBinding(b, rest, ctx, 0, head);

    // builtins
    if (this.spec.builtins.has(head)) return { kind: "builtin" };

    // a unique definition elsewhere in the project
    const fb = this.spec.resolve.uniqueNameFallback;
    if (rest.length === 0 && (fb === "always" || (fb === "scripts-only" && !fi.isModule))) {
      const defs = this.familyDefs(ctx).get(head) ?? [];
      if (defs.length === 1) return { kind: "node", file: defs[0]!.file, node: defs[0]!.node, confidence: "probable", authority: "static-inference", reason: `'${head}' is not defined or imported in this file; the only definition in the project is in ${defs[0]!.file}` };
      if (defs.length > 1) return { kind: "unresolved", reason: `'${head}' is not defined or imported in this file and has ${defs.length} definitions in the project (${defs.slice(0, 3).map((d) => d.file).join(", ")}${defs.length > 3 ? ", …" : ""})` };
    }
    if (ref.form === "jsx") return { kind: "unresolved", reason: `component '${head}' is not defined in this file and not imported` };
    return { kind: "unresolved", reason: `'${head}' is not defined in this file and not imported` };
  }

  /** `name`, `Class.static`, `obj.method` where the head is a top-level definition of this file. */
  private throughTop(top: LocalNode, rest: string[], fi: FileInfo, ctx: ResolveContext): Res {
    const file = fi.rec.relPath;
    if (top.meta?.reassigned) return { kind: "unresolved", reason: `'${top.name}' is reassigned in this file; which value it holds depends on execution order` };
    if (top.kind === "function" || top.kind === "class") {
      if (rest.length === 0) return { kind: "node", file, node: top, confidence: "certain", authority: "static-syntax", reason: null };
      if (top.kind === "class" && rest.length === 1) return this.staticMember(file, top, rest[0]!, "certain", fi, ctx);
      return { kind: "unresolved", reason: `'${rest.join(".")}' is a property of ${top.name}; its value is decided at runtime` };
    }
    if (top.kind === "global") {
      if (rest.length === 0) return { kind: "unresolved", reason: `'${top.name}' is a variable; the function it holds is decided at runtime` };
      if (rest.length === 1) {
        const lit = fi.nodes.get(`${top.name}.${rest[0]}`);
        if (lit && CALLABLE.has(lit.kind)) return { kind: "node", file, node: lit, confidence: top.meta?.const ? "probable" : "probable", authority: "static-inference", reason: `${top.name} is an object literal in this file; its property '${rest[0]}' could be replaced at runtime` };
        const t = top.meta?.type as string | undefined;
        if (t) return this.typedMember(t, rest[0]!, `'${top.name}'`, fi, ctx);
      }
      return { kind: "unresolved", reason: `'${top.name}' is a module-level variable with no declared type; '${rest.join(".")}' depends on its runtime value` };
    }
    return { kind: "unresolved", reason: `'${top.name}' is not callable` };
  }

  private staticMember(file: string, cls: LocalNode, member: string, conf: Confidence, fi: FileInfo, ctx: ResolveContext): Res {
    const owner = this.info(file, ctx) ?? fi;
    const own = owner.nodes.get(`${cls.qualifiedName}.${member}`);
    if (own && CALLABLE.has(own.kind)) return { kind: "node", file, node: own, confidence: conf, authority: conf === "certain" && file === fi.rec.relPath ? "static-syntax" : "static-inference", reason: null };
    const r = this.inBases(owner, cls, member, 0, false, ctx);
    if (r.kind === "node") return { ...r, confidence: "probable", reason: `'${member}' is inherited by ${cls.name} from ${r.node.qualifiedName.split(".")[0]}` };
    return r.kind === "unresolved" ? { kind: "unresolved", reason: `class ${cls.name} has no member '${member}' in the project` } : r;
  }

  /** Through an import binding: `x()`, `ns.x()`, `Default.staticM()`. */
  private throughBinding(b: Binding, rest: string[], ctx: ResolveContext, depth: number, local: string): Res {
    const t = b.target;
    const conf: Confidence = b.conditional || b.dynamic ? "probable" : "certain";
    const condReason = b.dynamic ? "the import is a dynamic import()" : b.conditional ? "the import is conditional" : null;
    if (t.kind === "wall") return { kind: "wall", id: t.nodeId, confidence: weakest(conf, t.confidence), reason: t.reason ?? condReason };
    if (t.kind === "unresolved") return { kind: "unresolved", reason: `'${local}' is imported from a module that could not be resolved: ${t.reason}` };
    const names = b.member ? [b.member, ...rest] : rest;
    if (names.length === 0) {
      // calling a namespace / CommonJS module object: what `module.exports =` holds
      const files = t.kind === "file" ? [t.relPath] : t.files;
      if (files.length === 1) {
        const e = this.lookupExport(files[0]!, "default", ctx, depth + 1);
        if (e.kind === "found" && CALLABLE.has(e.node.kind)) return { kind: "node", file: e.file, node: e.node, confidence: weakest(conf, e.how === "direct" || e.how === "reexport" ? "certain" : "probable"), authority: "static-inference", reason: condReason ?? (e.how === "direct" ? null : e.reason) };
      }
      return { kind: "unresolved", reason: `'${local}' is a module object; what calling it does depends on what the module exports at runtime` };
    }
    const files = t.kind === "file" ? [t.relPath] : t.files;
    const hits: { file: string; node: LocalNode; how: Extract<Lookup, { kind: "found" }>["how"]; reason: string | null }[] = [];
    let lastMiss: Res | null = null;
    for (const f of files) {
      const e = this.lookupExport(f, names[0]!, ctx, depth + 1);
      if (e.kind === "found") hits.push(e);
      else if (e.kind === "wall") return { kind: "wall", id: e.id, confidence: "probable", reason: e.reason };
      else lastMiss = { kind: "unresolved", reason: e.reason };
    }
    if (hits.length === 0) return lastMiss ?? { kind: "unresolved", reason: `'${names[0]}' was not found in ${t.kind === "package" ? t.dir : files[0]}` };
    if (hits.length > 1) return { kind: "unresolved", reason: `'${names[0]}' is defined in ${hits.length} files of package ${t.kind === "package" ? t.dir : ""}` };
    const h = hits[0]!;
    const hConf: Confidence = h.how === "direct" || h.how === "reexport" ? "certain" : "probable";
    const c0 = weakest(conf, hConf);
    const reason0 = condReason ?? h.reason;
    if (names.length === 1) return { kind: "node", file: h.file, node: h.node, confidence: c0, authority: "static-inference", reason: c0 === "certain" ? h.reason : reason0 };
    if (names.length === 2) {
      const fiT = this.info(h.file, ctx)!;
      if (h.node.kind === "class") { const r = this.staticMember(h.file, h.node, names[1]!, c0, fiT, ctx); return r.kind === "node" && r.confidence === "certain" ? { ...r, authority: "static-inference", reason: h.reason } : r; }
      if (h.node.kind === "global") {
        const lit = fiT.nodes.get(`${h.node.name}.${names[1]}`);
        if (lit && CALLABLE.has(lit.kind)) return { kind: "node", file: h.file, node: lit, confidence: "probable", authority: "static-inference", reason: `${h.node.name} is an object literal in ${h.file}; its property '${names[1]}' could be replaced at runtime` };
        const ty = h.node.meta?.type as string | undefined;
        if (ty) return this.typedMember(ty, names[1]!, `'${h.node.name}' in ${h.file}`, fiT, ctx);
      }
      return { kind: "unresolved", reason: `'${names[1]}' is a property of ${names[0]} from ${h.file}; its value is decided at runtime` };
    }
    return { kind: "unresolved", reason: `'${names.join(".")}' is nested too deep to resolve from source` };
  }

  /** What file `path` exports as `name`: its own definition, a re-exported import, or one star re-export. */
  private lookupExport(path: string, name: string, ctx: ResolveContext, depth: number): Lookup {
    const fi = this.info(path, ctx);
    if (!fi) return { kind: "missing", reason: `${path} was not parsed` };
    if (depth > 8) return { kind: "missing", reason: "re-export chain too long" };
    const direct = fi.exportsByName.get(name);
    if (direct) return { kind: "found", file: path, node: direct, how: "direct", reason: null };
    if (fi.exported.has(name)) {
      const b = fi.bindings.get(name);
      if (b) {
        const r = this.throughBinding(b, [], ctx, depth, name);
        if (r.kind === "node") return { kind: "found", file: r.file, node: r.node, how: r.confidence === "certain" ? "reexport" : "star", reason: r.confidence === "certain" ? `re-exported through ${path}` : (r.reason ?? `re-exported through ${path}`) };
        if (r.kind === "wall") return { kind: "wall", id: r.id, reason: `re-exported by ${path} from outside the project` };
        return { kind: "missing", reason: r.kind === "unresolved" ? r.reason : `'${name}' could not be followed through ${path}` };
      }
      return { kind: "missing", reason: `${path} exports '${name}' as an expression; its value is decided at runtime` };
    }
    if (fi.stars.length) {
      const hits: Lookup[] = []; let wall: Lookup | null = null;
      for (const s of fi.stars) {
        if (s.target.kind === "file") { const r = this.lookupExport(s.target.relPath, name, ctx, depth + 1); if (r.kind === "found") hits.push(r); }
        else if (s.target.kind === "wall") wall = { kind: "wall", id: s.target.nodeId, reason: `may come from a package that ${path} re-exports with export *` };
      }
      if (hits.length === 1) { const h = hits[0] as Extract<Lookup, { kind: "found" }>; return { ...h, how: "star", reason: `found through 'export *' in ${path}` }; }
      if (hits.length > 1) return { kind: "missing", reason: `'${name}' is re-exported by ${path} from ${hits.length} modules with export *` };
      if (wall) return wall;
    }
    const t = fi.top.get(name);
    if (t && name !== "default") return { kind: "found", file: path, node: t, how: "unexported", reason: `${path} defines '${name}' but no export of it was seen` };
    return { kind: "missing", reason: `${path} does not define or export '${name}'` };
  }

  /** A member called through a declared type: always probable (an override may run instead). */
  private typedMember(typeName: string, member: string, what: string, fi: FileInfo, ctx: ResolveContext): Res {
    if (this.ext?.typedMember) { const r = this.ext.typedMember(typeName, member, what, fi, ctx, this.api(ctx)); if (r) return r; }
    if (this.spec.builtinTypes.has(typeName)) return { kind: "builtin" };
    const cls = this.resolveClass(typeName, fi, ctx);
    if (!cls) return { kind: "unresolved", reason: `${what} is declared as ${typeName}, which could not be resolved to a class in the project` };
    if (cls.kind === "wall") return { kind: "wall", id: cls.id, confidence: "probable", reason: `${what} is declared as ${typeName}, a type from outside the project` };
    const owner = this.info(cls.file, ctx)!;
    const own = owner.nodes.get(`${cls.node.qualifiedName}.${member}`);
    const viaBase = own && CALLABLE.has(own.kind) ? null : this.inBases(owner, cls.node, member, 0, false, ctx);
    const target = own && CALLABLE.has(own.kind) ? { file: cls.file, node: own } : viaBase && viaBase.kind === "node" ? { file: viaBase.file, node: viaBase.node } : null;
    if (target) return { kind: "node", file: target.file, node: target.node, confidence: "probable", authority: "static-inference", reason: `resolved through the declared type ${typeName} of ${what}; an override in a subclass may run instead` };
    if (viaBase && viaBase.kind === "wall") return viaBase;
    return { kind: "unresolved", reason: `${what} is declared as ${typeName}, which has no member '${member}' in the project` };
  }

  /** A class name as written in this file (local, imported, or `ns.Class`). */
  private resolveClass(name: string, fi: FileInfo, ctx: ResolveContext): { kind: "class"; file: string; node: LocalNode } | { kind: "wall"; id: string } | null {
    const parts = name.split(".");
    const local = fi.top.get(parts[0]!);
    if (local && parts.length === 1) return local.kind === "class" ? { kind: "class", file: fi.rec.relPath, node: local } : null;
    const nested = fi.nodes.get(name);
    if (nested?.kind === "class") return { kind: "class", file: fi.rec.relPath, node: nested };
    const b = fi.bindings.get(parts[0]!);
    if (b) {
      const r = this.throughBinding(b, parts.slice(1), ctx, 0, parts[0]!);
      if (r.kind === "node" && r.node.kind === "class") return { kind: "class", file: r.file, node: r.node };
      if (r.kind === "wall") return { kind: "wall", id: r.id };
    }
    return this.ext?.resolveClass?.(name, fi, ctx, this.api(ctx)) ?? null;
  }

  /** Look `member` up in the bases (extends) of `cls`, recursively. `ctor`: super() → the base constructor or the base class itself. */
  private inBases(fi: FileInfo, cls: LocalNode, member: string, depth: number, ctor: boolean, ctx: ResolveContext): Res {
    if (depth > 8) return { kind: "unresolved", reason: "inheritance chain too deep" };
    const bases = (cls.meta?.bases as string[] | undefined) ?? [];
    if (!bases.length) return { kind: "unresolved", reason: `'${member}' is not defined on ${cls.name}, which has no base class in the project` };
    let external: string | null = null;
    for (const b of bases) {
      const r = this.resolveClass(b, fi, ctx);
      if (!r) continue;
      if (r.kind === "wall") { external = b; continue; }
      const owner = this.info(r.file, ctx)!;
      const own = owner.nodes.get(`${r.node.qualifiedName}.${member}`);
      if (own && CALLABLE.has(own.kind)) return { kind: "node", file: r.file, node: own, confidence: "probable", authority: "static-inference", reason: null };
      if (ctor) return { kind: "node", file: r.file, node: r.node, confidence: "probable", authority: "static-inference", reason: null };
      const deeper = this.inBases(owner, r.node, member, depth + 1, false, ctx);
      if (deeper.kind !== "unresolved") return deeper;
    }
    if (external) return { kind: "unresolved", reason: `'${member}' is inherited from ${external}, which is outside the project` };
    return { kind: "unresolved", reason: `'${member}' was not found on ${cls.name} or its bases in the project` };
  }

  private enclosingClass(qn: string, fi: FileInfo): LocalNode | null {
    const parts = qn.split(".");
    for (let i = parts.length - 1; i >= 1; i--) {
      const n = fi.nodes.get(parts.slice(0, i).join("."));
      if (n?.kind === "class") return n;
    }
    return null;
  }

  private unitType(unitQn: string, name: string, fi: FileInfo): string | null {
    const u = fi.nodes.get(unitQn);
    return ((u?.meta?.types as Record<string, string> | undefined) ?? {})[name] ?? null;
  }

  private emit(ctx: ResolveContext, e: { kind: GraphEdge["kind"]; sourceId: string; targetId: string | null; rawTarget: string | null; confidence: Confidence; authority: GraphEdge["authority"]; reason: string | null; path: string; line: number; conditional: boolean; meta?: Record<string, unknown> | undefined }): void {
    if (e.confidence === "unknown" && !e.rawTarget) e.rawTarget = "?";
    if (e.confidence !== "unknown" && !e.targetId) { e.confidence = "unknown"; e.reason = e.reason ?? "target missing"; }
    if (e.confidence === "unknown") e.targetId = null;
    if (e.confidence === "probable" && !e.reason) e.reason = "resolved by inference rather than directly from syntax";
    const edge: GraphEdge = { id: edgeId(e.kind, e.sourceId, e.targetId, e.rawTarget, e.path, e.line), kind: e.kind, sourceId: e.sourceId, targetId: e.targetId, rawTarget: e.rawTarget,
      confidence: e.confidence, authority: e.authority, reason: e.reason, anchor: { path: e.path, startLine: e.line, endLine: e.line }, conditional: e.conditional };
    if (e.meta) edge.meta = e.meta;
    ctx.store.insertEdge(edge);
    this.stats.edges++; this.stats[e.confidence]++;
  }
}

type Lookup =
  | { kind: "found"; file: string; node: LocalNode; how: "direct" | "reexport" | "star" | "unexported"; reason: string | null }
  | { kind: "wall"; id: string; reason: string }
  | { kind: "missing"; reason: string };

/** A class named as a value is a type or enum variant used as data (`Kind::A`, `Foo` passed in), not a callback. */
function valueReason(kind: string, why: string | null): string {
  const what = kind === "class" ? "named as a value (a type or one of its variants), not called here" : "passed as a value (callback)";
  return why ? `${what}; ${why}` : what;
}
function weakest(a: Confidence, b: Confidence): Confidence { const r = { certain: 2, probable: 1, unknown: 0 }; return r[a] <= r[b] ? a : b; }
function aliasFor(aliases: Record<string, string>, original: string): string { for (const [a, o] of Object.entries(aliases)) if (o === original) return a; return original; }
function describeImport(imp: RawImport): string {
  if (imp.style === "star") return `* from ${imp.module}`;
  if (imp.names && imp.names.length) return `${imp.module} (${imp.names.join(", ")})`;
  return imp.module;
}
function dynamicReason(ref: RawReference): string {
  const t = ref.target;
  // order matters: `this.f(...).g` is a call chain, not a rebound `this`
  if (t.includes("(...)")) return "the callee is the result of another call";
  if (t.includes("[...]")) return "the callee is taken from a container by a computed index or key";
  if (t.startsWith("this.") || t === "this") return "'this' here is not the enclosing class (inside a nested function), so the target is decided at runtime";
  return `the callee '${t}' is computed at runtime`;
}
