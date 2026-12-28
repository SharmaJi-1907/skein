/** Graph store schema (docs/graph-schema.md, extended per docs/history/plan-v2.md §4.2). The store is a cache: on schema change, bump and rebuild, never migrate. */
// 5: QA pass 2026-11-28 — adapter output changed (C recovery, Python scopes) and unchanged files now skip node writes, so old indexes must be rebuilt.
// 6: Level 3 (docs/level3.md): node kinds parameter/local/statement/branch/loop/exit, edge kinds flows_to/reads_local/writes_local.
// 7: perf pass 2026-11-29 — parse_cache table (each file's adapter result, keyed by content hash and code fingerprint).
export const SCHEMA_VERSION = 7;

export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  language TEXT NOT NULL,
  size INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  indexed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('folder','file','library_wall','class','function','method','module_code','global','endpoint','entry_point','parameter','local','statement','branch','loop','exit')),
  name TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  language TEXT NOT NULL,
  path TEXT,
  start_line INTEGER,
  end_line INTEGER,
  parent_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  is_wall INTEGER NOT NULL DEFAULT 0,
  is_own_code INTEGER NOT NULL DEFAULT 1,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS idx_nodes_path ON nodes(path);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id);
CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);
CREATE INDEX IF NOT EXISTS idx_nodes_qname ON nodes(qualified_name);
CREATE INDEX IF NOT EXISTS idx_nodes_kind ON nodes(kind);

CREATE TABLE IF NOT EXISTS edges (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('contains','imports','uses_library','calls','inherits','reads_global','writes_global','bridges_to','flows_to','reads_local','writes_local')),
  source_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  target_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  raw_target TEXT,
  confidence TEXT NOT NULL CHECK (confidence IN ('certain','probable','unknown')),
  authority TEXT NOT NULL CHECK (authority IN ('structure','static-syntax','static-inference','lsp','identifier-match','user-assertion')),
  reason TEXT,
  path TEXT,
  start_line INTEGER,
  end_line INTEGER,
  conditional INTEGER NOT NULL DEFAULT 0,
  meta TEXT,
  CHECK ((confidence = 'unknown' AND target_id IS NULL AND raw_target IS NOT NULL) OR (confidence <> 'unknown' AND target_id IS NOT NULL)),
  CHECK (NOT (authority = 'identifier-match' AND confidence = 'certain'))
);
CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id);
CREATE INDEX IF NOT EXISTS idx_edges_kind ON edges(kind);
CREATE INDEX IF NOT EXISTS idx_edges_path ON edges(path);

CREATE TABLE IF NOT EXISTS parse_failures (
  path TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('skipped','failed')),
  reason TEXT NOT NULL,
  line INTEGER
);
CREATE INDEX IF NOT EXISTS idx_failures_path ON parse_failures(path);

CREATE TABLE IF NOT EXISTS facts (
  category TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  path TEXT,
  line INTEGER
);
CREATE INDEX IF NOT EXISTS idx_facts_category ON facts(category);

-- Cache of each file's adapter result (deflated JSON), so an unchanged file is not parsed again. Trusted only when both
-- the content hash and the code fingerprint (adapters, grammars, runtime) match; otherwise the file is parsed afresh.
CREATE TABLE IF NOT EXISTS parse_cache (
  path TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  code TEXT NOT NULL,
  result BLOB NOT NULL
);

-- What the user last looked at (application/changes.ts): per file, one number per line then (base_*) and now.
CREATE TABLE IF NOT EXISTS review (
  path TEXT PRIMARY KEY,
  base_hash TEXT, base_lines BLOB, base_units TEXT,
  hash TEXT, lines BLOB
);

CREATE TABLE IF NOT EXISTS layout (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  level INTEGER NOT NULL,
  x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL
);
`;
