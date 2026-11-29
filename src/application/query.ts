import { promises as fs } from "node:fs";
import * as path from "node:path";
import { GraphStore, DEFAULT_BUDGET, type CompactSlice, type ImpactResult } from "../graph/store.js";
import type { Confidence, Fact, GraphEdge, GraphNode } from "../domain/kinds.js";
import { atLeast } from "../domain/confidence.js";
import { indexPathFor } from "./paths.js";

/** Read side. Every function here shapes store results into the contracts in src/contracts. */

export async function openIndex(root: string): Promise<GraphStore> {
  const abs = path.resolve(root);
  const st = await fs.stat(abs).catch(() => null);
  const file = st?.isFile() ? indexPathFor(abs, { external: true }) : indexPathFor(abs);
  const exists = await fs.stat(file).catch(() => null);
  if (!exists) throw new Error(`no index for ${abs}; run index_workspace (CLI: skein index "${abs}") first`);
  const store = await GraphStore.open(file);
  // A folder's index must have been built for this folder by Skein on this machine; one that names another root was
  // copied in (for example committed to the repository) and its rows cannot be trusted.
  const built = store.getMeta("root");
  if (!st?.isFile() && built !== null && built !== abs) {
    store.close();
    throw new Error(`no index for ${abs} (the index found there was built for another folder); run index_workspace (CLI: skein index "${abs}") first`);
  }
  return store;
}

export interface Coverage { status: "complete" | "partial" | "unknown"; limitations: string[] }

export function impactReport(store: GraphStore, nodeId: string, direction: "backward" | "forward", maxDepth = 12, minConfidence?: "certain" | "probable") {
  const node = store.getNode(nodeId);
  if (!node) return null;
  if (node.isWall) return { refused: `'${node.name}' is a library wall. Walls have no internals, so impact cannot be computed through them.` } as const;
  const r: ImpactResult = store.impact(nodeId, direction, maxDepth)!;
  let hops = r.hops;
  if (minConfidence) hops = hops.filter((h) => atLeast(h.pathConfidence, minConfidence));
  const byDepth = new Map<number, number>();
  const byFile = new Map<string, { count: number; weakest: Confidence }>();
  for (const h of hops) {
    byDepth.set(h.depth, (byDepth.get(h.depth) ?? 0) + 1);
    const p = h.node.anchor?.path ?? "<none>";
    const e = byFile.get(p) ?? { count: 0, weakest: "certain" as Confidence };
    e.count++; if (h.pathConfidence === "probable") e.weakest = "probable";
    byFile.set(p, e);
  }
  const limitations: string[] = [];
  if (r.frontier.length) limitations.push(`${r.frontier.length} unresolved edge(s) near this node may hide further ${direction === "backward" ? "dependents" : "dependencies"}`);
  if (r.depthLimitReached) limitations.push(`stopped at depth ${maxDepth}; deeper impact was not explored`);
  if (hops.some((h) => h.pathConfidence === "probable")) limitations.push("some paths pass through a probable edge; treat those results as likely, not certain");
  if (direction === "backward" && node.language === "python" && (node.kind === "function" || node.kind === "method" || node.kind === "class"))
    limitations.push("code that passes this as a value (a callback, a Django urls.py view, add_url_rule view_func) is not tracked; only calls, decorators and inheritance are");
  return {
    origin: node, direction, hops,
    byDepth: [...byDepth.entries()].sort((a, b) => a[0] - b[0]).map(([depth, count]) => ({ depth, count })),
    byFile: [...byFile.entries()].sort((a, b) => b[1].count - a[1].count).map(([p, e]) => ({ path: p, count: e.count, weakest: e.weakest })),
    frontier: r.frontier, depthLimitReached: r.depthLimitReached, maxDepth,
    coverage: { status: (r.frontier.length || r.depthLimitReached ? "partial" : "complete") as Coverage["status"], limitations },
  };
}

export async function nodeDetail(store: GraphStore, root: string, nodeId: string, includeSource = false) {
  const node = store.getNode(nodeId);
  if (!node) return null;
  const outgoing = store.edgesFrom(nodeId).filter((e) => e.kind !== "contains");
  const incoming = store.edgesTo(nodeId).filter((e) => e.kind !== "contains");
  const children = store.children(nodeId);
  const parent = node.parentId ? store.getNode(node.parentId) : null;
  const named = (edges: GraphEdge[], side: "source" | "target") => edges.map((e) => {
    const other = side === "source" ? store.getNode(e.sourceId) : (e.targetId ? store.getNode(e.targetId) : null);
    return { edge: e, other: other ? summary(other) : null };
  });
  let source: { path: string; startLine: number; endLine: number; text: string } | null = null;
  if (includeSource && node.anchor && node.kind !== "folder" && node.kind !== "library_wall" && !node.anchor.path.startsWith("<")) {
    try {
      // The anchor comes from the index, which may be a crafted `.skein/index.db` shipped inside the workspace: read only
      // files that really are inside the root (after resolving `..` and symbolic links).
      const base = await fs.realpath(root);
      const file = await fs.realpath(path.resolve(base, node.anchor.path));
      if (file !== base && !file.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) throw new Error("outside the workspace");
      const text = await fs.readFile(file, "utf8");
      const lines = text.split("\n");
      const s = Math.max(1, node.anchor.startLine); const e = Math.min(lines.length, Math.max(s, node.anchor.endLine));
      source = { path: node.anchor.path, startLine: s, endLine: e, text: lines.slice(s - 1, e).join("\n") };
    } catch { source = null; }
  }
  return { node, parent: parent ? summary(parent) : null, children: children.map(summary), outgoing: named(outgoing, "target"), incoming: named(incoming, "source"), source };
}

/**
 * The folder source text is read from. For a folder this is the folder the caller named, never the `root` stored in the
 * index (the index can come from the workspace itself). For a zip the index lives outside the workspace, so its stored
 * extraction folder is used.
 */
export async function sourceRoot(store: GraphStore, root: string): Promise<string> {
  const abs = path.resolve(root);
  const st = await fs.stat(abs).catch(() => null);
  return st?.isFile() ? (store.getMeta("root") ?? abs) : abs;
}

export function explainEdge(store: GraphStore, edgeId: string) {
  const e = store.getEdge(edgeId);
  if (!e) return null;
  const source = store.getNode(e.sourceId);
  const target = e.targetId ? store.getNode(e.targetId) : null;
  const how: Record<GraphEdge["authority"], string> = {
    structure: "found by walking the folder tree",
    "static-syntax": "directly visible in the parse tree of the source file",
    "static-inference": "resolved by Skein's own resolver by following imports, scopes or class bases",
    lsp: "reported by the language server running in the editor",
    "identifier-match": "two pieces of code share a literal identifier (route, topic, key); nothing in the syntax links them",
    "user-assertion": "stated by the user",
  };
  const why: Record<Confidence, string> = {
    certain: "the target was located unambiguously",
    probable: e.reason ?? "the link rests on an assumption that usually holds",
    unknown: e.reason ?? "the target could not be determined from source",
  };
  return { edge: e, source: source ? summary(source) : null, target: target ? summary(target) : null, how: how[e.authority], why: why[e.confidence], conditional: e.conditional ? "this code is inside a conditional block (if, try, or preprocessor branch)" : null };
}

export function summary(n: GraphNode) {
  return { id: n.id, kind: n.kind, name: n.name, qualifiedName: n.qualifiedName, path: n.anchor?.path ?? null, line: n.anchor?.startLine ?? null, language: n.language };
}

export function findSymbol(store: GraphStore, query: string, kind?: GraphNode["kind"], limit = 50) {
  let nodes = store.searchNodes(query, limit * 2);
  if (kind) nodes = nodes.filter((n) => n.kind === kind);
  return nodes.slice(0, limit).map(summary);
}

export function groupedFacts(store: GraphStore): Record<string, Fact[]> {
  const out: Record<string, Fact[]> = {};
  for (const f of store.listFacts()) (out[f.category] ??= []).push(f);
  return out;
}

export function factsMarkdown(store: GraphStore, root: string): string {
  const g = groupedFacts(store);
  const lines: string[] = [`# Skein project facts`, ``, `Workspace: \`${root}\`  `, `Indexed: ${store.getMeta("indexed_at") ?? "unknown"}`, ``];
  const section = (title: string, cat: string, fmt: (f: Fact) => string) => {
    const rows = g[cat]; if (!rows || rows.length === 0) { lines.push(`## ${title}`, ``, `_Nothing found._`, ``); return; }
    lines.push(`## ${title}`, ``); for (const f of rows) lines.push(fmt(f)); lines.push(``);
  };
  section("Size", "size", (f) => `- ${f.key.replace(/_/g, " ")}: ${f.value}`);
  section("Languages", "languages", (f) => { try { const v = JSON.parse(f.value) as { files: number; lines: number; share: number }; return `- **${f.key}**: ${v.files} files, ${v.lines} lines (${v.share}% of bytes)`; } catch { return `- ${f.key}: ${f.value}`; } });
  section("Manifests", "manifests", (f) => `- \`${f.key}\` — ${f.value}`);
  section("Dependencies declared", "dependencies", (f) => `- ${f.value}${f.path ? ` (${f.path})` : ""}`);
  section("Build and configuration", "build", (f) => `- \`${f.key}\` — ${f.value}`);
  section("Environments", "environments", (f) => `- \`${f.key}\` — ${f.value}`);
  section("Docker", "docker", (f) => `- ${f.key}: ${f.value}${f.path ? ` (${f.path}${f.line ? `:${f.line}` : ""})` : ""}`);
  section("Git", "git", (f) => `- ${f.key}: ${f.value}`);
  section("Entry points", "entry_points", (f) => `- ${f.key}: \`${f.value}\`${f.path && f.line ? ` (${f.path}:${f.line})` : ""}`);
  section("Exit points (outbound calls with no matching provider in the project)", "exit_points", (f) => `- ${f.key}: \`${f.value}\`${f.path && f.line ? ` (${f.path}:${f.line})` : ""}`);
  section("Configuration keys read but defined nowhere in the project", "config_undefined", (f) => `- \`${f.key}\` — ${f.value}${f.path && f.line ? ` (${f.path}:${f.line})` : ""}`);
  section("Tables used with no definition in the project", "database_tables", (f) => `- \`${f.key}\` — ${f.value}${f.path && f.line ? ` (${f.path}:${f.line})` : ""}`);
  section("Dynamic identifiers (built at runtime; links through them could not be checked)", "dynamic_identifiers", (f) => `- ${f.key}: \`${f.value}\`${f.path && f.line ? ` (${f.path}:${f.line})` : ""}`);
  section("AI usage detected in the analysed code", "ai_usage", (f) => `- ${f.key} (${f.value}) at ${f.path}:${f.line}`);
  section("Library walls", "walls", (f) => `- \`${f.key}\` — ${f.value}`);
  section("Resolution coverage", "coverage", (f) => { try { const v = JSON.parse(f.value) as Record<string, number>; return f.key === "bridges" ? `- bridges: ${v.edges} matched, ${v.providers} providers, ${v.consumers} consumers, ${v.unmatched} unmatched` : `- ${f.key}: ${v.edges} edges, ${v.certain} certain, ${v.probable} probable, ${v.unknown} unknown (${v.unknownShare}%)`; } catch { return `- ${f.key}: ${f.value}`; } });
  const failures = store.listFailures();
  lines.push(`## Files not fully analysed`, ``);
  if (!failures.length) lines.push(`_None._`, ``);
  else for (const f of failures) lines.push(`- \`${f.path}\`${f.line ? `:${f.line}` : ""} — ${f.severity}: ${f.reason}`);
  lines.push(``, `_Skein finds most links and marks the ones it is unsure about. It does not claim to find all of them._`, ``);
  return lines.join("\n");
}

export function listBridges(store: GraphStore, kind?: string, framework?: string) {
  const fw = framework?.toLowerCase();
  const edges = store.edgesByKind("bridges_to", 100000).filter((e) => (!kind || (e.meta?.bridge as string | undefined) === kind)
    && (!fw || String(e.meta?.framework ?? "").toLowerCase().includes(fw) || String(e.meta?.consumerFramework ?? "").toLowerCase().includes(fw)));
  return edges.map((e) => ({ edge: e, source: summary(store.getNode(e.sourceId)!), target: e.targetId ? summary(store.getNode(e.targetId)!) : null }));
}

/** Bridge sides with no partner (entry/exit facts written by the bridge stage) and identifiers built at runtime. */
export function bridgeSides(store: GraphStore, kind?: string, which: "unmatched" | "dynamic" = "unmatched") {
  const isBridge = (f: Fact) => /^(http |ros |queue )/.test(f.key) || f.category === "config_undefined" || f.category === "database_tables";
  const rows = which === "dynamic" ? store.listFacts("dynamic_identifiers") : [...store.listFacts("entry_points"), ...store.listFacts("exit_points"), ...store.listFacts("config_undefined"), ...store.listFacts("database_tables")].filter(isBridge);
  const kindOf = (f: Fact) => f.category === "config_undefined" ? "config" : f.category === "database_tables" ? "db" : f.key.split(" ")[0];
  return rows.filter((f) => !kind || kindOf(f) === kind).map((f) => ({ side: f.category === "entry_points" ? "provider" : f.category === "exit_points" || f.category === "config_undefined" || f.category === "database_tables" ? "consumer" : (f.key.split(" ")[1] ?? ""), key: f.key, value: f.value, path: f.path, line: f.line }));
}

export function viewSlice(store: GraphStore, level: 1 | 2, focusNodeId?: string, expandFolders: string[] = []) {
  if (level === 1) {
    const v = store.viewLevel1(new Set(expandFolders));
    return { ...v, coverage: { status: "complete" as const, limitations: ["edges between collapsed folders are aggregated; expand a folder to see file-level links"] } };
  }
  if (!focusNodeId) return null;
  const v = store.viewLevel2(focusNodeId);
  if (!v) return null;
  return { ...v, coverage: { status: "complete" as const, limitations: v.edges.some((e) => e.confidence === "unknown") ? ["unknown edges are shown as dangling stubs"] : [] } };
}

// ----- viewer scopes (D24): compact slices over the same store -----

export type ViewScope = "overview" | "symbols" | "file";
export interface GraphSliceOptions { scope: ViewScope; focus?: string | undefined; folder?: string | undefined; expandFolders?: string[] | undefined; maxFiles?: number | undefined; maxSymbols?: number | undefined; maxEdges?: number | undefined }
/** Layout levels in the layout table: the overview and symbols scopes share one project layout (folders, files, walls); Level 2 keeps its own. */
export const LAYOUT_LEVEL = { project: 1, file: 2 } as const;

/**
 * The slice the viewer draws for a scope, in the compact columnar format (see CompactSlice in graph/store.ts), with
 * entry points resolved to node ids, the saved layout when there is one, and coverage. Symbols above budget fall back
 * to the overview with a notice; the overview above budget collapses folders (scope "folders").
 */
export function graphSlice(store: GraphStore, o: GraphSliceOptions) {
  let s: CompactSlice | null = null; const limitations: string[] = [];
  if (o.scope === "file") {
    let id = o.focus; if (id && !store.getNode(id)) id = store.fileNode(id)?.id ?? id; // a path is accepted too
    s = id ? store.viewFileCompact(id) : null;
    if (!s) return null;
  } else if (o.scope === "symbols") {
    const r = store.viewSymbolsCompact({ folder: o.folder, maxSymbols: o.maxSymbols, maxEdges: o.maxEdges, maxFiles: o.maxFiles });
    if ("overBudget" in r) {
      s = store.viewOverviewCompact({ maxFiles: o.maxFiles, expandFolders: o.expandFolders });
      s.notice = `The project has ${r.overBudget.symbols} symbols and ${r.overBudget.edges} symbol links, above the symbols budget (${o.maxSymbols ?? DEFAULT_BUDGET.symbols} symbols, ${o.maxEdges ?? DEFAULT_BUDGET.edges} links, ${o.maxFiles ?? DEFAULT_BUDGET.files} files). Showing files instead; select a folder and choose "symbols of this folder".`;
      s.aggregated = true;
    } else s = r;
  } else s = store.viewOverviewCompact({ maxFiles: o.maxFiles, expandFolders: o.expandFolders });
  if (s.aggregated) limitations.push(s.notice ?? "some nodes are aggregated");
  if (s.scope !== "file") limitations.push(s.scope === "symbols" ? "parallel edges between two symbols are merged; the edge keeps the weakest confidence and a count" : "edges are rolled up to file level; each keeps the weakest confidence of the edges it stands for and a count");
  if (s.totals.unknownEdges) limitations.push(`${s.totals.unknownEdges} unknown edge(s) have no target; they are counted on their source node${s.scope === "file" ? " and listed in `unknown`" : ""}`);
  // saved layout, aligned with nodes: [x,y,z] triples, null where the node has no saved position
  const level = s.scope === "file" ? LAYOUT_LEVEL.file : LAYOUT_LEVEL.project;
  const saved = store.loadLayout(level);
  let pos: (number | null)[] | null = null;
  if (saved.size) {
    pos = new Array(s.nodes.id.length * 3).fill(null); let hit = 0;
    s.nodes.id.forEach((id, i) => { const p = saved.get(id); if (p) { pos![i * 3] = round2(p.x); pos![i * 3 + 1] = round2(p.y); pos![i * 3 + 2] = round2(p.z); hit++; } });
    if (!hit) pos = null;
  }
  return { ...s, entryPoints: s.scope === "file" ? null : store.entryPointsResolved(), layout: { level, pos }, coverage: { status: (s.totals.unknownEdges || s.aggregated ? "partial" : "complete") as Coverage["status"], limitations } };
}
const round2 = (v: number) => Math.round(v * 100) / 100;

/** Persist viewer positions. Ids that are not nodes of the store are ignored (the layout table references nodes). */
export function saveViewLayout(store: GraphStore, level: number, positions: [string, number, number, number][]): { saved: number } {
  const ok = positions.filter((p) => Array.isArray(p) && typeof p[0] === "string" && p.slice(1, 4).every((v) => typeof v === "number" && Number.isFinite(v)) && store.nodeExists(p[0]));
  store.saveLayout(level, ok.map(([id, x, y, z]) => ({ id, x, y, z })));
  return { saved: ok.length };
}
