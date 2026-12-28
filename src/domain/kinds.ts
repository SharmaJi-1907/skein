/**
 * Skein domain vocabulary. Pure types and constants. Imports nothing.
 * See docs/graph-schema.md and docs/history/plan-v2.md §4.2.
 */

export const NODE_KINDS = [
  "folder",
  "file",
  "library_wall",
  "class",
  "function",
  "method",
  "module_code",
  "global",
  "endpoint",
  "entry_point",
  // Level 3 (the inside of one unit; computed on demand, docs/level3.md)
  "parameter",
  "local",
  "statement",
  "branch",
  "loop",
  "exit",
] as const;
export type NodeKind = (typeof NODE_KINDS)[number];

/** Level-3 node kinds: children of one unit, cached on demand. Never part of Level 1/2 slices, impact, search or counts. */
export const LEVEL3_NODE_KINDS = ["parameter", "local", "statement", "branch", "loop", "exit"] as const;
export type Level3NodeKind = (typeof LEVEL3_NODE_KINDS)[number];
/** SQL list of LEVEL3_NODE_KINDS, for `kind NOT IN (...)` filters. */
export const LEVEL3_NODE_KINDS_SQL = LEVEL3_NODE_KINDS.map((k) => `'${k}'`).join(",");

export const EDGE_KINDS = [
  "contains",
  "imports",
  "uses_library",
  "calls",
  "inherits",
  "reads_global",
  "writes_global",
  "bridges_to",
  // Level 3
  "flows_to",
  "reads_local",
  "writes_local",
] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

export const LEVEL3_EDGE_KINDS = ["flows_to", "reads_local", "writes_local"] as const;
export const LEVEL3_EDGE_KINDS_SQL = LEVEL3_EDGE_KINDS.map((k) => `'${k}'`).join(",");

/** How sure Skein is that the edge exists. D9: always visible, never the same on screen. */
export const CONFIDENCES = ["certain", "probable", "unknown"] as const;
export type Confidence = (typeof CONFIDENCES)[number];

/** How the edge was found. D20: identifier matching can never yield `certain`. */
export const AUTHORITIES = [
  "structure",            // folder/file containment from the walk
  "static-syntax",        // directly visible in the parse tree (same-file definition, import statement)
  "static-inference",     // resolved by Skein's own resolver across files or scopes
  "lsp",                  // reported by a language server (extension only)
  "identifier-match",     // bridge found by matching a literal identifier
  "user-assertion",       // user told Skein
] as const;
export type Authority = (typeof AUTHORITIES)[number];

export const LANGUAGES = [
  "python", "c", "cpp", "javascript", "typescript", "java", "kotlin", "go", "rust",
  "c_sharp", "ruby", "php", "lua", "scala", "zig",
  // detected so the coverage report can name them; no adapter yet (file nodes only)
  "swift", "dart", "objc", "vue", "svelte",
  "shell", "yaml", "json", "toml", "xml", "markdown", "html", "css", "sql", "dockerfile",
  "cmake", "make", "proto", "launch", "unknown",
] as const;
export type Language = (typeof LANGUAGES)[number];

export const PATH_CLASSES = ["own_code", "library_wall", "noise"] as const;
export type PathClass = (typeof PATH_CLASSES)[number];

export interface Anchor {
  path: string;      // workspace-relative, forward slashes
  startLine: number; // 1-based inclusive
  endLine: number;   // 1-based inclusive
}

export interface GraphNode {
  id: string;
  kind: NodeKind;
  name: string;
  qualifiedName: string;
  language: Language;
  anchor: Anchor | null;      // null only for the workspace root folder
  parentId: string | null;
  isWall: boolean;
  isOwnCode: boolean;
  meta?: Record<string, unknown>;
}

export interface GraphEdge {
  id: string;
  kind: EdgeKind;
  sourceId: string;
  targetId: string | null;   // null iff confidence === "unknown"
  rawTarget: string | null;  // what the source said, kept even when resolved
  confidence: Confidence;
  authority: Authority;
  reason: string | null;     // human readable, never a code (INV-17)
  anchor: Anchor | null;     // where in the source the edge was seen
  conditional: boolean;      // D15 preprocessor branches
  meta?: Record<string, unknown>; // aggregated view edges carry a count
}

export type FailureSeverity = "skipped" | "failed";
export interface ParseFailure {
  path: string;
  severity: FailureSeverity;
  reason: string;
  line: number | null;
}

export interface Fact {
  category: string;  // languages | manifests | environments | docker | git | build | ai_usage | size | entry_points | walls | coverage
  key: string;
  value: string;
  path: string | null;
  line: number | null;
}
