import { promises as fs } from "node:fs";
import * as path from "node:path";
import { finishReview, noteFile, saveReview } from "./changes.js";
import { walkWorkspace, readText, type WalkResult } from "../intake/walk.js";
import { extractZip } from "../intake/zip.js";
import { GraphStore } from "../graph/store.js";
import { buildStructure, fileNodeId, insertUnits } from "../graph/build.js";
import { PythonAdapter } from "../adapters/python/index.js";
import { CAdapter } from "../adapters/c/index.js";
import { GenericAdapter } from "../adapters/generic/index.js";
import { GENERIC_LANGUAGES } from "../adapters/generic/languages/index.js";
import type { Adapter, AdapterResult } from "../adapters/contract.js";
import { resolveAll, type FileRecord, type ResolveStats } from "../resolve/index.js";
import { collectFacts, libraryWallCounts } from "../facts/index.js";
import { collectLibraryUsage, projectAbout } from "../facts/libraries.js";
import { attachDocs } from "../adapters/docs.js";
import { countLines, isSecretFile } from "../domain/classify.js";
import { CALLED_HERE, HAS_DEFAULT } from "./query.js";
import { detectBridges, type BridgeStats } from "../bridges/index.js";
import { collectEntryExit } from "../facts/entries.js";
import { contentHash } from "../domain/ids.js";
import { indexPathFor } from "./paths.js";
import { codeFingerprint } from "./fingerprint.js";
import { createHash } from "node:crypto";
import type { ParseFailure } from "../domain/kinds.js";

export interface IndexOptions {
  reset?: boolean;
  indexFile?: string;
  onProgress?: (message: string) => void;
}

export interface IndexReport {
  root: string;
  indexFile: string;
  durationMs: number;
  /** walls: every library wall node (folders on disk + standard library / external packages), as the viewer and facts count them; wallFolders: those found on disk. */
  counts: { folders: number; files: number; walls: number; wallFolders: number; nodes: number; edges: number; parsed: number; reused: number; failures: number };
  resolution: Record<string, ResolveStats>;
  bridges: { edges: number; providers: number; consumers: number; unmatched: number };
  failures: ParseFailure[];
  coverage: { status: "complete" | "partial" | "unknown"; limitations: string[] };
  /** Set when the input was a zip: the extracted folder. */
  extractedFrom?: string;
}

// Programming languages: a file in one of these with no adapter makes coverage partial. Config and doc formats (json,
// yaml, toml, markdown, html, css, ...) are file nodes by design and never do.
export const CODE_LANGUAGES = new Set(["python", "c", "cpp", "javascript", "typescript", "java", "kotlin", "scala", "c_sharp", "go", "rust", "zig", "ruby", "php", "lua", "shell", "swift", "dart", "objc", "vue", "svelte", "sql"]);
const adapters: Record<string, () => Adapter> = { python: () => new PythonAdapter(), c: () => new CAdapter() };
// Generic tier (D23): every language in the registry. Grammars load lazily, on the first file of that language.
for (const spec of GENERIC_LANGUAGES) adapters[spec.language] ??= () => new GenericAdapter(spec);

/** A fresh adapter for a language, or null when the language has none (Level 3 re-parses one file on demand). */
export function adapterFor(language: string): Adapter | null { const make = adapters[language]; return make ? make() : null; }

/**
 * The index workflow: walk → structure → parse → resolve → facts. Shared by CLI, MCP and the extension.
 * Re-running on an unchanged workspace rewrites nothing; changed files are cleared and re-inserted.
 */
export async function indexWorkspace(input: string, opts: IndexOptions = {}): Promise<IndexReport> {
  // A zip is extracted into a private temp folder for the run and removed when the run ends, whether it succeeded or
  // not; the index stays. Source views re-extract on demand (sourceRoot in query.ts). See OPERATION_MANUAL.md "Zip input".
  const extracted: { cleanup?: () => Promise<void> } = {};
  try { return await indexWorkspaceRun(input, opts, extracted); } finally { await extracted.cleanup?.().catch(() => {}); }
}

/** Does this line go on without the setting: `get("X", 1)`, `env.X || 1`, `env.X ?? 1`, `ENV["X"] or 1`? */
function hasFallback(text: string | undefined, line: number, key: string): boolean {
  let at = 0; for (let i = 1; i < line && at >= 0; i++) at = (text ?? "").indexOf("\n", at) + 1 || -1; if (!text || at < 0) return false;
  const l = text.slice(at, at + 2000).split("\n")[0]!; const k = l.indexOf(key); return k >= 0 && /^["'`]?\s{0,8}(?:,(?!\s*\))|[)\]]?\s{0,8}(?:\|\||\?\?|\?:|or\b))/.test(l.slice(k + key.length));
}

async function indexWorkspaceRun(input: string, opts: IndexOptions, extracted: { cleanup?: () => Promise<void> }): Promise<IndexReport> {
  const started = performance.now();
  const progress = opts.onProgress ?? (() => {});
  let root = path.resolve(input);
  let extractedFrom: string | undefined;
  const limitations: string[] = [];
  const st = await fs.stat(root).catch(() => null);
  if (!st) throw new Error(`path not found: ${root}`);
  if (st.isFile()) {
    if (!/\.zip$/i.test(root)) throw new Error("input must be a folder or a .zip file");
    progress("extracting zip");
    const z = await extractZip(root);
    extracted.cleanup = z.cleanup;
    extractedFrom = root; root = z.root;
    for (const r of z.rejected) limitations.push(`zip entry rejected: ${r.name} (${r.reason})`);
  }
  const indexFile = opts.indexFile ?? indexPathFor(extractedFrom ?? root, extractedFrom ? { external: true } : {});

  progress("walking workspace");
  const walk = await walkWorkspace(root);
  const rootSkip = walk.skipped.find((s) => s.relPath === "");
  if (rootSkip) throw new Error(`${rootSkip.reason.replace(/, scandir '.*'$/, "")}: ${root}`);
  for (const s of walk.skipped) limitations.push(`skipped ${s.relPath}: ${s.reason}`);
  if (walk.files.length === 0) limitations.push("no readable files were found in this folder");

  let keepReview: ReturnType<typeof saveReview> | null = null;
  if (opts.reset && await fs.stat(indexFile).catch(() => null)) { const old = await GraphStore.open(indexFile).catch(() => null); if (old) { try { if (old.getMeta("root") === root) keepReview = saveReview(old); } finally { old.close(); } } }
  let store = await GraphStore.open(indexFile, { reset: opts.reset ?? false });
  // An index built for another folder (moved, or shipped inside a cloned repository) is not reused: unchanged-file rows
  // would otherwise be trusted as they are. One that records no folder at all is treated the same way (a planted index
  // with its `root` row deleted). Every run writes `root` in the same transaction as its first row, so only a new, empty
  // index lacks it; that one is kept, so a second run starting at the same moment does not delete the first run's file.
  // The index is a cache, so rebuild it.
  const previousRoot = store.getMeta("root");
  if (previousRoot !== root && (previousRoot !== null || store.hasContent())) { store.close(); store = await GraphStore.open(indexFile, { reset: true }); }
  // Read every file once, up front: the content hashes decide what must be parsed, and together with the walk and the
  // code fingerprint (every engine module, grammars, runtime) they are the whole input of this run.
  const code = codeFingerprint();
  const reads = new Map<string, Awaited<ReturnType<typeof readText>>>();
  const hashes = new Map<string, string>();
  const inputHash = createHash("sha256");
  inputHash.update(JSON.stringify({ code, root, walk, limitations }));
  for (const f of walk.files) {
    const read = await readText(f.absPath);
    reads.set(f.relPath, read);
    const h = "skip" in read ? "skip:" + JSON.stringify(read) : contentHash(read.text);
    if (!("skip" in read)) hashes.set(f.relPath, h);
    inputHash.update("\0" + f.relPath + "\0" + h + ("note" in read && read.note ? "\0" + read.note : ""));
  }
  const inputFingerprint = inputHash.digest("hex");
  // One transaction for the whole run: per-file commits were a third of index time on FreeRTOS (885 files).
  // The index is a cache, so an interrupted run simply leaves the previous index in place. The write lock is taken first
  // (another index run on the same workspace is waited for, so the two never interleave), and the no-change check is
  // made under it, against what that other run committed.
  try {
    await store.beginOuterImmediate(30 * 60_000, () => progress("waiting for another index run on this workspace to finish"));
  } catch (e) { store.close(); throw e; }
  // No-change path: the stored graph is the committed result of a full run over exactly this input with exactly this
  // code, and nothing has written to it since (a language-server merge clears the mark). Indexing is deterministic, so a
  // full run would rewrite the same rows: skip it and answer with that run's report. Level-3 cache rows are untouched.
  const lastReport = !opts.reset && store.getMeta("input_fingerprint") === inputFingerprint ? store.getMeta("last_report") : null;
  if (lastReport) {
    try {
      const r = JSON.parse(lastReport) as IndexReport;
      r.durationMs = Math.round(performance.now() - started);
      r.counts.reused += r.counts.parsed; r.counts.parsed = 0;
      if (extractedFrom) r.extractedFrom = extractedFrom;
      store.setMeta("indexed_at", new Date().toISOString());
      store.commitOuter();
      store.close();
      return r;
    } catch { /* unreadable report: fall through to a full run */ }
  }
  try {
    store.invalidateInputFingerprint();
    store.setMeta("root", root); keepReview?.(store);
    store.setMeta("indexed_at", new Date().toISOString());
    pruneRemoved(store, walk);
    progress("building structure");
    buildStructure(store, walk, path.basename(root) || root);

    // Parse
    const files = new Map<string, FileRecord>();
    const texts = new Map<string, string>();
    const live: Record<string, Adapter> = {};
    let parsed = 0; let reused = 0;
    const seenPaths = new Set<string>();
    const binarySkipped: string[] = [];
    const decodeNotes: { path: string; note: string }[] = [];
    store.transaction(() => { /* no-op: keeps WAL warm */ });
    for (const f of walk.files) {
      seenPaths.add(f.relPath);
      const read = reads.get(f.relPath)!;
      reads.delete(f.relPath);
      if ("skip" in read && read.binary && !CODE_LANGUAGES.has(f.language)) {
        // A data file (gettext .mo, compressed test data…) was never source code to analyse: not a failure (QA bug 2).
        store.clearFileContents(f.relPath);
        store.dropParseCache(f.relPath);
        store.upsertFile(f.relPath, "skipped", f.language, f.size, 0);
        noteFile(store, f.relPath, "unreadable", null);
        binarySkipped.push(f.relPath);
        continue;
      }
      if ("skip" in read) {
        store.clearFileContents(f.relPath);
        store.dropParseCache(f.relPath);
        store.addFailure({ path: f.relPath, severity: "skipped", reason: read.skip, line: null });
        store.upsertFile(f.relPath, "skipped", f.language, f.size, 0);
        noteFile(store, f.relPath, "unreadable", null);
        continue;
      }
      const text = read.text;
      if (read.note) decodeNotes.push({ path: f.relPath, note: read.note });
      texts.set(f.relPath, text);
      const hash = hashes.get(f.relPath)!;
      noteFile(store, f.relPath, hash, text);
      const previous = store.getFileHash(f.relPath);
      // The cached adapter result for this content and code. A stale entry (other content, or other engine code: an
      // upgrade, a grammar change) means the file is parsed and its stored nodes rewritten. No entry with unchanged
      // content (a result the cache refused) is the old behaviour: parse, keep the stored nodes.
      const cache = opts.reset || previous !== hash ? "none" : store.getParseCache(f.relPath, hash, code);
      const cachedResult = typeof cache === "object" ? cache.value as AdapterResult | { crashed: string } : undefined;
      const changed = opts.reset || previous !== hash || cache === "stale";
      const make = adapters[f.language];
      const lineCount = countLines(text);
      if (!make) {
        if (changed) store.upsertFile(f.relPath, hash, f.language, f.size, lineCount);
        const fn = store.getNode(fileNodeId(f.relPath));
        if (fn) { fn.anchor = { path: f.relPath, startLine: 1, endLine: Math.max(1, lineCount) }; fn.meta = { ...(fn.meta ?? {}), lines: lineCount }; store.insertNode(fn); }
        continue;
      }
      let result!: AdapterResult;
      let fromCache = false;
      if (cachedResult !== undefined && !("crashed" in cachedResult)) { result = cachedResult; fromCache = true; }
      else {
        let crashed = cachedResult !== undefined && "crashed" in cachedResult ? cachedResult.crashed : null;
        if (crashed === null) {
          live[f.language] ??= make();
          const adapter = live[f.language]!;
          await adapter.init();
          try {
            result = adapter.parse(f.relPath, text);
            if (isSecretFile(f.relPath)) { for (const n of result.nodes) if (n.meta) delete n.meta.literal; } else attachDocs(result, text);
          } catch (e) {
            crashed = (e as Error).message;
          }
          // what a file of keys was parsed into quotes its strings: it is never kept
          if (isSecretFile(f.relPath)) store.dropParseCache(f.relPath); else store.putParseCache(f.relPath, hash, code, crashed === null ? result! : { crashed });
        }
        if (crashed !== null) {
          store.clearFileContents(f.relPath);
          store.addFailure({ path: f.relPath, severity: "failed", reason: `adapter crashed: ${crashed}`, line: null });
          store.upsertFile(f.relPath, hash, f.language, f.size, lineCount);
          continue;
        }
      }
      // One transaction (one commit) per file: clearing, failures, file row and unit nodes together.
      const unitIds = store.transaction(() => {
        if (changed) {
          store.clearFileContents(f.relPath);
          for (const fail of result.failures) store.addFailure({ path: f.relPath, severity: fail.severity, reason: fail.reason, line: fail.line });
          store.upsertFile(f.relPath, hash, f.language, f.size, result.lineCount);
        }
        // Unchanged content: the nodes from the run that stored this hash are already there; only the ids are needed.
        return insertUnits(store, f.relPath, f.language, result, { write: changed });
      });
      if (changed || !fromCache) parsed++; else reused++;
      files.set(f.relPath, { relPath: f.relPath, fileNodeId: fileNodeId(f.relPath), language: f.language, result, unitIds });
      if ((parsed + reused) % 200 === 0) progress(`parsed ${parsed + reused}/${walk.files.length}`);
    }
    // Files that vanished since last run
    for (const rec of store.listFiles()) if (!seenPaths.has(rec.path)) store.removeFile(rec.path);

    progress("resolving references");
    // Every file is re-resolved on every run, and a change in one file can change how an unchanged file's references
    // resolve (a name gains a definition, a re-export moves). So drop all resolver and bridge edges first; otherwise
    // stale edges survive beside the new ones and an incremental index differs from a fresh one. Language-server edges stay.
    // Synthetic walls (standard library, external packages) are made by the resolver and list the packages imported this
    // run; dropped too, so a package no longer imported anywhere (or the whole wall) does not survive an incremental run.
    store.transaction(() => {
      store.db.prepare("DELETE FROM edges WHERE kind NOT IN ('contains','flows_to','reads_local','writes_local') AND authority <> 'lsp'").run(); /* Level-3 edges are syntax of unchanged files; a changed file's are cleared with its contents */
      store.db.prepare("DELETE FROM nodes WHERE kind = 'library_wall' AND json_extract(meta, '$.synthetic') = 1 AND id NOT IN (SELECT target_id FROM edges WHERE kind <> 'contains' AND target_id IS NOT NULL)").run();
    });
    const resolution = resolveAll(store, walk, files);

    progress("detecting bridges");
    const bridges: BridgeStats = detectBridges(store, files, texts);

    progress("collecting facts");
    await collectFacts(store, walk, files, texts);
    store.transaction(() => {
      // a configuration key or table defined but never read is not an entry point: only routes, topics and services are
      for (const p of bridges.unmatchedProviders) if (p.kind !== "config" && p.kind !== "db") store.addFact({ category: "entry_points", key: p.kind === "http" ? `http route${p.method ? " " + p.method : ""}` : `${p.kind} ${p.method ?? "publisher"}`, value: `${p.identifier}  (${p.unit})${p.partial ? `  [prefix unknown: ${p.partial}]` : ""}`, path: p.file, line: p.line });
      // a route is an entry point whether or not something in the project (often a test) also calls it
      for (const p of bridges.matchedProviders) if (p.kind === "http") store.addFact({ category: "entry_points", key: `http route${p.method ? " " + p.method : ""}`, value: `${p.identifier}  (${p.unit})${CALLED_HERE}`, path: p.file, line: p.line });
      for (const fact of collectLibraryUsage(store, files)) store.addFact(fact);
      const about = projectAbout(texts); if (about) store.addFact(about);
      for (const fact of collectEntryExit(files, texts)) store.addFact(fact);
      // identifiers built at runtime: never matched, listed so the user knows which links could not be checked (D7)
      for (const d of bridges.dynamic) store.addFact({ category: "dynamic_identifiers", key: `${d.kind} ${d.role} (${d.framework})`, value: `${d.text}  (${d.unit})`, path: d.file, line: d.line });
      // keys read but defined in no .env / compose / Kubernetes / CI / Dockerfile of the project: required from outside
      for (const c of bridges.unmatchedConsumers) if (c.kind === "config") store.addFact({ category: "config_undefined", key: `${c.identifier}`, value: `read by ${c.unit} (${c.framework}); defined nowhere in the project${hasFallback(texts.get(c.file), c.line, c.identifier) ? HAS_DEFAULT : ""}`, path: c.file, line: c.line });
      for (const c of bridges.unmatchedConsumers) if (c.kind === "db") store.addFact({ category: "database_tables", key: `${c.identifier}`, value: `used by ${c.unit} (${c.framework}); no definition found in the project`, path: c.file, line: c.line });
      for (const c of bridges.unmatchedConsumers) if (c.kind !== "config" && c.kind !== "db") store.addFact(c.outbound
        ? { category: "exit_points", key: `outbound HTTP to ${c.outbound}`, value: `${c.method ? c.method + " " : ""}${c.url ?? c.identifier}  (${c.unit})`, path: c.file, line: c.line }
        : { category: "exit_points", key: c.kind === "http" ? `http call${c.method ? " " + c.method : ""}` : `${c.kind} ${c.method ?? "consumer"}`, value: `${c.identifier}  (${c.unit})`, path: c.file, line: c.line });
      // Binary data files are listed (one collapsed category), never as files not fully analysed; decoding notes are non-fatal.
      for (const p of binarySkipped) store.addFact({ category: "binary_files_skipped", key: p, value: "binary data, not source code", path: p, line: null });
      for (const d of decodeNotes) store.addFact({ category: "text_decoding", key: d.path, value: d.note, path: d.path, line: null });
      store.clearFacts("coverage");
      store.addFact({ category: "coverage", key: "bridges", value: JSON.stringify({ edges: bridges.edges, providers: bridges.providers, consumers: bridges.consumers, unmatched: bridges.unmatchedProviders.length + bridges.unmatchedConsumers.length }), path: null, line: null });
      for (const [lang, s] of Object.entries(resolution)) {
        const total = Math.max(1, s.edges);
        store.addFact({ category: "coverage", key: `${lang}.static`, value: JSON.stringify({ edges: s.edges, certain: s.certain, probable: s.probable, unknown: s.unknown, unknownShare: Math.round((s.unknown / total) * 1000) / 10, builtinCallsSkipped: s.builtinCallsSkipped }), path: null, line: null });
      }
    });
    // Language-server data (editor extension): drop results whose file changed, keep superseded unknown edges superseded.
    store.reconcileLsp();
    finishReview(store, walk);

    const failures = store.listFailures();
    const unknownTotal = Object.values(resolution).reduce((a, s) => a + s.unknown, 0);
    if (bridges.ambiguous > 0) limitations.push(`${bridges.ambiguous} cross-boundary reference(s) (an HTTP path, a table name or a ROS service name) match several definitions in the project; they are recorded as unknown bridges naming the candidates`);
    if (binarySkipped.length) limitations.push(`${binarySkipped.length} binary data file(s) skipped (not source code, e.g. ${binarySkipped.slice(0, 3).join(", ")}${binarySkipped.length > 3 ? ", …" : ""}); skein facts lists them`);
    for (const d of decodeNotes.slice(0, 20)) limitations.push(`${d.path}: ${d.note}`);
    if (decodeNotes.length > 20) limitations.push(`${decodeNotes.length - 20} more file(s) had text decoding notes; skein facts lists them`);
    if (unknownTotal > 0) limitations.push(`${unknownTotal} references could not be resolved from source and are recorded as unknown edges`);
    // Only source languages count as unanalysed code; config and documents (toml, yaml, markdown…) never had an adapter to miss.
    const unsupported = [...new Set(walk.files.filter((f) => !adapters[f.language] && CODE_LANGUAGES.has(f.language)).map((f) => f.language))];
    if (unsupported.length) limitations.push(`no adapter yet for: ${unsupported.join(", ")}; those files appear as file nodes only`);
    const report: IndexReport = {
      root, indexFile, durationMs: Math.round(performance.now() - started),
      counts: { folders: walk.stats.folders, files: walk.stats.files, walls: libraryWallCounts(store).total, wallFolders: walk.stats.walls, nodes: store.countNodes(), edges: store.countEdges(), parsed, reused, failures: failures.length },
      resolution, bridges: { edges: bridges.edges, providers: bridges.providers, consumers: bridges.consumers, unmatched: bridges.unmatchedProviders.length + bridges.unmatchedConsumers.length }, failures,
      coverage: { status: failures.some((f) => f.severity === "failed") || unsupported.length ? "partial" : "complete", limitations },
    };
    if (extractedFrom) report.extractedFrom = extractedFrom;
    // Mark the committed graph as the complete result for this input (read by the no-change path above). Written in the
    // same transaction as the graph, so a killed run never leaves a mark beside a half-written graph.
    store.setMeta("input_fingerprint", inputFingerprint);
    store.setMeta("last_report", JSON.stringify(report));
    store.commitOuter();
    return report;
  } finally {
    store.rollbackOuter();
    store.close();
  }
}

/** Remove folder, file and wall nodes whose paths no longer exist. Children cascade. */
function pruneRemoved(store: GraphStore, walk: WalkResult): void {
  const present = new Set<string>([...walk.folders.map((f) => f.relPath), ...walk.files.map((f) => f.relPath), ...walk.walls.map((w) => w.relPath)]);
  const rows = store.db.prepare("SELECT id, path FROM nodes WHERE kind IN ('folder','file','library_wall') AND path IS NOT NULL AND path NOT LIKE '<%'").all() as unknown as { id: string; path: string }[];
  const del = store.db.prepare("DELETE FROM nodes WHERE id = ?");
  store.transaction(() => { for (const r of rows) if (!present.has(r.path)) del.run(r.id); });
}
