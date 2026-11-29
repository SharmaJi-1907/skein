import type { AdapterResult } from "../adapters/contract.js";
import type { GraphStore } from "../graph/store.js";
import type { WalkResult } from "../intake/walk.js";

/** One parsed file as seen by the resolver stage. This is pipeline state for one index run, not a second graph. */
export interface FileRecord {
  relPath: string;
  fileNodeId: string;
  language: string;
  result: AdapterResult;
  /** qualifiedName → node id for units in this file. */
  unitIds: Map<string, string>;
}

export interface ResolveContext {
  store: GraphStore;
  walk: WalkResult;
  files: Map<string, FileRecord>;
  /** All own-code file paths, for module lookup. */
  filePaths: Set<string>;
  folderPaths: Set<string>;
  /** Wall root paths. */
  wallPaths: string[];
}

export interface LanguageResolver {
  language: string;
  resolveImports(file: FileRecord, ctx: ResolveContext): void;
  resolveReferences(file: FileRecord, ctx: ResolveContext): void;
}

export interface ResolveStats {
  edges: number;
  certain: number;
  probable: number;
  unknown: number;
  builtinCallsSkipped: number;
}
