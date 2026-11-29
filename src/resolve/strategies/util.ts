import { readFileSync } from "node:fs";
import type { LocalNode, RawImport, RawReference } from "../../adapters/contract.js";
import type { Confidence, GraphEdge } from "../../domain/kinds.js";
import type { ModuleTarget, StrategyEnv } from "../generic-imports.js";
import type { FileRecord } from "../types.js";

/** Types and small helpers shared by the Go / Rust / Zig scope extensions (registered in index.ts). No runtime imports of other resolver modules: no cycles. */

/** Same shape as the generic resolver's internal result. */
export type ExtRes =
  | { kind: "node"; file: string; node: LocalNode; confidence: Confidence; authority: GraphEdge["authority"]; reason: string | null }
  | { kind: "wall"; id: string; confidence: Confidence; reason: string | null }
  | { kind: "builtin" }
  | { kind: "unresolved"; reason: string };

export interface ResolverExtension {
  /** Resolve one import (instead of spec.resolve.strategy), or null to use the strategy. */
  resolveImport?(fromPath: string, imp: RawImport, env: StrategyEnv): ModuleTarget | null;
  /** Resolve one non-dynamic reference (call, value, decorator, inheritance), or null to use the generic rules. */
  resolveRef(ref: RawReference, file: FileRecord, env: StrategyEnv): ExtRes | null;
}

// ---------- shared by the extensions (kept here so no extension imports generic-imports at runtime) ----------

export function dirOf(p: string): string { const i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i); }
export function joinPath(a: string, b: string): string { return a === "" ? b : b === "" ? a : `${a}/${b}`; }
/** Collapse `.` and `..`; null when the path climbs above the root. */
export function normalizePath(p: string): string | null {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { if (!out.length) return null; out.pop(); } else out.push(seg);
  }
  return out.join("/");
}

/** Raw text of a project file (config files: go.mod, Cargo.toml), read once per run. Never used for source files. */
export function readProjectText(env: StrategyEnv, relPath: string): string | null {
  const key = `text:${relPath}`;
  if (env.cache.has(key)) return env.cache.get(key) as string | null;
  let abs = env.cache.get("ext:abs-by-rel") as Map<string, string> | undefined;
  if (!abs) { abs = new Map(env.ctx.walk.files.map((f) => [f.relPath, f.absPath])); env.cache.set("ext:abs-by-rel", abs); }
  const a = abs.get(relPath);
  let text: string | null = null;
  if (a) { try { text = readFileSync(a, "utf8"); } catch { text = null; } }
  env.cache.set(key, text);
  return text;
}

/** Per-run state of one extension, keyed by the run's ResolveContext. */
export function runState<T>(env: StrategyEnv, key: string, make: () => T): T {
  let v = env.cache.get(key) as T | undefined;
  if (v === undefined) { v = make(); env.cache.set(key, v); }
  return v;
}
