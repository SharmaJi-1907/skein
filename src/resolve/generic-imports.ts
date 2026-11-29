import { readFileSync } from "node:fs";
import type { RawImport } from "../adapters/contract.js";
import type { ImportStrategyId, LanguageSpec } from "../adapters/generic/spec.js";
import type { Confidence } from "../domain/kinds.js";
import { ensureSyntheticWall, wallNodeId } from "../graph/build.js";
import type { ResolveContext } from "./types.js";
import { goDirectoryPackage } from "./strategies/go-packages.js";
import { rustModulePath } from "./strategies/rust-modules.js";
import { includeStrategy } from "./strategies/include.js";
import { packageDirectoryStrategy } from "./strategies/package-directory.js";

/**
 * Import strategies for the generic resolver (D23). A strategy turns one RawImport into a ModuleTarget. It only looks
 * things up (file sets, config files); it never emits edges — src/resolve/generic.ts does that, with the confidence rules.
 *
 * Implemented: "relative-path" (JavaScript / TypeScript).
 * Extension points (interface fixed, not implemented yet — they report every import as unresolved with a reason):
 * "package-directory", "directory-package", "module-path", "include". See docs/adding-a-language.md §Import strategies.
 */

export type ModuleTarget =
  /** One project file. */
  | { kind: "file"; relPath: string }
  /** A package made of several project files (a Go package directory; a Java `import a.b.*`). Names are looked up in each file. */
  | { kind: "package"; dir: string; files: string[] }
  /** Outside the project: a library wall node (real folder like node_modules, or synthetic like <node-builtins>). */
  | { kind: "wall"; nodeId: string; confidence: Confidence; reason: string | null }
  /** Could not be resolved. `reason` is a sentence shown to the user. */
  | { kind: "unresolved"; reason: string };

export interface StrategyEnv {
  ctx: ResolveContext;
  spec: LanguageSpec;
  /** Per-run memo shared by every file of this run (config files, package maps). Key by strategy-specific strings. */
  cache: Map<string, unknown>;
  /** Parsed JSON (comments and trailing commas allowed) of a project file, or null. Read once per run. */
  readJson(relPath: string): Record<string, unknown> | null;
  /** The synthetic standard-library wall of this language (spec.resolve.stdlibWall). */
  stdlibWall(): string;
  /** The wall for an external package imported from `fromPath`: the nearest real wall folder (node_modules, vendor) or the synthetic external-packages wall. */
  externalWall(fromPath: string, pkg: string, as: string): ModuleTarget;
}

export interface ImportStrategy {
  readonly id: ImportStrategyId;
  /** Resolve one import of `fromPath`. Called once per import per run; must be O(1)-ish (use ctx.filePaths / folderPaths and env.cache). */
  resolve(fromPath: string, imp: RawImport, env: StrategyEnv): ModuleTarget;
}

// ---------------------------------------------------------------------------------------------------------------
// relative-path: JavaScript / TypeScript module resolution (enough of Node + TypeScript to be right on real projects)

const relativePath: ImportStrategy = {
  id: "relative-path",
  resolve(fromPath, imp, env) {
    const spec = imp.module;
    if (!spec || spec === "?") return { kind: "unresolved", reason: imp.reason ?? "the module name is computed at runtime" };
    const fp = env.ctx.filePaths;
    if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..") {
      const base = normalize(join(dirname(fromPath), spec));
      if (base === null) return { kind: "unresolved", reason: `relative module '${spec}' points above the project root` };
      const hit = probe(base, env);
      return hit ? { kind: "file", relPath: hit } : { kind: "unresolved", reason: `relative module '${spec}' was not found (tried ${base} with ${(env.spec.resolve.extensions ?? []).slice(0, 4).join(", ")}… and index files)` };
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(spec)) return env.externalWall(fromPath, spec, spec); // URL import
    // tsconfig / jsconfig `paths` and `baseUrl`
    const cfg = nearestConfig(fromPath, env);
    if (cfg) {
      for (const cand of aliasCandidates(spec, cfg)) { const hit = probe(cand, env); if (hit) return { kind: "file", relPath: hit }; }
    }
    // a package of this workspace (monorepo), by its package.json name
    const ws = workspacePackage(spec, env);
    if (ws) return { kind: "file", relPath: ws };
    const bare = spec.replace(/^node:/, "");
    const top = bare.split("/")[0]!;
    if (spec.startsWith("node:") || env.spec.resolve.stdlibModules?.has(top)) return { kind: "wall", nodeId: env.stdlibWall(), confidence: "certain", reason: null };
    if (spec.startsWith("/")) { const hit = probe(normalize(spec.slice(1)) ?? "", env); if (hit) return { kind: "file", relPath: hit }; return { kind: "unresolved", reason: `absolute module path '${spec}' was not found in the project` }; }
    const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : top;
    void fp;
    return env.externalWall(fromPath, pkg, spec);
  },
};

/** File for a module path without extension: exact, TS-for-JS (`./x.js` → x.ts), + extensions, index files, package.json main. */
function probe(base: string, env: StrategyEnv, depth = 0): string | null {
  const fp = env.ctx.filePaths;
  if (base === "" || depth > 2) return null;
  if (fp.has(base)) return base;
  const m = /\.(m|c)?js(x)?$/.exec(base);
  if (m) {
    const stem = base.slice(0, m.index);
    for (const e of m[2] ? [".tsx"] : m[1] ? [`.${m[1]}ts`] : [".ts", ".tsx", ".d.ts"]) if (fp.has(stem + e)) return stem + e;
  }
  const exts = env.spec.resolve.extensions ?? [];
  for (const e of exts) if (fp.has(base + e)) return base + e;
  if (env.ctx.folderPaths.has(base)) {
    const pj = env.readJson(`${base}/package.json`);
    if (pj) for (const k of ["source", "module", "main", "types"]) { const v = pj[k]; if (typeof v === "string") { const p = normalize(join(base, v)); const hit = p ? probe(p, env, depth + 1) : null; if (hit) return hit; } }
    for (const idx of env.spec.resolve.indexFiles ?? []) for (const e of exts) if (fp.has(`${base}/${idx}${e}`)) return `${base}/${idx}${e}`;
  }
  return null;
}

interface ConfigInfo { dir: string; baseUrl: string | null; paths: [string, string[]][]; pathsBase: string }

function nearestConfig(fromPath: string, env: StrategyEnv): ConfigInfo | null {
  const names = env.spec.resolve.configFiles ?? [];
  if (!names.length) return null;
  let dir = dirname(fromPath);
  const visited: string[] = [];
  for (;;) {
    const key = `cfg:${dir}`;
    if (env.cache.has(key)) { const v = env.cache.get(key) as ConfigInfo | null; for (const d of visited) env.cache.set(`cfg:${d}`, v); return v; }
    visited.push(dir);
    for (const n of names) {
      const p = dir ? `${dir}/${n}` : n;
      if (env.ctx.filePaths.has(p)) { const info = loadConfig(p, env, 0); for (const d of visited) env.cache.set(`cfg:${d}`, info); return info; }
    }
    if (dir === "") break;
    dir = dirname(dir);
  }
  for (const d of visited) env.cache.set(`cfg:${d}`, null);
  return null;
}

function loadConfig(path: string, env: StrategyEnv, depth: number): ConfigInfo {
  const dir = dirname(path);
  const json = env.readJson(path) ?? {};
  let info: ConfigInfo = { dir, baseUrl: null, paths: [], pathsBase: dir };
  const ext = json.extends;
  for (const e of (Array.isArray(ext) ? ext : ext ? [ext] : []) as unknown[]) {
    if (typeof e !== "string" || depth > 4 || !e.startsWith(".")) continue; // package-based extends (@tsconfig/x) live outside the project
    let p = normalize(join(dir, e)); if (!p) continue;
    if (!env.ctx.filePaths.has(p) && env.ctx.filePaths.has(p + ".json")) p += ".json";
    if (env.ctx.filePaths.has(p)) info = { ...loadConfig(p, env, depth + 1), dir };
  }
  const co = (json.compilerOptions ?? {}) as Record<string, unknown>;
  if (typeof co.baseUrl === "string") { info.baseUrl = normalize(join(dir, co.baseUrl)) ?? ""; info.pathsBase = info.baseUrl; }
  if (co.paths && typeof co.paths === "object") {
    info.paths = Object.entries(co.paths as Record<string, unknown>).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, (v as unknown[]).filter((x): x is string => typeof x === "string")]);
    if (typeof co.baseUrl !== "string") info.pathsBase = dir; // TS ≥4.1: paths relative to the config that declares them
  }
  return info;
}

function aliasCandidates(spec: string, cfg: ConfigInfo): string[] {
  const out: string[] = [];
  // longest matching prefix wins, as in TypeScript
  const matches = cfg.paths.map(([pat, targets]) => {
    const star = pat.indexOf("*");
    if (star < 0) return pat === spec ? { len: pat.length, sub: "", targets } : null;
    const pre = pat.slice(0, star), post = pat.slice(star + 1);
    return spec.startsWith(pre) && spec.endsWith(post) && spec.length >= pre.length + post.length ? { len: pre.length, sub: spec.slice(pre.length, spec.length - post.length), targets } : null;
  }).filter((x): x is { len: number; sub: string; targets: string[] } => !!x).sort((a, b) => b.len - a.len);
  for (const m of matches) for (const t of m.targets) { const p = normalize(join(cfg.pathsBase, t.replace("*", m.sub))); if (p !== null) out.push(p); }
  if (cfg.baseUrl !== null) { const p = normalize(join(cfg.baseUrl, spec)); if (p !== null) out.push(p); }
  return out;
}

function workspacePackage(spec: string, env: StrategyEnv): string | null {
  let map = env.cache.get("ws-packages") as Map<string, string> | undefined;
  if (!map) {
    map = new Map();
    for (const p of env.ctx.filePaths) {
      if (p !== "package.json" && !p.endsWith("/package.json")) continue;
      const name = env.readJson(p)?.name;
      if (typeof name === "string" && !map.has(name)) map.set(name, dirname(p));
    }
    env.cache.set("ws-packages", map);
  }
  if (map.size === 0) return null;
  const parts = spec.split("/");
  const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  const dir = map.get(name);
  if (dir === undefined) return null;
  const sub = spec.slice(name.length + 1);
  if (sub) return probe(normalize(join(dir, sub)) ?? "", env) ?? probe(normalize(join(dir, `src/${sub}`)) ?? "", env);
  return probe(dir === "" ? "." : dir, env) ?? probe(normalize(join(dir, "src/index")) ?? "", env) ?? probe(normalize(join(dir, "index")) ?? "", env);
}

// ---------------------------------------------------------------------------------------------------------------
// Extension points. Each needs: the lookup described, ModuleTarget results, and a fixture + tripwire (docs/adding-a-language.md).

function notImplemented(id: ImportStrategyId, what: string): ImportStrategy {
  return { id, resolve: (_from, imp) => ({ kind: "unresolved", reason: `import resolution for '${imp.module}' is not implemented yet (strategy ${id}: ${what})` }) };
}

export const STRATEGIES: Record<ImportStrategyId, ImportStrategy> = {
  "relative-path": relativePath,
  // Java/Kotlin/Scala/C#: `import a.b.C` → <source root>/a/b/C.<ext>; `import a.b.*` → package (all files of a/b).
  // Source roots: folders whose path ends with the file's declared package (src/main/java, src/main/kotlin, ...).
  "package-directory": packageDirectoryStrategy, // strategies/package-directory.ts
  // Go: import path → module path from go.mod + directory → { kind: "package", files: every non-test .go file in it }.
  "directory-package": goDirectoryPackage, // src/resolve/strategies/go-packages.ts
  // Rust (`crate::a::b`, mod declarations), Ruby (`require_relative`), PHP (PSR-4 from composer.json), Lua (`require "a.b"`), Zig (`@import("x.zig")`).
  "module-path": rustModulePath, // Rust: src/resolve/strategies/rust-modules.ts (Ruby/PHP/Lua use DYNAMIC_LANGUAGES strategies)
  // C++: #include "x.h" / <x.h>; reuse the header lookup in src/resolve/c.ts (export it from there, behaviour unchanged).
  include: includeStrategy, // strategies/include.ts
};

// ---------------------------------------------------------------------------------------------------------------
// environment

export function makeEnv(ctx: ResolveContext, spec: LanguageSpec, cache: Map<string, unknown>): StrategyEnv {
  let absByRel = cache.get("abs-by-rel") as Map<string, string> | undefined;
  if (!absByRel) { absByRel = new Map(ctx.walk.files.map((f) => [f.relPath, f.absPath])); cache.set("abs-by-rel", absByRel); }
  const abs = absByRel;
  const env: StrategyEnv = {
    ctx, spec, cache,
    readJson(relPath) {
      const key = `json:${relPath}`;
      if (cache.has(key)) return cache.get(key) as Record<string, unknown> | null;
      let v: Record<string, unknown> | null = null;
      const a = abs.get(relPath);
      if (a) { try { const parsed = parseJsonc(readFileSync(a, "utf8")); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) v = parsed as Record<string, unknown>; } catch { v = null; } }
      cache.set(key, v);
      return v;
    },
    stdlibWall() {
      const w = spec.resolve.stdlibWall ?? { key: `${spec.language}-stdlib`, name: `${spec.language} standard library` };
      return ensureSyntheticWall(ctx.store, w.key, w.name);
    },
    externalWall(fromPath, pkg, as) {
      const declared = declaredDependency(fromPath, pkg, env);
      const conf: Confidence = declared ? "certain" : "probable";
      const why = declared ? `package '${pkg}' is declared in ${declared}` : `'${as}' is not in the project; assumed to be an installed package`;
      // nearest real wall folder named like a package store, walking up from the importing file
      let dir = dirname(fromPath);
      for (;;) {
        for (const store of ["node_modules", "bower_components", "vendor"]) {
          const w = dir ? `${dir}/${store}` : store;
          if (ctx.wallPaths.includes(w)) return { kind: "wall", nodeId: wallNodeId(w), confidence: conf, reason: `${why}; resolved to the library folder ${w}` };
        }
        if (dir === "") break;
        dir = dirname(dir);
      }
      const id = ensureSyntheticWall(ctx.store, "external-packages", "external packages");
      notePackage(ctx, id, pkg, cache);
      return { kind: "wall", nodeId: id, confidence: conf, reason: why };
    },
  };
  return env;
}

/** The package.json (nearest first) that lists `pkg` in its dependencies, or null. */
function declaredDependency(fromPath: string, pkg: string, env: StrategyEnv): string | null {
  let dir = dirname(fromPath);
  for (;;) {
    const p = dir ? `${dir}/package.json` : "package.json";
    if (env.ctx.filePaths.has(p)) {
      const j = env.readJson(p);
      if (j) for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) { const d = j[k]; if (d && typeof d === "object" && pkg in (d as object)) return p; }
    }
    if (dir === "") return null;
    dir = dirname(dir);
  }
}

function notePackage(ctx: ResolveContext, wallId: string, pkg: string, cache: Map<string, unknown>): void {
  const key = `noted:${wallId}:${pkg}`;
  if (cache.has(key)) return; cache.set(key, true);
  const n = ctx.store.getNode(wallId); if (!n) return;
  const pk = ((n.meta?.packages as string[] | undefined) ?? []);
  if (!pk.includes(pkg)) { pk.push(pkg); pk.sort(); n.meta = { ...(n.meta ?? {}), packages: pk }; ctx.store.insertNode(n); }
}

/** JSON with comments and trailing commas (tsconfig.json). */
export function parseJsonc(text: string): unknown {
  let out = ""; let i = 0; const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === '"') { let j = i + 1; while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1; out += text.slice(i, j + 1); i = j + 1; continue; }
    if (ch === "/" && text[i + 1] === "/") { while (i < n && text[i] !== "\n") i++; continue; }
    if (ch === "/" && text[i + 1] === "*") { i += 2; while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++; i += 2; continue; }
    out += ch; i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

export function dirname(p: string): string { const i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i); }
function join(a: string, b: string): string { return a === "" ? b : `${a}/${b}`; }
/** Collapse `.` and `..`; null when the path climbs above the root. */
export function normalize(p: string): string | null {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { if (!out.length) return null; out.pop(); } else out.push(seg);
  }
  return out.join("/");
}
