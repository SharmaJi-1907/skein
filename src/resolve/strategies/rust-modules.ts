import type { LocalNode, RawImport, RawReference } from "../../adapters/contract.js";
import type { ImportStrategy, ModuleTarget, StrategyEnv } from "../generic-imports.js";
import type { ScopeExtension } from "./index.js";
import { zigScope } from "./zig-scope.js";
import type { FileRecord } from "../types.js";
import { dirOf, joinPath, normalizePath, readProjectText, runState, type ExtRes, type ResolverExtension } from "./util.js";

/**
 * Rust (D23): module tree, `use` paths, crates of a workspace, impl blocks.
 *
 * Crates: every Cargo.toml with a [package] is a crate. Its targets (lib: src/lib.rs or [lib] path; bins: src/main.rs,
 * src/bin/*.rs, [[bin]] path; tests/, examples/, benches/, build.rs) are crate roots. `mod x;` declarations decide which
 * files are modules (`x.rs` / `x/mod.rs`, `#[path]`), starting from each root. A dependency resolves to a project crate
 * only when Cargo.toml declares it with `path = …` (directly or through [workspace.dependencies]); every other crate
 * name is an external wall, std/core/alloc the standard-library wall.
 *
 * Names in a module: its items (functions, types, macros, consts), its child modules, its `use` bindings (explicit
 * before glob), extern crates, the prelude. Paths (`crate::`, `self::`, `super::`, `Self::`, `a::b::c`) are followed
 * segment by segment. A type's methods are found in impl blocks of the type's own file, else in one impl block of the
 * same name elsewhere in the crate.
 *
 * Confidence (product rules):
 *  certain  — a path or name that resolves through items, child modules and explicit `use` to exactly one definition;
 *             `self.m()` inside an impl of the type whose impl blocks in that file define `m`; `Type::f()` where the
 *             type's own file defines `f`.
 *  probable — through glob imports; through a declared type (`x: Foo`, `self.field`); through `dyn Trait` / `impl Trait`
 *             (edge to the trait's declaration); a trait default method; a method of a trait impl (another impl may be
 *             selected); an impl block in another file; `#[cfg]` items and modules; macro_rules matched across files.
 *  unknown  — untyped locals, generic parameters, closures in variables, call results, anything not found.
 */

// ---------------------------------------------------------------------------------------------------------------
// Cargo.toml

interface Cargo { dir: string; name: string | null; libPath: string | null; binPaths: string[]; deps: Map<string, string | null>; isPackage: boolean; wsDeps: Map<string, string | null> }

/** Just enough TOML: [section] headers, key = value lines, inline tables, multi-line arrays. */
function parseCargo(text: string, dir: string): Cargo {
  const c: Cargo = { dir, name: null, libPath: null, binPaths: [], deps: new Map(), isPackage: false, wsDeps: new Map() };
  let section = "";
  const lines = text.split("\n");
  const pathOf = (v: string) => { const m = /\bpath\s*=\s*"([^"]+)"/.exec(v); return m ? normalizePath(joinPath(dir, m[1]!)) : null; };
  const pkgOf = (v: string) => /\bpackage\s*=\s*"([^"]+)"/.exec(v)?.[1] ?? null;
  const tableDeps: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!.replace(/#.*$/, "").trim();
    if (!l) continue;
    const sec = /^\[\[?([^\]]+)\]\]?$/.exec(l);
    if (sec) { section = sec[1]!.trim(); if (section === "package") c.isPackage = true; continue; }
    const kv = /^([A-Za-z0-9_.\-"]+)\s*=\s*(.*)$/.exec(l);
    if (!kv) continue;
    const key = kv[1]!.replace(/"/g, ""); let val = kv[2]!;
    if (val.startsWith("{") && !val.includes("}")) { while (i + 1 < lines.length && !val.includes("}")) val += " " + lines[++i]; }
    const isDeps = /(^|\.)(dependencies|dev-dependencies|build-dependencies)$/.test(section);
    if (section === "package" && key === "name") c.name = val.replace(/"/g, "").trim();
    else if (section === "lib" && key === "path") c.libPath = normalizePath(joinPath(dir, val.replace(/"/g, "").trim()));
    else if (section === "bin" && key === "path") { const p = normalizePath(joinPath(dir, val.replace(/"/g, "").trim())); if (p) c.binPaths.push(p); }
    else if (section === "workspace.dependencies") c.wsDeps.set(key.split(".")[0]!, pathOf(val));
    else if (isDeps) {
      const name = key.split(".")[0]!;
      if (key.endsWith(".workspace") || /\bworkspace\s*=\s*true/.test(val)) c.deps.set(pkgOf(val) ?? name, `<ws:${name}>`);
      else if (key.includes(".")) { if (key.endsWith(".path")) c.deps.set(name, normalizePath(joinPath(dir, val.replace(/"/g, "").trim()))); else if (!c.deps.has(name)) c.deps.set(name, null); }
      else c.deps.set(name, pathOf(val));
      const pk = pkgOf(val); if (pk) tableDeps[name] = pk;
    } else {
      const m = /^(?:target\..+\.)?(dependencies|dev-dependencies|build-dependencies)\.(.+)$/.exec(section);
      if (m && key === "path") c.deps.set(m[2]!.replace(/"/g, ""), normalizePath(joinPath(dir, val.replace(/"/g, "").trim())));
      else if (m && !c.deps.has(m[2]!.replace(/"/g, ""))) c.deps.set(m[2]!.replace(/"/g, ""), null);
    }
  }
  return c;
}

// ---------------------------------------------------------------------------------------------------------------
// module tree

interface Mod {
  key: string; root: string; path: string[]; file: string; inline: string | null; // inline: qualified-name prefix in file
  children: Map<string, string>; parent: string | null; cond: string | null;
}
interface RFile { rec: FileRecord; nodes: Map<string, LocalNode>; mods: string[] /* module keys located in this file */ }
interface Tree {
  mods: Map<string, Mod>;
  fileMod: Map<string, string>;          // file → module key of its root module
  rootCargo: Map<string, Cargo | null>;   // root file → its Cargo.toml
  cargoByDir: Map<string, Cargo>;
  libRootOf: Map<string, string>;         // cargo dir → lib root file
  files: Map<string, RFile>;
  implsByName: Map<string, { file: string; node: LocalNode }[]>; // per root: `${root}|${TypeName}`
  macros: Map<string, { file: string; node: LocalNode }[]>;      // per root: `${root}|${name!}`
}

const modKey = (root: string, path: string[]) => `${root}::${path.join("::")}`;

function rfile(path: string, env: StrategyEnv, files: Map<string, RFile>): RFile | null {
  if (files.has(path)) return files.get(path)!;
  const rec = env.ctx.files.get(path);
  if (!rec || rec.language !== "rust") return null;
  const nodes = new Map<string, LocalNode>();
  for (const n of rec.result.nodes) if (!nodes.has(n.qualifiedName)) nodes.set(n.qualifiedName, n);
  const f = { rec, nodes, mods: [] };
  files.set(path, f);
  return f;
}

/** The innermost inline module (class node with classKind "module") of `f` containing `line`, as a qualified name; "" for the file module. */
function inlineAt(f: RFile, line: number, exclude?: string): string {
  let best = ""; let bestSize = Infinity;
  for (const n of f.nodes.values()) {
    if (n.kind !== "class" || n.meta?.classKind !== "module" || n.qualifiedName === exclude) continue;
    if (n.startLine <= line && line <= n.endLine && n.endLine - n.startLine < bestSize) { best = n.qualifiedName; bestSize = n.endLine - n.startLine; }
  }
  return best;
}

function buildTree(env: StrategyEnv): Tree {
  return runState(env, "rust:tree", () => {
    const t: Tree = { mods: new Map(), fileMod: new Map(), rootCargo: new Map(), cargoByDir: new Map(), libRootOf: new Map(), files: new Map(), implsByName: new Map(), macros: new Map() };
    const fp = env.ctx.filePaths;
    for (const p of fp) if (p === "Cargo.toml" || p.endsWith("/Cargo.toml")) { const txt = readProjectText(env, p); if (txt) t.cargoByDir.set(dirOf(p), parseCargo(txt, dirOf(p))); }
    const roots: { file: string; cargo: Cargo | null; lib: boolean }[] = [];
    for (const c of [...t.cargoByDir.values()].filter((c) => c.isPackage).sort((a, b) => (a.dir < b.dir ? -1 : 1))) {
      const lib = c.libPath ?? joinPath(c.dir, "src/lib.rs");
      if (fp.has(lib)) { roots.push({ file: lib, cargo: c, lib: true }); t.libRootOf.set(c.dir, lib); }
      const bins = [joinPath(c.dir, "src/main.rs"), ...c.binPaths];
      for (const p of fp) {
        if (!p.endsWith(".rs") || !p.startsWith(c.dir ? c.dir + "/" : "")) continue;
        const rel = c.dir ? p.slice(c.dir.length + 1) : p;
        if (/^src\/bin\/[^/]+\.rs$/.test(rel) || /^src\/bin\/[^/]+\/main\.rs$/.test(rel) || /^(tests|examples|benches)\/[^/]+\.rs$/.test(rel) || /^(tests|examples|benches)\/[^/]+\/main\.rs$/.test(rel) || rel === "build.rs") bins.push(p);
      }
      for (const b of bins) if (fp.has(b) && b !== lib) roots.push({ file: b, cargo: c, lib: false });
    }
    // libs first: a file reachable from both a lib and a bin is a module of the lib
    roots.sort((a, b) => Number(b.lib) - Number(a.lib));
    const visit = (root: string, file: string, path: string[], cond: string | null, parent: string | null) => {
      if (t.fileMod.has(file)) return;
      const f = rfile(file, env, t.files); if (!f) return;
      const key = modKey(root, path);
      const m: Mod = { key, root, path, file, inline: null, children: new Map(), parent, cond };
      t.mods.set(key, m); t.fileMod.set(file, key); f.mods.push(key);
      if (parent) t.mods.get(parent)?.children.set(path[path.length - 1]!, key);
      // inline modules, outermost first
      const inl = [...f.nodes.values()].filter((n) => n.kind === "class" && n.meta?.classKind === "module").sort((a, b) => a.qualifiedName.split(".").length - b.qualifiedName.split(".").length);
      for (const n of inl) {
        const segs = n.qualifiedName.split(".");
        const parentQn = segs.slice(0, -1).join(".");
        const pk = parentQn ? modKey(root, [...path, ...segs.slice(0, -1)]) : key;
        if (!t.mods.has(pk)) continue; // inside a function or an impl: not reachable by path
        const k2 = modKey(root, [...path, ...segs]);
        const pm = t.mods.get(pk)!;
        const c2 = n.meta?.cfg ? `#[cfg${n.meta.cfg}]` : null;
        t.mods.set(k2, { key: k2, root, path: [...path, ...segs], file, inline: n.qualifiedName, children: new Map(), parent: pk, cond: c2 ?? pm.cond });
        pm.children.set(segs[segs.length - 1]!, k2); f.mods.push(k2);
      }
      const isDirOwner = file === root || /(^|\/)(mod|lib|main)\.rs$/.test(file);
      for (const imp of f.rec.result.imports) {
        const mm = /^mod (\w+)(?: #\[path=(.+)\])?$/.exec(imp.module);
        if (!mm) continue;
        const name = mm[1]!;
        const scopeQn = inlineAt(f, imp.line);
        const declMod = scopeQn ? modKey(root, [...path, ...scopeQn.split(".")]) : key;
        if (!t.mods.has(declMod)) continue;
        const inlineSegs = scopeQn ? scopeQn.split(".") : [];
        const base = joinPath(isDirOwner ? dirOf(file) : joinPath(dirOf(file), file.slice(file.lastIndexOf("/") + 1).replace(/\.rs$/, "")), inlineSegs.join("/"));
        const cands = mm[2] ? [normalizePath(joinPath(joinPath(dirOf(file), inlineSegs.join("/")), mm[2]))] : [joinPath(base, `${name}.rs`), joinPath(base, `${name}/mod.rs`)];
        const child = cands.find((c): c is string => !!c && fp.has(c));
        const c2 = imp.conditional ? (imp.reason ?? "conditional module") : null;
        if (child) visit(root, child, [...t.mods.get(declMod)!.path, name], c2 ?? t.mods.get(declMod)!.cond, declMod);
      }
    };
    for (const r of roots) { t.rootCargo.set(r.file, r.cargo); visit(r.file, r.file, [], null, null); }
    // loose files (not reachable from any root): each is its own crate root
    for (const rec of env.ctx.files.values()) if (rec.language === "rust" && !t.fileMod.has(rec.relPath)) {
      let cdir = dirOf(rec.relPath); let cargo: Cargo | null = null;
      for (;;) { const c = t.cargoByDir.get(cdir); if (c?.isPackage) { cargo = c; break; } if (cdir === "") break; cdir = dirOf(cdir); }
      t.rootCargo.set(rec.relPath, cargo);
      visit(rec.relPath, rec.relPath, [], null, null);
    }
    // impl blocks and macros by name, per crate root
    for (const [path, f] of t.files) {
      const mk = t.fileMod.get(path); if (!mk) continue;
      const root = t.mods.get(mk)!.root;
      for (const n of f.nodes.values()) {
        if (n.kind === "class" && n.meta?.classKind !== "module") { const k = `${root}|${n.name}`; let l = t.implsByName.get(k); if (!l) { l = []; t.implsByName.set(k, l); } l.push({ file: path, node: n }); }
        if (n.kind === "function" && n.meta?.macro) { const k = `${root}|${n.name}`; let l = t.macros.get(k); if (!l) { l = []; t.macros.set(k, l); } l.push({ file: path, node: n }); }
      }
    }
    return t;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// entities and lookup

type Ent =
  | { kind: "mod"; mod: Mod }
  | { kind: "item"; file: string; node: LocalNode; soft: string | null }   // soft: why it is only probable
  | { kind: "wall"; id: string; confidence: "certain" | "probable"; reason: string | null }
  | { kind: "builtin" }
  | { kind: "none"; reason: string };

interface Use { local: string; path: string; glob: boolean; scope: string; line: number; mod: Mod; cond: boolean; reason: string | null }

function usesOf(mod: Mod, t: Tree): Use[] {
  const f = t.files.get(mod.file)!;
  const cache = (f as RFile & { _uses?: Use[] })._uses ?? ((f as RFile & { _uses?: Use[] })._uses = parseUses(f, t));
  return cache.filter((u) => u.mod === mod);
}

function parseUses(f: RFile, t: Tree): Use[] {
  const out: Use[] = [];
  for (const imp of f.rec.result.imports) {
    if (imp.module.startsWith("mod ")) continue;
    const scope = unitAt(f, imp.line);
    const inl = inlineAt(f, imp.line);
    const mk = [...f.mods].find((k) => (t.mods.get(k)!.inline ?? "") === inl);
    const mod = mk ? t.mods.get(mk)! : null;
    if (!mod) continue;
    const ext = /^extern crate (\S+)$/.exec(imp.module);
    const path = ext ? ext[1]! : imp.module;
    const local = imp.style === "star" ? "*" : (Object.keys(imp.aliases)[0] ?? "_");
    out.push({ local, path, glob: imp.style === "star", scope, line: imp.line, mod, cond: imp.conditional && !/inside a function body/.test(imp.reason ?? ""), reason: imp.reason });
  }
  return out;
}

/** Innermost function unit containing a line ("" = module level). */
function unitAt(f: RFile, line: number): string {
  let best = ""; let size = Infinity;
  for (const n of f.nodes.values()) if ((n.kind === "function" || n.kind === "method") && !n.meta?.macro && n.startLine <= line && line <= n.endLine && n.endLine - n.startLine < size) { best = n.qualifiedName; size = n.endLine - n.startLine; }
  return best;
}

/** Items declared directly in a module (functions, types, macros, consts), excluding impl blocks. */
function itemIn(mod: Mod, name: string, t: Tree): { file: string; node: LocalNode } | null {
  const f = t.files.get(mod.file)!;
  const qn = mod.inline ? `${mod.inline}.${name}` : name;
  const n = f.nodes.get(qn);
  if (!n || n.parentQualifiedName !== mod.inline) return null;
  if (n.kind === "class" && (n.meta?.classKind === "impl" || n.meta?.classKind === "module")) return null;
  if (n.kind === "module_code") return null;
  return { file: mod.file, node: n };
}

interface Look { t: Tree; env: StrategyEnv; depth: number; unit: string | null; seen: Set<string> }

function crateRootMod(mod: Mod, t: Tree): Mod { return t.mods.get(modKey(mod.root, []))!; }

/** An extern crate name as seen from a crate root: std, a path dependency (project crate), a declared dependency (wall), the package's own lib. */
function externCrate(name: string, mod: Mod, L: Look): Ent | null {
  const { t, env } = L;
  if (["std", "core", "alloc", "proc_macro", "test"].includes(name)) return { kind: "wall", id: env.stdlibWall(), confidence: "certain", reason: null };
  const cargo = t.rootCargo.get(mod.root) ?? null;
  if (cargo) {
    const norm = (s: string) => s.replace(/-/g, "_");
    for (const [dep, p0] of cargo.deps) {
      if (norm(dep) !== name) continue;
      let p = p0;
      if (p && p.startsWith("<ws:")) { const wsName = p.slice(4, -1); p = null; for (let d = cargo.dir; ; d = dirOf(d)) { const ws = t.cargoByDir.get(d); if (ws?.wsDeps.has(wsName)) { p = ws.wsDeps.get(wsName) ?? null; break; } if (d === "") break; } }
      if (p !== null && p !== undefined) {
        const lib = t.libRootOf.get(p);
        if (lib) return { kind: "mod", mod: t.mods.get(modKey(lib, []))! };
        return { kind: "none", reason: `dependency '${dep}' points at ${p}, which has no library crate root in the project` };
      }
      const w = env.externalWall(mod.file, dep, dep);
      return w.kind === "wall" ? { kind: "wall", id: w.nodeId, confidence: "certain", reason: `crate '${dep}' is a dependency in ${cargo.dir ? cargo.dir + "/" : ""}Cargo.toml` } : null;
    }
    if (cargo.name && norm(cargo.name) === name) { const lib = t.libRootOf.get(cargo.dir); if (lib && lib !== mod.root) return { kind: "mod", mod: t.mods.get(modKey(lib, []))! }; }
  }
  return null;
}

/** Resolve the first segment of a path in module `mod` (unit: the referencing function, for function-scoped `use`). */
function first(name: string, mod: Mod, L: Look, allowExtern: boolean): Ent {
  // Glob imports and `pub use` re-exports can form cycles between modules (dtolnay/semver overflowed the stack here).
  // Every lookup step goes one level deeper; past the limit the name is unresolved, never guessed.
  if (L.depth > 24) return { kind: "none", reason: "use chain too long or cyclic" };
  const { t } = L;
  if (name === "crate") return { kind: "mod", mod: crateRootMod(mod, t) };
  if (name === "self") return { kind: "mod", mod };
  if (name === "super") return mod.parent ? { kind: "mod", mod: t.mods.get(mod.parent)! } : { kind: "none", reason: "super:: used in a crate root" };
  const it = itemIn(mod, name, t);
  if (it) return { kind: "item", file: it.file, node: it.node, soft: null };
  const ch = mod.children.get(name);
  if (ch) return { kind: "mod", mod: t.mods.get(ch)! };
  const uses = usesOf(mod, t);
  // function-scoped uses visible from the referencing unit, then module-level ones
  // a use being followed is not in scope for its own path (`use anyhow::anyhow;`: the first `anyhow` is the crate)
  const explicit = uses.filter((u) => !u.glob && u.local === name && !L.seen.has(`use|${u.mod.key}|${u.line}|${u.local}`) && (u.scope === "" || (L.unit !== null && (L.unit === u.scope || L.unit.startsWith(u.scope + ".")))));
  explicit.sort((a, b) => b.scope.length - a.scope.length);
  if (explicit.length) {
    const u = explicit[0]!;
    const e = followUse(u, L);
    return u.cond && e.kind === "item" ? { ...e, soft: e.soft ?? `imported by a use ${u.reason ?? "under #[cfg]"}` } : e;
  }
  if (allowExtern) { const ex = externCrate(name, mod, L); if (ex) return ex; }
  // glob imports: one hit is probable
  const globs = uses.filter((u) => u.glob && (u.scope === "" || (L.unit !== null && (L.unit === u.scope || L.unit.startsWith(u.scope + ".")))));
  const hits: Ent[] = []; let wall: Ent | null = null;
  for (const g of globs) {
    const target = pathEnt(g.path.split("::"), g.mod, { ...L, depth: L.depth + 1, unit: null });
    if (target.kind === "mod") {
      const key = `${target.mod.key}|${name}`;
      if (L.seen.has(key) || L.depth > 6) continue;
      const sub = first(name, target.mod, { ...L, depth: L.depth + 1, unit: null, seen: new Set([...L.seen, key]) }, false);
      if (sub.kind === "item" || sub.kind === "mod") hits.push(sub);
      else if (sub.kind === "wall") wall ??= sub;
    } else if (target.kind === "item" && target.node.kind === "class" && target.node.meta?.classKind === "enum") {
      const variants = (target.node.meta?.variants as string[] | undefined) ?? [];
      if (variants.includes(name)) hits.push({ ...target, soft: `enum variant brought in by use ${g.path}::*` });
    } else if (target.kind === "wall") wall ??= { ...target, confidence: "probable", reason: `'${name}' may come from a glob import of ${g.path} (outside the project)` };
  }
  if (hits.length === 1) { const h = hits[0]!; return h.kind === "item" ? { ...h, soft: h.soft ?? `found through a glob import (use …::*); a later definition or explicit import would take precedence` } : h; }
  if (hits.length > 1) return { kind: "none", reason: `'${name}' is brought in by ${hits.length} glob imports` };
  if (!allowExtern) return { kind: "none", reason: `'${name}' not found` };
  if (L.env.spec.builtins.has(name)) return { kind: "builtin" };
  if (wall) return wall;
  return { kind: "none", reason: `'${name}' is not defined in this module, not imported and not a known crate` };
}

function followUse(u: Use, L: Look): Ent {
  const key = `use|${u.mod.key}|${u.line}|${u.local}`;
  if (L.seen.has(key) || L.depth > 8) return { kind: "none", reason: "use chain too long or cyclic" };
  const memo = L.t as Tree & { _useMemo?: Map<string, Ent> };
  const m = (memo._useMemo ??= new Map());
  if (m.has(key)) return m.get(key)!;
  const segs = u.path.split("::");
  const e = pathEnt(segs, u.mod, { ...L, depth: L.depth + 1, unit: null, seen: new Set([...L.seen, key]) });
  m.set(key, e);
  return e;
}

/** Follow a full path from module `mod`. */
function pathEnt(segs: string[], mod: Mod, L: Look): Ent {
  if (segs[0] === "") segs = segs.slice(1); // `::name` (2015 absolute path)
  let cur = first(segs[0]!, mod, L, true);
  for (let i = 1; i < segs.length; i++) {
    const s = segs[i]!;
    if (cur.kind === "wall" || cur.kind === "builtin" || cur.kind === "none") return cur;
    if (cur.kind === "mod") {
      if (s === "super") { cur = cur.mod.parent ? { kind: "mod", mod: L.t.mods.get(cur.mod.parent)! } : { kind: "none", reason: "super:: above the crate root" }; continue; }
      if (s === "self") continue;
      const it = itemIn(cur.mod, s, L.t);
      if (it) { cur = { kind: "item", file: it.file, node: it.node, soft: null }; continue; }
      const ch = cur.mod.children.get(s);
      if (ch) { cur = { kind: "mod", mod: L.t.mods.get(ch)! }; continue; }
      const sub = first(s, cur.mod, { ...L, depth: L.depth + 1, unit: null }, false); // re-exports (`pub use`) and globs of that module
      if (sub.kind === "item" || sub.kind === "mod" || sub.kind === "wall") { cur = sub; continue; }
      return { kind: "none", reason: `module ${cur.mod.path.length ? cur.mod.path.join("::") : "crate root"} has no item '${s}'` };
    }
    // an item followed by more segments: an associated function / method / enum variant
    const rest = segs.slice(i);
    return assoc(cur, rest, L);
  }
  return cur;
}

/** `Type::f`, `Enum::Variant`, `Trait::method` */
function assoc(item: Extract<Ent, { kind: "item" }>, rest: string[], L: Look): Ent {
  const n = item.node;
  if (rest.length !== 1 || n.kind !== "class") return { kind: "none", reason: `'${rest.join("::")}' cannot be followed on ${n.name}` };
  const m = rest[0]!;
  const kind = n.meta?.classKind;
  if (kind === "enum" && ((n.meta?.variants as string[] | undefined) ?? []).includes(m)) return { ...item, soft: item.soft }; // a variant constructs the enum
  const hit = methodOf(item.file, n, m, L.t);
  if (hit) {
    if (kind === "trait") return { kind: "item", file: hit.file, node: hit.node, soft: `${n.name}::${m} is a trait method; the implementation that runs depends on the type of the first argument` };
    return { kind: "item", file: hit.file, node: hit.node, soft: item.soft ?? hit.soft };
  }
  return { kind: "none", reason: `${n.name} has no associated function or method '${m}' in the project (it may come from a trait implemented outside the project or a derive)` };
}

/** A method of type `cls` (defined in `file`): its impl blocks in the same file, else one impl block of that name in the crate, else a trait default. */
function methodOf(file: string, cls: LocalNode, m: string, t: Tree): { file: string; node: LocalNode; soft: string | null } | null {
  const f = t.files.get(file)!;
  const own = f.nodes.get(`${cls.qualifiedName}.${m}`);
  if (own && own.kind !== "class") return { file, node: own, soft: own.meta?.traitImpl ? `${cls.name}::${m} comes from an impl of the trait ${own.meta.traitImpl}; another trait implemented for ${cls.name} may provide a method of the same name` : null };
  const mk = t.fileMod.get(file); const root = mk ? t.mods.get(mk)!.root : file;
  const others = (t.implsByName.get(`${root}|${cls.name}`) ?? []).filter((x) => x.node !== cls).map((x) => ({ x, n: t.files.get(x.file)!.nodes.get(`${x.node.qualifiedName}.${m}`) })).filter((y) => y.n && y.n.kind !== "class");
  if (others.length === 1) return { file: others[0]!.x.file, node: others[0]!.n!, soft: `found in an impl block for a type named ${cls.name} in ${others[0]!.x.file}, matched by name` };
  if (others.length > 1) return null;
  // trait default methods: traits this type implements (inherit references from the impl blocks)
  for (const tr of implementedTraits(file, cls, t)) {
    const d = t.files.get(tr.file)!.nodes.get(`${tr.node.qualifiedName}.${m}`);
    if (d && d.meta?.abstract !== true) return { file: tr.file, node: d, soft: `the default method of the trait ${tr.node.name}, which ${cls.name} implements; the impl may override it` };
  }
  return null;
}

function implementedTraits(file: string, cls: LocalNode, t: Tree): { file: string; node: LocalNode }[] {
  const out: { file: string; node: LocalNode }[] = [];
  const mk = t.fileMod.get(file); if (!mk) return out;
  const root = t.mods.get(mk)!.root;
  for (const x of t.implsByName.get(`${root}|${cls.name}`) ?? [{ file, node: cls }]) {
    const f = t.files.get(x.file)!;
    for (const r of f.rec.result.references) {
      if (r.kind !== "inherit" || r.fromQualifiedName !== x.node.qualifiedName) continue;
      const tr = traitByName(r.target, x.file, t);
      if (tr) out.push(tr);
    }
  }
  return out;
}

function traitByName(name: string, file: string, t: Tree): { file: string; node: LocalNode } | null {
  const mk = t.fileMod.get(file); if (!mk) return null;
  const mod = t.mods.get(mk)!;
  const L: Look = { t, env: (t as Tree & { _env?: StrategyEnv })._env!, depth: 0, unit: null, seen: new Set() };
  const e = pathEnt(name.split("."), mod, L);
  return e.kind === "item" && e.node.meta?.classKind === "trait" ? { file: e.file, node: e.node } : null;
}

// ---------------------------------------------------------------------------------------------------------------
// references

function modOfUnit(file: string, qn: string, t: Tree): Mod | null {
  const f = t.files.get(file); if (!f) return null;
  let best: Mod | null = null;
  for (const k of f.mods) {
    const m = t.mods.get(k)!;
    const pre = m.inline;
    if (pre === null) { if (!best) best = m; continue; }
    if ((qn === pre || qn.startsWith(pre + ".")) && (!best || (best.inline ?? "").length < pre.length)) best = m;
  }
  return best;
}

/** The impl/struct/trait class a unit belongs to (for `self` and `Self`). */
function enclosingType(f: RFile, qn: string): LocalNode | null {
  const parts = qn.split(".");
  for (let i = parts.length - 1; i >= 1; i--) {
    const n = f.nodes.get(parts.slice(0, i).join("."));
    if (n?.kind === "class" && n.meta?.classKind !== "module") return n;
    if (n?.kind === "class") return null;
  }
  return null;
}

/** The type definition a class node stands for: the struct/enum/trait itself, or the definition an impl block's name resolves to. */
function typeDef(f: RFile, file: string, cls: LocalNode, L: Look): { file: string; node: LocalNode } {
  if (cls.meta?.classKind !== "impl") return { file, node: cls };
  const mod = modOfUnit(file, cls.qualifiedName, L.t);
  if (!mod) return { file, node: cls };
  const e = first(cls.name, mod, L, true);
  return e.kind === "item" && e.node.kind === "class" ? { file: e.file, node: e.node } : { file, node: cls };
}

const toRes = (e: Ent, from: string, what: string): ExtRes => {
  switch (e.kind) {
    case "item": {
      if (e.node.kind === "global") return { kind: "unresolved", reason: `${what} is a ${e.node.meta?.const ? "constant" : "static"}; the function it holds is decided at runtime` };
      return e.soft ? { kind: "node", file: e.file, node: e.node, confidence: "probable", authority: "static-inference", reason: e.soft }
        : { kind: "node", file: e.file, node: e.node, confidence: "certain", authority: e.file === from ? "static-syntax" : "static-inference", reason: null };
    }
    case "wall": return { kind: "wall", id: e.id, confidence: e.confidence, reason: e.reason };
    case "builtin": return { kind: "builtin" };
    case "mod": return { kind: "unresolved", reason: `${what} names a module, not a function` };
    case "none": return { kind: "unresolved", reason: e.reason };
  }
};

function typedMember(typeName: string, member: string, what: string, mod: Mod, f: RFile, file: string, encl: LocalNode | null, L: Look): ExtRes {
  if (L.env.spec.builtinTypes.has(typeName)) return { kind: "builtin" };
  let def: Ent;
  if (typeName === "Self") def = encl ? { kind: "item", ...typeDef(f, file, encl, L), soft: null } : { kind: "none", reason: "Self outside an impl" };
  else def = pathEnt(typeName.split("."), mod, { ...L, unit: null });
  if (def.kind === "wall") return { kind: "wall", id: def.id, confidence: "probable", reason: `${what} is declared as ${typeName}, a type from outside the project` };
  if (def.kind === "builtin") return { kind: "builtin" };
  if (def.kind !== "item" || def.node.kind !== "class") return { kind: "unresolved", reason: `${what} is declared as ${typeName}, which is not a type in the project (a generic parameter or an unresolved import)` };
  const hit = methodOf(def.file, def.node, member, L.t);
  if (!hit) return { kind: "unresolved", reason: `${typeName} has no method '${member}' in the project (it may come from a trait implemented outside the project, a derive, or Deref)` };
  if (def.node.meta?.classKind === "trait") return { kind: "node", file: hit.file, node: hit.node, confidence: "probable", authority: "static-inference", reason: `a call through the trait ${typeName} (${what} is a trait object, impl Trait or trait-typed value): the implementation that runs depends on the concrete type; this edge points at the trait's declaration` };
  return { kind: "node", file: hit.file, node: hit.node, confidence: "probable", authority: "static-inference", reason: `resolved through the declared type ${typeName} of ${what}${hit.soft ? `; ${hit.soft}` : ""}; Skein does not type-check Rust, so Deref or a trait method of the same name could be selected instead` };
}

/** `let x = Type::new(…)` / `let x = make()?`: the member is resolved through the callee's declared return type (probable). */
function typeFromInit(init: string, head: string, member: string, mod: Mod, f: RFile, file: string, encl: LocalNode | null, L: Look): ExtRes | null {
  const m = /^(call|try):(.+)$/.exec(init); if (!m) return null;
  const path = m[2]!.split(".");
  let callee: Ent;
  if (path[0] === "Self") {
    if (!encl || encl.meta?.classKind === "trait") return null;
    const d = typeDef(f, file, encl, L);
    callee = path.length === 2 ? assoc({ kind: "item", file: d.file, node: d.node, soft: null }, path.slice(1), L) : { kind: "none", reason: "" };
  } else callee = pathEnt(path, mod, { ...L, unit: null });
  if (callee.kind === "wall") return { kind: "wall", id: callee.id, confidence: "probable", reason: `'${head}' holds the result of ${m[2]!.replace(/\./g, "::")}, a function from outside the project` };
  if (callee.kind !== "item" || callee.node.kind === "class" || callee.node.kind === "global") return null;
  const ret = (m[1] === "try" ? callee.node.meta?.returnsOk : callee.node.meta?.returns) as string | undefined;
  if (!ret) return null;
  const cf = L.t.files.get(callee.file); if (!cf) return null;
  const cmod = modOfUnit(callee.file, callee.node.qualifiedName, L.t) ?? mod;
  const cencl = enclosingType(cf, callee.node.qualifiedName);
  const tn = ret === "Self" && cencl ? typeDef(cf, callee.file, cencl, L).node.name : ret;
  const r = typedMember(tn, member, `'${head}' (bound to ${m[2]!.replace(/\./g, "::")}(…)${m[1] === "try" ? "?" : ""}, declared to return ${tn})`, cmod, cf, callee.file, cencl, L);
  return r.kind === "unresolved" ? null : r;
}

function resolveRustRef(ref: RawReference, rec: FileRecord, env: StrategyEnv): ExtRes {
  const t = buildTree(env);
  (t as Tree & { _env?: StrategyEnv })._env = env;
  const file = rec.relPath;
  const f = t.files.get(file) ?? rfile(file, env, t.files);
  if (!f) return { kind: "unresolved", reason: "file not parsed" };
  const mod = modOfUnit(file, ref.fromQualifiedName, t);
  if (!mod) return { kind: "unresolved", reason: `${file} is not part of any crate's module tree` };
  const L: Look = { t, env, depth: 0, unit: ref.fromQualifiedName === "<module>" ? null : ref.fromQualifiedName, seen: new Set() };
  const parts = ref.target.split(".");
  const encl = ref.fromQualifiedName === "<module>" ? null : enclosingType(f, ref.fromQualifiedName);

  // built-in attributes (#[test], #[derive], #[cfg], …)
  if (ref.kind === "decorate" && env.spec.builtins.has(ref.target)) return { kind: "builtin" };

  // macros: "name!" or "a.b.name!"
  if (ref.target.endsWith("!")) {
    if (env.spec.builtins.has(ref.target)) return { kind: "builtin" };
    const e = parts.length === 1 ? first(parts[0]!, mod, L, false) : pathEnt(parts, mod, L);
    if (e.kind === "item" || e.kind === "wall") return toRes(e, file, ref.target);
    if (parts.length > 1) { const p2 = pathEnt([...parts.slice(0, -1), parts[parts.length - 1]!.slice(0, -1)], mod, L); if (p2.kind === "wall") return toRes(p2, file, ref.target); }
    const all = t.macros.get(`${mod.root}|${parts[parts.length - 1]}`) ?? [];
    if (all.length === 1) return { kind: "node", file: all[0]!.file, node: all[0]!.node, confidence: "probable", authority: "static-inference", reason: `macro_rules! scoping is textual (#[macro_use], #[macro_export]); matched by name: the only macro of this name in the crate` };
    if (all.length > 1) return { kind: "unresolved", reason: `${all.length} macros named ${ref.target} in this crate` };
    const bare = parts[parts.length - 1]!.slice(0, -1);
    const u = parts.length === 1 ? first(bare, mod, L, false) : null; // `use log::info;` then `info!`
    if (u && u.kind === "wall") return toRes(u, file, ref.target);
    return { kind: "unresolved", reason: `macro ${ref.target} is not defined in the project or imported (macros from #[macro_use] extern crates are not tracked)` };
  }

  // self.m(), self.field.m()
  if (ref.receiver === "self") {
    if (!encl) return { kind: "unresolved", reason: "'self' used outside an impl or trait" };
    const rest = parts.slice(1);
    if (rest.length === 1) {
      const own = f.nodes.get(`${encl.qualifiedName}.${rest[0]}`);
      const isTrait = encl.meta?.classKind === "trait";
      if (own && own.kind !== "class") {
        if (isTrait) return { kind: "node", file, node: own, confidence: "probable", authority: "static-inference", reason: `inside a trait, self is the implementing type; its impl of '${rest[0]}' runs instead of this declaration${own.meta?.abstract ? "" : " when it overrides the default"}` };
        if (own.meta?.traitImpl) return { kind: "node", file, node: own, confidence: "probable", authority: "static-inference", reason: `'${rest[0]}' here comes from an impl of the trait ${own.meta.traitImpl}; another trait implemented for ${encl.name} may provide a method of the same name` };
        return { kind: "node", file, node: own, confidence: "certain", authority: "static-syntax", reason: null };
      }
      const d = typeDef(f, file, encl, L);
      const hit = methodOf(d.file, d.node, rest[0]!, t);
      if (hit) return { kind: "node", file: hit.file, node: hit.node, confidence: "probable", authority: "static-inference", reason: hit.soft ?? `'${rest[0]}' is defined in an impl block of ${encl.name} in another file` };
      return { kind: "unresolved", reason: `${encl.name} has no method '${rest[0]}' in the project (it may come from a trait implemented outside the project, a derive, or Deref)` };
    }
    if (rest.length === 2) {
      const d = typeDef(f, file, encl, L);
      const ft = (d.node.meta?.fieldTypes as Record<string, string> | undefined)?.[rest[0]!];
      if (!ft) return { kind: "unresolved", reason: `field '${rest[0]}' of ${encl.name} has no declared named type, so '${rest[1]}' cannot be resolved from source` };
      const dmod = modOfUnit(d.file, d.node.qualifiedName, t) ?? mod;
      return typedMember(ft, rest[1]!, `the field self.${rest[0]}`, dmod, t.files.get(d.file)!, d.file, d.node, L);
    }
    return { kind: "unresolved", reason: `'${rest.join(".")}' is nested too deep on self to resolve from source` };
  }

  if (ref.localHead) {
    const unit = f.nodes.get(ref.fromQualifiedName);
    const type = ((unit?.meta?.types as Record<string, string> | undefined) ?? {})[parts[0]!] ?? null;
    const rest = parts.slice(1);
    if (rest.length === 0) return { kind: "unresolved", reason: `'${parts[0]}' is a parameter or local variable (a closure or function value); the function it holds is decided at runtime` };
    if (!type) {
      const init = (unit?.meta?.initCalls as Record<string, string> | undefined)?.[parts[0]!];
      const r = init && rest.length === 1 ? typeFromInit(init, parts[0]!, rest[0]!, mod, f, file, encl, L) : null;
      if (r) return r;
      return { kind: "unresolved", reason: `'${parts[0]}' is a parameter or local variable with no declared type; '${rest.join(".")}' cannot be resolved from source` };
    }
    if (rest.length === 1) return typedMember(type, rest[0]!, `'${parts[0]}'`, mod, f, file, encl, L);
    return { kind: "unresolved", reason: `'${rest.join(".")}' is nested too deep on '${parts[0]}' to resolve from source` };
  }

  // Self::f, Self { }
  if (parts[0] === "Self") {
    if (!encl) return { kind: "unresolved", reason: "'Self' used outside an impl or trait" };
    if (encl.meta?.classKind === "trait") return { kind: "unresolved", reason: "inside a trait, Self is the implementing type, decided per impl" };
    const d = typeDef(f, file, encl, L);
    if (parts.length === 1) return toRes({ kind: "item", file: d.file, node: d.node, soft: null }, file, "Self");
    return toRes(assoc({ kind: "item", file: d.file, node: d.node, soft: null }, parts.slice(1), L), file, ref.target);
  }

  // `i32::from(x)`, `String::new()`: associated functions of builtin types
  if (parts.length > 1 && env.spec.builtinTypes.has(parts[0]!) && !itemIn(mod, parts[0]!, t)) return { kind: "builtin" };
  let e = pathEnt(parts, mod, L);
  // an attribute that names nothing in scope is a derive-macro helper attribute (#[arg(...)], #[serde(...)]): inert, not a call
  if (ref.kind === "decorate" && parts.length === 1 && e.kind === "none") return { kind: "builtin" };
  if (ref.kind === "inherit" && e.kind === "item" && e.node.kind !== "class") e = { kind: "none", reason: `${ref.target} is not a trait` };
  return toRes(e, file, `'${ref.target}'`);
}

/** #[cfg] on the calling unit (or an enclosing item/module) or on the target: probable (D15). */
function lowerForCfg(r: ExtRes, ref: RawReference, rec: FileRecord, env: StrategyEnv): ExtRes {
  if (r.kind !== "node" && r.kind !== "wall") return r;
  const t = buildTree(env);
  const f = t.files.get(rec.relPath);
  let why: string | null = null;
  if (f) {
    const parts = ref.fromQualifiedName.split(".");
    for (let i = parts.length; i >= 1 && !why; i--) { const n = f.nodes.get(parts.slice(0, i).join(".")); if (n?.meta?.cfg) why = `the calling code is under #[cfg${n.meta.cfg}]`; }
    const m = modOfUnit(rec.relPath, ref.fromQualifiedName, t);
    if (!why && m?.cond) why = `the calling module is ${m.cond.startsWith("module declared") ? m.cond : `declared under ${m.cond}`}`;
  }
  if (!why && r.kind === "node") {
    if (r.node.meta?.cfg) why = `${r.node.qualifiedName} is under #[cfg${r.node.meta.cfg}]`;
    else { const tm = modOfUnit(r.file, r.node.qualifiedName, t); if (tm?.cond && r.file !== rec.relPath) why = `${r.node.qualifiedName} is in a module ${tm.cond.startsWith("module declared") ? tm.cond.replace("module declared", "declared") : `declared under ${tm.cond}`}`; }
  }
  if (!why || r.confidence !== "certain") return r;
  return r.kind === "node" ? { ...r, confidence: "probable", authority: "static-inference", reason: why } : { ...r, confidence: "probable", reason: why };
}

// ---------------------------------------------------------------------------------------------------------------
// imports (edges): `mod x;` → the module file; `use path` → the deepest module file the path reaches, or a wall

function resolveRustImport(fromPath: string, imp: RawImport, env: StrategyEnv): ModuleTarget {
  const t = buildTree(env);
  (t as Tree & { _env?: StrategyEnv })._env = env;
  const f = t.files.get(fromPath);
  const mk = t.fileMod.get(fromPath);
  if (!f || !mk) return { kind: "unresolved", reason: `${fromPath} is not part of any crate's module tree` };
  const mm = /^mod (\w+)/.exec(imp.module);
  const inl = inlineAt(f, imp.line);
  const mod = [...f.mods].map((k) => t.mods.get(k)!).find((m) => (m.inline ?? "") === inl) ?? t.mods.get(mk)!;
  if (mm) {
    const child = mod.children.get(mm[1]!);
    const cm = child ? t.mods.get(child) : null;
    return cm && cm.file !== fromPath ? { kind: "file", relPath: cm.file } : { kind: "unresolved", reason: `module file for 'mod ${mm[1]}' was not found (${mm[1]}.rs or ${mm[1]}/mod.rs next to ${fromPath})` };
  }
  const ext = /^extern crate (\S+)$/.exec(imp.module);
  const segs = (ext ? ext[1]! : imp.module).split("::").filter((s, i) => s !== "" || i > 0);
  const L: Look = { t, env, depth: 0, unit: null, seen: new Set() };
  // walk as far as modules go
  let cur: Ent = first(segs[0]!, mod, L, true);
  let lastFile: string | null = cur.kind === "mod" ? cur.mod.file : null;
  for (let i = 1; i < segs.length && cur.kind === "mod"; i++) {
    const next = pathEnt([segs[i]!], cur.mod, L);
    if (next.kind === "mod") { cur = next; lastFile = next.mod.file; } else { cur = next; }
  }
  if (cur.kind === "item") return { kind: "file", relPath: cur.file };
  if (cur.kind === "wall") return { kind: "wall", nodeId: cur.id, confidence: cur.confidence, reason: cur.reason };
  if (lastFile) return { kind: "file", relPath: lastFile };
  if (cur.kind === "builtin") return { kind: "wall", nodeId: env.stdlibWall(), confidence: "certain", reason: null };
  return { kind: "unresolved", reason: cur.kind === "none" ? cur.reason : `'${imp.module}' could not be resolved` };
}

export const rustExtension: ResolverExtension = {
  resolveImport: (fromPath, imp, env) => resolveRustImport(fromPath, imp, env),
  resolveRef(ref, rec, env) {
    return lowerForCfg(resolveRustRef(ref, rec, env), ref, rec, env);
  },
};

/** The dependency names of the nearest build.zig.zon (`.dependencies = .{ .name = .{ .url = … } }`). */
function zonDependencies(fromPath: string, env: StrategyEnv): { path: string; names: Set<string> } | null {
  for (let d = dirOf(fromPath); ; d = dirOf(d)) {
    const p = joinPath(d, "build.zig.zon");
    if (env.ctx.filePaths.has(p)) {
      return runState(env, `zig:zon:${p}`, () => {
        const text = readProjectText(env, p) ?? "";
        const dep = text.indexOf(".dependencies");
        const names = new Set<string>();
        if (dep >= 0) for (const m of text.slice(dep).matchAll(/\.(@"[^"]+"|[A-Za-z_][\w]*)\s*=\s*\.\{\s*\.(?:url|path|hash|lazy)\b/g)) names.add(m[1]!.replace(/^@"|"$/g, ""));
        return { path: p, names };
      });
    }
    if (d === "") return null;
  }
}

/** Zig `@import("x.zig")`: a path relative to the importing file; "std"/"builtin" the standard library; other names are build-system modules. */
function resolveZigImport(fromPath: string, imp: RawImport, env: StrategyEnv): ModuleTarget {
  const m = imp.module;
  if (m.endsWith(".zig") || m.endsWith(".zon")) {
    const p = normalizePath(joinPath(dirOf(fromPath), m));
    if (p === null) return { kind: "unresolved", reason: `'${m}' points above the project root` };
    return env.ctx.filePaths.has(p) ? { kind: "file", relPath: p } : { kind: "unresolved", reason: `'${m}' was not found next to ${fromPath} (${p})` };
  }
  if (m === "std" || m === "builtin") return { kind: "wall", nodeId: env.stdlibWall(), confidence: "certain", reason: null };
  if (m === "root") return { kind: "unresolved", reason: "@import(\"root\") is the root source file of whichever executable is being built" };
  const w = env.externalWall(fromPath, m, m);
  if (w.kind !== "wall") return w;
  const zon = zonDependencies(fromPath, env);
  if (zon && zon.names.has(m)) return { ...w, confidence: "certain", reason: `'${m}' is a dependency declared in ${zon.path}` };
  return { ...w, confidence: "probable", reason: `'${m}' is a module provided by the build system (build.zig)${zon ? ` and not a dependency name in ${zon.path}` : ""}; assumed to be outside the project` };
}

/** STRATEGIES["module-path"] for Rust (other module-path languages have their own strategy or are not implemented here). */
export const rustModulePath: ImportStrategy = {
  id: "module-path",
  resolve: (fromPath, imp, env) => env.spec.language === "rust" ? resolveRustImport(fromPath, imp, env)
    : env.spec.language === "zig" ? resolveZigImport(fromPath, imp, env)
    : { kind: "unresolved", reason: `import resolution for '${imp.module}' is not implemented yet (strategy module-path for ${env.spec.language})` },
};

/** SCOPE_EXTENSIONS["module-path"]: Rust only; other languages fall through to the default rules. */
export const rustScope: ScopeExtension = {
  resolve: (ref, fi, ctx, api) => (api.spec.language === "rust" ? rustExtension.resolveRef(ref, fi.rec, api.env) : api.spec.language === "zig" ? zigScope.resolve(ref, fi, ctx, api) : null),
  typedMember: (t, m, what, fi, ctx, api) => (api.spec.language === "zig" ? zigScope.typedMember!(t, m, what, fi, ctx, api) : null),
};
