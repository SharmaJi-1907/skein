import { z } from "zod";
import { AUTHORITIES, CONFIDENCES, EDGE_KINDS, NODE_KINDS } from "../domain/kinds.js";

/** Caller-visible contracts for every tool. Validated on the way in and on the way out. */

export const AnchorSchema = z.object({ path: z.string(), startLine: z.number().int(), endLine: z.number().int() });
export const NodeSchema = z.object({
  id: z.string(), kind: z.enum(NODE_KINDS), name: z.string(), qualifiedName: z.string(), language: z.string(),
  anchor: AnchorSchema.nullable(), parentId: z.string().nullable(), isWall: z.boolean(), isOwnCode: z.boolean(), meta: z.record(z.string(), z.unknown()).optional(),
});
export const EdgeSchema = z.object({
  id: z.string(), kind: z.enum(EDGE_KINDS), sourceId: z.string(), targetId: z.string().nullable(), rawTarget: z.string().nullable(),
  confidence: z.enum(CONFIDENCES), authority: z.enum(AUTHORITIES), reason: z.string().nullable(), anchor: AnchorSchema.nullable(), conditional: z.boolean(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export const CoverageSchema = z.object({
  status: z.enum(["complete", "partial", "unknown"]),
  limitations: z.array(z.string()),
});

// ---- inputs ----
export const IndexWorkspaceInput = z.object({
  root: z.string().min(1).describe("Absolute path to the workspace folder or to a .zip of source code"),
  reset: z.boolean().optional().describe("Discard the existing index and rebuild from scratch"),
});
export const IndexRefInput = z.object({ root: z.string().min(1).describe("Absolute path to the workspace folder (or .zip) that was indexed with index_workspace") });
export const FindSymbolInput = IndexRefInput.extend({
  query: z.string().min(1).describe("Name, qualified name or path fragment"),
  kind: z.enum(NODE_KINDS).optional().describe("Only nodes of this kind"),
  limit: z.number().int().min(1).max(200).optional().describe("Most matches to return (default 50)"),
});
const NodeRef = z.string().min(1).describe("Node id from find_symbol (n_...), or a name or path matching exactly one node");
export const GetNodeInput = IndexRefInput.extend({
  nodeId: NodeRef, includeSource: z.boolean().optional().describe("Also return the node's source text"),
  limit: z.number().int().min(1).max(100000).optional().describe("Max edges per direction (default 100)"),
});
export const ImpactInput = IndexRefInput.extend({
  nodeId: NodeRef,
  maxDepth: z.number().int().min(1).max(30).optional().describe("Default 12"),
  minConfidence: z.enum(["certain", "probable"]).optional().describe("Drop results whose path confidence is below this"),
  limit: z.number().int().min(1).max(100000).optional().describe("Max hops, frontier edges and byFile rows (default 100, nearest first); totals count all"),
});
export const ListBridgesInput = IndexRefInput.extend({
  kind: z.enum(["http", "ros", "queue", "config", "db", "launch"]).optional().describe("Only links of this kind"),
  framework: z.string().optional().describe("Substring of the framework that declared the provider side (flask, fastapi, django, express, nestjs, rclpy, paho, esp_mqtt, ...)"),
  unmatchedOnly: z.boolean().optional().describe("Instead of links, list the sides with no partner in the project: routes nobody calls, calls to nothing in the project, topics with one side, routes whose prefix is unknown"),
  dynamic: z.boolean().optional().describe("Also list identifiers built at runtime (f-strings, template literals, variables) that could not be checked, with file:line"),
  limit: z.number().int().min(1).max(100000).optional().describe("Max rows per list (default 100)"),
});
export const ExplainEdgeInput = IndexRefInput.extend({ edgeId: z.string().min(1).describe("Edge id (starts with e_) from impact_of hops[].via or frontier, or from get_node") });
export const GetViewInput = IndexRefInput.extend({
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().describe("1 = project (default), 2 = one file, 3 = inside one function (focusNodeId)"),
  focusNodeId: z.string().optional().describe("Level 2: the file node to open. Level 3: the function, method or module-code node whose inside to show (docs/level3.md)"),
  expandFolders: z.array(z.string()).optional(),
  scope: z.enum(["overview", "symbols", "file"]).optional().describe("Viewer scopes (compact columnar format): overview = every file clustered by folder; symbols = every class/function/method grouped by file; file = Level 2. When set, `level` is ignored."),
  folder: z.string().optional().describe("scope symbols: limit to one folder (workspace-relative path)"),
  maxFiles: z.number().int().min(1).max(200000).optional().describe("Overview budget; above it folders are collapsed"),
  maxSymbols: z.number().int().min(1).max(500000).optional().describe("Symbols budget; above it the overview is returned with a notice"),
  maxEdges: z.number().int().min(1).max(2000000).optional(),
  guide: z.object({
    ask: z.enum(["map", "card", "inside", "changes", "tour", "find"]).describe("inside = the steps of one function in simple words, in order, with the later steps that rely on each; changes = files and functions that differ since the person last said they had looked, and the unchanged code that uses them; card = one thing explained in simple words, with what could break; map = the blocks inside the project, a folder, a file, a class or around a function; tour = where to start reading; find = the map that shows `show`"),
    ref: z.string().max(4096).optional().describe("map, card, inside: '' = project, f:<path> = file, n:<node id> = class or function, lib:<name> = library, g:... = folder as returned by a map"),
    show: z.string().max(4096).optional(), impactOf: z.string().max(4096).optional().describe("map: also mark what a change to this reference can reach"),
  }).optional().describe("Plain-words view for people who did not write the code. When set, everything else is ignored."),
  personReviewed: z.literal(true).optional().describe("Editor only: the person pressed 'I have looked at this'. Agents must not send it: it clears the list of changes the person has not seen."),
  seen: z.string().max(64).optional().describe("Editor only, with personReviewed: the `version` of the list the person saw. If the code changed after that, nothing is cleared and `stale` is true"),
  saveLayout: z.object({ level: z.number().int().min(1).max(3), positions: z.array(z.tuple([z.string(), z.number(), z.number(), z.number()])).max(300000) }).optional()
    .describe("Viewer only: persist node positions in the layout cache and return { saved } instead of a slice"),
});
export const TraceEntryInput = IndexRefInput.extend({
  nodeId: NodeRef, maxDepth: z.number().int().min(1).max(30).optional().describe("Default 12"),
  limit: z.number().int().min(1).max(100000).optional().describe("Max steps and frontier edges (default 100)"),
});
export const MergeLspEdgesInput = IndexRefInput.extend({
  edges: z.array(z.object({ kind: z.enum(["calls", "inherits"]), fromPath: z.string(), fromLine: z.number().int().min(1), toPath: z.string(), toLine: z.number().int().min(1),
    callee: z.string().max(200).optional().describe("The identifier at the call site the server reported (used only to pick which static unknown edge this call supersedes)") })).max(5000).optional()
    .describe("Edges reported by a language server, as workspace-relative paths and 1-based lines of the call site and the definition"),
  symbols: z.array(z.object({ path: z.string(), kind: z.enum(["class", "function", "method"]), name: z.string().min(1).max(300), container: z.string().max(1000).optional(),
    startLine: z.number().int().min(1), endLine: z.number().int().min(1), detail: z.string().max(300).optional() })).max(20000).optional()
    .describe("Document symbols from a language server for files Skein has no parser for. Ignored for files Skein parses itself."),
  refreshFiles: z.array(z.string()).max(20000).optional().describe("Files whose earlier language-server results this call replaces"),
  fileHashes: z.record(z.string(), z.string()).optional().describe("Workspace-relative path → sha256 of the text the language server saw; files that no longer match the index are skipped"),
  clear: z.boolean().optional().describe("Remove all language-server data first"),
  plan: z.boolean().optional().describe("Return the files of the index (language, parsed by Skein or not, unknown edge count, content hash) instead of merging"),
});

// ---- outputs ----
export const IndexWorkspaceOutput = z.object({
  root: z.string(), indexFile: z.string(), durationMs: z.number(),
  counts: z.object({ folders: z.number(), files: z.number(), walls: z.number().describe("Library walls: every library_wall node, i.e. wall folders on disk plus the standard-library and external-package walls (the count the viewer and facts show)"), wallFolders: z.number().describe("Library walls that are folders on disk (venv, node_modules, vendor)"), nodes: z.number(), edges: z.number(), parsed: z.number(), reused: z.number(), failures: z.number() }),
  resolution: z.record(z.string(), z.object({ edges: z.number(), certain: z.number(), probable: z.number(), unknown: z.number(), builtinCallsSkipped: z.number() })),
  failures: z.array(z.object({ path: z.string(), severity: z.enum(["skipped", "failed"]), reason: z.string(), line: z.number().nullable() })),
  coverage: CoverageSchema,
});
export const ImpactHopSchema = z.object({ node: NodeSchema, depth: z.number(), via: EdgeSchema, pathConfidence: z.enum(CONFIDENCES) });
export const ImpactOutput = z.object({
  origin: NodeSchema, direction: z.enum(["backward", "forward"]),
  hops: z.array(ImpactHopSchema),
  byDepth: z.array(z.object({ depth: z.number(), count: z.number() })),
  byFile: z.array(z.object({ path: z.string(), count: z.number(), weakest: z.enum(CONFIDENCES) })),
  frontier: z.array(EdgeSchema).describe("Unknown edges met on the way. Each may hide further impact."),
  depthLimitReached: z.boolean(), maxDepth: z.number(),
  coverage: CoverageSchema,
});
export const ViewOutput = z.object({
  level: z.number(), focus: NodeSchema.nullable(), nodes: z.array(NodeSchema), edges: z.array(EdgeSchema),
  external: z.array(z.object({ edge: EdgeSchema, target: NodeSchema })), coverage: CoverageSchema,
});
export const ErrorSchema = z.object({ error: z.object({ code: z.string(), message: z.string(), remediation: z.string().optional() }) });

export type ToolError = z.infer<typeof ErrorSchema>;
export function toolError(code: string, message: string, remediation?: string): ToolError {
  return { error: remediation ? { code, message, remediation } : { code, message } };
}
