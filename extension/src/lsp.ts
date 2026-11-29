import * as vscode from "vscode";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { Engine } from "./engine.js";
import type { FolderState } from "./folders.js";
import { calleeToken, flattenSymbols, pool, worthAsking, type DocSym, type MergeEdge, type SymInfo, type Unit } from "./lspshape.js";

/**
 * The language-server tier (D22/D23). Asks the editor's language servers, through the standard VS Code commands, for
 * document symbols (stored as nodes for files Skein has no parser for) and for the outgoing calls of every function
 * (stored as certain edges with authority lsp). Only what the servers return is stored; nothing is inferred.
 * Bounded: a concurrency limit, a time budget, a file cap, and cancellation.
 */

export interface LspStats {
  files: number; filesAsked: number; symbolFiles: number; symbols: number; functionsProbed: number; functionsWithCalls: number; callSites: number;
  added: number; replacedUnknown: number; alreadyKnown: number; unmatched: number; skippedStale: number;
  lspNodes: number; lspEdges: number; retried: number; ms: number; stoppedBy: "done" | "budget" | "cancelled" | "file cap";
}

interface PlanFile { path: string; language: string; parsed: boolean; units: number; unknown: number; hash: string }
interface MergeOut { added: number; replacedUnknown: number; alreadyKnown: number; unmatched: number; skippedStale: number; symbolsAdded: number; counts: { nodes: number; edges: number; lspNodes: number; lspEdges: number } }

export interface EnrichOptions {
  /** Only these workspace-relative files (incremental after a save). Default: every indexed file. */
  only?: string[];
  budgetMs: number;
  maxFiles: number;
  concurrency: number;
  /** Also ask for incoming calls (incremental mode: the file's callers keep their edges into it). */
  incoming?: boolean;
  token: vscode.CancellationToken;
  progress?: (done: number, total: number, file: string) => void;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export async function enrich(engine: Engine, f: FolderState, o: EnrichOptions): Promise<LspStats> {
  const t0 = Date.now();
  const st: LspStats = { files: 0, filesAsked: 0, symbolFiles: 0, symbols: 0, functionsProbed: 0, functionsWithCalls: 0, callSites: 0, added: 0, replacedUnknown: 0, alreadyKnown: 0, unmatched: 0, skippedStale: 0, lspNodes: 0, lspEdges: 0, retried: 0, ms: 0, stoppedBy: "done" };
  const plan = await engine.call<{ files: PlanFile[] }>("merge_lsp_edges", { root: f.root, edges: [], plan: true });
  const only = o.only ? new Set(o.only) : null;
  let files = plan.files.filter((x) => (!only || only.has(x.path)) && worthAsking(x));
  st.files = files.length;
  if (files.length > o.maxFiles) { files = files.slice(0, o.maxFiles); st.stoppedBy = "file cap"; }
  const over = () => o.token.isCancellationRequested || Date.now() - t0 > o.budgetMs;
  const rel = (u: vscode.Uri) => f.rel(u);

  // Phase 1: symbols for files Skein cannot parse (so that phase-2 edges can land on them).
  const unitsByFile = new Map<string, { units: Unit[]; doc: vscode.TextDocument }>();
  const symbolBatch: { path: string; kind: string; name: string; container?: string; startLine: number; endLine: number }[] = [];
  const hashes: Record<string, string> = {};
  let done = 0;
  // A language extension that is still starting answers with nothing; files Skein knows have functions are retried once.
  const retry: PlanFile[] = [];
  const ask = async (file: PlanFile, isRetry: boolean) => {
    const uri = vscode.Uri.file(path.join(f.root, file.path));
    const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    if (open?.isDirty) return; // the server sees unsaved text the index does not have
    let doc: vscode.TextDocument;
    try { doc = open ?? await vscode.workspace.openTextDocument(uri); } catch { return; }
    hashes[file.path] = sha(doc.getText());
    let syms: (DocSym | SymInfo)[] | undefined;
    try { syms = await vscode.commands.executeCommand<(DocSym | SymInfo)[]>("vscode.executeDocumentSymbolProvider", uri); } catch { syms = undefined; }
    if (!isRetry) { st.filesAsked++; o.progress?.(++done, files.length * 2, file.path); }
    const units = flattenSymbols(syms ?? []);
    if (!units.length) { if (!isRetry && file.units > 0) retry.push(file); return; }
    unitsByFile.set(file.path, { units, doc });
    if (!file.parsed) {
      st.symbolFiles++;
      for (const u of units) { const s: (typeof symbolBatch)[number] = { path: file.path, kind: u.kind, name: u.name, startLine: u.startLine, endLine: Math.max(u.startLine, u.endLine) }; if (u.container) s.container = u.container; symbolBatch.push(s); }
    }
  };
  await pool(files, o.concurrency, over, (file) => ask(file, false));
  if (retry.length && !over()) {
    await new Promise((r) => setTimeout(r, 2000));
    st.retried = retry.length;
    await pool(retry, o.concurrency, over, (file) => ask(file, true));
  }
  if (o.token.isCancellationRequested) { st.stoppedBy = "cancelled"; st.ms = Date.now() - t0; return st; }
  for (let i = 0; i < symbolBatch.length; i += 20000) {
    const r = await engine.call<MergeOut>("merge_lsp_edges", { root: f.root, edges: [], symbols: symbolBatch.slice(i, i + 20000), fileHashes: hashes });
    st.symbols += r.symbolsAdded; st.skippedStale += r.skippedStale;
  }

  // Phase 2: outgoing calls of every function/method, merged per batch of files (refreshing those files' earlier results).
  const work = [...unitsByFile.entries()];
  let pending: MergeEdge[] = []; let pendingFiles: string[] = [];
  const flush = async () => {
    if (!pendingFiles.length && !pending.length) return;
    const edges = pending, refresh = pendingFiles; pending = []; pendingFiles = [];
    for (let i = 0; i < Math.max(1, edges.length); i += 5000) {
      const r = await engine.call<MergeOut>("merge_lsp_edges", { root: f.root, edges: edges.slice(i, i + 5000), refreshFiles: i === 0 ? refresh : [], fileHashes: hashes });
      st.added += r.added; st.replacedUnknown += r.replacedUnknown; st.alreadyKnown += r.alreadyKnown; st.unmatched += r.unmatched; st.skippedStale += r.skippedStale;
      st.lspNodes = r.counts.lspNodes; st.lspEdges = r.counts.lspEdges;
    }
  };
  await pool(work, o.concurrency, over, async ([file, { units, doc }]) => {
    const uri = doc.uri;
    const fileEdges: MergeEdge[] = [];
    for (const u of units) {
      if (!u.callable || over()) continue;
      st.functionsProbed++;
      let items: vscode.CallHierarchyItem[] | undefined;
      try { items = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>("vscode.prepareCallHierarchy", uri, new vscode.Position(u.select.line, u.select.character)); } catch { continue; }
      let found = 0;
      for (const item of items ?? []) {
        let outgoing: vscode.CallHierarchyOutgoingCall[] | undefined;
        try { outgoing = await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>("vscode.provideOutgoingCalls", item); } catch { outgoing = undefined; }
        for (const c of outgoing ?? []) {
          if (!f.contains(c.to.uri)) continue; // library targets: Skein models those as walls, not as lsp edges
          for (const r of c.fromRanges) {
            const e: MergeEdge = { kind: "calls", fromPath: file, fromLine: r.start.line + 1, toPath: rel(c.to.uri), toLine: c.to.selectionRange.start.line + 1 };
            const tok = calleeToken(doc.getText(r)); if (tok) e.callee = tok;
            fileEdges.push(e); found++;
          }
        }
        if (o.incoming) {
          let incoming: vscode.CallHierarchyIncomingCall[] | undefined;
          try { incoming = await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>("vscode.provideIncomingCalls", item); } catch { incoming = undefined; }
          for (const c of incoming ?? []) {
            if (!f.contains(c.from.uri) || rel(c.from.uri) === file) continue; // same-file calls come from the outgoing side
            for (const r of c.fromRanges) fileEdges.push({ kind: "calls", fromPath: rel(c.from.uri), fromLine: r.start.line + 1, toPath: file, toLine: item.selectionRange.start.line + 1 });
          }
        }
      }
      if (found) st.functionsWithCalls++;
    }
    st.callSites += fileEdges.length;
    pending.push(...fileEdges); pendingFiles.push(file);
    o.progress?.(++done, files.length * 2, file);
    if (pendingFiles.length >= 50 || pending.length >= 4000) await flush();
  });
  await flush();
  if (st.stoppedBy === "done") st.stoppedBy = o.token.isCancellationRequested ? "cancelled" : Date.now() - t0 > o.budgetMs ? "budget" : "done";
  if (!st.lspEdges && !st.lspNodes) {
    const c = await engine.call<{ lspNodes: number; lspEdges: number }>("merge_lsp_edges", { root: f.root, edges: [], plan: true });
    st.lspNodes = c.lspNodes; st.lspEdges = c.lspEdges;
  }
  st.ms = Date.now() - t0;
  return st;
}

export function describeStats(s: LspStats): string {
  return `language servers: ${s.functionsProbed} functions probed, ${s.functionsWithCalls} with resolved calls, ${s.callSites} call sites; ${s.added} edges added, ${s.replacedUnknown} unknown edges replaced, ${s.alreadyKnown} already known from syntax; ${s.symbols} symbols from ${s.symbolFiles} files Skein cannot parse; ${s.filesAsked}/${s.files} files asked in ${s.ms} ms${s.stoppedBy !== "done" ? ` (stopped: ${s.stoppedBy})` : ""}. Graph now holds ${s.lspEdges} language-server edges and ${s.lspNodes} language-server symbols.`;
}
