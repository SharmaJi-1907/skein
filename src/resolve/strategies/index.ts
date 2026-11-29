import type { LocalNode, RawReference } from "../../adapters/contract.js";
import type { ImportStrategyId, LanguageSpec } from "../../adapters/generic/spec.js";
import type { Confidence } from "../../domain/kinds.js";
import type { FileInfo, Res } from "../generic.js";
import type { StrategyEnv } from "../generic-imports.js";
import type { ResolveContext } from "../types.js";
import { goScope } from "./go-packages.js";
import { rustScope } from "./rust-modules.js";
import { includeScope } from "./include.js";
import { packageScope } from "./package-directory.js";

/**
 * Scope extensions of the generic resolver (D23), one per import strategy that needs name lookup rules beyond
 * "same file, then explicit import": C++ (`include`: headers, namespaces, out-of-line members) and Java / Kotlin /
 * Scala / C# (`package-directory`: same package, wildcard and static imports, implicit `this`).
 * An extension returns a result to take over a reference, or null to let the default rules run.
 */

/** Callbacks into the default resolver rules. */
export interface ScopeApi {
  spec: LanguageSpec;
  env: StrategyEnv;
  info(path: string): FileInfo | null;
  inBases(fi: FileInfo, cls: LocalNode, member: string): Res;
  staticMember(file: string, cls: LocalNode, member: string, conf: Confidence, fi: FileInfo): Res;
  typedMember(typeName: string, member: string, what: string, fi: FileInfo): Res;
}

export type ClassHit = { kind: "class"; file: string; node: LocalNode } | { kind: "wall"; id: string };

export interface ScopeExtension {
  /** A reference (call, decorator, inherit, value) of this language; null = default rules. */
  resolve(ref: RawReference, fi: FileInfo, ctx: ResolveContext, api: ScopeApi): Res | null;
  /** `x.m()` where x is declared as `typeName`; null = default rules. Must not call api.typedMember. */
  typedMember?(typeName: string, member: string, what: string, fi: FileInfo, ctx: ResolveContext, api: ScopeApi): Res | null;
  /** A class name the default lookup (same file, explicit import) did not find. */
  resolveClass?(name: string, fi: FileInfo, ctx: ResolveContext, api: ScopeApi): ClassHit | null;
  /** Final adjustment of a result (overload sets, preprocessor conditionals). */
  adjust?(ref: RawReference, r: Res, fi: FileInfo, ctx: ResolveContext): Res;
}

export const SCOPE_EXTENSIONS: Partial<Record<ImportStrategyId, ScopeExtension>> = {
  "directory-package": goScope, // Go (go-packages.ts)
  "module-path": rustScope, // Rust (rust-modules.ts); null for other languages
  include: includeScope, // C++ (include.ts)
  "package-directory": packageScope, // Java, Kotlin, Scala, C# (package-directory.ts)
};
