import * as vscode from "vscode";
import * as path from "node:path";
import * as os from "node:os";
import { existsSync, readdirSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { Engine, EngineError } from "./engine.js";
import { Folders, type FolderState, type IndexReport, type IndexUi } from "./folders.js";
import { Queries } from "./queries.js";
import { DependentsLens } from "./codelens.js";
import { FactsTree, ImpactTree } from "./trees.js";
import { GraphPanel } from "./webview.js";
import { describeStats, enrich, type LspStats } from "./lsp.js";
import { registerMcp, setupAgentsCommand } from "./agents.js";
import { findRuntime, noRuntimeMessage, parseProbe, PROBE_SCRIPT, type FoundRuntime, type RuntimeCandidate, type RuntimeSearch } from "./runtime.js";
import { impactHeadline, summarize } from "./wording.js";
import { resolveSetting, type StatFn } from "./enginepaths.js";

/**
 * Skein editor extension. The engine runs as a child process (the MCP server agents use); everything here is a client of
 * those twelve tools. Works in VS Code, Cursor and Antigravity (all VS Code API based). Skein only reads source: it never
 * executes workspace code, sends nothing over the network, and writes only `.skein/index.db` inside a workspace.
 */

const cfg = () => vscode.workspace.getConfiguration("skein");
const statFile: StatFn = (p) => { try { return { isFile: statSync(p).isFile() }; } catch { return null; } };

let engine: Engine | null = null;
let folders: Folders | null = null;

export interface SkeinTestApi {
  engine: Engine; folders: Folders; queries: Queries; impactTree: ImpactTree; lens: DependentsLens;
  panels: Map<string, GraphPanel>; trace: { dir: "in" | "out"; root: string; m: unknown }[];
  lastLsp: Map<string, LspStats>; activationMs: number; runtime: () => RuntimeSearch | null;
  ready: Promise<void>;
  enrichNow(root: string): Promise<LspStats | null>;
  /** The webview serializer's restore path (what VS Code calls after a window reload). */
  restorePanel(panel: vscode.WebviewPanel): Promise<void>;
}

export function activate(ctx: vscode.ExtensionContext): SkeinTestApi {
  const t0 = Date.now();
  const output = vscode.window.createOutputChannel("Skein");
  const log = (s: string) => output.appendLine(`[${new Date().toISOString().slice(11, 23)}] ${s}`);
  const status = vscode.window.createStatusBarItem("skein.status", vscode.StatusBarAlignment.Left, 50);
  status.name = "Skein";
  status.text = "$(type-hierarchy) Skein"; status.command = "skein.openGraph"; status.tooltip = "Open the Skein graph"; status.show();
  ctx.subscriptions.push(output, status);
  const version = ctx.extension.packageJSON.version as string;

  // ---------- runtime ----------
  let search: RuntimeSearch | null = null;
  let runtimePromise: Promise<FoundRuntime> | null = null;
  const probe = (c: RuntimeCandidate) => new Promise<ReturnType<typeof parseProbe>>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...(c.env ?? {}) };
    if (!c.env?.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
    execFile(c.path, ["-e", PROBE_SCRIPT], { env, timeout: 15_000, windowsHide: true }, (err, stdout) => { if (err) reject(err); else { try { resolve(parseProbe(String(stdout))); } catch (e) { reject(e); } } });
  });
  const resolveRuntime = (): Promise<FoundRuntime> => {
    if (!runtimePromise) runtimePromise = (async () => {
      const t = Date.now();
      search = await findRuntime({ platform: process.platform, home: os.homedir(), env: process.env, execPath: process.execPath, configured: resolveSetting("nodePath", cfg().inspect<string>("nodePath"), "", statFile, log) },
        { listDir: (d) => { try { return readdirSync(d); } catch { return []; } }, exists: (p) => { try { return existsSync(p); } catch { return false; } }, probe });
      for (const t2 of search.tried) log(`runtime ${t2.candidate.source} ${t2.candidate.path}: ${t2.result}`);
      if (!search.found) { const msg = noRuntimeMessage(search); throw new EngineError(msg, "no_runtime"); }
      log(`runtime chosen in ${Date.now() - t} ms: ${search.found.candidate.source} (Node ${search.found.version})`);
      return search.found;
    })();
    runtimePromise.catch(() => { runtimePromise = null; });
    return runtimePromise;
  };
  // Both paths come from user settings only and are validated (enginepaths.ts): a workspace must not choose what runs.
  const enginePath = () => resolveSetting("enginePath", cfg().inspect<string>("enginePath"), path.join(ctx.extensionPath, "engine", "dist", "mcp", "skein.mjs"), statFile, log);

  engine = new Engine({ runtime: resolveRuntime, entry: enginePath(), log, version });
  const eng = engine;
  folders = new Folders();
  const fs_ = folders;
  const queries = new Queries(eng);
  const lens = new DependentsLens(fs_, queries);
  const impactTree = new ImpactTree();
  const factsTree = new FactsTree(eng, fs_);
  const panels = new Map<string, GraphPanel>();
  const trace: SkeinTestApi["trace"] = [];
  const lastLsp = new Map<string, LspStats>();
  let lastError: string | null = null;

  // ---------- status ----------
  const busy = new Map<string, string>();
  const renderStatus = () => {
    if (lastError) { status.text = "$(warning) Skein"; status.tooltip = `Skein: ${lastError}\nClick to show the log.`; status.command = "skein.showOutput"; return; }
    const changed = fs_.all().reduce((a, f) => a + f.changes, 0);
    status.command = changed ? "skein.whatChanged" : "skein.openGraph";
    if (busy.size) { status.text = `$(sync~spin) Skein: ${[...busy.values()][0]}`; status.tooltip = `${[...busy.entries()].map(([r, w]) => `${path.basename(r)}: ${w}`).join("\n")}\nRun "Skein: Cancel Indexing" to stop.`; return; }
    const all = fs_.all().filter((f) => f.counts);
    const unknown = all.reduce((a, f) => a + Object.values(f.report?.resolution ?? {}).reduce((b, r) => b + r.unknown, 0), 0);
    const lspE = all.reduce((a, f) => a + (f.lsp?.lspEdges ?? 0), 0);
    status.text = changed ? `$(type-hierarchy) Skein: ${changed.toLocaleString()} changed` : "$(type-hierarchy) Skein";
    const rt = search?.found ? `${search.found.candidate.source} runtime, Node ${search.found.version}` : "engine not started";
    status.tooltip = all.length ? `Skein: ${all.map((f) => `${f.name}: ${f.counts!.nodes} nodes, ${f.counts!.edges} edges`).join("; ")}\n${unknown} unresolved references (unknown edges)${lspE ? `\n${lspE} edges from language servers` : ""}\n${rt}\nClick to open the graph.` : `Skein (${rt}). Click to open the graph.`;
  };
  const fail = (e: unknown) => {
    const msg = (e as Error).message ?? String(e);
    if (e instanceof EngineError && e.code === "cancelled") return;
    log(`error: ${(e as Error).stack ?? msg}`);
    if (e instanceof EngineError && (e.code === "no_runtime" || e.code === "engine_start_failed" || e.code === "crash_loop")) { lastError = msg; renderStatus(); }
    void vscode.window.showErrorMessage(`Skein: ${msg}`, "Show Log").then((p) => { if (p) output.show(true); });
  };

  const ui: IndexUi = {
    busy: (f, w) => { busy.set(f.root, w); renderStatus(); factsTree.refresh(); },
    idle: (f) => { busy.delete(f.root); renderStatus(); },
    indexed: (f) => { busy.delete(f.root); lastError = null; afterGraphChange(f); },
    log,
  };
  const afterGraphChange = (f: FolderState) => {
    queries.clear(f); renderStatus(); lens.refresh(); factsTree.refresh();
    panels.get(f.root)?.post({ type: "reload" });
    void eng.call<{ files: unknown[]; moreFiles: number }>("get_view", { root: f.root, guide: { ask: "changes" } }).then((c) => { f.changes = c.files.length + c.moreFiles; renderStatus(); }).catch((e) => log(`could not count the changes: ${(e as Error).message}`));
  };

  eng.onStart(() => { lastError = null; renderStatus(); });
  eng.onCrash(({ detail }) => {
    renderStatus();
    log(`the engine stopped unexpectedly${detail ? ` (${detail})` : ""}; it restarts on the next request`);
    void vscode.window.setStatusBarMessage("$(warning) Skein engine stopped; restarting", 4000);
    // Restart right away so open views keep working; the index is on disk, nothing is lost.
    setTimeout(() => { void eng.call("merge_lsp_edges", { root: fs_.all()[0]?.root ?? os.tmpdir(), edges: [], plan: true }).catch(() => { /* no index yet is fine */ }); }, 300);
  });

  const indexFolder = (f: FolderState, reason: string, visible: boolean) => f.index(eng, ui, { reason, visible });
  /** Index first if this folder has never been indexed in this session (incremental: unchanged files are reused). */
  const ensureIndexed = async (f: FolderState): Promise<boolean> => {
    if (f.report) return true;
    const r = await indexFolder(f, "first use", true);
    return !!r;
  };

  // ---------- language-server tier ----------
  const lspRunning = new Map<string, vscode.CancellationTokenSource>();
  const runLsp = async (f: FolderState, mode: { manual: boolean; only?: string[] }): Promise<LspStats | null> => {
    lspRunning.get(f.root)?.cancel();
    const cts = new vscode.CancellationTokenSource(); lspRunning.set(f.root, cts);
    const c = cfg();
    const opts = { budgetMs: (mode.manual ? 600 : c.get<number>("languageServer.budgetSeconds", 120)) * 1000, maxFiles: mode.manual ? 100_000 : c.get<number>("languageServer.maxFiles", 3000), concurrency: Math.max(1, Math.min(16, c.get<number>("languageServer.concurrency", 4))), token: cts.token, incoming: !!mode.only };
    busy.set(f.root, "asking language servers"); renderStatus();
    try {
      const run = (report?: (m: string) => void) => enrich(eng, f, { ...opts, ...(mode.only ? { only: mode.only } : {}), progress: (d, t, file) => { busy.set(f.root, `language servers ${Math.min(100, Math.round((d / Math.max(1, t)) * 100))}%`); renderStatus(); report?.(`${d}/${t} ${path.basename(file)}`); } });
      const st = mode.manual
        ? await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Skein: asking language servers", cancellable: true }, (p, token) => { token.onCancellationRequested(() => cts.cancel()); return run((m) => p.report({ message: m })); })
        : await run();
      lastLsp.set(f.root, st);
      f.lsp = { lspNodes: st.lspNodes, lspEdges: st.lspEdges };
      f.generation++;
      log(`${f.name}: ${describeStats(st)}`);
      if (mode.manual) void vscode.window.showInformationMessage(`Skein: ${st.functionsProbed} functions probed, ${st.added} call edges added, ${st.replacedUnknown} unknown edges resolved, ${st.symbols} symbols from files Skein cannot parse.${st.stoppedBy !== "done" ? ` Stopped: ${st.stoppedBy}.` : ""}`);
      return st;
    } finally {
      if (lspRunning.get(f.root) === cts) lspRunning.delete(f.root);
      busy.delete(f.root); afterGraphChange(f); cts.dispose();
    }
  };
  const autoLsp = (f: FolderState, only?: string[]) => {
    if (!cfg().get<boolean>("languageServer.auto", true) || !vscode.workspace.isTrusted) return;
    setTimeout(() => { void runLsp(f, { manual: false, ...(only ? { only } : {}) }).catch((e) => log(`language-server pass failed: ${(e as Error).message}`)); }, only ? 200 : 2500);
  };

  // ---------- panel ----------
  // Folders whose graph panel is open, kept in workspace state so the panels come back after a window reload.
  const OPEN_KEY = "skein.openGraphPanels";
  // Only added to, never removed on dispose: a window that closes disposes its panels too, and must still restore them.
  const rememberOpen = () => { const prev = ctx.workspaceState.get<string[]>(OPEN_KEY) ?? []; void ctx.workspaceState.update(OPEN_KEY, [...new Set([...panels.keys(), ...prev])].slice(0, 20)); };
  const panelHost = { engine: eng, log, reindex: (ff: FolderState) => indexFolder(ff, "viewer", true), trace: (dir: "in" | "out", root: string, m: unknown) => { trace.push({ dir, root, m }); if (trace.length > 2000) trace.splice(0, 1000); } };
  const adopt = (f: FolderState, existing?: vscode.WebviewPanel): GraphPanel => {
    const p = new GraphPanel(ctx, f, panelHost, () => { if (panels.get(f.root) === p) panels.delete(f.root); }, existing);
    panels.set(f.root, p); rememberOpen();
    if (!f.report && !f.indexing) void indexFolder(f, "graph opened", true).catch(fail);
    return p;
  };
  const openPanel = async (f: FolderState): Promise<GraphPanel> => {
    const p = panels.get(f.root);
    if (p) { p.panel.reveal(undefined, true); return p; }
    return adopt(f);
  };
  const restored: string[] = [];
  const serializer = {
    async deserializeWebviewPanel(panel: vscode.WebviewPanel) {
      // Which folder: the next remembered one that is still open in this window, else the first folder.
      const remembered = (ctx.workspaceState.get<string[]>(OPEN_KEY) ?? []).filter((r) => !panels.has(r) && !restored.includes(r));
      const f = remembered.map((r) => fs_.byRoot(r)).find(Boolean) ?? fs_.all().find((x) => !panels.has(x.root));
      if (!f) { panel.dispose(); return; }
      restored.push(f.root);
      panel.title = `Skein · ${f.name}`;
      adopt(f, panel);
      log(`restored the graph of ${f.name} after a window reload`);
    },
  };
  ctx.subscriptions.push(vscode.window.registerWebviewPanelSerializer(GraphPanel.viewType, serializer));

  // ---------- commands ----------
  let lastFileEditor: vscode.TextEditor | undefined;
  const editorTarget = async (uri?: vscode.Uri, line?: number): Promise<{ f: FolderState; rel: string; line: number } | null> => {
    // The active editor can be the Output panel or another non-file editor (for example right after "Show Log"):
    // then the file editor the user last worked in is the target, if it is still visible.
    const active = vscode.window.activeTextEditor;
    const visible = (e: vscode.TextEditor | undefined) => e && vscode.window.visibleTextEditors.find((v) => v.document.uri.toString() === e.document.uri.toString());
    const ed = active && fs_.forUri(active.document.uri) ? active : (visible(lastFileEditor) ?? vscode.window.visibleTextEditors.find((v) => fs_.forUri(v.document.uri)) ?? active);
    const u = uri ?? ed?.document.uri;
    const f = fs_.forUri(u);
    if (!u || !f) { log(`no target: active editor ${u?.toString() ?? "none"}`); void vscode.window.showInformationMessage("Skein: open a file inside a workspace folder first."); return null; }
    const ln = line ?? (ed && ed.document.uri.toString() === u.toString() ? ed.selection.active.line + 1 : 1);
    return { f, rel: f.rel(u), line: ln };
  };
  const impactCommand = (direction: "backward" | "forward") => async (uri?: vscode.Uri) => {
    const t = await editorTarget(uri instanceof vscode.Uri ? uri : undefined); if (!t) return;
    log(`${direction === "backward" ? "impact" : "dependencies"} at ${t.f.name}/${t.rel}:${t.line}`);
    if (!(await ensureIndexed(t.f))) { log("not indexed"); return; }
    const ed = vscode.window.activeTextEditor;
    if (ed?.document.isDirty) void vscode.window.setStatusBarMessage("Skein: the file has unsaved changes; using the last indexed version", 4000);
    const unit = await queries.unitAt(t.f, t.rel, t.line);
    if (!unit) { log(`no unit at ${t.rel}:${t.line}`); void vscode.window.showInformationMessage(`Skein: no function, method or class at ${t.rel}:${t.line} in the index.`); return; }
    await showImpact(t.f.root, unit.id, direction);
  };
  const showImpact = async (root: string, nodeId: string, direction: "backward" | "forward" = "backward") => {
    const f = fs_.byRoot(root); if (!f) return;
    const r = await queries.impact(f, nodeId, direction);
    impactTree.show(f, r);
    void vscode.commands.executeCommand("skein.impact.focus");
    const s = summarize(r.hops, r.frontier, r.depthLimitReached);
    void vscode.window.setStatusBarMessage(impactHeadline(r.origin.qualifiedName, s, direction), 6000);
    const p = panels.get(root);
    if (p) p.post({ type: "impact", nodeId, direction });
  };
  /** The simple view in a panel, asked to show something. */
  const guideAt = async (f: FolderState, m: { type: string; [k: string]: unknown }) => { if (!(await ensureIndexed(f))) return; const p = await openPanel(f); p.post(m); };
  const wrap = <A extends unknown[]>(fn: (...a: A) => Promise<unknown>) => async (...a: A) => { try { await fn(...a); } catch (e) { fail(e); } };

  ctx.subscriptions.push(
    vscode.commands.registerCommand("skein.openGraph", wrap(async () => { const f = await fs_.pick("Open the graph of which folder?"); if (!f) { void vscode.window.showWarningMessage("Skein: open a folder first."); return; } await openPanel(f); })),
    vscode.commands.registerCommand("skein.whatChanged", wrap(async () => { const f = await fs_.pick("Changes of which folder?"); if (!f) { void vscode.window.showWarningMessage("Skein: open a folder first."); return; } await guideAt(f, { type: "changes" }); })),
    // from the editor: the code at the cursor; from the file list: that file or folder
    vscode.commands.registerCommand("skein.explainHere", wrap(async (uri?: vscode.Uri) => { const t = await editorTarget(uri instanceof vscode.Uri ? uri : undefined); if (t) await guideAt(t.f, { type: "explain", path: t.rel, line: uri instanceof vscode.Uri && uri.toString() !== vscode.window.activeTextEditor?.document.uri.toString() ? 0 : t.line }); })),
    vscode.commands.registerCommand("skein.impact", wrap(impactCommand("backward"))),
    vscode.commands.registerCommand("skein.dependsOn", wrap(impactCommand("forward"))),
    vscode.commands.registerCommand("skein.showImpact", wrap((root: string, nodeId: string, dir?: "backward" | "forward") => showImpact(root, nodeId, dir ?? "backward"))),
    vscode.commands.registerCommand("skein.showImpactInGraph", wrap(async () => { const l = impactTree.last; if (!l) return; const f = fs_.byRoot(l.folder); if (!f) return; const p = await openPanel(f); p.post({ type: "impact", nodeId: l.result.origin.id, direction: l.result.direction }); })),
    vscode.commands.registerCommand("skein.reindex", wrap(async () => { const f = await fs_.pick("Re-index which folder?"); if (!f) return; const r = await indexFolder(f, "manual", true); if (r) autoLsp(f); })),
    vscode.commands.registerCommand("skein.enrichWithLanguageServer", wrap(async () => { const f = await fs_.pick(); if (!f || !(await ensureIndexed(f))) return; await runLsp(f, { manual: true }); })),
    vscode.commands.registerCommand("skein.facts", wrap(async () => { const f = await fs_.pick(); if (!f || !(await ensureIndexed(f))) return; const r = await eng.call<{ markdown: string }>("export_facts_markdown", { root: f.root }); await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: r.markdown, language: "markdown" }), { preview: true }); })),
    vscode.commands.registerCommand("skein.restartEngine", wrap(async () => { runtimePromise = null; search = null; lastError = null; await eng.restart(); eng.updateEntry?.(enginePath()); await resolveRuntime(); void vscode.window.setStatusBarMessage("Skein: engine restarted", 3000); renderStatus(); })),
    vscode.commands.registerCommand("skein.cancel", () => { for (const f of fs_.all()) f.cancel?.cancel(); for (const c of lspRunning.values()) c.cancel(); }),
    // preserveFocus: the log is shown, but keyboard focus (and `activeTextEditor`) stays in the code
    vscode.commands.registerCommand("skein.showOutput", () => output.show(true)),
    vscode.commands.registerCommand("skein.setupAgents", wrap(() => setupAgentsCommand(eng))),
    vscode.commands.registerCommand("skein.openLocation", wrap(async (root: string, rel: string, line: number) => {
      const p = panels.get(root);
      if (p) { await p.receive({ type: "open", path: rel, line }); return; }
      const f = fs_.byRoot(root); if (!f) return;
      const { resolveInside } = await import("./protocol.js");
      const abs = resolveInside(root, rel); if (!abs) return;
      const pos = new vscode.Position(Math.max(0, line - 1), 0);
      await vscode.window.showTextDocument(vscode.Uri.file(abs), { selection: new vscode.Range(pos, pos), preview: true });
    })),
    vscode.window.registerTreeDataProvider("skein.impact", impactTree),
    vscode.window.registerTreeDataProvider("skein.facts", factsTree),
    vscode.languages.registerCodeLensProvider({ scheme: "file" }, lens),
  );

  // ---------- events ----------
  /** Coding agents write files themselves, without an editor save: watch the folder too, so their changes show up. */
  const watchDisk = (): vscode.Disposable => {
    const w = vscode.workspace.createFileSystemWatcher("**/*");
    const seen = (uri: vscode.Uri) => {
      if (uri.scheme !== "file" || !cfg().get<boolean>("indexOnSave", true)) return;
      const f = fs_.forUri(uri); if (!f || !f.report || f.pending(uri)) return;
      if (/(^|\/)(\.git|\.skein|node_modules|\.venv|venv|__pycache__|dist|build|out|target|coverage|\.next|\.cache|logs?)(\/|$)/.test(f.rel(uri))) return;
      f.scheduleSave(uri, 1500, () => { const changed = [...f.changedFiles]; void indexFolder(f, `changed on disk: ${changed.slice(0, 5).join(", ")}`, false).then((r) => { if (r) autoLsp(f, changed); }).catch(fail); });
    };
    return vscode.Disposable.from(w, w.onDidChange(seen), w.onDidCreate(seen), w.onDidDelete(seen));
  };
  ctx.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (!cfg().get<boolean>("indexOnSave", true)) return;
      const f = fs_.forUri(doc.uri); if (!f || !f.report) return;
      if (doc.uri.fsPath.includes(`${path.sep}.skein${path.sep}`)) return;
      f.scheduleSave(doc.uri, 800, () => {
        const changed = [...f.changedFiles];
        void indexFolder(f, `saved ${changed.join(", ")}`, false).then((r) => { if (r) autoLsp(f, changed); }).catch(fail);
      });
    }),
    watchDisk(),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { const { added, removed } = fs_.sync(); for (const r of removed) { panels.get(r.root)?.dispose(); } factsTree.refresh(); for (const a of added) startFolder(a); }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => { for (const f of fs_.all()) startFolder(f); }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("skein.codeLens")) lens.refresh();
      if (e.affectsConfiguration("skein.nodePath") || e.affectsConfiguration("skein.enginePath")) void vscode.commands.executeCommand("skein.restartEngine");
    }),
  );
  const trackActive = (ed: vscode.TextEditor | undefined) => { const f = fs_.forUri(ed?.document.uri); if (f && ed) { fs_.lastActive = f; lastFileEditor = ed; } };
  trackActive(vscode.window.activeTextEditor);
  // Selection changes count too: they mark the editor the user is working in even when focus is elsewhere.
  ctx.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(trackActive), vscode.window.onDidChangeTextEditorSelection((e) => trackActive(e.textEditor)));
  let revealTimer: NodeJS.Timeout | null = null;
  ctx.subscriptions.push(vscode.window.onDidChangeTextEditorSelection((e) => {
    if (!cfg().get<boolean>("followCursor", true) || e.textEditor.document.uri.scheme !== "file") return;
    const f = fs_.forUri(e.textEditor.document.uri); if (!f) return;
    const p = panels.get(f.root); if (!p || !p.ready) return;
    if (revealTimer) clearTimeout(revealTimer);
    const rel = f.rel(e.textEditor.document.uri); const line = e.selections[0]!.active.line + 1;
    revealTimer = setTimeout(() => { revealTimer = null; p.post({ type: "reveal", path: rel, line }); }, 250);
  }), { dispose: () => { if (revealTimer) clearTimeout(revealTimer); } });

  // ---------- start ----------
  const startFolder = (f: FolderState) => {
    if (!vscode.workspace.isTrusted || !cfg().get<boolean>("autoIndex", true)) return;
    void indexFolder(f, "startup", false).then((r) => {
      if (!r) return; autoLsp(f);
      if (ctx.globalState.get("welcomed", false)) return; void ctx.globalState.update("welcomed", true);
      void vscode.window.showInformationMessage(`Skein has read ${f.name}. Do you want to see it as a simple 3D map?`, "Show me").then((x) => { if (x) void vscode.commands.executeCommand("skein.openGraph"); });
    }).catch(fail);
  };
  const mcpMode = registerMcp(ctx, eng, log);
  log(`Skein ${version} in ${vscode.env.appName} ${vscode.version} (${process.platform}); MCP registration: ${mcpMode}; trusted: ${vscode.workspace.isTrusted}`);
  const ready = (async () => { for (const f of fs_.all()) startFolder(f); })();
  renderStatus();
  const activationMs = Date.now() - t0;
  log(`activated in ${activationMs} ms`);

  return {
    engine: eng, folders: fs_, queries, impactTree, lens, panels, trace, lastLsp, activationMs, runtime: () => search, ready,
    restorePanel: (panel: vscode.WebviewPanel) => serializer.deserializeWebviewPanel(panel),
    enrichNow: async (root: string) => { const f = fs_.byRoot(root); return f ? runLsp(f, { manual: false }) : null; },
  };
}

export async function deactivate(): Promise<void> {
  folders?.dispose();
  await engine?.stop();
  engine = null; folders = null;
}

export type { IndexReport };
