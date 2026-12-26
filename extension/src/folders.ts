import * as vscode from "vscode";
import * as path from "node:path";
import { Engine, EngineError } from "./engine.js";

/**
 * One index per workspace folder (multi-root: each folder its own `.skein/index.db`). Indexing runs in the engine
 * process, so it never blocks typing; it reports progress, can be cancelled (the engine is restarted, and the next run
 * continues incrementally), and re-index on save is debounced.
 */

export interface IndexReport { root: string; durationMs: number; counts: { files: number; nodes: number; edges: number; parsed: number; reused: number; failures: number }; resolution?: Record<string, { unknown: number }>; coverage?: { status: string; limitations: string[] } }

export class FolderState {
  /** Bumped after every successful index or language-server merge; caches key on it. */
  generation = 0;
  report: IndexReport | null = null;
  indexedAt: string | null = null;
  counts: { nodes: number; edges: number } | null = null;
  /** Files that differ since the user last said they had looked. */
  changes = 0;
  lsp: { lspNodes: number; lspEdges: number } | null = null;
  indexing: Promise<IndexReport | null> | null = null;
  private again = false;
  private saveTimer: NodeJS.Timeout | null = null;
  readonly changedFiles = new Set<string>();
  cancel: vscode.CancellationTokenSource | null = null;

  constructor(readonly folder: vscode.WorkspaceFolder) {}
  get root(): string { return this.folder.uri.fsPath; }
  get name(): string { return this.folder.name; }
  rel(uri: vscode.Uri): string { return path.relative(this.root, uri.fsPath).split(path.sep).join("/"); }
  contains(uri: vscode.Uri): boolean { const r = path.relative(this.root, uri.fsPath); return uri.scheme === "file" && !!r && !r.startsWith("..") && !path.isAbsolute(r); }

  scheduleSave(uri: vscode.Uri, delayMs: number, run: () => void): void {
    this.changedFiles.add(this.rel(uri));
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { this.saveTimer = null; run(); }, delayMs);
  }
  /** An editor save of this file is already waiting to be indexed. */
  pending(uri: vscode.Uri): boolean { return this.saveTimer !== null && this.changedFiles.has(this.rel(uri)); }
  dispose(): void { if (this.saveTimer) clearTimeout(this.saveTimer); this.cancel?.cancel(); }

  /** Run (or join) an index. A request that arrives while one runs is coalesced into one follow-up run. */
  async index(engine: Engine, ui: IndexUi, opts: { reason: string; visible: boolean }): Promise<IndexReport | null> {
    if (this.indexing) { this.again = true; return this.indexing; }
    const run = async (): Promise<IndexReport | null> => {
      let rep: IndexReport | null = null;
      do {
        this.again = false;
        rep = await this.indexOnce(engine, ui, opts);
      } while (this.again && rep);
      return rep;
    };
    this.indexing = run().finally(() => { this.indexing = null; });
    return this.indexing;
  }

  private async indexOnce(engine: Engine, ui: IndexUi, opts: { reason: string; visible: boolean }): Promise<IndexReport | null> {
    const cts = new vscode.CancellationTokenSource(); this.cancel = cts;
    const t0 = Date.now();
    const read = [...this.changedFiles]; // a file saved while this run reads the others waits for the next one
    ui.busy(this, "indexing");
    try {
      const rep = await vscode.window.withProgress({ location: opts.visible ? vscode.ProgressLocation.Notification : vscode.ProgressLocation.Window, title: `Skein: indexing ${this.name}`, cancellable: opts.visible }, async (_p, token) => {
        const sub = token.onCancellationRequested(() => cts.cancel());
        const ac = new AbortController(); const sub2 = cts.token.onCancellationRequested(() => ac.abort());
        try { return await engine.call<IndexReport>("index_workspace", { root: this.root }, { timeoutMs: 60 * 60_000, signal: ac.signal }); }
        finally { sub.dispose(); sub2.dispose(); }
      });
      this.report = rep; this.indexedAt = new Date().toISOString();
      this.counts = { nodes: rep.counts.nodes, edges: rep.counts.edges };
      this.generation++; for (const f of read) this.changedFiles.delete(f);
      ui.log(`indexed ${this.root} (${opts.reason}): ${rep.counts.files} files, ${rep.counts.nodes} nodes, ${rep.counts.edges} edges in ${rep.durationMs} ms (${rep.counts.parsed} parsed, ${rep.counts.reused} unchanged; ${Date.now() - t0} ms end to end)`);
      ui.indexed(this, rep);
      return rep;
    } catch (e) {
      if (cts.token.isCancellationRequested || (e instanceof EngineError && e.code === "cancelled")) {
        ui.log(`indexing ${this.root} cancelled; restarting the engine (the next run continues incrementally)`);
        await engine.restart();
        ui.idle(this, "indexing cancelled");
        return null;
      }
      throw e;
    } finally { if (this.cancel === cts) this.cancel = null; cts.dispose(); }
  }
}

export interface IndexUi {
  busy(f: FolderState, what: string): void;
  idle(f: FolderState, note: string): void;
  indexed(f: FolderState, rep: IndexReport): void;
  log(line: string): void;
}

export class Folders {
  private map = new Map<string, FolderState>();
  constructor() { this.sync(); }

  sync(): { added: FolderState[]; removed: FolderState[] } {
    const now = new Map((vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => [f.uri.toString(), f]));
    const added: FolderState[] = [], removed: FolderState[] = [];
    for (const [k, s] of this.map) if (!now.has(k)) { s.dispose(); this.map.delete(k); removed.push(s); }
    for (const [k, f] of now) if (!this.map.has(k)) { const s = new FolderState(f); this.map.set(k, s); added.push(s); }
    return { added, removed };
  }
  all(): FolderState[] { return [...this.map.values()]; }
  byRoot(root: string): FolderState | undefined { return this.all().find((f) => f.root === root); }
  forUri(uri: vscode.Uri | undefined): FolderState | undefined {
    if (!uri) return undefined;
    const wf = vscode.workspace.getWorkspaceFolder(uri);
    return wf ? this.map.get(wf.uri.toString()) : undefined;
  }
  /** Folder of the most recently active file editor (focus may be in the graph or a tree view right now). */
  lastActive: FolderState | undefined;
  /** The folder of the active editor; else of the last active file; else the only folder; else ask. */
  async pick(placeHolder = "Which folder?"): Promise<FolderState | undefined> {
    const active = this.forUri(vscode.window.activeTextEditor?.document.uri) ?? (this.lastActive && this.map.has(this.lastActive.folder.uri.toString()) ? this.lastActive : undefined);
    if (active) return active;
    const all = this.all();
    if (all.length <= 1) return all[0];
    const p = await vscode.window.showQuickPick(all.map((f) => ({ label: f.name, description: f.root, f })), { placeHolder });
    return p?.f;
  }
  dispose(): void { for (const f of this.all()) f.dispose(); this.map.clear(); }
}
