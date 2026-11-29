import { readFileSync } from "node:fs";
import type { LocalNode, RawImport, RawReference } from "../../adapters/contract.js";
import type { Confidence } from "../../domain/kinds.js";
import { ensureSyntheticWall, fileNodeId } from "../../graph/build.js";
import type { ImportStrategy, ModuleTarget, StrategyEnv } from "../generic-imports.js";
import type { Res } from "../generic.js";
import type { FileRecord } from "../types.js";

/**
 * Shared plumbing for the dynamic languages of the generic tier (Ruby, PHP, Lua, shell).
 *
 * These languages have no static types and resolve most names at runtime (global constants, load paths, `send`,
 * metatables, `source "$x"`). Each one gets an import strategy and a reference resolver here; the generic resolver
 * (src/resolve/generic.ts) still emits every edge and applies the bookkeeping (walls once per unit, builtins counted).
 * The rule everywhere: `certain` only when the syntax alone fixes the target; `probable` with a sentence when the link
 * rests on a load path, a working directory, a mixin/base class, or a name that is unique in the project; else `unknown`.
 */

export interface Def { file: string; node: LocalNode }

export interface DynamicLanguage {
  strategy: ImportStrategy;
  resolveRef(ref: RawReference, file: FileRecord, env: StrategyEnv): Res;
}

export interface ResolvedImport { imp: RawImport; target: ModuleTarget }

/** Wrap a strategy so every resolved import is remembered per file (bindings for the reference stage). */
export function recording(inner: ImportStrategy): ImportStrategy {
  return {
    id: inner.id,
    resolve(fromPath, imp, env) {
      const target = inner.resolve(fromPath, imp, env);
      const key = `dyn:imports:${fromPath}`;
      let list = env.cache.get(key) as ResolvedImport[] | undefined;
      if (!list) { list = []; env.cache.set(key, list); }
      if (!list.some((x) => x.imp === imp)) list.push({ imp, target });
      return target;
    },
  };
}

export function importsOf(file: string, env: StrategyEnv): ResolvedImport[] {
  return (env.cache.get(`dyn:imports:${file}`) as ResolvedImport[] | undefined) ?? [];
}

/** Per-run memo. */
export function memo<T>(env: StrategyEnv, key: string, make: () => T): T {
  if (env.cache.has(key)) return env.cache.get(key) as T;
  const v = make(); env.cache.set(key, v); return v;
}

export const node = (d: Def, confidence: Confidence, reason: string | null): Res =>
  ({ kind: "node", file: d.file, node: d.node, confidence, authority: confidence === "certain" ? "static-syntax" : "static-inference", reason: confidence === "certain" ? null : reason });
export const unresolved = (reason: string): Res => ({ kind: "unresolved", reason });
export const BUILTIN: Res = { kind: "builtin" };

export function externalWall(env: StrategyEnv, reason: string): Res {
  return { kind: "wall", id: ensureSyntheticWall(env.ctx.store, "external-packages", "external packages"), confidence: "probable", reason };
}
export function stdlibWall(env: StrategyEnv, reason: string): Res {
  return { kind: "wall", id: env.stdlibWall(), confidence: "probable", reason };
}

/** The node id that stands for running a whole file: its module code, else the file itself. */
export function moduleCodeId(env: StrategyEnv, path: string): string {
  return env.ctx.files.get(path)?.unitIds.get("<module>") ?? fileNodeId(path);
}

export function nodesOf(env: StrategyEnv, path: string): Map<string, LocalNode> {
  return memo(env, `dyn:nodes:${path}`, () => {
    const m = new Map<string, LocalNode>();
    for (const n of env.ctx.files.get(path)?.result.nodes ?? []) if (!m.has(n.qualifiedName)) m.set(n.qualifiedName, n);
    return m;
  });
}

/** Nearest enclosing class-like node of a unit (the unit itself when it is one). */
export function enclosingClass(nodes: Map<string, LocalNode>, qn: string): LocalNode | null {
  if (qn === "<module>") return null;
  const parts = qn.split(".");
  for (let i = parts.length; i >= 1; i--) {
    const n = nodes.get(parts.slice(0, i).join("."));
    if (n?.kind === "class") return n;
  }
  return null;
}

export function dirname(p: string): string { const i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i); }
export function joinPath(a: string, b: string): string { return a === "" ? b : `${a}/${b}`; }
export function normalize(p: string): string | null {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { if (!out.length) return null; out.pop(); } else out.push(seg);
  }
  return out.join("/");
}

/** Distinct existing project files among candidate paths (each tried as is and with the extensions). */
export function existing(env: StrategyEnv, cands: (string | null)[], exts: string[]): string[] {
  const out: string[] = [];
  for (const c of cands) {
    if (c === null || c === "") continue;
    for (const e of ["", ...exts]) { const p = c + e; if (env.ctx.filePaths.has(p) && !out.includes(p)) { out.push(p); break; } }
  }
  return out;
}

export function plural(n: number, w: string): string { return `${n} ${w}${n === 1 ? "" : "s"}`; }

/**
 * Text of a project manifest that no adapter parses (Gemfile, *.gemspec), read once per run. Only own-code files the
 * walk listed can be read (never anything inside a wall); null when absent or unreadable.
 */
export function readProjectText(env: StrategyEnv, rel: string): string | null {
  return memo(env, `dyn:text:${rel}`, () => {
    if (!env.ctx.filePaths.has(rel)) return null;
    const abs = env.ctx.walk.files.find((w) => w.relPath === rel)?.absPath;
    if (!abs) return null;
    try { return readFileSync(abs, "utf8"); } catch { return null; }
  });
}
