import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { indexWorkspace } from "../application/index.js";
import { openIndex, sourceRoot, impactReport, nodeDetail, explainEdge, findSymbol, groupedFacts, factsMarkdown, listBridges, bridgeSides, viewSlice, graphSlice, saveViewLayout, level3Slice } from "../application/query.js";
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

const VERSION = "0.1.0";

function result(payload: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload as Record<string, unknown>, isError };
}
function fail(code: string, message: string, remediation?: string) { return result(toolError(code, message, remediation), true); }

async function withIndex<T>(root: string, fn: (store: Awaited<ReturnType<typeof openIndex>>) => Promise<T> | T) {
  let store;
  try { store = await openIndex(root); }
  catch (e) { return fail("no_index", (e as Error).message, `call index_workspace with root "${root}" first`); }
  try { return result(await fn(store)); }
  catch (e) { return fail("query_failed", (e as Error).message); }
  finally { store.close(); }
}

export function createServer(): McpServer {
  const server = new McpServer({ name: "skein", version: VERSION }, { instructions: [
    "Skein shows how a codebase is connected: one graph of folders, files, classes, functions and the edges between them (imports, calls, inheritance, global access, bridges).",
    "Every edge carries confidence: certain (located unambiguously), probable (rests on an assumption; say so to the user), unknown (target could not be determined; may hide further impact).",
    "Typical flow: index_workspace → find_symbol → impact_of before editing a function. Report the unknown frontier when it is non-empty.",
    "Skein is local-only, uses no AI, and never guesses an edge. Read `limitations` on every result.",
  ].join("\n") });

  server.registerTool("index_workspace", {
    title: "Index a workspace", description: "Parse a folder (or .zip) of source code into Skein's graph. Incremental: unchanged files are reused. Run this first, and again after edits.",
    inputSchema: IndexWorkspaceInput.shape,
  }, async (args) => {
    try {
      const rep = await indexWorkspace(args.root, { reset: args.reset ?? false });
      return result({ ...rep, failures: rep.failures.slice(0, 50), failuresTotal: rep.failures.length });
    } catch (e) { return fail("index_failed", (e as Error).message); }
  });

  server.registerTool("get_project_facts", {
    title: "Project facts", description: "Languages and shares, manifests, dependencies, environments, Docker, git, entry points, AI usage in the analysed code, library walls, and resolution coverage.",
    inputSchema: IndexRefInput.extend({ markdown: z.boolean().optional(), category: z.string().optional().describe("Only this category: entry_points, exit_points, dynamic_identifiers, dependencies, languages, ...") }).shape,
  }, async (args) => withIndex(args.root, (store) => args.markdown ? { markdown: factsMarkdown(store, args.root) } : { facts: args.category ? { [args.category]: groupedFacts(store)[args.category] ?? [] } : groupedFacts(store), failures: store.listFailures(), coverage: { status: "complete", limitations: [] } }));

  server.registerTool("find_symbol", {
    title: "Find a symbol", description: "Find files, classes, functions or globals by name, qualified name or path fragment. Returns node ids for the other tools.",
    inputSchema: FindSymbolInput.shape,
  }, async (args) => withIndex(args.root, (store) => ({ matches: findSymbol(store, args.query, args.kind, args.limit ?? 50), coverage: { status: "complete", limitations: [] } })));

  server.registerTool("get_node", {
    title: "Node detail", description: "One node with its incoming and outgoing edges (with confidence and authority), parent, children, and optionally its source text.",
    inputSchema: GetNodeInput.shape,
  }, async (args) => withIndex(args.root, async (store) => {
    const d = await nodeDetail(store, await sourceRoot(store, args.root), args.nodeId, args.includeSource ?? false);
    if (!d) throw new Error(`node ${args.nodeId} not found`);
    return { ...d, coverage: { status: "complete", limitations: d.outgoing.some((o) => o.edge.confidence === "unknown") ? ["some outgoing edges are unknown; their targets could not be resolved from source"] : [] } };
  }));

  server.registerTool("impact_of", {
    title: "Impact: what breaks if this changes", description: "Everything that depends on the node, transitively, across files and languages. Grouped by depth and file. The `frontier` lists unknown edges that may hide more dependents: always mention it when non-empty.",
    inputSchema: ImpactInput.shape,
  }, async (args) => withIndex(args.root, (store) => {
    const r = impactReport(store, args.nodeId, "backward", args.maxDepth ?? 12, args.minConfidence);
    if (!r) throw new Error(`node ${args.nodeId} not found`);
    if ("refused" in r) return toolError("refused", r.refused);
    return r;
  }));

  server.registerTool("depends_on", {
    title: "Forward dependencies", description: "Everything the node uses, transitively. Same shape as impact_of.",
    inputSchema: ImpactInput.shape,
  }, async (args) => withIndex(args.root, (store) => {
    const r = impactReport(store, args.nodeId, "forward", args.maxDepth ?? 12, args.minConfidence);
    if (!r) throw new Error(`node ${args.nodeId} not found`);
    if ("refused" in r) return toolError("refused", r.refused);
    return r;
  }));

  server.registerTool("trace_entry_point", {
    title: "Trace from an entry point", description: "From an entry node (a main function, a __main__ module block, a route handler), list the units reached in call order by depth. Entry points are listed in get_project_facts.",
    inputSchema: TraceEntryInput.shape,
  }, async (args) => withIndex(args.root, (store) => {
    const r = impactReport(store, args.nodeId, "forward", args.maxDepth ?? 12);
    if (!r) throw new Error(`node ${args.nodeId} not found`);
    if ("refused" in r) return toolError("refused", r.refused);
    const steps = r.hops.filter((h) => h.via.kind === "calls" || h.via.kind === "imports").map((h) => ({ depth: h.depth, unit: h.node.qualifiedName, path: h.node.anchor?.path, line: h.node.anchor?.startLine, confidence: h.pathConfidence }));
    return { origin: r.origin, steps, frontier: r.frontier, coverage: r.coverage };
  }));

  server.registerTool("list_bridges", {
    title: "Cross-boundary links", description: "Edges that cross a language or service boundary: HTTP calls matched to declared routes, ROS topics and services matched publisher to subscriber, MQTT/queue topics matched producer to consumer. Routes are composed with router prefixes (FastAPI include_router/APIRouter, Flask blueprints, Express app.use, NestJS @Controller, Django include) and attributed to the handler. Matched on literal identifiers only, so always probable, never certain; a path matching several routes is one unknown edge naming them. Also Kafka/AMQP/Redis/NATS/Socket.IO (kind queue, meta.bus), configuration keys read in code linked to .env/compose/Kubernetes/CI/Dockerfile definitions (kind config), and tables used in SQL/query builders linked to CREATE TABLE and ORM declarations (kind db). Filters: kind (http | ros | queue | config | db), framework, unmatchedOnly, dynamic.",
    inputSchema: ListBridgesInput.shape,
  }, async (args) => withIndex(args.root, (store) => ({
    ...(args.unmatchedOnly ? { unmatched: bridgeSides(store, args.kind, "unmatched") } : { bridges: listBridges(store, args.kind, args.framework) }),
    ...(args.dynamic ? { dynamic: bridgeSides(store, args.kind, "dynamic") } : {}),
    coverage: { status: "partial", limitations: ["identifiers built at runtime (f-strings, template literals, variables, config values) cannot be matched; pass dynamic: true to list them", "a route whose router prefix is not visible as a literal is never matched (listed with unmatchedOnly)", "serial-protocol constants are not detected yet; keys read but defined nowhere are in get_project_facts category config_undefined, tables with no definition in database_tables"] },
  })));

  server.registerTool("explain_edge", {
    title: "Explain an edge", description: "Why Skein believes this edge exists, how it was found, and why it has its confidence.",
    inputSchema: ExplainEdgeInput.shape,
  }, async (args) => withIndex(args.root, (store) => { const r = explainEdge(store, args.edgeId); if (!r) throw new Error(`edge ${args.edgeId} not found`); return r; }));

  server.registerTool("get_view", {
    title: "View slice", description: "The exact nodes and edges the Skein viewer draws at Level 1 (project), Level 2 (one file) or Level 3 (the inside of one function: parameters, locals, steps, branches, loops, exits, control flow, reads/writes of locals, calls per step). Useful to describe what the user is looking at. Optional `scope` returns the viewer's compact slices (overview, symbols, file).",
    inputSchema: GetViewInput.shape,
  }, async (args) => withIndex(args.root, async (store) => {
    if (args.saveLayout) return { ...saveViewLayout(store, args.saveLayout.level, args.saveLayout.positions), coverage: { status: "complete", limitations: [] } };
    if (args.scope) {
      const s = graphSlice(store, { scope: args.scope, focus: args.focusNodeId, folder: args.folder, expandFolders: args.expandFolders, maxFiles: args.maxFiles, maxSymbols: args.maxSymbols, maxEdges: args.maxEdges });
      if (!s) throw new Error("view unavailable: for scope file pass a file node id (or path) as focusNodeId");
      return s;
    }
    if (args.level === 3) {
      if (!args.focusNodeId) throw new Error("view unavailable: for level 3 pass a function, method or module-code node id as focusNodeId");
      const v3 = await level3Slice(store, await sourceRoot(store, args.root), args.focusNodeId);
      if (!v3) throw new Error("view unavailable: level 3 needs a function, method or module-code node id as focusNodeId");
      return v3;
    }
    const v = viewSlice(store, args.level, args.focusNodeId, args.expandFolders ?? []); if (!v) throw new Error("view unavailable: for level 2 pass a file node id as focusNodeId"); return v;
  }));

  server.registerTool("export_facts_markdown", {
    title: "Export the project panel", description: "The project facts panel as a Markdown document.",
    inputSchema: IndexRefInput.shape,
  }, async (args) => withIndex(args.root, (store) => ({ markdown: factsMarkdown(store, store.getMeta("root") ?? args.root) })));

  server.registerTool("merge_lsp_edges", {
    title: "Merge language-server results (language-server tier)", description: "Used by the Skein editor extension: adds call and inheritance edges found by a language server as certain edges with authority lsp, replacing static unknown edges at the same call site, and (optional `symbols`) class/function/method nodes for files Skein has no parser for (meta.source = lsp). Never overwrites what Skein parsed from syntax; results are dropped when their file changes. `plan: true` lists the indexed files instead. Twelfth and last tool; the catalog is capped at twelve.",
    inputSchema: MergeLspEdgesInput.shape,
  }, async (args) => withIndex(args.root, (store) => {
    if (args.plan) return { files: store.lspPlan(isParsedLanguage), ...store.lspCounts(), coverage: { status: "complete", limitations: [] } };
    const r = store.mergeLspEdges(args.edges, { symbols: args.symbols, refreshFiles: args.refreshFiles, fileHashes: args.fileHashes, clearAll: args.clear, isParsedLanguage });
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
