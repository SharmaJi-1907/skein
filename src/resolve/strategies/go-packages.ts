import type { LocalNode, RawImport, RawReference } from "../../adapters/contract.js";
import { goSuffixCondition } from "../../adapters/generic/languages/go.js";
import { ensureSyntheticWall } from "../../graph/build.js";
import type { ImportStrategy, ModuleTarget, StrategyEnv } from "../generic-imports.js";
import type { FileRecord } from "../types.js";
import type { ScopeExtension } from "./index.js";
import { dirOf, joinPath, normalizePath, readProjectText, runState, type ExtRes, type ResolverExtension } from "./util.js";

/**
 * Go (D23): the `directory-package` import strategy and the Go resolver extension.
 *
 * Imports: a path resolves to a project directory only when a go.mod proves it: the importing file's own module, a
 * module listed with it in a go.work `use`, or a `replace` directive of the importing module pointing at the directory.
 * A nested module that is required only as a version is an external dependency (the build may use a downloaded copy).
 * A first path element without a dot is the standard library; `import "C"` is cgo, a wall.
 *
 * Names: all files of one directory with the same `package` clause share one scope (a `_test.go` file also sees the
 * package's test files; a non-test file does not). Methods belong to their receiver type wherever they are declared.
 * Confidence (product rules):
 *  certain  — a package-level function or type found once in the package (or once in an imported project package);
 *             a method call on the receiver variable inside a method of the same type when that type defines the method;
 *             `T.Method` method expressions.
 *  probable — through a declared type (parameter, local, field, package variable) with the reason; promoted through
 *             embedding; calls through an interface (target: the interface's method declaration); dot imports; anything
 *             to or from a file under a build constraint (`//go:build`, `_linux.go`, `_test.go`).
 *  unknown  — untyped locals, function values (variables, fields, map entries), several definitions (build variants).
 */

// ---------------------------------------------------------------------------------------------------------------
// go.mod / go.work

interface GoMod { dir: string; path: string; requires: Set<string>; replaces: Map<string, string | null> }
interface GoModules { mods: GoMod[]; workUse: Map<string, Set<string>>; dirFiles: Map<string, string[]> }

function parseGoMod(text: string, dir: string): GoMod | null {
  const lines = text.replace(/\/\/[^\n]*/g, "").split("\n").map((l) => l.trim());
  let path: string | null = null;
  const requires = new Set<string>(); const replaces = new Map<string, string | null>();
  let block: string | null = null;
  const unq = (s: string) => s.replace(/^"(.*)"$/, "$1");
  for (const l of lines) {
    if (!l) continue;
    if (block) { if (l === ")") { block = null; continue; } handle(block, l); continue; }
    const m = /^(module|require|replace|exclude|retract|go|toolchain|godebug)\s*(.*)$/.exec(l);
    if (!m) continue;
    if (m[2] === "(") { block = m[1]!; continue; }
    handle(m[1]!, m[2]!);
  }
  function handle(kw: string, rest: string) {
    if (kw === "module") path = unq(rest.trim());
    else if (kw === "require") { const p = rest.split(/\s+/)[0]; if (p) requires.add(unq(p)); }
    else if (kw === "replace") {
      const [l, r] = rest.split("=>").map((x) => x.trim());
      if (!l || !r) return;
      const from = unq(l.split(/\s+/)[0]!); const to = unq(r.split(/\s+/)[0]!);
      replaces.set(from, to.startsWith(".") || to.startsWith("/") ? normalizePath(joinPath(dir, to)) : null);
    }
  }
  return path ? { dir, path, requires, replaces } : null;
}

function goModules(env: StrategyEnv): GoModules {
  return runState(env, "go:modules", () => {
    const mods: GoMod[] = []; const workUse = new Map<string, Set<string>>(); const dirFiles = new Map<string, string[]>();
    for (const p of env.ctx.filePaths) {
      const base = p.slice(p.lastIndexOf("/") + 1);
      if (p.endsWith(".go")) { const d = dirOf(p); let l = dirFiles.get(d); if (!l) { l = []; dirFiles.set(d, l); } l.push(p); }
      else if (base === "go.mod") { const t = readProjectText(env, p); const m = t ? parseGoMod(t, dirOf(p)) : null; if (m) mods.push(m); }
      else if (base === "go.work") {
        const t = readProjectText(env, p); if (!t) continue;
        const dir = dirOf(p); const use = new Set<string>();
        const body = t.replace(/\/\/[^\n]*/g, "");
        for (const m of body.matchAll(/\buse\s*\(([^)]*)\)/g)) for (const x of m[1]!.split(/\s+/)) if (x) { const d = normalizePath(joinPath(dir, x.replace(/^"(.*)"$/, "$1"))); if (d !== null) use.add(d); }
        for (const m of body.matchAll(/\buse\s+([^\s(][^\s]*)/g)) { const d = normalizePath(joinPath(dir, m[1]!.replace(/^"(.*)"$/, "$1"))); if (d !== null) use.add(d); }
        workUse.set(dir, use);
      }
    }
    mods.sort((a, b) => b.dir.length - a.dir.length);
    return { mods, workUse, dirFiles };
  });
}

function owningModule(fromPath: string, gm: GoModules): GoMod | null {
  const d = dirOf(fromPath);
  for (const m of gm.mods) if (m.dir === "" || d === m.dir || d.startsWith(m.dir + "/")) return m;
  return null;
}

function sameWorkspace(a: GoMod, b: GoMod, gm: GoModules): boolean {
  for (const [wdir, use] of gm.workUse) {
    const inside = (m: GoMod) => wdir === "" || m.dir === wdir || m.dir.startsWith(wdir + "/");
    if (inside(a) && inside(b) && use.has(a.dir) && use.has(b.dir)) return true;
  }
  return false;
}

function resolveGoImport(fromPath: string, imp: RawImport, env: StrategyEnv): ModuleTarget {
  const path = imp.module;
  if (!path) return { kind: "unresolved", reason: "empty import path" };
  if (path === "C") return { kind: "wall", nodeId: ensureSyntheticWall(env.ctx.store, "go-cgo", "cgo (C code called from Go)"), confidence: "certain", reason: "import \"C\" is cgo: calls through C. go to C code" };
  const gm = goModules(env);
  const own = owningModule(fromPath, gm);
  let best: GoMod | null = null;
  for (const m of gm.mods) if ((path === m.path || path.startsWith(m.path + "/")) && (!best || m.path.length > best.path.length)) best = m;
  if (best) {
    const proven = best === own || (own !== null && (sameWorkspace(own, best, gm) || own.replaces.get(best.path) === best.dir));
    if (!proven) {
      const ext = env.externalWall(fromPath, best.path, path);
      const why = `module ${best.path} is in this project (${best.dir || "."}) but ${own ? `module ${own.path}` : "this file"} uses it as a versioned dependency (no go.work use or replace directive points at it), so the build may use a downloaded copy`;
      return ext.kind === "wall" ? { ...ext, confidence: "probable", reason: why } : ext;
    }
    const dir = normalizePath(joinPath(best.dir, path.slice(best.path.length + 1))) ?? best.dir;
    const files = (gm.dirFiles.get(dir) ?? []).filter((f) => !f.endsWith("_test.go"));
    if (!files.length) return { kind: "unresolved", reason: `package ${path} maps to ${dir || "."}, which has no Go files in the project` };
    return { kind: "package", dir, files };
  }
  const first = path.split("/")[0]!;
  if (!first.includes(".")) return { kind: "wall", nodeId: env.stdlibWall(), confidence: "certain", reason: null };
  let modPath: string | null = null; let reqBy: GoMod | null = null;
  // the importing module's requires, then those of the modules in the same go.work (a workspace builds one module graph)
  const reqMods = own ? [own, ...gm.mods.filter((m) => m !== own && sameWorkspace(own, m, gm))] : [];
  for (const rm of reqMods) { for (const r of rm.requires) if ((path === r || path.startsWith(r + "/")) && (!modPath || r.length > modPath.length)) { modPath = r; reqBy = rm; } if (modPath) break; }
  const pkg = modPath ?? path.split("/").slice(0, 3).join("/");
  const w = env.externalWall(fromPath, pkg, path);
  if (w.kind !== "wall") return w;
  const vendored = w.reason?.includes("library folder") ? `; resolved to the library folder ${w.reason.split("library folder ")[1]}` : "";
  return modPath
    ? { ...w, confidence: "certain", reason: `module ${modPath} is required in ${reqBy!.dir ? reqBy!.dir + "/" : ""}go.mod${reqBy !== own ? " (same go.work workspace)" : ""}${vendored}` }
    : { ...w, confidence: "probable", reason: `'${path}' is not required in any go.mod of the project; assumed to be an installed module${vendored}` };
}

export const goDirectoryPackage: ImportStrategy = {
  id: "directory-package",
  resolve(fromPath, imp, env) {
    const own = owningModule(fromPath, goModules(env));
    const key = `go:imp:${own?.dir ?? "-"}|${imp.module}`;
    return runState(env, key, () => resolveGoImport(fromPath, imp, env));
  },
};

// ---------------------------------------------------------------------------------------------------------------
// resolver extension

interface GoFile {
  path: string; rec: FileRecord; dir: string; pkg: string | null; isTest: boolean; cond: string | null;
  top: Map<string, LocalNode[]>; nodes: Map<string, LocalNode>;
  binds: Map<string, ModuleTarget> | null; dots: ModuleTarget[];
}
interface Found { file: GoFile; node: LocalNode }
type TypeRes = { kind: "class"; file: GoFile; node: LocalNode } | { kind: "wall"; id: string } | null;

function goFile(path: string, env: StrategyEnv): GoFile | null {
  const files = runState(env, "go:files", () => new Map<string, GoFile | null>());
  if (files.has(path)) return files.get(path)!;
  const rec = env.ctx.files.get(path);
  let f: GoFile | null = null;
  if (rec && rec.language === "go") {
    const top = new Map<string, LocalNode[]>(); const nodes = new Map<string, LocalNode>();
    let pkg: string | null = null; let cond: string | null = null;
    for (const n of rec.result.nodes) {
      if (!nodes.has(n.qualifiedName)) nodes.set(n.qualifiedName, n);
      if (n.parentQualifiedName === null && n.kind !== "module_code") { let l = top.get(n.name); if (!l) { l = []; top.set(n.name, l); } l.push(n); }
      if (!pkg && typeof n.meta?.namespace === "string") pkg = n.meta.namespace;
      if (!cond && typeof n.meta?.buildConstraint === "string") cond = n.meta.buildConstraint;
    }
    if (!cond) for (const i of rec.result.imports) { const m = /^the file is conditionally compiled \((.+)\)$/.exec(i.reason ?? ""); if (m) { cond = m[1]!; break; } }
    if (!cond) cond = goSuffixCondition(path);
    f = { path, rec, dir: dirOf(path), pkg, isTest: path.endsWith("_test.go"), cond, top, nodes, binds: null, dots: [] };
  }
  files.set(path, f);
  return f;
}

/** Files that share a package scope with `f` (including f). */
function packageFiles(f: GoFile, env: StrategyEnv): GoFile[] {
  const byDir = runState(env, "go:byDir", () => {
    const m = new Map<string, string[]>();
    for (const r of env.ctx.files.values()) if (r.language === "go") { const d = dirOf(r.relPath); let l = m.get(d); if (!l) { l = []; m.set(d, l); } l.push(r.relPath); }
    return m;
  });
  const out: GoFile[] = [];
  for (const p of byDir.get(f.dir) ?? []) {
    const g = goFile(p, env); if (!g) continue;
    if (g !== f && f.pkg && g.pkg && g.pkg !== f.pkg) continue;
    if (g.isTest && !f.isTest) continue;
    out.push(g);
  }
  return out;
}

function guessPackageName(path: string): string {
  const segs = path.split("/");
  let last = segs.pop() ?? path;
  if (/^v\d+$/.test(last) && segs.length) last = segs.pop()!;
  last = last.replace(/\.v\d+$/, "").replace(/^go-/, "").replace(/[-.]go$/, "");
  const parts = last.split(/[-.]/);
  return parts[parts.length - 1] || last;
}

function bindings(f: GoFile, env: StrategyEnv): Map<string, ModuleTarget> {
  if (f.binds) return f.binds;
  const binds = new Map<string, ModuleTarget>(); const dots: ModuleTarget[] = [];
  for (const imp of f.rec.result.imports) {
    const target = goDirectoryPackage.resolve(f.path, imp, env);
    if (imp.style === "star") { dots.push(target); continue; }
    const alias = Object.keys(imp.aliases)[0];
    let local = alias;
    if (!local && target.kind === "package") {
      const counts = new Map<string, number>();
      for (const p of target.files) { const g = goFile(p, env); if (g?.pkg) counts.set(g.pkg, (counts.get(g.pkg) ?? 0) + 1); }
      local = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    }
    if (!local) local = imp.module === "C" ? "C" : guessPackageName(imp.module);
    binds.set(local, target);
  }
  f.binds = binds; f.dots = dots;
  return binds;
}

const node = (file: GoFile, n: LocalNode, from: GoFile, confidence: "certain" | "probable", reason: string | null): ExtRes =>
  ({ kind: "node", file: file.path, node: n, confidence, authority: confidence === "certain" && file === from ? "static-syntax" : "static-inference", reason });

/** Top-level definitions named `name` in a set of package files. */
function inFiles(name: string, files: GoFile[]): Found[] {
  const out: Found[] = [];
  for (const g of files) for (const n of g.top.get(name) ?? []) out.push({ file: g, node: n });
  return out;
}

function lookupPackage(name: string, f: GoFile, env: StrategyEnv): Found[] {
  const own = f.top.get(name);
  if (own?.length) return own.map((n) => ({ file: f, node: n }));
  return inFiles(name, packageFiles(f, env).filter((g) => g !== f));
}

function targetFiles(t: Extract<ModuleTarget, { kind: "package" }>, env: StrategyEnv): GoFile[] {
  return t.files.map((p) => goFile(p, env)).filter((g): g is GoFile => !!g);
}

function resolveType(name: string, f: GoFile, env: StrategyEnv): TypeRes {
  const parts = name.split(".");
  if (parts.length === 1) {
    const c = lookupPackage(name, f, env).filter((x) => x.node.kind === "class");
    return c.length === 1 ? { kind: "class", file: c[0]!.file, node: c[0]!.node } : null;
  }
  if (parts.length !== 2) return null;
  const b = bindings(f, env).get(parts[0]!);
  if (!b) return null;
  if (b.kind === "wall") return { kind: "wall", id: b.nodeId };
  if (b.kind !== "package") return null;
  const c = inFiles(parts[1]!, targetFiles(b, env)).filter((x) => x.node.kind === "class");
  return c.length === 1 ? { kind: "class", file: c[0]!.file, node: c[0]!.node } : null;
}

type MethodHit = { file: GoFile; node: LocalNode; via: string | null } | { ambiguous: true } | { wall: string } | null;

/** A method of a type: declared on it anywhere in its package, else promoted through embedded fields (breadth first). */
function methodOf(cls: { file: GoFile; node: LocalNode }, name: string, callerIsTest: boolean, env: StrategyEnv, depth = 0): MethodHit {
  const qn = `${cls.node.qualifiedName}.${name}`;
  const own = cls.file.nodes.get(qn);
  if (own && (own.kind === "method" || own.kind === "function")) return { file: cls.file, node: own, via: null };
  const pkgFiles = packageFiles(cls.file, env).filter((g) => callerIsTest || !g.isTest);
  const elsewhere = pkgFiles.filter((g) => g !== cls.file).map((g) => ({ g, n: g.nodes.get(qn) })).filter((x) => x.n && x.n.kind === "method");
  if (elsewhere.length === 1) return { file: elsewhere[0]!.g, node: elsewhere[0]!.n!, via: null };
  if (elsewhere.length > 1) return { ambiguous: true };
  if (depth > 4) return null;
  const hits: { file: GoFile; node: LocalNode; via: string }[] = []; let wall: string | null = null;
  for (const base of (cls.node.meta?.bases as string[] | undefined) ?? []) {
    const t = resolveType(base, cls.file, env);
    if (!t) continue;
    if (t.kind === "wall") { wall ??= t.id; continue; }
    const r = methodOf(t, name, callerIsTest, env, depth + 1);
    if (r && "node" in r) hits.push({ file: r.file, node: r.node, via: r.via ?? base });
    else if (r && "ambiguous" in r) return r;
  }
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1) return { ambiguous: true };
  return wall ? { wall } : null;
}

function typedMember(type: string, member: string, what: string, f: GoFile, env: StrategyEnv, builtinTypes: ReadonlySet<string>): ExtRes {
  const base = type.replace(/^\*+/, "");
  if (builtinTypes.has(base)) return { kind: "builtin" };
  const t = resolveType(base, f, env);
  if (!t) return { kind: "unresolved", reason: `${what} is declared as ${base}, which is not a type of this package or of a project package` };
  if (t.kind === "wall") return { kind: "wall", id: t.id, confidence: "probable", reason: `${what} is declared as ${base}, a type from outside the project` };
  const m = methodOf(t, member, f.isTest, env);
  const kind = t.node.meta?.classKind;
  if (m && "node" in m) {
    if (kind === "interface") return node(m.file, m.node, f, "probable", `a call through the interface ${base} (${what}): the method that runs belongs to whatever type is stored in it at runtime; this edge points at the interface's declaration`);
    if (m.via) return node(m.file, m.node, f, "probable", `promoted from the embedded field ${m.via} of ${base} (${what} is declared as ${base}); Skein does not type-check Go, so a method of the same name at a shallower depth would win`);
    return node(m.file, m.node, f, "probable", `resolved through the declared type ${base} of ${what}; Skein does not type-check Go, so a shadowing declaration or a different dynamic type (interfaces) could make this wrong`);
  }
  if (m && "ambiguous" in m) return { kind: "unresolved", reason: `${base}.${member} is found more than once (build variants or embedded fields at the same depth)` };
  if (m && "wall" in m) return { kind: "wall", id: m.wall, confidence: "probable", reason: `'${member}' is not declared on ${base}; it may be promoted from an embedded type outside the project` };
  const fields = (t.node.meta?.fieldTypes as Record<string, string> | undefined) ?? {};
  if (member in fields || kind === "struct") return { kind: "unresolved", reason: `'${member}' is not a method of ${base} in the project; if it is a field holding a function value, which function it holds is decided at runtime` };
  return { kind: "unresolved", reason: `${base} has no method '${member}' in the project` };
}

/** One found definition used as `name` (rest = what follows it). */
function throughDef(hit: Found, rest: string[], f: GoFile, env: StrategyEnv, builtinTypes: ReadonlySet<string>, via: string | null): ExtRes {
  const { node: n, file } = hit;
  const r0 = via ? `${via}; ` : "";
  if (n.kind === "function") {
    if (rest.length) return { kind: "unresolved", reason: `'${rest.join(".")}' is a property of the function ${n.name}` };
    return node(file, n, f, via ? "probable" : "certain", via);
  }
  if (n.kind === "class") {
    if (rest.length === 0) return node(file, n, f, via ? "probable" : "certain", via);
    if (rest.length === 1) {
      const m = methodOf({ file, node: n }, rest[0]!, f.isTest, env);
      if (m && "node" in m) return m.via ? node(m.file, m.node, f, "probable", `${r0}method expression ${n.name}.${rest[0]} is promoted from the embedded field ${m.via}`) : node(m.file, m.node, f, via ? "probable" : "certain", via);
      return { kind: "unresolved", reason: `type ${n.name} has no method '${rest[0]}' in the project` };
    }
    return { kind: "unresolved", reason: `'${rest.join(".")}' is nested too deep on ${n.name} to resolve from source` };
  }
  if (n.kind === "global") {
    if (rest.length === 0) return { kind: "unresolved", reason: `'${n.name}' is a package variable; the function it holds is decided at runtime (any file of the package may assign it)` };
    const t = n.meta?.type as string | undefined;
    if (t && rest.length === 1) return typedMember(t, rest[0]!, `the package variable '${n.name}'`, file, env, builtinTypes);
    return { kind: "unresolved", reason: `'${n.name}' is a package variable with no declared type; '${rest.join(".")}' depends on its runtime value` };
  }
  return { kind: "unresolved", reason: `'${n.name}' is not callable` };
}

function many(name: string, hits: Found[]): ExtRes {
  return { kind: "unresolved", reason: `'${name}' is defined ${hits.length} times in the package (${[...new Set(hits.map((h) => h.file.path))].slice(0, 3).join(", ")}); build constraints decide which one is compiled` };
}

function resolveGoRef(ref: RawReference, f: GoFile, env: StrategyEnv): ExtRes {
  const builtinTypes = env.spec.builtinTypes;
  const parts = ref.target.split(".");
  const head = parts[0]!; const rest = parts.slice(1);

  if (ref.kind === "inherit") {
    const t = resolveType(ref.target, f, env);
    if (t?.kind === "class") return node(t.file, t.node, f, "certain", null);
    if (t?.kind === "wall") return { kind: "wall", id: t.id, confidence: "certain", reason: null };
    return { kind: "unresolved", reason: `embedded type '${ref.target}' is not a type of this package or of a project package` };
  }

  if (ref.localHead) {
    const unit = f.nodes.get(ref.fromQualifiedName);
    const types = (unit?.meta?.types as Record<string, string> | undefined) ?? {};
    const type = types[head] ?? null;
    if (rest.length === 0) return { kind: "unresolved", reason: `'${head}' is a parameter or local variable; the function it holds is decided at runtime` };
    if (!type) {
      const init = (unit?.meta?.initCalls as Record<string, string> | undefined)?.[head];
      const inferred = init && rest.length === 1 ? typeFromInit(init, head, rest[0]!, ref, f, env) : null;
      if (inferred) return inferred;
      return { kind: "unresolved", reason: `'${head}' is a parameter or local variable with no declared type; '${rest.join(".")}' cannot be resolved from source` };
    }
    const params = (unit?.meta?.params as string[] | undefined) ?? [];
    const isReceiver = unit?.kind === "method" && params[0] === head && head !== "_" && type === unit.parentQualifiedName;
    if (rest.length === 1) {
      if (isReceiver) {
        const own = lookupPackage(type, f, env).filter((x) => x.node.kind === "class");
        const m = own.length === 1 ? methodOf(own[0]!, rest[0]!, f.isTest, env) : null;
        if (m && "node" in m && !m.via && m.node.meta?.abstract !== true) return node(m.file, m.node, f, "certain", null);
        if (m && "node" in m && m.via) return node(m.file, m.node, f, "probable", `promoted from the embedded field ${m.via} of ${type}; Skein does not type-check Go, so a method of the same name at a shallower depth would win`);
      }
      return typedMember(type, rest[0]!, `'${head}'`, f, env, builtinTypes);
    }
    if (rest.length === 2) {
      const t = resolveType(type, f, env);
      if (t?.kind === "wall") return { kind: "wall", id: t.id, confidence: "probable", reason: `'${head}' is declared as ${type}, a type from outside the project` };
      if (!t) return { kind: "unresolved", reason: `'${head}' is declared as ${type}, which is not a type of this package or of a project package` };
      const ft = (t.node.meta?.fieldTypes as Record<string, string> | undefined)?.[rest[0]!];
      if (!ft) return { kind: "unresolved", reason: `field '${rest[0]}' of ${type} has no declared named type, so '${rest[1]}' cannot be resolved from source` };
      return typedMember(ft, rest[1]!, `the field ${head}.${rest[0]}`, t.file, env, builtinTypes);
    }
    return { kind: "unresolved", reason: `'${rest.join(".")}' is nested too deep on '${head}' to resolve from source` };
  }

  // the package scope (this file first, then the other files of the package)
  const hits = lookupPackage(head, f, env);
  if (hits.length === 1) return throughDef(hits[0]!, rest, f, env, builtinTypes, null);
  if (hits.length > 1) return many(head, hits);

  // an imported package
  const b = bindings(f, env).get(head);
  if (b) {
    if (b.kind === "wall") return { kind: "wall", id: b.nodeId, confidence: b.confidence, reason: b.reason };
    if (b.kind === "unresolved") return { kind: "unresolved", reason: `'${head}' is imported from a package that could not be resolved: ${b.reason}` };
    if (b.kind === "file") return { kind: "unresolved", reason: `'${head}' does not name a Go package` };
    if (rest.length === 0) return { kind: "unresolved", reason: `'${head}' is a package, not a value` };
    if (!/^[\p{Lu}]/u.test(rest[0]!)) return { kind: "unresolved", reason: `'${rest[0]}' is not exported by package ${b.dir || "."} (lower-case names are package-private)` };
    const h2 = inFiles(rest[0]!, targetFiles(b, env));
    if (h2.length === 1) return throughDef(h2[0]!, rest.slice(1), f, env, builtinTypes, null);
    if (h2.length > 1) return many(rest[0]!, h2);
    return { kind: "unresolved", reason: `package ${b.dir || "."} does not define '${rest[0]}'` };
  }

  // dot imports bring every exported name of a package into this file's scope
  bindings(f, env);
  const dotHits: Found[] = []; let dotWall: string | null = null;
  for (const t of f.dots) {
    if (t.kind === "package") dotHits.push(...inFiles(head, targetFiles(t, env)));
    else if (t.kind === "wall") dotWall ??= t.nodeId;
  }
  if (dotHits.length === 1) return throughDef(dotHits[0]!, rest, f, env, builtinTypes, `'${head}' comes from a dot import (import . "…") of ${dotHits[0]!.file.dir || "."}`);
  if (env.spec.builtins.has(head)) return { kind: "builtin" };
  if (dotWall) return { kind: "wall", id: dotWall, confidence: "probable", reason: `'${head}' is not defined in this package; it may come from a dot import of a package outside the project` };
  return { kind: "unresolved", reason: `'${head}' is not defined in this package and not imported` };
}

/**
 * A local with no declared type that is bound once to `new(T)` or to the result of a project function with a declared
 * result type: the member is resolved through that type (always probable, with the reason).
 */
function typeFromInit(init: string, head: string, member: string, ref: RawReference, f: GoFile, env: StrategyEnv): ExtRes | null {
  if (init.startsWith("new:")) {
    const t = init.slice(4);
    const r = typedMember(t, member, `'${head}' (bound to new(${t}))`, f, env, env.spec.builtinTypes);
    return r.kind === "unresolved" ? null : r;
  }
  const m = /^call:(.+)#(\d+)$/.exec(init);
  if (!m) return null;
  const callee = resolveGoRef({ ...ref, kind: "call", target: m[1]!, localHead: false, receiver: null, dynamic: false }, f, env);
  if (callee.kind === "wall") return { kind: "wall", id: callee.id, confidence: "probable", reason: `'${head}' holds the result of ${m[1]}, a function from outside the project` };
  if (callee.kind !== "node") return null;
  const results = (callee.node.meta?.results as (string | null)[] | undefined) ?? [];
  const t = results[Number(m[2])];
  if (!t) return null;
  const cf = goFile(callee.file, env); if (!cf) return null;
  const r = typedMember(t, member, `'${head}' (assigned from ${m[1]}, declared to return ${t})`, cf, env, env.spec.builtinTypes);
  if (r.kind === "node") return { ...r, authority: "static-inference", confidence: "probable" };
  return r.kind === "unresolved" ? null : r;
}

/** Build constraints make everything to or from a constrained file probable (D15). */
function lowerForConditions(r: ExtRes, f: GoFile, env: StrategyEnv): ExtRes {
  if (r.kind === "node") {
    const tf = r.file === f.path ? null : goFile(r.file, env);
    const tcond = tf?.cond ?? (typeof r.node.meta?.buildConstraint === "string" && r.file !== f.path ? r.node.meta.buildConstraint : null);
    const why = f.cond ? `the calling file is conditionally compiled (${f.cond})` : tcond ? `${r.node.qualifiedName} is declared in a conditionally compiled file (${tcond})` : null;
    if (!why) return r;
    return { ...r, confidence: "probable", authority: "static-inference", reason: r.reason ? `${r.reason}; ${why}` : why };
  }
  if (r.kind === "wall" && f.cond && r.confidence === "certain") return { ...r, confidence: "probable", reason: `the calling file is conditionally compiled (${f.cond})` };
  return r;
}

export const goExtension: ResolverExtension = {
  resolveRef(ref, file, env) {
    const f = goFile(file.relPath, env);
    if (!f) return null;
    return lowerForConditions(resolveGoRef(ref, f, env), f, env);
  },
};

/** Registered in SCOPE_EXTENSIONS["directory-package"] (src/resolve/strategies/index.ts). */
export const goScope: ScopeExtension = {
  resolve: (ref, fi, _ctx, api) => goExtension.resolveRef(ref, fi.rec, api.env),
};
