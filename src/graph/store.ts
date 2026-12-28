import { DatabaseSync, type StatementSync } from "node:sqlite";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { SCHEMA_SQL, SCHEMA_VERSION } from "./schema.js";
import type { Anchor, Confidence, Fact, GraphEdge, GraphNode, NodeKind, ParseFailure } from "../domain/kinds.js";
import { weakest } from "../domain/confidence.js";
import { edgeId, nodeId } from "../domain/ids.js";
import { LEVEL3_EDGE_KINDS_SQL, LEVEL3_NODE_KINDS_SQL } from "../domain/kinds.js";
import type { UnitBody } from "../adapters/contract.js";
import { deflateRawSync, inflateRawSync } from "node:zlib";

/**
 * Per-connection settings (not schema). The default page cache (2 MB) is far smaller than the edge table's indexes on a
 * real project: every insert into the random-keyed primary key and the four edge indexes missed the cache, and inserting
 * edges was a quarter of index time on Django. 128 MB is a ceiling, not an allocation. Waiting up to 10 s for another
 * writer (a second index process, the extension's language-server merge) replaces an immediate "database is locked".
 */
const CONNECTION_PRAGMAS = "PRAGMA cache_size = -131072; PRAGMA busy_timeout = 10000;";

/** True when JSON.parse(JSON.stringify(v)) is indistinguishable from v (see putParseCache). */
function jsonFaithful(v: unknown): boolean {
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v) && !Object.is(v, -0);
  if (typeof v !== "object") return false;
  if (Array.isArray(v)) {
    if (Object.getPrototypeOf(v) !== Array.prototype || Object.keys(v).length !== v.length) return false;
    for (let i = 0; i < v.length; i++) if (!(i in v) || !jsonFaithful(v[i])) return false;
    return true;
  }
  if (Object.getPrototypeOf(v) !== Object.prototype || Object.getOwnPropertySymbols(v).length) return false;
  for (const k of Object.getOwnPropertyNames(v)) {
    const d = Object.getOwnPropertyDescriptor(v, k)!;
    if (!d.enumerable || !("value" in d) || k === "__proto__" || !jsonFaithful(d.value)) return false;
  }
  return true;
}

/**
 * The one graph store (D1, D16). SQLite via node:sqlite. Recursive CTEs answer the impact query.
 * Never build a second in-memory graph beside this.
 */

export interface ImpactHop {
  node: GraphNode;
  depth: number;
  via: GraphEdge;
  /** Weakest confidence along the path from the origin to this node. */
  pathConfidence: Confidence;
}

export interface ImpactResult {
  origin: GraphNode;
  direction: "backward" | "forward";
  hops: ImpactHop[];
  /** Unknown edges met along the way. Each may hide further impact (EC-61). */
  frontier: GraphEdge[];
  depthLimitReached: boolean;
  maxDepth: number;
}

export interface ViewSlice {
  level: 1 | 2 | 3;
  focus: GraphNode | null;
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Edges leaving the slice; target shown as a stub. */
  external: { edge: GraphEdge; target: GraphNode }[];
}

export interface LspEdgeInput { kind: "calls" | "inherits"; fromPath: string; fromLine: number; toPath: string; toLine: number; callee?: string | undefined }
export interface LspSymbolInput { path: string; kind: "class" | "function" | "method"; name: string; container?: string | undefined; startLine: number; endLine: number; detail?: string | undefined }
export interface LspMergeOptions {
  symbols?: LspSymbolInput[] | undefined;
  /** Files whose earlier language-server call edges (call site in the file) are replaced by this call. Symbols are replaced per file when `symbols` lists the file. */
  refreshFiles?: string[] | undefined;
  /** Workspace-relative path → sha256 of the text the language server saw. Files whose index hash differs are skipped. */
  fileHashes?: Record<string, string> | undefined;
  clearAll?: boolean | undefined;
  /** True for languages Skein parses itself; their files never get language-server symbols. */
  isParsedLanguage?: (language: string) => boolean | undefined;
}
export interface LspMergeResult {
  added: number; replacedUnknown: number; unmatched: number; alreadyKnown: number;
  symbolsAdded: number; symbolsSkipped: number; filesRefreshed: number; skippedStale: number; removedStale: number;
  counts: { nodes: number; edges: number; lspNodes: number; lspEdges: number };
}

/** Version of the Level-3 engine (src/adapters/generic/body.ts and the language tables): part of the Level-3 cache key. */
export const LEVEL3_ENGINE = "3";

/** The tables SCHEMA_SQL creates. */
const SKEIN_TABLES = ["meta", "files", "nodes", "edges", "parse_failures", "facts", "parse_cache", "layout", "review"];

export class GraphStore {
  readonly db: DatabaseSync;
  readonly file: string;

  private constructor(db: DatabaseSync, file: string) {
    this.db = db;
    this.file = file;
  }

  /** Prepared statements, compiled once per connection. Preparing on every row was a third of index time on FreeRTOS. */
  private stmts = new Map<string, StatementSync>();
  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) { s = this.db.prepare(sql); this.stmts.set(sql, s); }
    return s;
  }
  private txDepth = 0;

  static async open(file: string, opts: { reset?: boolean } = {}): Promise<GraphStore> {
    if (file !== ":memory:") {
      // The index folder and file usually sit inside the analysed (untrusted) workspace: a `.skein` or `index.db` that is a
      // symbolic link would make Skein create, write into or delete files outside it. Refuse instead of following.
      for (const p of [path.dirname(file), file]) {
        const st = await fs.lstat(p).catch(() => null);
        if (st?.isSymbolicLink()) throw new Error(`refusing to use the index at ${file}: ${p} is a symbolic link`);
      }
      await fs.mkdir(path.dirname(file), { recursive: true });
      if (opts.reset) {
        for (const suffix of ["", "-wal", "-shm"]) {
          try { await fs.unlink(file + suffix); } catch { /* absent */ }
        }
      }
    }
    const db = new DatabaseSync(file);
    // a second process (viewer + MCP server) writing Level-3 rows at the same moment waits instead of failing
    try { db.exec("PRAGMA busy_timeout = 10000"); } catch { /* not a database: the schema step reports it */ }
    const store = new GraphStore(db, file);
    // Skein never creates triggers, views or virtual tables. A database that has them, or that uses one of Skein's table
    // names for something other than a plain table, was not written by Skein (for example a crafted `.skein/index.db`
    // committed to a repository): discard it like an outdated cache, before anything is read from or written to it. This
    // check reads sqlite_master only: reading `meta` first ran a planted `CREATE VIEW meta AS WITH RECURSIVE ...` forever.
    let foreign = false;
    try {
      const own = SKEIN_TABLES.map(() => "?").join(",");
      foreign = (db.prepare(`SELECT count(*) AS c FROM sqlite_master WHERE type IN ('trigger','view') OR (name IN (${own}) AND type <> 'table') OR (type = 'table' AND upper(sql) LIKE 'CREATE VIRTUAL%')`).get(...SKEIN_TABLES) as { c: number }).c > 0;
    } catch { /* not a database: the schema step reports it */ }
    const existing = foreign ? null : store.getMeta("schema_version");
    if ((existing !== null && Number(existing) !== SCHEMA_VERSION) || foreign) {
      // Cache, not source of truth: discard and rebuild (RV-8).
      db.close();
      if (file !== ":memory:") {
        for (const suffix of ["", "-wal", "-shm"]) {
          try { await fs.unlink(file + suffix); } catch { /* absent */ }
        }
      }
      return GraphStore.open(file, { reset: false });
    }
    db.exec(SCHEMA_SQL);
    db.exec(CONNECTION_PRAGMAS);
    // Only a new index needs the version written. Writing it on every open made every query take the write lock, so a
    // query (MCP, viewer, extension) failed with "database is locked" while an index run held it.
    if (existing !== String(SCHEMA_VERSION)) store.setMeta("schema_version", String(SCHEMA_VERSION));
    return store;
  }

  static openInMemory(): GraphStore {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA_SQL);
    db.exec(CONNECTION_PRAGMAS);
    const s = new GraphStore(db, ":memory:");
    s.setMeta("schema_version", String(SCHEMA_VERSION));
    return s;
  }

  close(): void { this.db.close(); }

  // ----- meta -----
  getMeta(key: string): string | null {
    try {
      const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
      return row?.value ?? null;
    } catch { return null; }
  }
  /** True when the index holds anything beyond what opening a new one writes (the schema version). */
  hasContent(): boolean {
    try {
      if (this.db.prepare("SELECT 1 FROM meta WHERE key <> 'schema_version' LIMIT 1").get()) return true;
      return SKEIN_TABLES.some((t) => t !== "meta" && !!this.db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get());
    } catch { return true; }
  }
  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }

  /** Re-entrant: a nested call becomes a savepoint, so callers can wrap a whole index run in one transaction. */
  transaction<T>(fn: () => T): T {
    const sp = `sp${this.txDepth}`;
    this.db.exec(this.txDepth === 0 ? "BEGIN" : `SAVEPOINT ${sp}`);
    this.txDepth++;
    try {
      const r = fn();
      this.txDepth--;
      this.db.exec(this.txDepth === 0 ? "COMMIT" : `RELEASE ${sp}`);
      return r;
    } catch (e) {
      this.txDepth--;
      this.db.exec(this.txDepth === 0 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw e;
    }
  }
  /** Open an outer transaction that later `transaction()` calls nest inside. Pair with `commitOuter`. Works across awaits. */
  beginOuter(): void { this.db.exec("BEGIN"); this.txDepth++; }
  /**
   * Like beginOuter, but takes the write lock up front (BEGIN IMMEDIATE) and, while another connection holds it (a second
   * index run on the same workspace), waits without blocking the event loop, polling until `timeoutMs` has passed.
   */
  async beginOuterImmediate(timeoutMs: number, onWait?: () => void): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let waited = false;
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      for (;;) {
        try { this.db.exec("BEGIN IMMEDIATE"); this.txDepth++; return; } catch (e) {
          if (!/locked|busy/i.test((e as Error).message) || Date.now() > deadline) throw e;
          if (!waited) { waited = true; onWait?.(); }
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    } finally { this.db.exec("PRAGMA busy_timeout = 10000"); }
  }
  commitOuter(): void { this.txDepth--; this.db.exec("COMMIT"); }
  rollbackOuter(): void { if (this.txDepth > 0) { this.txDepth = 0; try { this.db.exec("ROLLBACK"); } catch { /* none open */ } } }

  // ----- files -----
  getFileHash(relPath: string): string | null {
    const row = this.stmt("SELECT content_hash FROM files WHERE path = ?").get(relPath) as { content_hash: string } | undefined;
    return row?.content_hash ?? null;
  }
  upsertFile(relPath: string, hash: string, language: string, size: number, lineCount: number): void {
    this.stmt(`INSERT INTO files(path,content_hash,language,size,line_count,indexed_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(path) DO UPDATE SET content_hash=excluded.content_hash, language=excluded.language, size=excluded.size, line_count=excluded.line_count, indexed_at=excluded.indexed_at`)
      .run(relPath, hash, language, size, lineCount, new Date().toISOString());
  }
  listFiles(): { path: string; content_hash: string; language: string }[] {
    return this.db.prepare("SELECT path, content_hash, language FROM files ORDER BY path").all() as never;
  }
  /** Remove a file's record, its inner nodes (everything anchored in it except the file node itself), and edges seen in it. */
  clearFileContents(relPath: string): void {
    this.stmt("DELETE FROM edges WHERE path = ?").run(relPath);
    this.stmt("DELETE FROM nodes WHERE path = ? AND kind NOT IN ('file','folder','library_wall')").run(relPath);
    this.stmt("DELETE FROM parse_failures WHERE path = ?").run(relPath);
    this.stmt("DELETE FROM facts WHERE path = ?").run(relPath);
  }
  removeFile(relPath: string): void {
    this.clearFileContents(relPath);
    this.dropParseCache(relPath);
    this.db.prepare("DELETE FROM nodes WHERE path = ? AND kind = 'file'").run(relPath);
    this.db.prepare("DELETE FROM files WHERE path = ?").run(relPath);
  }

  // ----- parse cache -----
  /** The cached adapter result for this content and code fingerprint, or undefined (absent, stale, or unreadable). */
  getParseCache(relPath: string, hash: string, code: string): { value: unknown } | "stale" | "none" {
    const row = this.stmt("SELECT content_hash h, code c, result r FROM parse_cache WHERE path = ?").get(relPath) as { h: string; c: string; r: Uint8Array } | undefined;
    if (!row) return "none";
    if (row.h !== hash || row.c !== code) return "stale";
    try { return { value: JSON.parse(inflateRawSync(row.r).toString("utf8")) }; } catch { return "stale"; }
  }
  /**
   * Cache a value only when JSON gives it back exactly: plain objects and arrays of strings, finite numbers, booleans and
   * null. Anything else (a function picked up through an inherited property such as `receivers["hasOwnProperty"]`, an
   * undefined-valued key, a Map, a null-prototype object) would come back different and change what the resolvers see,
   * so the file is parsed again on every run instead. Returns whether it was cached.
   */
  putParseCache(relPath: string, hash: string, code: string, value: unknown): boolean {
    if (!jsonFaithful(value)) { this.dropParseCache(relPath); return false; }
    this.stmt("INSERT INTO parse_cache(path,content_hash,code,result) VALUES(?,?,?,?) ON CONFLICT(path) DO UPDATE SET content_hash=excluded.content_hash, code=excluded.code, result=excluded.result")
      .run(relPath, hash, code, deflateRawSync(JSON.stringify(value), { level: 1 }));
    return true;
  }
  dropParseCache(relPath: string): void { this.stmt("DELETE FROM parse_cache WHERE path = ?").run(relPath); }
  /** Forget that the stored graph is the complete result for the last index input (see indexWorkspace's no-change path). */
  invalidateInputFingerprint(): void { this.stmt("DELETE FROM meta WHERE key = 'input_fingerprint'").run(); }

  // ----- nodes -----
  insertNode(n: GraphNode): void {
    this.stmt(`INSERT INTO nodes(id,kind,name,qualified_name,language,path,start_line,end_line,parent_id,is_wall,is_own_code,meta)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, qualified_name=excluded.qualified_name, language=excluded.language,
        path=excluded.path, start_line=excluded.start_line, end_line=excluded.end_line, parent_id=excluded.parent_id,
        is_wall=excluded.is_wall, is_own_code=excluded.is_own_code, meta=excluded.meta`)
      .run(n.id, n.kind, n.name, n.qualifiedName, n.language, n.anchor?.path ?? null, n.anchor?.startLine ?? null,
        n.anchor?.endLine ?? null, n.parentId, n.isWall ? 1 : 0, n.isOwnCode ? 1 : 0, n.meta ? JSON.stringify(n.meta) : null);
  }
  getNode(id: string): GraphNode | null {
    const row = this.stmt("SELECT * FROM nodes WHERE id = ?").get(id) as NodeRow | undefined;
    return row ? rowToNode(row) : null;
  }
  nodeExists(id: string): boolean {
    return !!this.stmt("SELECT 1 FROM nodes WHERE id = ?").get(id);
  }
  findNodes(q: { name?: string; qualifiedName?: string; path?: string; kind?: NodeKind; limit?: number }): GraphNode[] {
    const where: string[] = []; const args: unknown[] = [];
    if (q.name !== undefined) { where.push("name = ?"); args.push(q.name); }
    if (q.qualifiedName !== undefined) { where.push("qualified_name = ?"); args.push(q.qualifiedName); }
    if (q.path !== undefined) { where.push("path = ?"); args.push(q.path); }
    if (q.kind !== undefined) { where.push("kind = ?"); args.push(q.kind); }
    else where.push(`kind NOT IN (${LEVEL3_NODE_KINDS_SQL})`); // Level-3 rows only when asked for by kind
    const sql = `SELECT * FROM nodes ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY path, start_line LIMIT ?`;
    args.push(q.limit ?? 500);
    return (this.db.prepare(sql).all(...(args as never[])) as unknown as NodeRow[]).map(rowToNode);
  }
  searchNodes(text: string, limit = 50): GraphNode[] {
    const like = `%${text.replace(/[%_]/g, (m) => "\\" + m)}%`;
    return (this.db.prepare(`SELECT * FROM nodes WHERE (name LIKE ? ESCAPE '\\' OR qualified_name LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\')
      AND kind NOT IN ('folder',${LEVEL3_NODE_KINDS_SQL}) ORDER BY CASE WHEN name = ? THEN 0 WHEN name LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END, length(name), path LIMIT ?`)
      .all(like, like, like, text, `${text}%`, limit) as unknown as NodeRow[]).map(rowToNode);
  }
  children(parentId: string): GraphNode[] {
    return (this.db.prepare(`SELECT * FROM nodes WHERE parent_id = ? AND kind NOT IN (${LEVEL3_NODE_KINDS_SQL}) ORDER BY kind, name`).all(parentId) as unknown as NodeRow[]).map(rowToNode);
  }
  nodesInFile(relPath: string): GraphNode[] {
    return (this.db.prepare(`SELECT * FROM nodes WHERE path = ? AND kind NOT IN ('file','folder','library_wall',${LEVEL3_NODE_KINDS_SQL}) ORDER BY start_line`).all(relPath) as unknown as NodeRow[]).map(rowToNode);
  }
  fileNode(relPath: string): GraphNode | null {
    const row = this.stmt("SELECT * FROM nodes WHERE path = ? AND kind = 'file'").get(relPath) as NodeRow | undefined;
    return row ? rowToNode(row) : null;
  }
  /** Level 1/2 counts: Level-3 rows (cached on demand) are not part of the index size. */
  countNodes(): number { return (this.db.prepare(`SELECT count(*) c FROM nodes WHERE kind NOT IN (${LEVEL3_NODE_KINDS_SQL})`).get() as { c: number }).c; }
  countEdges(): number { return (this.db.prepare(`SELECT count(*) c FROM edges WHERE kind NOT IN (${LEVEL3_EDGE_KINDS_SQL})`).get() as { c: number }).c; }

  // ----- edges -----
  insertEdge(e: GraphEdge): void {
    this.stmt(`INSERT INTO edges(id,kind,source_id,target_id,raw_target,confidence,authority,reason,path,start_line,end_line,conditional,meta)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
      .run(e.id, e.kind, e.sourceId, e.targetId, e.rawTarget, e.confidence, e.authority, e.reason, e.anchor?.path ?? null,
        e.anchor?.startLine ?? null, e.anchor?.endLine ?? null, e.conditional ? 1 : 0, e.meta ? JSON.stringify(e.meta) : null);
  }
  getEdge(id: string): GraphEdge | null {
    const row = this.stmt("SELECT * FROM edges WHERE id = ?").get(id) as EdgeRow | undefined;
    return row ? rowToEdge(row) : null;
  }
  /** Level-3 rows (the steps inside a function, cached on demand) are never among the links of a node: level3Rows has them. */
  edgesFrom(nodeId: string): GraphEdge[] {
    return (this.db.prepare(`SELECT * FROM edges WHERE source_id = ? AND kind NOT IN (${LEVEL3_EDGE_KINDS_SQL}) ORDER BY kind, start_line`).all(nodeId) as unknown as EdgeRow[]).map(rowToEdge);
  }
  edgesTo(nodeId: string): GraphEdge[] {
    return (this.db.prepare(`SELECT * FROM edges WHERE target_id = ? AND kind NOT IN (${LEVEL3_EDGE_KINDS_SQL}) ORDER BY kind, path, start_line`).all(nodeId) as unknown as EdgeRow[]).map(rowToEdge);
  }
  unknownEdges(limit = 1000): GraphEdge[] {
    return (this.db.prepare("SELECT * FROM edges WHERE confidence = 'unknown' ORDER BY path, start_line LIMIT ?").all(limit) as unknown as EdgeRow[]).map(rowToEdge);
  }
  edgesByKind(kind: string, limit = 5000): GraphEdge[] {
    return (this.db.prepare("SELECT * FROM edges WHERE kind = ? ORDER BY path, start_line LIMIT ?").all(kind, limit) as unknown as EdgeRow[]).map(rowToEdge);
  }
  /** Files that have edges into or out of this file: the set to re-resolve after it changes. */
  neighbourFiles(relPath: string): string[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT n.path AS p FROM edges e JOIN nodes n ON n.id = e.target_id
        WHERE e.path = ? AND n.path IS NOT NULL AND n.path <> ?
      UNION
      SELECT DISTINCT e.path AS p FROM edges e JOIN nodes n ON n.id = e.target_id
        WHERE n.path = ? AND e.path IS NOT NULL AND e.path <> ?`).all(relPath, relPath, relPath, relPath) as { p: string }[];
    return rows.map((r) => r.p);
  }

  // ----- tier A: language-server edges (D22) -----
  /** Innermost unit (function/method/class/module_code) in `relPath` containing `line`, else the file node. */
  unitAt(relPath: string, line: number): GraphNode | null {
    const rows = this.db.prepare(`SELECT * FROM nodes WHERE path = ? AND kind IN ('function','method','class','module_code') AND start_line <= ? AND end_line >= ?
      ORDER BY (end_line - start_line) ASC LIMIT 20`).all(relPath, line, line) as unknown as NodeRow[];
    // a node that stands for several definitions (overloads) holds only the lines of each, not what is between them
    for (const row of rows) { const n = rowToNode(row); const parts = n.meta?.parts as [number, number][] | undefined; if (!parts || parts.some(([a, b]) => a <= line && b >= line)) return n; }
    return this.fileNode(relPath);
  }
  /**
   * Merge what a language server reported (the language-server tier, D22/D23). Rules:
   * - Edges are `certain` with authority `lsp`: a language server returns resolved references. Only what the server returned
   *   is stored; nothing is inferred from names.
   * - Symbols become class/function/method nodes with `meta.source = "lsp"`, but only in files Skein's own parsers did not
   *   handle (`isParsedLanguage` false and no syntax-derived units in the file). Syntax-derived nodes and edges are never
   *   overwritten: an lsp edge that duplicates an existing static edge is skipped.
   * - A static `unknown` edge at the same call site is superseded when the call-site token (`callee`) or the target's name
   *   matches its raw target, or, without either, when it is the only unknown on that line and the server reported a single
   *   target there. The superseded edge ids are kept in the lsp edge's meta so `reconcileLsp` can drop them again when a
   *   re-index re-emits them.
   * - Staleness: every lsp node and edge records the content hash of its file(s) at merge time. `reconcileLsp` (run after each
   *   index and at the start of every merge) deletes lsp data whose file hash changed, so stale results never outlive an edit.
   *   Optional `fileHashes` lets the caller say which file content its results came from; mismatching files are skipped.
   */
  mergeLspEdges(edges: LspEdgeInput[], opts: LspMergeOptions = {}): LspMergeResult {
    const isParsed = opts.isParsedLanguage ?? (() => false);
    const res: LspMergeResult = { added: 0, replacedUnknown: 0, unmatched: 0, alreadyKnown: 0, symbolsAdded: 0, symbolsSkipped: 0, filesRefreshed: 0, skippedStale: 0, removedStale: 0, counts: { nodes: 0, edges: 0, lspNodes: 0, lspEdges: 0 } };
    const hashOf = this.db.prepare("SELECT content_hash h, language l FROM files WHERE path = ?");
    const fileInfo = (p: string) => hashOf.get(p) as { h: string; l: string } | undefined;
    const staleInput = (p: string) => { const want = opts.fileHashes?.[p]; if (!want) return false; const have = fileInfo(p)?.h; return have !== undefined && have !== want; };
    this.transaction(() => {
      // Language-server data can change what the next index derives (dispatch reads inherits edges), so the next index
      // must not take the no-change path.
      this.invalidateInputFingerprint();
      res.removedStale = this.reconcileLspInner();
      if (opts.clearAll) this.clearLspData();
      // Refresh: drop earlier lsp results that came from these files (symbols in them, edges whose call site is in them).
      for (const p of new Set(opts.refreshFiles ?? [])) {
        for (const r of this.db.prepare("SELECT * FROM edges WHERE authority = 'lsp' AND kind <> 'contains' AND path = ?").all(p) as unknown as EdgeRow[]) this.dropLspEdge(rowToEdge(r), true);
        res.filesRefreshed++;
      }
      // Symbols first, so edges can attach to them.
      const syntaxUnits = this.db.prepare("SELECT count(*) c FROM nodes WHERE path = ? AND kind IN ('class','function','method','module_code','global') AND (meta IS NULL OR json_extract(meta,'$.source') IS NOT 'lsp')");
      const byFile = new Map<string, LspSymbolInput[]>();
      for (const s of opts.symbols ?? []) { const a = byFile.get(s.path); if (a) a.push(s); else byFile.set(s.path, [s]); }
      for (const [p, syms] of byFile) {
        const info = fileInfo(p); const file = this.fileNode(p);
        if (!info || !file || file.isWall || staleInput(p)) { res.symbolsSkipped += syms.length; if (info && staleInput(p)) res.skippedStale++; continue; }
        if (isParsed(info.l) || (syntaxUnits.get(p) as { c: number }).c > 0) { res.symbolsSkipped += syms.length; continue; }
        // Upsert (deterministic ids), then delete the file's lsp nodes the server no longer reports. Upserting keeps the
        // lsp edges other files already have into unchanged symbols.
        const keep = new Set<string>();
        const qnames = new Map<string, string>(); // container chain → node id
        const used = new Set<string>();
        // Parents before children: shorter container chains first, then by line.
        const sorted = [...syms].sort((a, b) => (a.container ?? "").split(".").filter(Boolean).length - (b.container ?? "").split(".").filter(Boolean).length || a.startLine - b.startLine);
        for (const s of sorted) {
          if (s.endLine < s.startLine) { res.symbolsSkipped++; continue; }
          let qn = s.container ? `${s.container}.${s.name}` : s.name;
          for (let k = 2; used.has(`${s.kind}|${qn}`); k++) qn = `${s.container ? s.container + "." : ""}${s.name}#${k}`;
          used.add(`${s.kind}|${qn}`);
          const id = "n_lsp_" + edgeId("lsp-node", s.kind, qn, null, p, null).slice(2);
          const parentId = (s.container && qnames.get(s.container)) || file.id;
          this.insertNode({ id, kind: s.kind, name: s.name, qualifiedName: qn, language: file.language, anchor: { path: p, startLine: s.startLine, endLine: s.endLine }, parentId, isWall: false, isOwnCode: file.isOwnCode,
            meta: { source: "lsp", lspHash: info.h, ...(s.detail ? { detail: s.detail } : {}) } });
          this.insertEdge({ id: edgeId("contains", parentId, id, null, p, s.startLine), kind: "contains", sourceId: parentId, targetId: id, rawTarget: null, confidence: "certain", authority: "lsp", reason: "symbol reported by the language server", anchor: { path: p, startLine: s.startLine, endLine: s.startLine }, conditional: false, meta: { source: "lsp", lspHash: info.h } });
          if (!qnames.has(qn)) qnames.set(qn, id);
          keep.add(id);
          res.symbolsAdded++;
        }
        for (const r of this.db.prepare("SELECT id FROM nodes WHERE path = ? AND json_extract(meta,'$.source') = 'lsp'").all(p) as { id: string }[]) if (!keep.has(r.id)) this.db.prepare("DELETE FROM nodes WHERE id = ?").run(r.id);
      }
      // Edges. How many distinct targets the server reported per call-site line (for the single-unknown rule).
      const perLine = new Map<string, Set<string>>();
      for (const e of edges) { const k = `${e.kind}|${e.fromPath}|${e.fromLine}`; const s = perLine.get(k) ?? new Set<string>(); s.add(`${e.toPath}|${e.toLine}`); perLine.set(k, s); }
      const unknownsAt = this.db.prepare("SELECT id, raw_target FROM edges WHERE source_id = ? AND kind = ? AND confidence = 'unknown' AND start_line = ?");
      const staticSame = this.db.prepare("SELECT 1 FROM edges WHERE source_id = ? AND target_id = ? AND kind = ? AND start_line = ? AND authority <> 'lsp' AND confidence <> 'unknown' LIMIT 1");
      const delEdge = this.db.prepare("DELETE FROM edges WHERE id = ?");
      for (const e of edges) {
        if (staleInput(e.fromPath) || staleInput(e.toPath)) { res.skippedStale++; continue; }
        const src = this.unitAt(e.fromPath, e.fromLine); const dst = this.unitAt(e.toPath, e.toLine);
        if (!src || !dst || src.id === dst.id || dst.kind === "file") { res.unmatched++; continue; }
        if (staticSame.get(src.id, dst.id, e.kind, e.fromLine)) { res.alreadyKnown++; continue; }
        const id = edgeId(e.kind, src.id, dst.id, null, e.fromPath, e.fromLine);
        if (this.getEdge(id)) continue;
        const unknowns = unknownsAt.all(src.id, e.kind, e.fromLine) as { id: string; raw_target: string | null }[];
        const last = (s: string | null) => (s ?? "").replace(/\(.*$/s, "").split(/\.|::|->|#/).pop()?.trim() ?? "";
        let hit = unknowns.filter((u) => e.callee ? last(u.raw_target) === e.callee : last(u.raw_target) === dst.name);
        if (!hit.length && !e.callee && unknowns.length === 1 && perLine.get(`${e.kind}|${e.fromPath}|${e.fromLine}`)!.size === 1) hit = unknowns;
        const replaced: GraphEdge[] = [];
        for (const u of hit) { const g = this.getEdge(u.id); if (g) replaced.push(g); delEdge.run(u.id); res.replacedUnknown++; }
        const srcHash = fileInfo(e.fromPath)?.h ?? null; const dstHash = fileInfo(e.toPath)?.h ?? null;
        this.insertEdge({ id, kind: e.kind, sourceId: src.id, targetId: dst.id, rawTarget: null, confidence: "certain", authority: "lsp", reason: "reported by the language server",
          anchor: { path: e.fromPath, startLine: e.fromLine, endLine: e.fromLine }, conditional: false,
          meta: { source: "lsp", srcHash, dstHash, ...(replaced.length ? { replaced } : {}), ...(e.callee ? { callee: e.callee } : {}) } });
        res.added++;
      }
      this.writeLspFact();
    });
    res.counts = { nodes: this.countNodes(), edges: this.countEdges(), ...this.lspCounts() };
    return res;
  }

  /** Files known to the index, for the language-server pass: language, whether Skein parsed it, and its unknown edge count. */
  lspPlan(isParsedLanguage: (language: string) => boolean, limit = 100000): { path: string; language: string; parsed: boolean; units: number; unknown: number; hash: string }[] {
    const rows = this.db.prepare(`SELECT f.path, f.language, f.content_hash hash,
        (SELECT count(*) FROM nodes n WHERE n.path = f.path AND n.kind IN ('class','function','method')) units,
        (SELECT count(*) FROM edges e WHERE e.path = f.path AND e.confidence = 'unknown' AND e.kind IN ('calls','inherits')) unknown
      FROM files f JOIN nodes fn ON fn.path = f.path AND fn.kind = 'file' AND fn.is_wall = 0 AND fn.is_own_code = 1
      WHERE f.content_hash <> 'skipped' ORDER BY unknown DESC, f.path LIMIT ?`).all(limit) as { path: string; language: string; hash: string; units: number; unknown: number }[];
    return rows.map((r) => ({ ...r, parsed: isParsedLanguage(r.language) }));
  }

  /** Drop stale language-server data and re-apply superseded unknowns. Call after every index. Returns rows removed. */
  reconcileLsp(): number { return this.transaction(() => { const n = this.reconcileLspInner(); this.writeLspFact(); return n; }); }

  private reconcileLspInner(): number {
    let removed = 0;
    const hashes = new Map((this.db.prepare("SELECT path, content_hash h FROM files").all() as { path: string; h: string }[]).map((r) => [r.path, r.h]));
    const delNode = this.db.prepare("DELETE FROM nodes WHERE id = ?"); const delEdge = this.db.prepare("DELETE FROM edges WHERE id = ?");
    // lsp nodes: file changed, vanished, or now parsed by Skein itself (syntax-derived units present).
    const parsedNow = this.db.prepare("SELECT 1 FROM nodes WHERE path = ? AND kind IN ('class','function','method','module_code','global') AND (meta IS NULL OR json_extract(meta,'$.source') IS NOT 'lsp') LIMIT 1");
    for (const r of this.db.prepare("SELECT id, path, json_extract(meta,'$.lspHash') h FROM nodes WHERE json_extract(meta,'$.source') = 'lsp'").all() as { id: string; path: string; h: string }[]) {
      if (hashes.get(r.path) !== r.h || parsedNow.get(r.path)) { removed += Number(delNode.run(r.id).changes ?? 0); }
    }
    // lsp edges: either end's file changed. Edges into deleted nodes are already gone (ON DELETE CASCADE).
    const edgeRows = this.db.prepare(`SELECT e.*, t.path tp FROM edges e LEFT JOIN nodes t ON t.id = e.target_id WHERE e.authority = 'lsp' AND e.kind <> 'contains'`).all() as unknown as (EdgeRow & { tp: string | null })[];
    for (const r of edgeRows) {
      const e = rowToEdge(r); const m = (e.meta ?? {}) as { srcHash?: string | null; dstHash?: string | null; replaced?: GraphEdge[] };
      const srcStale = !!m.srcHash && hashes.get(r.path ?? "") !== m.srcHash;
      const dstStale = !!m.dstHash && r.tp !== null && hashes.get(r.tp) !== m.dstHash;
      if (srcStale || dstStale) { this.dropLspEdge(e, !srcStale); removed++; continue; }
      // A re-index re-emits the static unknown edge this lsp edge superseded; drop it again.
      for (const u of m.replaced ?? []) delEdge.run(u.id);
    }
    return removed;
  }

  /** Delete one lsp edge. With `restore`, the static unknown edges it superseded come back (their call site did not change). */
  private dropLspEdge(e: GraphEdge, restore: boolean): void {
    this.db.prepare("DELETE FROM edges WHERE id = ?").run(e.id);
    if (!restore) return;
    for (const u of ((e.meta ?? {}) as { replaced?: GraphEdge[] }).replaced ?? []) if (this.nodeExists(u.sourceId)) this.insertEdge(u);
  }

  private clearLspData(): void {
    for (const r of this.db.prepare("SELECT * FROM edges WHERE authority = 'lsp' AND kind <> 'contains'").all() as unknown as EdgeRow[]) this.dropLspEdge(rowToEdge(r), true);
    this.db.prepare("DELETE FROM nodes WHERE json_extract(meta,'$.source') = 'lsp'").run();
  }

  lspCounts(): { lspNodes: number; lspEdges: number } {
    const n = this.db.prepare("SELECT count(*) c FROM nodes WHERE json_extract(meta,'$.source') = 'lsp'").get() as { c: number };
    const e = this.db.prepare("SELECT count(*) c FROM edges WHERE authority = 'lsp' AND kind <> 'contains'").get() as { c: number };
    return { lspNodes: n.c, lspEdges: e.c };
  }

  private writeLspFact(): void {
    const c = this.lspCounts();
    this.db.prepare("DELETE FROM facts WHERE category = 'coverage' AND key = 'lsp'").run();
    if (c.lspNodes || c.lspEdges) this.db.prepare("INSERT INTO facts(category,key,value,path,line) VALUES('coverage','lsp',?,NULL,NULL)").run(JSON.stringify({ edges: c.lspEdges, symbols: c.lspNodes }));
  }

  // ----- failures & facts -----
  addFailure(f: ParseFailure): void {
    this.stmt("INSERT INTO parse_failures(path,severity,reason,line) VALUES(?,?,?,?)").run(f.path, f.severity, f.reason, f.line);
  }
  listFailures(): ParseFailure[] {
    return this.db.prepare("SELECT path, severity, reason, line FROM parse_failures ORDER BY path").all() as never;
  }
  clearFacts(category?: string): void {
    if (category) this.db.prepare("DELETE FROM facts WHERE category = ?").run(category);
    else this.db.exec("DELETE FROM facts");
  }
  addFact(f: Fact): void {
    // a start command may carry a password (`TOKEN=... node app.js`): its value is never stored
    f = { ...f, value: f.value.replace(/\b([A-Za-z0-9_]{0,60}(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY))=(?!=)("[^"]*"|'[^']*'|[^\s"']+)/gi, "$1=***") };
    this.stmt("INSERT INTO facts(category,key,value,path,line) VALUES(?,?,?,?,?)").run(f.category, f.key, f.value, f.path, f.line);
  }
  listFacts(category?: string): Fact[] {
    if (category) return this.db.prepare("SELECT * FROM facts WHERE category = ? ORDER BY key").all(category) as never;
    return this.db.prepare("SELECT * FROM facts ORDER BY category, key").all() as never;
  }

  // ----- layout cache -----
  saveLayout(level: number, positions: { id: string; x: number; y: number; z: number }[]): void {
    const stmt = this.db.prepare("INSERT INTO layout(node_id,level,x,y,z) VALUES(?,?,?,?,?) ON CONFLICT(node_id) DO UPDATE SET level=excluded.level,x=excluded.x,y=excluded.y,z=excluded.z");
    this.transaction(() => { for (const p of positions) stmt.run(p.id, level, p.x, p.y, p.z); });
  }
  loadLayout(level: number): Map<string, { x: number; y: number; z: number }> {
    const rows = this.db.prepare("SELECT node_id, x, y, z FROM layout WHERE level = ?").all(level) as { node_id: string; x: number; y: number; z: number }[];
    return new Map(rows.map((r) => [r.node_id, { x: r.x, y: r.y, z: r.z }]));
  }

  // ----- the impact query (D6) -----
  /**
   * Backward: everything that depends on `originId`, transitively, following dependency edges in reverse.
   * Forward: everything `originId` depends on. `contains` is excluded: nesting is not a dependency (EC-63).
   * Path confidence is the weakest edge on the path. Unknown edges stop the walk and are reported as frontier.
   */
  impact(originId: string, direction: "backward" | "forward", maxDepth = 12): ImpactResult | null {
    const origin = this.getNode(originId);
    if (!origin) return null;
    const depKinds = "('imports','uses_library','calls','inherits','reads_global','writes_global','bridges_to')";
    // backward: walk edges where target = current, collect source. forward: source = current, collect target.
    const [fromCol, toCol] = direction === "backward" ? ["target_id", "source_id"] : ["source_id", "target_id"];
    // Breadth-first, one visit per node. (A recursive CTE that enumerates paths grows exponentially on real graphs:
    // on Flask it exhausted the disk with temp storage.) Each node keeps its shortest depth; among shortest paths the
    // strongest path confidence wins, so a dependent reachable by an all-certain path is reported certain.
    const next = this.db.prepare(`SELECT * FROM edges WHERE ${fromCol} = ? AND kind IN ${depKinds} AND confidence <> 'unknown' AND ${toCol} IS NOT NULL ORDER BY ${direction === "forward" ? "start_line, id" : "id"}`);
    const best = new Map<string, { depth: number; conf: Confidence; via: GraphEdge }>();
    let level: string[] = [originId];
    let depthLimitReached = false;
    for (let depth = 1; level.length > 0; depth++) {
      const found: string[] = [];
      for (const id of level) {
        const conf = id === originId ? "certain" : best.get(id)!.conf;
        for (const row of next.all(id) as unknown as EdgeRow[]) {
          const to = direction === "backward" ? row.source_id : row.target_id!;
          if (to === originId) continue;
          const c: Confidence = conf === "probable" || row.confidence === "probable" ? "probable" : "certain";
          const prev = best.get(to);
          if (depth > maxDepth) { if (!prev) { depthLimitReached = true; break; } continue; }
          if (!prev) { best.set(to, { depth, conf: c, via: rowToEdge(row) }); found.push(to); }
          else if (prev.depth === depth && prev.conf === "probable" && c === "certain") { prev.conf = c; prev.via = rowToEdge(row); }
        }
        if (depthLimitReached) break;
      }
      if (depth > maxDepth) break;
      level = found;
    }
    const hops: ImpactHop[] = [];
    // Forward results stay in the order found: by depth, then in the order the calls appear in the source.
    const ordered = direction === "forward" ? [...best.entries()] : [...best.entries()].sort((a, z) => a[1].depth - z[1].depth || (a[0] < z[0] ? -1 : 1));
    for (const [id, b] of ordered) {
      const node = this.getNode(id);
      if (!node) continue;
      hops.push({ node, depth: b.depth, via: b.via, pathConfidence: b.conf });
    }
    // Frontier: unknown edges that may hide more results (EC-61).
    const frontier: GraphEdge[] = [];
    if (direction === "forward") {
      // What the origin and its dependencies call but could not be resolved: each may be a further dependency.
      const stmt = this.db.prepare("SELECT * FROM edges WHERE confidence = 'unknown' AND kind IN " + depKinds + " AND source_id = ? ORDER BY path, start_line");
      for (const id of [originId, ...hops.map((h) => h.node.id)]) for (const row of stmt.all(id) as unknown as EdgeRow[]) frontier.push(rowToEdge(row));
    } else {
      // A hidden dependent is an unresolved reference that could name the origin or one of its dependents, e.g. `x.helper()`
      // for `helper`. (The unknown calls the origin and its dependents make cannot hide anyone who depends on them; listing
      // them buried the relevant entries: 440 on FreeRTOS's configASSERT.)
      const names = new Set<string>([origin.name, ...hops.filter((h) => h.node.kind !== "file" && h.node.kind !== "folder").map((h) => h.node.name)]);
      // Calls whose target is computed at runtime (getattr results, function pointers, subscripts) may reach anything, so
      // those leaving the origin or a dependent are kept too.
      const visited = new Set<string>([originId, ...hops.map((h) => h.node.id)]);
      const runtime = /runtime|function pointer|computed|result of another call|container by index/;
      const rows = this.db.prepare(`SELECT id, source_id, raw_target, reason FROM edges WHERE confidence = 'unknown' AND kind IN ${depKinds}`).all() as { id: string; source_id: string; raw_target: string; reason: string | null }[];
      for (const r of rows) {
        const last = r.raw_target.split(/\.|->/).pop() ?? "";
        if (names.has(last) || (visited.has(r.source_id) && runtime.test(r.reason ?? ""))) { const e = this.getEdge(r.id); if (e) frontier.push(e); }
      }
      frontier.sort((a, b) => ((a.anchor?.path ?? "") < (b.anchor?.path ?? "") ? -1 : (a.anchor?.path ?? "") > (b.anchor?.path ?? "") ? 1 : (a.anchor?.startLine ?? 0) - (b.anchor?.startLine ?? 0)));
    }
    return { origin, direction, hops, frontier, depthLimitReached, maxDepth };
  }

  // ----- views (D1: filters over one store) -----
  viewLevel1(expandFolders: Set<string> = new Set(), maxChildren = 200): ViewSlice {
    // Root folder + first level expanded by default; folder → file edges aggregated from inner edges.
    const root = this.db.prepare("SELECT * FROM nodes WHERE kind = 'folder' AND parent_id IS NULL").get() as NodeRow | undefined;
    const nodes: GraphNode[] = [];
    if (!root) return { level: 1, focus: null, nodes, edges: [], external: [] };
    const rootNode = rowToNode(root);
    nodes.push(rootNode);
    const open = new Set<string>([rootNode.id, ...expandFolders]);
    const stack = [rootNode];
    while (stack.length) {
      const cur = stack.pop()!;
      if (!open.has(cur.id)) continue;
      const kids = this.children(cur.id).slice(0, maxChildren);
      for (const k of kids) { nodes.push(k); if (k.kind === "folder") stack.push(k); }
    }
    const visible = new Set(nodes.map((n) => n.id));
    // Edges between visible file nodes: imports/uses_library/bridges at file level, plus inner edges rolled up to the file.
    // Each end's file is looked up through the path index. Left to itself SQLite looked it up through the kind index, walking
    // every file node for every edge (192 s on Django). The rows and their order are the same as before.
    const edgeRows = (this.db.prepare(`
      SELECT e.*,
        CASE WHEN s.kind IN ('file','library_wall') THEN s.id ELSE (SELECT id FROM nodes INDEXED BY idx_nodes_path WHERE path = s.path AND kind = 'file') END AS sfile,
        CASE WHEN t.kind IN ('file','library_wall') THEN t.id ELSE (SELECT id FROM nodes INDEXED BY idx_nodes_path WHERE path = t.path AND kind = 'file') END AS tfile
      FROM edges e
        JOIN nodes s ON s.id = e.source_id
        JOIN nodes t ON t.id = e.target_id
      WHERE e.kind IN ('imports','uses_library','calls','inherits','reads_global','writes_global','bridges_to') AND e.target_id IS NOT NULL`)
      .all() as unknown as (EdgeRow & { sfile: string | null; tfile: string | null })[]).filter((r) => r.sfile !== null && r.tfile !== null && r.sfile !== r.tfile) as (EdgeRow & { sfile: string; tfile: string })[];
    // Roll up to the nearest visible ancestor so collapsed folders still show links.
    const ancestorCache = new Map<string, string | null>();
    const visibleAncestor = (id: string): string | null => {
      if (visible.has(id)) return id;
      if (ancestorCache.has(id)) return ancestorCache.get(id)!;
      let cur = this.getNode(id); let res: string | null = null;
      while (cur) { if (visible.has(cur.id)) { res = cur.id; break; } cur = cur.parentId ? this.getNode(cur.parentId) : null; }
      ancestorCache.set(id, res); return res;
    };
    const agg = new Map<string, GraphEdge>();
    for (const r of edgeRows) {
      const a = visibleAncestor(r.sfile); const b = visibleAncestor(r.tfile);
      if (!a || !b || a === b) continue;
      const key = `${r.kind}|${a}|${b}`;
      const existing = agg.get(key);
      const conf = r.confidence as Confidence;
      if (existing) {
        existing.confidence = weakest(existing.confidence, conf);
        (existing.meta as { count: number }).count++;
      } else {
        agg.set(key, { id: `agg_${key}`, kind: r.kind as GraphEdge["kind"], sourceId: a, targetId: b, rawTarget: null, confidence: conf,
          authority: r.authority as GraphEdge["authority"], reason: null, anchor: null, conditional: false, meta: { count: 1 } } as GraphEdge);
      }
    }
    return { level: 1, focus: null, nodes, edges: [...agg.values()], external: [] };
  }

  viewLevel2(fileNodeId: string): ViewSlice | null {
    const file = this.getNode(fileNodeId);
    if (!file || file.kind !== "file" || !file.anchor) return null;
    // Level 2 never shows the inside of a unit (Level-3 rows are cached in the same store on demand)
    const inner = this.nodesInFile(file.anchor.path).filter((n) => !LEVEL3_KINDS.has(n.kind as string));
    const ids = new Set([file.id, ...inner.map((n) => n.id)]);
    const edges: GraphEdge[] = []; const external: ViewSlice["external"] = [];
    const rows = this.db.prepare("SELECT * FROM edges WHERE path = ? OR source_id = ?").all(file.anchor.path, file.id) as unknown as EdgeRow[];
    for (const r of rows) {
      const e = rowToEdge(r);
      if (LEVEL3_EDGE_KINDS.has(e.kind as string) || !ids.has(e.sourceId) && e.sourceId !== file.id) continue;
      if (e.targetId && ids.has(e.targetId)) edges.push(e);
      else if (e.targetId) { const t = this.getNode(e.targetId); if (t) external.push({ edge: e, target: t }); }
      else edges.push(e); // unknown edge: drawn as a dangling stub
    }
    return { level: 2, focus: file, nodes: [file, ...inner], edges, external };
  }

  // ----- compact viewer slices (D24). Still filters over this one store; columnar only to keep large payloads small. -----

  /**
   * Project overview: every own-code folder and file, plus library walls, with dependency edges rolled up to file level.
   * Above `maxFiles` files, folders are collapsed breadth-first from the deepest level until the visible set fits the
   * budget (`expandFolders` forces folders open). Unknown edges have no target, so they are counted per visible node.
   */
  viewOverviewCompact(opts: { maxFiles?: number | undefined; expandFolders?: string[] | undefined } = {}): CompactSlice {
    const maxFiles = opts.maxFiles ?? DEFAULT_BUDGET.files;
    const rows = this.db.prepare(`SELECT id, kind, name, qualified_name, language, path, start_line, end_line, parent_id, is_wall FROM nodes
      WHERE kind IN ('folder','file','library_wall') ORDER BY kind DESC, path`).all() as unknown as StructRow[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const kids = new Map<string, StructRow[]>();
    for (const r of rows) if (r.parent_id) { const k = kids.get(r.parent_id); if (k) k.push(r); else kids.set(r.parent_id, [r]); }
    const fileRows = rows.filter((r) => r.kind === "file");
    // files below each folder, for budget decisions and for the size of a collapsed folder
    const filesBelow = new Map<string, number>();
    for (const f of fileRows) { let p = f.parent_id; while (p) { filesBelow.set(p, (filesBelow.get(p) ?? 0) + 1); p = byId.get(p)?.parent_id ?? null; } }
    const root = rows.find((r) => r.kind === "folder" && r.parent_id === null);
    const open = new Set<string>();
    let aggregated = false;
    if (root) {
      if (fileRows.length <= maxFiles) { for (const r of rows) if (r.kind === "folder") open.add(r.id); }
      else {
        aggregated = true;
        // Breadth-first: open a folder only if the visible count stays within budget.
        let visible = 1; const queue = [root];
        open.add(root.id); visible += kids.get(root.id)?.length ?? 0;
        for (const id of opts.expandFolders ?? []) if (byId.get(id)?.kind === "folder") { let p: string | null = id; while (p) { if (!open.has(p)) { open.add(p); visible += kids.get(p)?.length ?? 0; } p = byId.get(p)?.parent_id ?? null; } }
        while (queue.length) {
          const cur = queue.shift()!;
          for (const k of kids.get(cur.id) ?? []) {
            if (k.kind !== "folder") continue;
            if (!open.has(k.id)) { const add = kids.get(k.id)?.length ?? 0; if (visible + add > maxFiles) continue; open.add(k.id); visible += add; }
            queue.push(k);
          }
        }
      }
    }
    // visible = root + children of open folders
    const vis: StructRow[] = [];
    if (root) { vis.push(root); for (const r of rows) if (r.parent_id && open.has(r.parent_id)) vis.push(r); }
    // Files expanded in place (their ids arrive in expandFolders): their symbols join the slice, parented as stored.
    const expandedFiles = new Map<string, string>(); // file id -> path
    for (const id of opts.expandFolders ?? []) { const r = byId.get(id); if (r?.kind === "file" && r.path !== null && vis.some((v) => v.id === id)) expandedFiles.set(id, r.path); }
    const symRows: StructRow[] = [];
    for (const p of expandedFiles.values()) symRows.push(...(this.db.prepare(`SELECT id, kind, name, qualified_name, language, path, start_line, end_line, parent_id, is_wall FROM nodes
      WHERE path = ? AND kind NOT IN (${STRUCTURE_KINDS_SQL}) ORDER BY start_line`).all(p) as unknown as StructRow[]));
    vis.push(...symRows);
    const visIdx = new Map(vis.map((r, i) => [r.id, i]));
    const visibleAncestor = (id: string): number => {
      let cur: string | null = id;
      while (cur) { const i = visIdx.get(cur); if (i !== undefined) return i; cur = byId.get(cur)?.parent_id ?? null; }
      return -1;
    };
    const fileOf = this.fileRollupEdges();
    const agg = new Map<string, number>();
    const b = new CompactBuilder("overview");
    for (const r of vis) b.addNode(r, r.parent_id ? (visIdx.get(r.parent_id) ?? -1) : -1);
    const symCount = new Map((this.db.prepare(`SELECT path, count(*) c FROM nodes WHERE kind NOT IN (${STRUCTURE_KINDS_SQL}) GROUP BY path`).all() as { path: string; c: number }[]).map((r) => [r.path, r.c]));
    vis.forEach((r, i) => {
      if (r.kind === "file") b.weight[i] = symCount.get(r.path ?? "") ?? 0;
      else if (r.kind === "folder") { b.weight[i] = filesBelow.get(r.id) ?? 0; if (!open.has(r.id) && (kids.get(r.id)?.length ?? 0) > 0) b.flags[i]! |= FLAG_COLLAPSED; }
    });
    const dependents = new Map<number, Set<number>>();
    const fileIdOfPath = new Map(fileRows.map((r) => [r.path, r.id]));
    for (const e of fileOf.edges) {
      if (expandedFiles.has(e.s) || expandedFiles.has(e.t)) continue; // drawn at symbol level below
      const a = visibleAncestor(e.s), t = visibleAncestor(e.t);
      if (a < 0 || t < 0 || a === t) continue;
      b.addEdge(agg, a, t, e.kind, e.confidence as Confidence, e.c);
      let d = dependents.get(t); if (!d) dependents.set(t, d = new Set()); d.add(a);
    }
    // links touching an expanded file, endpoint by endpoint: a visible symbol, else the (visible ancestor of the) file
    if (expandedFiles.size) {
      const endpoint = (id: string, path: string | null): number => { const i = visIdx.get(id); if (i !== undefined) return i; const f = path !== null ? fileIdOfPath.get(path) : undefined; return visibleAncestor(f ?? id); };
      const seenEdge = new Set<string>();
      for (const p of expandedFiles.values()) {
        const rows = this.db.prepare(`SELECT e.id, e.source_id s, e.target_id t, e.kind, e.confidence, sn.path sp, tn.path tp FROM edges e JOIN nodes sn ON sn.id = e.source_id JOIN nodes tn ON tn.id = e.target_id
          WHERE e.kind IN ${DEP_KINDS_SQL} AND e.target_id IS NOT NULL AND (sn.path = ? OR tn.path = ?)`).all(p, p) as { id: string; s: string; t: string; kind: string; confidence: string; sp: string | null; tp: string | null }[];
        for (const e of rows) {
          if (seenEdge.has(e.id)) continue; seenEdge.add(e.id);
          const a = endpoint(e.s, e.sp), t = endpoint(e.t, e.tp);
          if (a < 0 || t < 0 || a === t) continue;
          b.addEdge(agg, a, t, e.kind, e.confidence as Confidence, 1);
          let d = dependents.get(t); if (!d) dependents.set(t, d = new Set()); d.add(a);
        }
      }
    }
    for (const [t, d] of dependents) b.fanIn[t] = d.size;
    let unknownTotal = 0;
    for (const u of fileOf.unknown) { unknownTotal += u.c; if (expandedFiles.has(u.s)) continue; const i = visibleAncestor(u.s); if (i >= 0) b.unk[i]! += u.c; }
    for (const p of expandedFiles.values()) for (const u of this.db.prepare(`SELECT e.source_id s, count(*) c FROM edges e JOIN nodes n ON n.id = e.source_id WHERE n.path = ? AND e.confidence = 'unknown' AND e.kind IN ${DEP_KINDS_SQL} GROUP BY e.source_id`).all(p) as { s: string; c: number }[]) {
      const i = visIdx.get(u.s) ?? visIdx.get(fileIdOfPath.get(p) ?? ""); if (i !== undefined) b.unk[i]! += u.c;
    }
    const s = b.finish();
    s.aggregated = aggregated;
    s.totals = { files: fileRows.length, symbols: [...symCount.values()].reduce((x, y) => x + y, 0), unknownEdges: unknownTotal, walls: rows.filter((r) => r.kind === "library_wall").length };
    s.budget = { files: maxFiles, symbols: DEFAULT_BUDGET.symbols, edges: DEFAULT_BUDGET.edges };
    if (aggregated) { s.scope = "folders"; s.notice = `${fileRows.length} files is above the overview budget of ${maxFiles}; some folders are collapsed. Double-click a folder to expand it.`; }
    return s;
  }

  /**
   * Every class, function, method, module block and global of the project (or of one folder), grouped under its file,
   * with symbol-to-symbol dependency edges. Returns null when the slice exceeds the budget; the caller falls back.
   */
  viewSymbolsCompact(opts: { folder?: string | undefined; maxSymbols?: number | undefined; maxEdges?: number | undefined; maxFiles?: number | undefined } = {}): CompactSlice | { overBudget: { symbols: number; edges: number } } {
    const maxSymbols = opts.maxSymbols ?? DEFAULT_BUDGET.symbols, maxEdges = opts.maxEdges ?? DEFAULT_BUDGET.edges, maxFiles = opts.maxFiles ?? DEFAULT_BUDGET.files;
    const folder = opts.folder?.replace(/\/+$/, "") || null;
    const inFolder = folder ? `AND (path = ? OR path LIKE ? ESCAPE '\\')` : "";
    const fArgs = folder ? [folder, folder.replace(/[%_\\]/g, (m) => "\\" + m) + "/%"] : [];
    const symTotal = (this.db.prepare(`SELECT count(*) c FROM nodes WHERE kind NOT IN (${STRUCTURE_KINDS_SQL}) ${inFolder}`).get(...fArgs) as { c: number }).c;
    const pairs = this.db.prepare(`SELECT source_id s, target_id t, min(kind) kind, count(*) c, max(confidence = 'probable') p FROM edges
      WHERE kind IN ${DEP_KINDS_SQL} AND target_id IS NOT NULL GROUP BY source_id, target_id`).all() as { s: string; t: string; kind: string; c: number; p: number }[];
    const fileTotal = (this.db.prepare(`SELECT count(*) c FROM nodes WHERE kind = 'file' ${inFolder}`).get(...fArgs) as { c: number }).c;
    // files are what the layout simulates (symbols ride on them), so the file budget applies here too
    if (symTotal > maxSymbols || fileTotal > maxFiles || (!folder && pairs.length > maxEdges)) return { overBudget: { symbols: symTotal, edges: pairs.length } };
    const struct = this.db.prepare(`SELECT id, kind, name, qualified_name, language, path, start_line, end_line, parent_id, is_wall FROM nodes
      WHERE (kind IN ('folder','file') ${folder ? `AND (path IS NULL OR path = ? OR path LIKE ? ESCAPE '\\' OR ? LIKE path || '/%')` : ""}) OR kind = 'library_wall' ORDER BY kind DESC, path`)
      .all(...(folder ? [...fArgs, folder] : [])) as unknown as StructRow[];
    const syms = this.db.prepare(`SELECT id, kind, name, qualified_name, language, path, start_line, end_line, parent_id, is_wall FROM nodes
      WHERE kind NOT IN (${STRUCTURE_KINDS_SQL}) ${inFolder} ORDER BY path, start_line`).all(...fArgs) as unknown as StructRow[];
    const all = [...struct, ...syms];
    const idx = new Map(all.map((r, i) => [r.id, i]));
    const b = new CompactBuilder("symbols");
    for (const r of all) b.addNode(r, r.parent_id ? (idx.get(r.parent_id) ?? -1) : -1);
    const symCount = new Map<string, number>();
    for (const r of syms) symCount.set(r.path ?? "", (symCount.get(r.path ?? "") ?? 0) + 1);
    all.forEach((r, i) => { if (r.kind === "file") b.weight[i] = symCount.get(r.path ?? "") ?? 0; });
    const agg = new Map<string, number>();
    let leaving = 0;
    for (const p of pairs) {
      const a = idx.get(p.s), t = idx.get(p.t);
      if (a === undefined || t === undefined) { if (a !== undefined || t !== undefined) leaving++; continue; }
      if (a === t) continue;
      b.addEdge(agg, a, t, p.kind, p.p ? "probable" : "certain", p.c);
      b.fanIn[t]!++;
    }
    let unknownTotal = 0;
    for (const u of this.db.prepare(`SELECT source_id s, count(*) c FROM edges WHERE confidence = 'unknown' AND kind IN ${DEP_KINDS_SQL} GROUP BY source_id`).all() as { s: string; c: number }[]) {
      const i = idx.get(u.s); if (i !== undefined) { b.unk[i]! += u.c; unknownTotal += u.c; }
    }
    const s = b.finish();
    s.totals = { files: struct.filter((r) => r.kind === "file").length, symbols: syms.length, unknownEdges: unknownTotal, walls: struct.filter((r) => r.kind === "library_wall").length };
    s.budget = { files: DEFAULT_BUDGET.files, symbols: maxSymbols, edges: maxEdges };
    if (folder) s.notice = `symbols under ${folder}/` + (leaving ? `; ${leaving} edge(s) to code outside this folder are not drawn` : "");
    return s;
  }

  /** Level 2 in the compact format: one file, its symbols, links leaving the file as stub nodes, unknown edges listed one by one. */
  viewFileCompact(fileNodeId: string): CompactSlice | null {
    const v = this.viewLevel2(fileNodeId);
    if (!v) return null;
    const b = new CompactBuilder("file");
    const idx = new Map<string, number>();
    const asRow = (n: GraphNode): StructRow => ({ id: n.id, kind: n.kind, name: n.name, qualified_name: n.qualifiedName, language: n.language, path: n.anchor?.path ?? null, start_line: n.anchor?.startLine ?? null, end_line: n.anchor?.endLine ?? null, parent_id: n.parentId, is_wall: n.isWall ? 1 : 0 });
    for (const n of v.nodes) idx.set(n.id, idx.size);
    for (const n of v.nodes) b.addNode(asRow(n), n.parentId ? (idx.get(n.parentId) ?? -1) : -1);
    for (const x of v.external) if (!idx.has(x.target.id)) { const i = idx.size; idx.set(x.target.id, i); b.addNode(asRow(x.target), -1); b.flags[i]! |= FLAG_STUB; }
    const agg = new Map<string, number>();
    const unknown: CompactSlice["unknown"] = [];
    for (const e of [...v.edges, ...v.external.map((x) => x.edge)]) {
      if (e.kind === "contains") continue;
      const a = idx.get(e.sourceId); if (a === undefined) continue;
      if (e.confidence === "unknown" || !e.targetId) { unknown.push({ src: a, kind: e.kind, raw: e.rawTarget ?? "?", reason: e.reason, line: e.anchor?.startLine ?? null, edgeId: e.id }); b.unk[a]!++; continue; }
      const t = idx.get(e.targetId); if (t === undefined || t === a) continue;
      b.addEdge(agg, a, t, e.kind, e.confidence, 1);
      b.fanIn[t]!++;
    }
    const s = b.finish();
    s.focus = v.focus; s.unknown = unknown;
    s.totals = { files: 1, symbols: v.nodes.length - 1, unknownEdges: unknown.length, walls: 0 };
    return s;
  }

  /** Entry and exit points from the facts, each resolved to the innermost unit at its location (or the file's module block). */
  entryPointsResolved(): EntryPointRef[] {
    const out: EntryPointRef[] = [];
    const moduleCode = this.db.prepare("SELECT id FROM nodes WHERE kind = 'module_code' AND path = ? ORDER BY start_line LIMIT 1");
    for (const f of [...this.listFacts("entry_points"), ...this.listFacts("exit_points")]) {
      let node: GraphNode | null = null;
      if (f.path) {
        if (f.line) node = this.unitAt(f.path, f.line);
        else { const m = moduleCode.get(f.path) as { id: string } | undefined; node = m ? this.getNode(m.id) : this.fileNode(f.path); }
      }
      out.push({ category: f.category as EntryPointRef["category"], key: f.key, value: f.value, path: f.path, line: f.line, nodeId: node?.id ?? null, nodeKind: node?.kind ?? null, nodeName: node?.qualifiedName ?? null });
    }
    return out;
  }

  /** Dependency edges with both ends mapped to their file (or wall); unknown edges counted per source file. */
  // ----- Level 3 (docs/level3.md): the inside of one unit, computed on demand and cached here -----

  /**
   * Make sure the Level-3 rows of `unit` match the current content of its file. Cache key: unit id + file content hash
   * (meta table, `level3:<unit id>`). A re-index of a changed file clears its rows (clearFileContents, by path).
   * `compute` re-parses the file with the language's adapter (D17: the store never parses).
   */
  /** `compute` null: the source on disk is not the indexed one; serve the cache when there is one, never write it. */
  ensureLevel3(unit: GraphNode, compute: (() => UnitBody | null) | null): { cached: boolean; supported: boolean; limitations: string[] } {
    const path = unit.anchor?.path; if (!path) return { cached: false, supported: false, limitations: ["the unit has no source location"] };
    // the engine version is part of the key: rows cached by an older Level-3 engine are recomputed
    const hash = `${LEVEL3_ENGINE}|${this.getFileHash(path) ?? ""}`;
    const key = `level3:${unit.id}`;
    const prevRaw = this.getMeta(key);
    if (prevRaw) {
      try {
        const prev = JSON.parse(prevRaw) as { hash: string; supported: boolean; limitations: string[]; rows?: number };
        // a file that was read again with the same content (after an update of Skein) lost its rows, but not this record
        const kept = !prev.supported || prev.rows === 0 || !!this.db.prepare(`SELECT 1 FROM nodes WHERE parent_id = ? AND kind IN (${LEVEL3_NODE_KINDS_SQL}) LIMIT 1`).get(unit.id);
        if (prev.hash === hash && kept) return { cached: true, supported: prev.supported, limitations: prev.limitations };
      } catch { /* recompute */ }
    }
    if (!compute) return { cached: false, supported: false, limitations: [] };
    const body = compute();
    const state = { hash, supported: body !== null, limitations: body?.limitations ?? [], rows: body ? body.vars.length + body.steps.length : 0 };
    this.transaction(() => {
      this.db.prepare(`DELETE FROM edges WHERE kind IN (${LEVEL3_EDGE_KINDS_SQL}) AND (source_id = ? OR source_id IN (SELECT id FROM nodes WHERE parent_id = ? AND kind IN (${LEVEL3_NODE_KINDS_SQL})))`).run(unit.id, unit.id);
      this.db.prepare(`DELETE FROM nodes WHERE parent_id = ? AND kind IN (${LEVEL3_NODE_KINDS_SQL})`).run(unit.id);
      if (body) this.insertLevel3(unit, path, body);
      this.setMeta(key, JSON.stringify(state));
    });
    return { cached: false, supported: state.supported, limitations: state.limitations };
  }

  private insertLevel3(unit: GraphNode, path: string, b: UnitBody): void {
    const varIds: string[] = []; const stepIds: string[] = [];
    const node = (kind: GraphNode["kind"], name: string, line: number, col: number, endLine: number, meta: Record<string, unknown>): string => {
      const id = nodeId(kind, unit.id, `${line}:${col}`);
      this.insertNode({ id, kind, name, qualifiedName: `${unit.qualifiedName}#${kind}:${line}:${col}`, language: unit.language, anchor: { path, startLine: line, endLine: Math.max(line, endLine) },
        parentId: unit.id, isWall: false, isOwnCode: true, meta: { ...meta, col } });
      return id;
    };
    for (const v of b.vars) varIds.push(node(v.kind, v.name, v.line, v.col, v.line, v.meta));
    for (const st of b.steps) stepIds.push(node(st.kind, st.label, st.line, st.col, st.endLine, { ...st.meta, endCol: st.endCol }));
    const edge = (kind: GraphEdge["kind"], s: string, t: string, line: number, meta?: Record<string, unknown>) => {
      const label = (meta?.label as string | undefined) ?? null;
      this.insertEdge({ id: edgeId(kind, s, t, label, path, line), kind, sourceId: s, targetId: t, rawTarget: null, confidence: "certain", authority: "static-syntax", reason: null,
        anchor: { path, startLine: line, endLine: line }, conditional: false, ...(meta ? { meta } : {}) });
    };
    for (const f of b.flows) {
      const s = f.from < 0 ? unit.id : stepIds[f.from]; const t = stepIds[f.to];
      if (!s || !t) continue;
      edge("flows_to", s, t, f.from < 0 ? (unit.anchor?.startLine ?? b.steps[f.to]!.line) : b.steps[f.from]!.line, { label: f.label });
    }
    for (const [si, vi] of b.reads) { const s = stepIds[si], t = varIds[vi]; if (s && t) edge("reads_local", s, t, b.steps[si]!.line); }
    for (const [si, vi] of b.writes) { const s = stepIds[si], t = varIds[vi]; if (s && t) edge("writes_local", s, t, b.steps[si]!.line); }
  }

  /** The cached Level-3 rows of a unit: its parameters, locals and steps, and the flows_to / reads_local / writes_local edges among them. */
  level3Rows(unitId: string): { nodes: GraphNode[]; edges: GraphEdge[] } {
    const nodes = (this.db.prepare(`SELECT * FROM nodes WHERE parent_id = ? AND kind IN (${LEVEL3_NODE_KINDS_SQL}) ORDER BY start_line, json_extract(meta,'$.col'), kind`).all(unitId) as unknown as NodeRow[]).map(rowToNode);
    const edges = (this.db.prepare(`SELECT * FROM edges WHERE kind IN (${LEVEL3_EDGE_KINDS_SQL}) AND (source_id = ? OR source_id IN (SELECT id FROM nodes WHERE parent_id = ? AND kind IN (${LEVEL3_NODE_KINDS_SQL}))) ORDER BY start_line, kind, id`).all(unitId, unitId) as unknown as EdgeRow[]).map(rowToEdge);
    return { nodes, edges };
  }

  private fileRollupEdges(): { edges: { s: string; t: string; kind: string; confidence: string; c: number }[]; unknown: { s: string; c: number }[] } {
    // One scan of nodes and one of edges; the join-based SQL version took seconds on 20,000 symbols.
    const fileOfPath = new Map<string, string>();
    const nodePath = new Map<string, string | null>(); // symbol id -> path; structural nodes map to themselves
    for (const r of this.db.prepare("SELECT id, kind, path FROM nodes").all() as { id: string; kind: string; path: string | null }[]) {
      if (r.kind === "file" && r.path !== null) fileOfPath.set(r.path, r.id);
      if (r.kind !== "file" && r.kind !== "folder" && r.kind !== "library_wall") nodePath.set(r.id, r.path);
    }
    const up = (id: string): string => { if (!nodePath.has(id)) return id; const p = nodePath.get(id); return (p !== null && p !== undefined ? fileOfPath.get(p) : undefined) ?? id; };
    const agg = new Map<string, { s: string; t: string; kind: string; confidence: string; c: number }>();
    const unk = new Map<string, number>();
    for (const e of this.db.prepare(`SELECT source_id s, target_id t, kind, confidence FROM edges WHERE kind IN ${DEP_KINDS_SQL}`).all() as { s: string; t: string | null; kind: string; confidence: string }[]) {
      const s = up(e.s);
      if (e.confidence === "unknown" || e.t === null) { unk.set(s, (unk.get(s) ?? 0) + 1); continue; }
      const t = up(e.t);
      const key = s + "|" + t + "|" + e.kind + "|" + e.confidence;
      const x = agg.get(key); if (x) x.c++; else agg.set(key, { s, t, kind: e.kind, confidence: e.confidence, c: 1 });
    }
    return { edges: [...agg.values()], unknown: [...unk.entries()].map(([s, c]) => ({ s, c })) };
  }
}

// ----- compact slice format -----
export const DEFAULT_BUDGET = { files: 6000, symbols: 25000, edges: 80000 } as const;
/**
 * Symbols are every node kind except the structure kinds and the Level-3 kinds (the inside of one unit, computed on
 * demand), so kinds added later for Levels 1 and 2 (config keys, tables) show up without another change here.
 */
const LEVEL3_KINDS = new Set(["parameter", "local", "statement", "branch", "loop", "exit"]);
const LEVEL3_EDGE_KINDS = new Set(["flows_to", "reads_local", "writes_local"]);
const STRUCTURE_KINDS_SQL = "'folder','file','library_wall','parameter','local','statement','branch','loop','exit'";
const DEP_KINDS_SQL = "('imports','uses_library','calls','inherits','reads_global','writes_global','bridges_to')";
export const FLAG_WALL = 1, FLAG_STUB = 2, FLAG_COLLAPSED = 4;
const CONF_CODE: Record<Confidence, number> = { certain: 0, probable: 1, unknown: 2 };

export interface EntryPointRef { category: "entry_points" | "exit_points"; key: string; value: string; path: string | null; line: number | null; nodeId: string | null; nodeKind: string | null; nodeName: string | null }

/**
 * Columnar slice for the viewer. Node i is described by index i of every `nodes.*` array; `path`, `lang` and `kind`
 * index into the string tables. Edges reference node indices; `conf` is 0 certain, 1 probable (weakest of the rolled-up
 * edges); `count` is how many store edges were rolled up. Unknown edges are never drawn to a target: `nodes.unk[i]`
 * counts them per node and, at file scope, `unknown` lists each one with its raw target and reason.
 */
export interface CompactSlice {
  format: "skein.slice/1";
  scope: "overview" | "folders" | "symbols" | "file";
  focus: GraphNode | null;
  aggregated: boolean;
  notice: string | null;
  totals: { files: number; symbols: number; unknownEdges: number; walls: number };
  budget: { files: number; symbols: number; edges: number };
  kinds: string[]; paths: string[]; langs: string[]; edgeKinds: string[];
  nodes: { id: string[]; kind: number[]; name: string[]; qname: string[]; path: number[]; line: number[]; end: number[]; lang: number[]; parent: number[]; flags: number[]; fanIn: number[]; unk: number[]; weight: number[] };
  edges: { src: number[]; dst: number[]; kind: number[]; conf: number[]; count: number[] };
  unknown: { src: number; kind: string; raw: string; reason: string | null; line: number | null; edgeId: string }[];
}

interface StructRow { id: string; kind: string; name: string; qualified_name: string; language: string; path: string | null; start_line: number | null; end_line: number | null; parent_id: string | null; is_wall: number }

class CompactBuilder {
  private tables = { kinds: new Map<string, number>(), paths: new Map<string, number>(), langs: new Map<string, number>(), edgeKinds: new Map<string, number>() };
  id: string[] = []; kind: number[] = []; name: string[] = []; qname: string[] = []; path: number[] = []; line: number[] = []; end: number[] = [];
  lang: number[] = []; parent: number[] = []; flags: number[] = []; fanIn: number[] = []; unk: number[] = []; weight: number[] = [];
  src: number[] = []; dst: number[] = []; ekind: number[] = []; conf: number[] = []; count: number[] = [];
  constructor(private scope: CompactSlice["scope"]) {}
  private intern(t: Map<string, number>, s: string): number { let i = t.get(s); if (i === undefined) { i = t.size; t.set(s, i); } return i; }
  addNode(r: StructRow, parent: number): void {
    this.id.push(r.id); this.kind.push(this.intern(this.tables.kinds, r.kind)); this.name.push(r.name);
    this.qname.push(r.qualified_name === r.name ? "" : r.qualified_name); // empty = same as name (saves bytes)
    this.path.push(r.path === null ? -1 : this.intern(this.tables.paths, r.path)); this.line.push(r.start_line ?? 0); this.end.push(r.end_line ?? 0);
    this.lang.push(this.intern(this.tables.langs, r.language)); this.parent.push(parent);
    this.flags.push(r.is_wall ? FLAG_WALL : 0); this.fanIn.push(0); this.unk.push(0); this.weight.push(0);
  }
  /** Adds or merges an edge between two node indices. Merged edges keep the weakest confidence and sum the counts. */
  addEdge(agg: Map<string, number>, a: number, t: number, kind: string, conf: Confidence, c: number): void {
    const key = a + ":" + t; const j = agg.get(key);
    if (j !== undefined) { this.count[j]! += c; if (CONF_CODE[conf] > this.conf[j]!) this.conf[j] = CONF_CODE[conf]; return; }
    agg.set(key, this.src.length);
    this.src.push(a); this.dst.push(t); this.ekind.push(this.intern(this.tables.edgeKinds, kind)); this.conf.push(CONF_CODE[conf]); this.count.push(c);
  }
  finish(): CompactSlice {
    const keys = (m: Map<string, number>) => [...m.keys()];
    return {
      format: "skein.slice/1", scope: this.scope, focus: null, aggregated: false, notice: null,
      totals: { files: 0, symbols: 0, unknownEdges: 0, walls: 0 }, budget: { ...DEFAULT_BUDGET },
      kinds: keys(this.tables.kinds), paths: keys(this.tables.paths), langs: keys(this.tables.langs), edgeKinds: keys(this.tables.edgeKinds),
      nodes: { id: this.id, kind: this.kind, name: this.name, qname: this.qname, path: this.path, line: this.line, end: this.end, lang: this.lang, parent: this.parent, flags: this.flags, fanIn: this.fanIn, unk: this.unk, weight: this.weight },
      edges: { src: this.src, dst: this.dst, kind: this.ekind, conf: this.conf, count: this.count },
      unknown: [],
    };
  }
}

// ----- row mapping -----
interface NodeRow { id: string; kind: string; name: string; qualified_name: string; language: string; path: string | null; start_line: number | null; end_line: number | null; parent_id: string | null; is_wall: number; is_own_code: number; meta: string | null }
interface EdgeRow { id: string; kind: string; source_id: string; target_id: string | null; raw_target: string | null; confidence: string; authority: string; reason: string | null; path: string | null; start_line: number | null; end_line: number | null; conditional: number; meta?: string | null }

function rowToNode(r: NodeRow): GraphNode {
  const anchor: Anchor | null = r.path !== null ? { path: r.path, startLine: r.start_line ?? 0, endLine: r.end_line ?? 0 } : null;
  const n: GraphNode = { id: r.id, kind: r.kind as NodeKind, name: r.name, qualifiedName: r.qualified_name, language: r.language as GraphNode["language"],
    anchor, parentId: r.parent_id, isWall: r.is_wall === 1, isOwnCode: r.is_own_code === 1 };
  if (r.meta) n.meta = JSON.parse(r.meta);
  return n;
}
function rowToEdge(r: EdgeRow): GraphEdge {
  const e: GraphEdge = { id: r.id, kind: r.kind as GraphEdge["kind"], sourceId: r.source_id, targetId: r.target_id, rawTarget: r.raw_target,
    confidence: r.confidence as Confidence, authority: r.authority as GraphEdge["authority"], reason: r.reason,
    anchor: r.path !== null ? { path: r.path, startLine: r.start_line ?? 0, endLine: r.end_line ?? 0 } : null, conditional: r.conditional === 1 };
  if (r.meta) e.meta = JSON.parse(r.meta);
  return e;
}
