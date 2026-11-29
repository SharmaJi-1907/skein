import type { Engine } from "./engine.js";
import type { FolderState } from "./folders.js";
import { summarize, type ImpactSummary } from "./wording.js";

/** MCP results are capped for agents (100 rows by default); the editor needs every row for counts and trees. */
const ALL = 100000;

/**
 * Engine queries shared by CodeLens, the commands and the tree view. Results are cached per folder generation (the cache
 * is dropped whenever the index or the language-server data changes), so typing never triggers engine work.
 */

export interface Unit { id: string; kind: string; name: string; qualifiedName: string; path: string; line: number; end: number }

export interface GraphNodeOut { id: string; kind: string; name: string; qualifiedName: string; anchor: { path: string; startLine: number; endLine: number } | null; meta?: Record<string, unknown> }
export interface GraphEdgeOut { id: string; kind: string; confidence: "certain" | "probable" | "unknown"; authority: string; rawTarget: string | null; reason: string | null; anchor: { path: string; startLine: number } | null }
export interface ImpactOut {
  origin: GraphNodeOut; direction: "backward" | "forward";
  hops: { node: GraphNodeOut; depth: number; via: GraphEdgeOut; pathConfidence: "certain" | "probable" }[];
  byFile: { path: string; count: number; weakest: string }[];
  frontier: GraphEdgeOut[]; depthLimitReached: boolean; maxDepth: number;
  coverage: { status: string; limitations: string[] };
}

interface CompactSlice {
  kinds: string[]; paths: string[];
  nodes: { id: string[]; kind: number[]; name: string[]; qname: string[]; path: number[]; line: number[]; end: number[]; flags: number[] };
}
const FLAG_STUB = 2;
const UNIT_KINDS = new Set(["class", "function", "method"]);

export class Queries {
  private units = new Map<string, { gen: number; p: Promise<Unit[]> }>();
  private lens = new Map<string, { gen: number; p: Promise<Map<string, ImpactSummary>> }>();
  constructor(private readonly engine: Engine) {}

  clear(f: FolderState): void {
    for (const m of [this.units, this.lens] as Map<string, unknown>[]) for (const k of [...m.keys()]) if (k.startsWith(f.root + "\0")) m.delete(k);
  }

  /** Classes, functions and methods of one file (Level 2 slice), innermost-first lookup by line. */
  fileUnits(f: FolderState, rel: string): Promise<Unit[]> {
    const key = f.root + "\0" + rel; const hit = this.units.get(key);
    if (hit && hit.gen === f.generation) return hit.p;
    const p = this.engine.call<CompactSlice>("get_view", { root: f.root, level: 2, scope: "file", focusNodeId: rel }).then((s) => {
      const out: Unit[] = [];
      const n = s.nodes;
      for (let i = 0; i < n.id.length; i++) {
        if (n.flags[i]! & FLAG_STUB) continue;
        const kind = s.kinds[n.kind[i]!]!; if (!UNIT_KINDS.has(kind)) continue;
        const pth = n.path[i]! >= 0 ? s.paths[n.path[i]!]! : ""; if (pth !== rel) continue;
        out.push({ id: n.id[i]!, kind, name: n.name[i]!, qualifiedName: n.qname[i] || n.name[i]!, path: pth, line: n.line[i]!, end: n.end[i]! });
      }
      return out.sort((a, b) => a.line - b.line);
    }).catch((e: Error & { code?: string }) => { if (e.code === "query_failed" || /not in the index|view unavailable/i.test(e.message)) return []; throw e; });
    this.units.set(key, { gen: f.generation, p });
    p.catch(() => this.units.delete(key));
    return p;
  }

  /** The innermost unit containing the 1-based line, by file + line (never by guessing from the word under the cursor). */
  async unitAt(f: FolderState, rel: string, line: number): Promise<Unit | null> {
    const us = await this.fileUnits(f, rel);
    let best: Unit | null = null;
    for (const u of us) if (u.line <= line && line <= u.end && (!best || u.end - u.line < best.end - best.line)) best = u;
    return best;
  }

  impact(f: FolderState, nodeId: string, direction: "backward" | "forward", maxDepth = 12): Promise<ImpactOut> {
    return this.engine.call<ImpactOut>(direction === "forward" ? "depends_on" : "impact_of", { root: f.root, nodeId, maxDepth, limit: ALL });
  }

  /** Dependents summary for every function/method/class of a file, computed in one batch and cached until the index changes. */
  lensSummaries(f: FolderState, rel: string, concurrency = 6): Promise<Map<string, ImpactSummary>> {
    const key = f.root + "\0" + rel; const hit = this.lens.get(key);
    if (hit && hit.gen === f.generation) return hit.p;
    const gen = f.generation;
    const p = (async () => {
      const us = (await this.fileUnits(f, rel)).slice(0, 300);
      const out = new Map<string, ImpactSummary>();
      let i = 0;
      await Promise.all(Array.from({ length: Math.min(concurrency, us.length) }, async () => {
        while (i < us.length) {
          const u = us[i++]!;
          try { const r = await this.impact(f, u.id, "backward"); out.set(u.id, summarize(r.hops, r.frontier, r.depthLimitReached)); }
          catch { /* one failing unit does not hide the others */ }
        }
      }));
      return out;
    })();
    this.lens.set(key, { gen, p });
    p.catch(() => this.lens.delete(key));
    return p;
  }
}
