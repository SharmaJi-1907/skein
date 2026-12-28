import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { CODE_LANGUAGES, indexWorkspace } from "../application/index.js";
import { guide, guideInside, setReviewed } from "../application/guide.js";
import { openIndex, sourceRoot, impactReport, nodeDetail, explainEdge, findSymbol, groupedFacts, factsMarkdown, listBridges, bridgeSides, viewSlice, graphSlice, saveViewLayout, level3Slice, resolveNodeRef } from "../application/query.js";
import { ExplainEdgeInput, FindSymbolInput, GetNodeInput, GetViewInput, ImpactInput, IndexRefInput, IndexWorkspaceInput, ListBridgesInput, MergeLspEdgesInput, TraceEntryInput, toolError } from "../contracts/index.js";
import { NODE_KINDS } from "../domain/kinds.js";
import { GENERIC_LANGUAGES } from "../adapters/generic/languages/index.js";

/** Languages Skein parses itself (the adapters in application/index.ts): language-server symbols are never stored for them. */
function isParsedLanguage(language: string): boolean {
  return language === "python" || language === "c" || GENERIC_LANGUAGES.some((s) => s.language === language);
}

/**
 * MCP stdio server. Twelve tools, which is the hard cap (plan §5.1, D19). Every result carries coverage and limitations.
 * No network, no telemetry, nothing leaves the machine. stdout is the protocol channel; logs go to stderr.
 */

const VERSION = "0.7.0";

/** Folders under the home folder that hold credentials, not code. */
const SECRET_FOLDERS = [".ssh", ".aws", ".gnupg", path.join(".config", "gcloud"), ".kube", ".docker", ".azure", path.join(".config", "gh")];

/**
 * Why index_workspace refuses this path, or null. An agent that has read a hostile instruction could index a folder of
 * keys and then ask for the "source" of a key file. The home folder itself and the filesystem root are refused too: they
 * are never one project, and they contain those folders. Checked on the path as given and with symbolic links resolved.
 */
async function indexRefusal(root: string): Promise<{ message: string; remediation: string } | null> {
  const abs = path.resolve(root);
  const real = await fs.realpath(abs).catch(() => abs);
  const home = path.resolve(os.homedir());
  const homes = [...new Set([home, await fs.realpath(home).catch(() => home)])];
  const norm = (p: string) => process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p;
  const inside = (p: string, dir: string) => { const r = path.relative(norm(dir), norm(p)); return r === "" || (!r.startsWith("..") && !path.isAbsolute(r)); };
  for (const p of new Set([abs, real])) {
    if (path.parse(p).root === p) return { message: `refusing to index ${abs}: it is the root of the filesystem, not a project`, remediation: "pass the folder of one project" };
    for (const h of homes) {
      if (norm(p) === norm(h)) return { message: `refusing to index ${abs}: it is your home folder, not a project`, remediation: "pass the folder of one project inside it" };
      for (const d of SECRET_FOLDERS) {
        if (inside(p, path.join(h, d))) return { message: `refusing to index ${abs}: ~/${d.split(path.sep).join("/")} holds keys and credentials, not source code`, remediation: "pass a project folder; Skein does not index credential folders" };
      }
    }
  }
  return null;
}

function result(payload: unknown, isError = false) {
  // Compact JSON: the text is read by models, and indentation costs about a third more tokens for the same content.
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], structuredContent: payload as Record<string, unknown>, isError };
}
function fail(code: string, message: string, remediation?: string) { return result(toolError(code, message, remediation), true); }

/** A tool error with a code and a next step, raised inside a handler. */
class ToolFailure extends Error { constructor(readonly code: string, message: string, readonly remediation?: string) { super(message); } }

async function withIndex<T>(root: string, fn: (store: Awaited<ReturnType<typeof openIndex>>) => Promise<T> | T) {
  let store;
  try { store = await openIndex(root); }
  catch (e) {
    const msg = (e as Error).message;
    if (/database is locked|SQLITE_BUSY/i.test(msg)) return fail("index_busy", `the index of ${root} is being written by an index run that has not finished`, "wait for index_workspace to finish, then call this tool again");
    if (/^path not found/.test(msg)) return fail("not_found", msg, "pass the absolute path of the folder (or .zip) given to index_workspace");
    return fail("no_index", msg, `call index_workspace with root "${root}" first`);
  }
  try { return result(await fn(store)); }
  catch (e) {
    if (e instanceof ToolFailure) return fail(e.code, e.message, e.remediation);
    const msg = (e as Error).message;
    if (/database is locked|SQLITE_BUSY/i.test(msg)) return fail("index_busy", `the index of ${root} is being written by an index run that has not finished`, "wait for index_workspace to finish, then call this tool again");
    return fail("query_failed", msg);
  }
  finally { store.close(); }
}

/** The node a caller named: an id, or a name that matches exactly one node. Never picks among several. */
function nodeIdOf(store: Awaited<ReturnType<typeof openIndex>>, ref: string): string {
  const r = resolveNodeRef(store, ref);
  if ("id" in r) return r.id;
  if (!r.candidates.length) throw new ToolFailure("not_found", `no node matches '${ref}'`, "call find_symbol with part of the name or a file path to get node ids");
  throw new ToolFailure("ambiguous", `'${ref}' matches ${r.candidates.length} nodes: ${r.candidates.slice(0, 10).map((c) => `${c.id} ${c.kind} ${c.qualifiedName} (${c.path}:${c.line})`).join("; ")}`, "call again with one of these ids as nodeId");
}

const DEFAULT_LIMIT = 100;
/** The first `limit` rows and a note when rows were left out; totals are reported next to the list. */
function cap<T>(rows: T[], limit: number, what: string, notes: string[]): T[] {
  if (rows.length <= limit) return rows;
  notes.push(`showing ${limit} of ${rows.length} ${what}; pass a larger limit to see more`);
  return rows.slice(0, limit);
}

function cappedImpact(r: Exclude<ReturnType<typeof impactReport>, null | { refused: string }>, limit: number, noun: string) {
  const notes: string[] = [];
  const hops = cap(r.hops, limit, `${noun} (nearest first)`, notes);
  const frontier = cap(r.frontier, limit, "frontier edges", notes);
  const byFile = cap(r.byFile, limit, "files in byFile (most first)", notes);
  return { ...r, hops, frontier, byFile, totals: { hops: r.hops.length, frontier: r.frontier.length, files: r.byFile.length }, truncated: notes.length > 0,
    coverage: { ...r.coverage, limitations: [...r.coverage.limitations, ...notes] } };
}

export function createServer(): McpServer {
  const server = new McpServer({ name: "skein", version: VERSION }, { instructions: [
    "Skein shows how a codebase is connected: one graph of folders, files, classes, functions and the edges between them (imports, calls, inheritance, global access, bridges).",
    "Every edge carries confidence: certain (located unambiguously), probable (rests on an assumption; say so to the user), unknown (target could not be determined; may hide further impact).",
    "Typical flow: index_workspace → find_symbol → impact_of before editing a function. Report the unknown frontier when it is non-empty.",
    "Skein is local-only, uses no AI, and never guesses an edge. Read `limitations` on every result.",
  ].join("\n") });

  server.registerTool("index_workspace", {
    title: "Index a workspace", description: "Parse a folder (or .zip) of source code into Skein's graph. Incremental: unchanged files are reused. Run this first, and again after edits. Large projects take minutes; sends progress notifications when given a progressToken.",
    inputSchema: IndexWorkspaceInput.shape,
  }, async (args, extra) => {
    try {
      const refused = await indexRefusal(args.root);
      if (refused) return fail("refused", refused.message, refused.remediation);
      const token = extra?._meta?.progressToken; let step = 0;
      const onProgress = token === undefined ? undefined : (message: string) => {
        void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++step, message } }).catch(() => { /* client gone */ });
      };
      const rep = await indexWorkspace(args.root, { reset: args.reset ?? false, ...(onProgress ? { onProgress } : {}) });
      const failures = rep.failures.slice(0, 50);
      const limitations = rep.failures.length > failures.length ? [...rep.coverage.limitations, `showing 50 of ${rep.failures.length} files not fully analysed; get_project_facts lists them all`] : rep.coverage.limitations;
      return result({ ...rep, failures, failuresTotal: rep.failures.length, coverage: { ...rep.coverage, limitations } });
    } catch (e) {
      const msg = (e as Error).message;
      return fail("index_failed", msg, /path not found/.test(msg) ? "pass the absolute path of an existing folder or .zip" : /folder or a \.zip/.test(msg) ? "pass the folder that contains the file, not the file itself" : undefined);
    }
  });

  server.registerTool("get_project_facts", {
    title: "Project facts", description: "Languages and shares, manifests, dependencies, environments, Docker, git, entry points, exit points, config keys and tables with no definition, identifiers built at runtime, AI usage in the analysed code, library walls, resolution coverage, and files not fully analysed. Capped per category; `counts` has full sizes.",
    inputSchema: IndexRefInput.extend({
      markdown: z.boolean().optional().describe("One Markdown document instead (not capped)"),
      category: z.enum(["size", "languages", "manifests", "dependencies", "build", "environments", "docker", "git", "entry_points", "exit_points", "config_undefined", "database_tables", "dynamic_identifiers", "ai_usage", "walls", "coverage"]).optional().describe("Only this category"),
      limit: z.number().int().min(1).max(100000).optional().describe("Max rows per category (default 50)"),
    }).shape,
  }, async (args) => withIndex(args.root, (store) => {
    const failuresAll = store.listFailures();
    const failureNote = failuresAll.length ? [`${failuresAll.length} file(s) not fully analysed; see failures`] : [];
    if (args.markdown) return { markdown: factsMarkdown(store, args.root), coverage: { status: failuresAll.length ? "partial" : "complete", limitations: failureNote } };
    const limit = args.limit ?? 50; const notes: string[] = []; const all = groupedFacts(store);
    const picked = args.category ? { [args.category]: all[args.category] ?? [] } : all;
    const facts: typeof all = {}; const counts: Record<string, number> = {};
    for (const [k, rows] of Object.entries(picked)) { counts[k] = rows.length; facts[k] = cap(rows, limit, `${k} rows`, notes); }
    const failures = cap(failuresAll, limit, "failures", notes);
    return { facts, counts, failures, failuresTotal: failuresAll.length, coverage: { status: failuresAll.length ? "partial" : "complete", limitations: [...failureNote, ...notes] } };
  }));

  server.registerTool("find_symbol", {
    title: "Find a symbol", description: "Find files, classes, functions or globals by name, qualified name (Class.method), module path (pkg.module.func) or file path fragment. Substring match, exact names first, not fuzzy. Returns node ids for the other tools.",
    inputSchema: FindSymbolInput.shape,
  }, async (args) => withIndex(args.root, (store) => {
    const matches = findSymbol(store, args.query, args.kind, args.limit ?? 50);
    return { matches, coverage: { status: "complete", limitations: matches.length ? [] : [`nothing matches '${args.query}'; try a shorter part of the name or a file path (matching is by substring, not fuzzy)`] } };
  }));

  server.registerTool("get_node", {
    title: "Node detail", description: "One node with its incoming and outgoing edges (with confidence and authority), parent, children, and optionally its source text.",
    inputSchema: GetNodeInput.shape,
  }, async (args) => withIndex(args.root, async (store) => {
    const d = await nodeDetail(store, await sourceRoot(store, args.root), nodeIdOf(store, args.nodeId), args.includeSource ?? false);
    if (!d) throw new ToolFailure("not_found", `node ${args.nodeId} not found`, "call find_symbol to get node ids");
    const limit = args.limit ?? DEFAULT_LIMIT; const notes: string[] = [];
    if (d.outgoing.some((o) => o.edge.confidence === "unknown")) notes.push("some outgoing edges are unknown; their targets could not be resolved from source");
    const outgoing = cap(d.outgoing, limit, "outgoing edges", notes); const incoming = cap(d.incoming, limit, "incoming edges", notes); const children = cap(d.children, limit, "children", notes);
    return { ...d, outgoing, incoming, children, totals: { outgoing: d.outgoing.length, incoming: d.incoming.length, children: d.children.length }, coverage: { status: "complete", limitations: notes } };
  }));

  server.registerTool("impact_of", {
    title: "Impact: what breaks if this changes", description: "Everything that depends on the node, transitively, across files and languages. Grouped by depth and file. The `frontier` lists unknown edges that may hide more dependents: always mention it when non-empty.",
    inputSchema: ImpactInput.shape,
  }, async (args) => withIndex(args.root, (store) => {
    const r = impactReport(store, nodeIdOf(store, args.nodeId), "backward", args.maxDepth ?? 12, args.minConfidence);
    if (!r) throw new ToolFailure("not_found", `node ${args.nodeId} not found`, "call find_symbol to get node ids");
    if ("refused" in r) throw new ToolFailure("refused", r.refused, "pick a function, class or file of the project that calls into this library");
    return cappedImpact(r, args.limit ?? DEFAULT_LIMIT, "dependents");
  }));

  server.registerTool("depends_on", {
    title: "Forward dependencies", description: "Everything the node uses, transitively. Same shape as impact_of.",
    inputSchema: ImpactInput.shape,
  }, async (args) => withIndex(args.root, (store) => {
    const r = impactReport(store, nodeIdOf(store, args.nodeId), "forward", args.maxDepth ?? 12, args.minConfidence);
    if (!r) throw new ToolFailure("not_found", `node ${args.nodeId} not found`, "call find_symbol to get node ids");
    if ("refused" in r) throw new ToolFailure("refused", r.refused);
    return cappedImpact(r, args.limit ?? DEFAULT_LIMIT, "dependencies");
  }));

  server.registerTool("trace_entry_point", {
    title: "Trace from an entry point", description: "From an entry node (a main function, a __main__ module block, a route handler), list the units reached in call order by depth. Entry points are listed in get_project_facts.",
    inputSchema: TraceEntryInput.shape,
  }, async (args) => withIndex(args.root, (store) => {
    const r = impactReport(store, nodeIdOf(store, args.nodeId), "forward", args.maxDepth ?? 12);
    if (!r) throw new ToolFailure("not_found", `node ${args.nodeId} not found`, "call get_project_facts with category entry_points, or find_symbol, to get node ids");
    if ("refused" in r) throw new ToolFailure("refused", r.refused);
    const all = r.hops.filter((h) => h.via.kind === "calls" || h.via.kind === "imports").map((h) => ({ depth: h.depth, unit: h.node.qualifiedName, nodeId: h.node.id, path: h.node.anchor?.path, line: h.node.anchor?.startLine, confidence: h.pathConfidence }));
    const limit = args.limit ?? DEFAULT_LIMIT; const notes: string[] = [];
    const steps = cap(all, limit, "steps (nearest first)", notes); const frontier = cap(r.frontier, limit, "frontier edges", notes);
    return { origin: r.origin, steps, frontier, totals: { steps: all.length, frontier: r.frontier.length }, coverage: { ...r.coverage, limitations: [...r.coverage.limitations, ...notes] } };
  }));

  server.registerTool("list_bridges", {
    title: "Cross-boundary links", description: "Edges that cross a language or service boundary: HTTP calls matched to declared routes, ROS topics and services matched publisher to subscriber, MQTT/queue topics matched producer to consumer. Routes are composed with router prefixes (FastAPI include_router/APIRouter, Flask blueprints, Express app.use, NestJS @Controller, Django include) and attributed to the handler. Matched on literal identifiers only, so always probable, never certain; a path matching several routes is one unknown edge naming them. Also Kafka/AMQP/Redis/NATS/Socket.IO (kind queue, meta.bus), configuration keys read in code linked to .env/compose/Kubernetes/CI/Dockerfile definitions (kind config), and tables used in SQL/query builders linked to CREATE TABLE and ORM declarations (kind db). Filters: kind (http | ros | queue | config | db), framework, unmatchedOnly, dynamic.",
    inputSchema: ListBridgesInput.shape,
  }, async (args) => withIndex(args.root, (store) => {
    const limit = args.limit ?? DEFAULT_LIMIT; const notes: string[] = []; const totals: Record<string, number> = {};
    const rows = args.unmatchedOnly ? bridgeSides(store, args.kind, "unmatched") : listBridges(store, args.kind, args.framework);
    const key = args.unmatchedOnly ? "unmatched" : "bridges"; totals[key] = rows.length;
    const dyn = args.dynamic ? bridgeSides(store, args.kind, "dynamic") : null; if (dyn) totals.dynamic = dyn.length;
    return {
    [key]: cap(rows as unknown[], limit, key === "bridges" ? "links" : "unmatched sides", notes),
    ...(dyn ? { dynamic: cap(dyn, limit, "dynamic identifiers", notes) } : {}),
    totals,
    coverage: { status: "partial", limitations: [...notes, "identifiers built at runtime (f-strings, template literals, variables, config values) cannot be matched; pass dynamic: true to list them", "a route whose router prefix is not visible as a literal is never matched (listed with unmatchedOnly)", "serial-protocol constants are not detected yet; keys read but defined nowhere are in get_project_facts category config_undefined, tables with no definition in database_tables"] },
  }; }));

  server.registerTool("explain_edge", {
    title: "Explain an edge", description: "Why Skein believes this edge exists, how it was found, and why it has its confidence.",
    inputSchema: ExplainEdgeInput.shape,
  }, async (args) => withIndex(args.root, (store) => {
    const r = explainEdge(store, args.edgeId);
    if (!r) throw new ToolFailure("not_found", `edge ${args.edgeId} not found`, "edge ids come from impact_of (hops[].via.id, frontier[].id) or get_node; re-run them after index_workspace, since ids of changed files change");
    return { ...r, coverage: { status: r.edge.confidence === "unknown" ? "partial" : "complete", limitations: r.edge.confidence === "unknown" ? ["the target of this edge could not be determined from source; it may hide further impact"] : [] } };
  }));

  server.registerTool("get_view", {
    title: "View slice", description: "The exact nodes and edges the Skein viewer draws at Level 1 (project), Level 2 (one file) or Level 3 (the inside of one function: parameters, locals, steps, branches, loops, exits, control flow, reads/writes of locals, calls per step). Useful to describe what the user is looking at. Optional `scope` returns the viewer's compact slices (overview, symbols, file); those are meant for the viewer and run to megabytes on a large project. `guide` answers in simple words: use guide.ask \"changes\" after editing code to see what changed and what it can break, and guide.ask \"card\" to explain a file, class or function to someone who did not write it.",
    inputSchema: GetViewInput.shape,
  }, async (args) => withIndex(args.root, async (store) => {
    if (args.personReviewed) return { ...setReviewed(store, args.seen), coverage: { status: "complete", limitations: [] } };
    if (args.guide) {
      const { ask, ...rest } = args.guide; const r = ask === "inside" ? await guideInside(store, CODE_LANGUAGES, await sourceRoot(store, args.root), rest.ref ?? "") : guide(store, CODE_LANGUAGES, { ask, ...rest }); if (!r) throw new ToolFailure("not_found", `${args.guide.ref ?? args.guide.show ?? "that"} is not in the index`, "use f:<path>, or n:<node id> from find_symbol");
      return { ...r, coverage: { status: "complete", limitations: ["calls that could not be followed are not in this view; get_project_facts category coverage has the totals"] } };
    }
    if (args.saveLayout) return { ...saveViewLayout(store, args.saveLayout.level, args.saveLayout.positions), coverage: { status: "complete", limitations: [] } };
    if (args.scope) {
      const s = graphSlice(store, { scope: args.scope, focus: args.focusNodeId, folder: args.folder, expandFolders: args.expandFolders, maxFiles: args.maxFiles, maxSymbols: args.maxSymbols, maxEdges: args.maxEdges });
      if (!s) throw new Error("view unavailable: for scope file pass a file node id (or path) as focusNodeId");
      return s;
    }
    if (args.level === 3) {
      if (!args.focusNodeId) throw new Error("view unavailable: for level 3 pass a function, method or module-code node id as focusNodeId");
      const v3 = await level3Slice(store, await sourceRoot(store, args.root), nodeIdOf(store, args.focusNodeId));
      if (!v3) throw new Error("view unavailable: level 3 needs a function, method or module-code node id as focusNodeId");
      return v3;
    }
    const v = viewSlice(store, args.level ?? 1, args.focusNodeId, args.expandFolders ?? []); if (!v) throw new ToolFailure("bad_request", "view unavailable: for level 2 pass a file node id as focusNodeId", "call find_symbol with the file path and kind file to get its id"); return v;
  }));

  server.registerTool("export_facts_markdown", {
    title: "Export the project panel", description: "The project facts panel as one Markdown document, not capped (hundreds of KB on a large project). To read facts, prefer get_project_facts with a category.",
    inputSchema: IndexRefInput.shape,
  }, async (args) => withIndex(args.root, (store) => ({ markdown: factsMarkdown(store, store.getMeta("root") ?? args.root), coverage: { status: "complete", limitations: [] } })));

  server.registerTool("merge_lsp_edges", {
    title: "Merge language-server results (language-server tier)", description: "Used by the Skein editor extension: adds call and inheritance edges found by a language server as certain edges with authority lsp, replacing static unknown edges at the same call site, and (optional `symbols`) class/function/method nodes for files Skein has no parser for (meta.source = lsp). Never overwrites what Skein parsed from syntax; results are dropped when their file changes. `plan: true` lists the indexed files instead. Twelfth and last tool; the catalog is capped at twelve.",
    inputSchema: MergeLspEdgesInput.shape,
  }, async (args) => withIndex(args.root, (store) => {
    if (args.plan) return { files: store.lspPlan(isParsedLanguage), ...store.lspCounts(), coverage: { status: "complete", limitations: [] } };
    const r = store.mergeLspEdges(args.edges ?? [], { symbols: args.symbols, refreshFiles: args.refreshFiles, fileHashes: args.fileHashes, clearAll: args.clear, isParsedLanguage });
    return { ...r, coverage: { status: "complete", limitations: r.unmatched ? [`${r.unmatched} reported edges did not land on a known unit and were not stored`] : [] } };
  }));

  void NODE_KINDS;
  return server;
}

export async function startMcpServer(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`skein mcp ${VERSION} ready (stdio)\n`);
}
