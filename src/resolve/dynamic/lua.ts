import type { LocalNode, RawReference } from "../../adapters/contract.js";
import { LUA_BUILTINS } from "../../adapters/generic/languages/lua.js";
import type { ImportStrategy, ModuleTarget, StrategyEnv } from "../generic-imports.js";
import type { Res } from "../generic.js";
import type { FileRecord } from "../types.js";
import { BUILTIN, type Def, type DynamicLanguage, dirname, existing, importsOf, joinPath, memo, node, nodesOf, normalize, recording, unresolved } from "./common.js";

/**
 * Lua name lookup.
 *
 * `require("a.b")` searches package.path, which is set at runtime. Inside the project it resolves to `a/b.lua` or
 * `a/b/init.lua` under any folder; exactly one match → that file, several → unresolved (the reason names them).
 * Outside the project it is a LuaRocks module or a C library (wall). `dofile` / `loadfile` paths are relative to the
 * working directory (probable). `loadstring` / `load` run code built at runtime (unknown).
 *
 *  certain  — a function defined in this file and not reassigned (`local function f`, `function f`); `M.f()` / `M:f()`
 *             where M is a `local` table of this file and `function M.f` is defined once here; `mod.f()` where `mod`
 *             is bound by `local mod = require "x"` resolved to one file that returns a table defining f.
 *  probable — `self:m()` inside `function T:m2()` (self is whatever table the method was called on); methods reached
 *             through `setmetatable(..., {__index = Base})`; globals defined in exactly one other file.
 *  unknown  — calls on untyped locals and parameters, computed fields (`t[k]()`), several global definitions.
 */

const DYNAMIC = new Set(["loadstring", "load", "dofile", "loadfile"]);

// ---------------------------------------------------------------------------------------------------------------
// imports

function suffixIndex(env: StrategyEnv): Map<string, string[]> {
  return memo(env, "lua:suffixes", () => {
    const m = new Map<string, string[]>();
    for (const f of env.ctx.filePaths) {
      if (!f.endsWith(".lua")) continue;
      let stem = f.slice(0, -4);
      if (stem === "init" || stem.endsWith("/init")) stem = stem === "init" ? "" : stem.slice(0, -5);
      const segs = stem.split("/");
      for (let i = 0; i < segs.length; i++) {
        const key = segs.slice(i).join("/");
        if (!key) continue;
        const l = m.get(key); if (l) { if (!l.includes(f)) l.push(f); } else m.set(key, [f]);
      }
    }
    return m;
  });
}

const luaStrategy: ImportStrategy = {
  id: "module-path",
  resolve(fromPath, imp, env): ModuleTarget {
    const mod = imp.module;
    if (!mod || mod === "?") return { kind: "unresolved", reason: imp.reason ?? "the module name is computed at runtime" };
    if (imp.style === "dynamic") {
      // dofile / loadfile: a path relative to the working directory
      const hits = existing(env, [normalize(mod), normalize(joinPath(dirname(fromPath), mod))], []);
      if (hits.length === 1) return { kind: "file", relPath: hits[0]! };
      return { kind: "unresolved", reason: hits.length ? `"${mod}" depends on the working directory; it matches ${hits.join(" and ")}` : `"${mod}" was not found in the project` };
    }
    const key = mod.replace(/\./g, "/");
    const hits = suffixIndex(env).get(key) ?? [];
    if (hits.length === 1) return { kind: "file", relPath: hits[0]! };
    if (hits.length > 1) return { kind: "unresolved", reason: `require "${mod}" matches ${hits.length} project files (${hits.slice(0, 3).join(", ")}); package.path, set at runtime, decides which one loads` };
    if (LUA_BUILTINS.has(mod.split(".")[0]!)) return { kind: "wall", nodeId: env.stdlibWall(), confidence: "certain", reason: null };
    return env.externalWall(fromPath, mod.split(".")[0]!, mod);
  },
};

// ---------------------------------------------------------------------------------------------------------------
// references

interface Index { globals: Map<string, Def[]>; members: Map<string, Def[]> }

function index(env: StrategyEnv): Index {
  return memo(env, "lua:index", () => {
    const ix: Index = { globals: new Map(), members: new Map() };
    const push = (m: Map<string, Def[]>, k: string, d: Def) => { const l = m.get(k); if (l) l.push(d); else m.set(k, [d]); };
    for (const f of [...env.ctx.files.values()].sort((a, b) => (a.relPath < b.relPath ? -1 : 1))) {
      if (f.language !== "lua") continue;
      const localTables = new Set(f.result.nodes.filter((n) => n.kind === "global").map((n) => n.name));
      for (const n of f.result.nodes) {
        if (n.kind === "function" && n.parentQualifiedName === null && !n.meta?.local && !n.meta?.reassigned) push(ix.globals, n.name, { file: f.relPath, node: n });
        // members of global tables (not of `local` tables of that file): visible from other files
        if (n.kind === "method" && n.parentQualifiedName && !localTables.has(n.parentQualifiedName.split(".")[0]!)) push(ix.members, n.qualifiedName, { file: f.relPath, node: n });
      }
    }
    return ix;
  });
}

class LuaResolver {
  readonly ix: Index;
  constructor(readonly env: StrategyEnv, readonly file: FileRecord) { this.ix = index(env); }
  get nodes(): Map<string, LocalNode> { return nodesOf(this.env, this.file.relPath); }

  binding(name: string): ModuleTarget | null {
    for (const { imp, target } of importsOf(this.file.relPath, this.env)) if (imp.aliases[name] !== undefined && !imp.conditional) return target;
    return null;
  }

  /** The table a file returns (`return M`), as a node of that file. */
  returned(file: string): LocalNode | null {
    const nodes = nodesOf(this.env, file);
    for (const n of nodes.values()) if ((n.meta?.exportedAs as string[] | undefined)?.includes("default")) return n;
    return null;
  }

  /** Tables `t` falls back to through setmetatable(..., {__index = Base}) in this file. */
  bases(table: string): string[] {
    return this.file.result.references.filter((r) => r.kind === "inherit" && r.fromQualifiedName === table).map((r) => r.target);
  }

  /** `t.m` in this file, then through its metatable bases (probable). */
  /** `M.f` paths this file assigns a value other than a function definition (`M.f = nil`, `M.f = M.f or g`). */
  get overwritten(): Set<string> {
    return memo(this.env, `lua:written:${this.file.relPath}`, () => new Set(this.file.result.references.filter((r) => r.kind === "write_global").map((r) => r.target)));
  }

  member(table: string, m: string, certainOk: boolean, why: string, seen = new Set<string>()): Res {
    const own = this.nodes.get(`${table}.${m}`);
    if (own && (own.kind === "method" || own.kind === "function")) {
      if (this.overwritten.has(`${table}.${m}`)) return node({ file: this.file.relPath, node: own }, "probable", `${table}.${m} is also assigned another value in this file (e.g. ${table}.${m} = nil or a wrapper); which value it holds depends on execution order`);
      return node({ file: this.file.relPath, node: own }, certainOk ? "certain" : "probable", why);
    }
    seen.add(table);
    for (const b of this.bases(table)) {
      if (seen.has(b)) continue;
      const r = this.member(b, m, false, `'${m}' is not defined on ${table}; found on ${b}, which ${table} falls back to through a metatable __index (the table may also get the field at runtime)`, seen);
      if (r.kind === "node") return r;
    }
    const g = this.ix.members.get(`${table}.${m}`) ?? [];
    if (g.length === 1 && g[0]!.file !== this.file.relPath) return node(g[0]!, "probable", `${table} is a global table; '${m}' is defined on it only in ${g[0]!.file}`);
    return unresolved(`table ${table} has no field '${m}' defined as a function in the project; it may be set at runtime`);
  }

  resolve(ref: RawReference): Res {
    const parts = ref.target.split(".");
    const head = parts[0]!;
    const from = ref.fromQualifiedName;
    if (ref.kind === "inherit") {
      const top = this.nodes.get(head);
      if (top && parts.length === 1) return node({ file: this.file.relPath, node: top }, "probable", `${from} falls back to ${head} through a metatable __index; the metatable can change at runtime`);
      const b = this.binding(head);
      if (b?.kind === "file") { const r = this.returned(b.relPath); if (r) return node({ file: b.relPath, node: r }, "probable", `${from} falls back to the module returned by ${b.relPath} through a metatable __index`); }
      return unresolved(`${head} is not a table defined in this file`);
    }
    if (DYNAMIC.has(head) && parts.length === 1) return unresolved(`${head} runs code chosen at runtime`);
    if (ref.receiver === "self") {
      const unit = this.nodes.get(from);
      const owner = unit?.parentQualifiedName;
      if (!unit || unit.kind !== "method" || unit.meta?.static || !owner) return unresolved("'self' here is an ordinary variable (the function is not defined with ':'), so its value is decided at runtime");
      if (parts.length !== 2) return unresolved(`'${parts.slice(1).join(".")}' is nested too deep on self to resolve from source`);
      return this.member(owner, parts[1]!, false, `self is the table ${owner}:${unit.name} was called on; an object whose metatable chain overrides '${parts[1]}' may run instead`);
    }
    if (ref.localHead) return unresolved(parts.length === 1 ? `'${head}' is a local or parameter; the function it holds is decided at runtime` : `'${head}' is a local or parameter with no known table; '${parts.slice(1).join(".")}' cannot be resolved from source`);
    // a function nested in an enclosing function (`local function helper` inside it)
    if (from !== "<module>") {
      const chain = from.split(".");
      for (let i = chain.length; i >= 1; i--) {
        const cand = this.nodes.get(`${chain.slice(0, i).join(".")}.${head}`);
        if (cand && (cand.kind === "function" || cand.kind === "method") && cand.parentQualifiedName === chain.slice(0, i).join(".") && this.nodes.get(chain.slice(0, i).join("."))?.kind !== "global") {
          if (parts.length === 1) return node({ file: this.file.relPath, node: cand }, cand.meta?.reassigned ? "probable" : "certain", "the nested function may be reassigned");
        }
      }
    }
    // an alias of a standard-library or host table (`local api = vim.api`)
    const alias = this.binding(head);
    if (alias?.kind === "wall") return { kind: "wall", id: alias.nodeId, confidence: "probable", reason: alias.reason ?? `'${head}' is bound to a module or table outside the project (a LuaRocks module, the standard library or the host runtime such as vim or ngx)` };
    // a definition of this file
    const top = this.nodes.get(head);
    if (top && top.parentQualifiedName === null) {
      if (top.meta?.reassigned) return unresolved(`'${head}' is reassigned in this file; which value it holds depends on execution order`);
      if (parts.length === 1) return top.kind === "function" ? node({ file: this.file.relPath, node: top }, "certain", null) : unresolved(`'${head}' is a variable; the function it holds is decided at runtime`);
      if (parts.length === 2) return this.member(head, parts[1]!, top.kind === "global", `${head} is a table of this file`);
      return unresolved(`'${parts.join(".")}' is nested too deep to resolve from source`);
    }
    // a table defined with `function T.f` but never declared local here (a global table of this file)
    if (parts.length === 2 && this.nodes.get(`${head}.${parts[1]}`)) return this.member(head, parts[1]!, false, `${head} is a global table; another file may replace '${parts[1]}'`);
    // a require binding
    const b = this.binding(head);
    if (b) {
      if (b.kind === "wall") return { kind: "wall", id: b.nodeId, confidence: b.confidence === "certain" ? "certain" : "probable", reason: b.reason ?? `'${head}' is a module from outside the project` };
      if (b.kind !== "file") return unresolved(`'${head}' is bound to a module that could not be resolved`);
      const ret = this.returned(b.relPath);
      if (!ret) return unresolved(`${b.relPath} does not return a table or function defined in that file (it returns an expression); what require gives back is decided at runtime`);
      if (parts.length === 1) return ret.kind === "function" ? node({ file: b.relPath, node: ret }, "certain", null) : unresolved(`${b.relPath} returns a table, not a function`);
      if (parts.length === 2) {
        const n = nodesOf(this.env, b.relPath).get(`${ret.name}.${parts[1]}`);
        if (n && (n.kind === "method" || n.kind === "function")) {
          const written = (this.env.ctx.files.get(b.relPath)?.result.references ?? []).some((r) => r.kind === "write_global" && r.target === `${ret.name}.${parts[1]}`);
          if (written) return node({ file: b.relPath, node: n }, "probable", `${b.relPath} also assigns ${ret.name}.${parts[1]} another value (e.g. nil or a wrapper); which value the module exposes depends on execution order`);
          if (ret.meta?.reassigned) return node({ file: b.relPath, node: n }, "probable", `${b.relPath} reassigns ${ret.name} before returning it (e.g. ${ret.name} = wrap(${ret.name})), so the returned '${parts[1]}' may be a wrapped version of this function`);
          return node({ file: b.relPath, node: n }, "certain", null);
        }
        return unresolved(`the module returned by ${b.relPath} (${ret.name}) has no function '${parts[1]}' defined in source`);
      }
      return unresolved(`'${parts.join(".")}' is nested too deep to resolve from source`);
    }
    if (LUA_BUILTINS.has(head)) return BUILTIN;
    // globals shared across files
    if (parts.length === 1) {
      const g = this.ix.globals.get(head) ?? [];
      if (g.length === 1) return node(g[0]!, "probable", `'${head}' is a global; it is not defined in this file and the only global definition in the project is in ${g[0]!.file}`);
      if (g.length > 1) return unresolved(`global '${head}' is defined in ${g.length} files (${g.slice(0, 3).map((d) => d.file).join(", ")}); the last one loaded wins`);
      return unresolved(`'${head}' is not defined in the project (a global set at runtime or by the host program)`);
    }
    if (parts.length === 2) {
      const g = this.ix.members.get(`${head}.${parts[1]}`) ?? [];
      if (g.length === 1) return node(g[0]!, "probable", `${head} is a global table; '${parts[1]}' is defined on it only in ${g[0]!.file}`);
    }
    return unresolved(`'${head}' is not defined in this file or required; '${parts.slice(1).join(".")}' cannot be resolved from source`);
  }
}

export const luaLanguage: DynamicLanguage = {
  strategy: recording(luaStrategy),
  resolveRef(ref, file, env) {
    let r = env.cache.get(`lua:res:${file.relPath}`) as LuaResolver | undefined;
    if (!r || r.file !== file) { r = new LuaResolver(env, file); env.cache.set(`lua:res:${file.relPath}`, r); }
    return r.resolve(ref);
  },
};
