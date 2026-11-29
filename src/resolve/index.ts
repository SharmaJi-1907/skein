import type { GraphStore } from "../graph/store.js";
import type { WalkResult } from "../intake/walk.js";
import { PythonResolver } from "./python.js";
import { CResolver } from "./c.js";
import { GenericResolver } from "./generic.js";
import { addDispatchEdges } from "./dispatch.js";
import { GENERIC_LANGUAGES } from "../adapters/generic/languages/index.js";
import type { FileRecord, LanguageResolver, ResolveContext, ResolveStats } from "./types.js";

export type { FileRecord, ResolveContext, ResolveStats } from "./types.js";

/** Resolver stage driver. Imports first for every file (so bindings exist), then references. */
export function resolveAll(store: GraphStore, walk: WalkResult, files: Map<string, FileRecord>, onlyPaths?: Set<string>): Record<string, ResolveStats> {
  const ctx: ResolveContext = {
    store, walk, files,
    filePaths: new Set(walk.files.map((f) => f.relPath)),
    folderPaths: new Set(walk.folders.map((f) => f.relPath)),
    wallPaths: walk.walls.map((w) => w.relPath),
  };
  const resolvers: Record<string, LanguageResolver & { stats: ResolveStats }> = { python: new PythonResolver(), c: new CResolver() };
  // Generic tier (D23): one resolver per registered language that has files in this run, so coverage is per language.
  const present = new Set([...files.values()].map((f) => f.language));
  for (const spec of GENERIC_LANGUAGES) if (present.has(spec.language) && !resolvers[spec.language]) resolvers[spec.language] = new GenericResolver(spec);
  const targets = [...files.values()].filter((f) => !onlyPaths || onlyPaths.has(f.relPath)).sort((a, b) => (a.relPath < b.relPath ? -1 : 1));
  store.transaction(() => {
    // Bindings must exist for every file before cross-file references are resolved, so imports go first for all files.
    for (const f of [...files.values()].sort((a, b) => (a.relPath < b.relPath ? -1 : 1))) {
      const r = resolvers[f.language]; if (!r) continue;
      if (!onlyPaths || onlyPaths.has(f.relPath)) r.resolveImports(f, ctx);
      else r.resolveImports(f, ctx); // builds bindings; duplicate edges are ignored by the store (ON CONFLICT DO NOTHING)
    }
    for (const f of targets) { const r = resolvers[f.language]; if (r) r.resolveReferences(f, ctx); }
    // D25: dynamic dispatch edges from base methods to overrides, for every language, over the resolved graph
    addDispatchEdges(store);
  });
  const out: Record<string, ResolveStats> = {};
  for (const [k, r] of Object.entries(resolvers)) out[k] = r.stats;
  return out;
}
