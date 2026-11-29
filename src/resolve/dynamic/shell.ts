import type { RawReference } from "../../adapters/contract.js";
import { SHELL_BUILTINS } from "../../adapters/generic/languages/shell.js";
import type { ImportStrategy, ModuleTarget, StrategyEnv } from "../generic-imports.js";
import type { Res } from "../generic.js";
import type { FileRecord } from "../types.js";
import { BUILTIN, type Def, type DynamicLanguage, dirname, existing, importsOf, joinPath, memo, moduleCodeId, node, nodesOf, normalize, recording, unresolved } from "./common.js";

/**
 * Shell name lookup.
 *
 *  - `source x` / `. x`: the path is relative to the working directory at run time (bash also searches PATH). It
 *    resolves when exactly one of <script folder>/x and <project root>/x exists; the import is probable.
 *  - A command named like a function of this file → certain. Defined in exactly one file this script sources →
 *    probable. Not a function anywhere it can see → an external command: skipped and counted, never an edge
 *    (unless the script also sources a file through a variable path and the project defines a function of that name:
 *    then unknown, because that function may be the one that runs).
 *  - `./scripts/build.sh`, `bash tools/x.sh`, `python tools/y.py`: a calls edge to that file's module code, probable.
 */

const sourceStrategy: ImportStrategy = {
  id: "module-path",
  resolve(fromPath, imp, env): ModuleTarget {
    const mod = imp.module;
    if (!mod || mod === "?") return { kind: "unresolved", reason: imp.reason ?? "the sourced path is computed at runtime" };
    if (mod.startsWith("/") || mod.startsWith("~")) return { kind: "unresolved", reason: `"${mod}" is an absolute path on the machine that runs the script, outside the project` };
    const hits = existing(env, [normalize(joinPath(dirname(fromPath), mod)), normalize(mod)], []);
    if (hits.length === 1) return { kind: "file", relPath: hits[0]! };
    if (hits.length > 1) return { kind: "unresolved", reason: `"${mod}" depends on the working directory; it matches ${hits.join(" and ")}` };
    return { kind: "unresolved", reason: `"${mod}" was not found next to ${fromPath} or at the project root` };
  },
};

function functionsByName(env: StrategyEnv): Map<string, Def[]> {
  return memo(env, "shell:fns", () => {
    const m = new Map<string, Def[]>();
    for (const f of env.ctx.files.values()) {
      if (f.language !== "shell") continue;
      for (const n of f.result.nodes) if (n.kind === "function" && n.parentQualifiedName === null) { const l = m.get(n.name); if (l) l.push({ file: f.relPath, node: n }); else m.set(n.name, [{ file: f.relPath, node: n }]); }
    }
    return m;
  });
}

function resolveShell(ref: RawReference, file: FileRecord, env: StrategyEnv): Res {
  const t = ref.target;
  // a script run by path
  const sp = /^(?:(\S+) )?(\S*\/\S*|\S+\.(?:sh|bash|zsh|py|js|mjs|ts|rb|pl|php|lua))$/.exec(t);
  if (sp && (sp[1] || t.includes("/"))) {
    const p = sp[2]!;
    if (p.startsWith("/") || p.startsWith("~")) return BUILTIN; // a program installed on the machine, not project code
    const hits = existing(env, [normalize(joinPath(dirname(file.relPath), p)), normalize(p)], []);
    if (hits.length === 1) return { kind: "wall", id: moduleCodeId(env, hits[0]!), confidence: "probable", reason: `runs ${hits[0]}; the path is relative to the working directory at run time, assumed to be the script's folder or the project root` };
    if (hits.length > 1) return unresolved(`'${p}' depends on the working directory; it matches ${hits.join(" and ")}`);
    return unresolved(`script '${p}' is not in the project`);
  }
  if (t === "eval") return unresolved("eval runs a command string built at runtime; what it calls cannot be known from source");
  const nodes = nodesOf(env, file.relPath);
  const own = nodes.get(t);
  if (own && own.kind === "function") {
    const redefined = file.result.references.some((r) => r.kind === "write_global" && r.target === t);
    if (redefined) return node({ file: file.relPath, node: own }, "probable", `'${t}' is defined more than once in this file; the definition in force depends on which one ran last`);
    // top-level code runs in order: before its definition the name is not yet a function (an external command of that name would run)
    if (ref.fromQualifiedName === "<module>" && ref.form !== "value" && own.startLine > ref.line) return unresolved(`'${t}' is called at line ${ref.line}, before its definition at line ${own.startLine}; at that point it is not yet a function, so a command of that name (if any) runs instead`);
    return node({ file: file.relPath, node: own }, "certain", null);
  }
  // a function defined inside another function: it exists only after the outer one has run
  const nested = [...nodes.values()].filter((n) => n.kind === "function" && n.name === t && n.parentQualifiedName !== null);
  if (nested.length === 1) return node({ file: file.relPath, node: nested[0]! }, "probable", `'${t}' is defined inside ${nested[0]!.parentQualifiedName}; it exists only after that function has run`);
  const fns = functionsByName(env).get(t) ?? [];
  const sourced = new Set<string>(); let dynamicSource = false;
  for (const { target } of importsOf(file.relPath, env)) { if (target.kind === "file") sourced.add(target.relPath); else dynamicSource = true; }
  const viaSource = fns.filter((d) => sourced.has(d.file));
  if (viaSource.length === 1) return node(viaSource[0]!, "probable", `defined in ${viaSource[0]!.file}, which this script sources by a path relative to the working directory`);
  if (viaSource.length > 1) return unresolved(`'${t}' is defined in ${viaSource.length} sourced files; the one sourced last wins`);
  // not defined here or in a sourced file, but the project defines it: this script is probably sourced by (or sources
  // through a variable path) a script that defines it — the plugin pattern. One definition → probable, several → unknown.
  if (fns.length === 1 && !SHELL_BUILTINS.has(t)) return node(fns[0]!, "probable", `'${t}' is not defined in this script or a file it sources by a literal path; the only function of that name in the project is in ${fns[0]!.file} (this script is probably sourced by it, or sources it through a variable path)`);
  if (fns.length > 1) return unresolved(`'${t}' is not defined here; the project defines it in ${fns.length} files (${fns.map((d) => d.file).slice(0, 3).join(", ")}), so which one runs depends on what was sourced`);
  if (ref.form === "value") return unresolved(`'${t}' is not a function of this script`);
  if (SHELL_BUILTINS.has(t)) return BUILTIN;
  return BUILTIN; // an external command (ls, git, curl, ...): not project code
}

export const shellLanguage: DynamicLanguage = {
  strategy: recording(sourceStrategy),
  resolveRef: (ref, file, env) => resolveShell(ref, file, env),
};
