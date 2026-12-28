import * as vscode from "vscode";
import { readFileSync } from "node:fs";
import type { Engine } from "./engine.js";
import { EngineError } from "./engine.js";
import type { FolderState } from "./folders.js";
import { asLook, buildWebviewHtml, parseViewerMessage, planApi, resolveInside, webviewCsp, type ViewerMessage } from "./protocol.js";

/**
 * Hosts the viewer bundle (media/) in a webview: one panel per workspace folder. Every message from the webview is
 * validated (protocol.ts) before use; `open` paths must resolve inside the folder.
 */

export interface PanelHost {
  engine: Engine;
  reindex(f: FolderState): Promise<unknown>;
  log(line: string): void;
  /** Test hook: every inbound (validated) and outbound message. */
  trace?: (dir: "in" | "out", root: string, m: unknown) => void;
}

export class GraphPanel {
  static readonly viewType = "skein.graph";
  readonly panel: vscode.WebviewPanel;
  ready = false;
  /** Set when the viewer reported that it cannot start (e.g. "webgl"). */
  failed: string | null = null;
  private queue: unknown[] = [];
  private disposed = false;

  constructor(private readonly ctx: vscode.ExtensionContext, readonly folder: FolderState, private readonly host: PanelHost, onDispose: () => void, existing?: vscode.WebviewPanel) {
    const media = vscode.Uri.joinPath(ctx.extensionUri, "media");
    this.panel = existing ?? vscode.window.createWebviewPanel(GraphPanel.viewType, `Skein · ${folder.name}`, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
    this.panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
    this.panel.iconPath = { light: vscode.Uri.joinPath(ctx.extensionUri, "images", "icon-mono-light.svg"), dark: vscode.Uri.joinPath(ctx.extensionUri, "images", "icon-mono.svg") };
    this.panel.onDidDispose(() => { this.disposed = true; onDispose(); });
    this.panel.webview.onDidReceiveMessage((m: unknown) => { void this.receive(m); });
    const wv = this.panel.webview;
    const template = readFileSync(vscode.Uri.joinPath(media, "index.html").fsPath, "utf8");
    // The viewer says `ready` as soon as its script runs. If it never does (script blocked, or WebGL unavailable so the
    // 3D scene cannot start), say so instead of leaving an empty panel without explanation.
    setTimeout(() => {
      if (this.ready || this.disposed) return;
      host.log("the graph view did not start within 20 s (no ready message from the viewer)");
      void vscode.window.showWarningMessage("Skein: the graph view did not start in this window. This usually means WebGL is unavailable (for example with GPU acceleration turned off). CodeLens, the Impact view and all commands still work.", "Show Log").then((p) => { if (p) void vscode.commands.executeCommand("skein.showOutput"); });
    }, 20_000);
    wv.html = buildWebviewHtml(template, { csp: webviewCsp(wv.cspSource), styleUri: wv.asWebviewUri(vscode.Uri.joinPath(media, "style.css")).toString(), scriptUri: wv.asWebviewUri(vscode.Uri.joinPath(media, "app.js")).toString(), look: asLook(ctx.globalState.get("look")), hideLibraries: ctx.globalState.get("libraries") === false });
  }

  get visible(): boolean { return !this.disposed && this.panel.visible; }

  /** Post to the viewer; messages before `ready` are queued (the viewer has not registered its handlers yet). */
  post(m: { type: string; [k: string]: unknown }): void {
    if (this.disposed) return;
    if (!this.ready && m.type !== "api:result") { this.queue.push(m); return; }
    this.host.trace?.("out", this.folder.root, m);
    void this.panel.webview.postMessage(m);
  }

  /** Same entry point the webview uses; exported for the integration tests. */
  async receive(raw: unknown): Promise<void> {
    const m = parseViewerMessage(raw);
    if (!m) { this.host.log(`ignored a malformed message from the viewer`); return; }
    this.host.trace?.("in", this.folder.root, m);
    switch (m.type) {
      case "ready": {
        this.ready = true;
        if (m.error) {
          this.failed = m.error;
          this.host.log(`the graph view could not start (${m.error}): ${m.message ?? ""}`);
          void vscode.window.showWarningMessage(`Skein: the graph cannot be drawn in this window (${m.message || m.error}). CodeLens, the Impact view and all commands still work.`, "Show Log").then((p) => { if (p) void vscode.commands.executeCommand("skein.showOutput"); });
          this.queue = [];
          return;
        }
        const q = this.queue; this.queue = [];
        for (const x of q) this.post(x as { type: string });
        return;
      }
      case "open": return this.open(m);
      case "look": await this.ctx.globalState.update("look", m.look); return;
      case "libraries": await this.ctx.globalState.update("libraries", m.on); return;
      case "api": return this.api(m);
    }
  }

  private async open(m: Extract<ViewerMessage, { type: "open" }>): Promise<void> {
    const abs = resolveInside(this.folder.root, m.path);
    if (!abs) { this.host.log(`refused to open ${JSON.stringify(m.path)}: outside ${this.folder.root}`); return; }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
      const line = Math.min(Math.max(0, m.line - 1), Math.max(0, doc.lineCount - 1));
      const pos = new vscode.Position(line, 0);
      // Beside the graph: the column the graph is not in.
      const col = this.panel.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
      await vscode.window.showTextDocument(doc, { viewColumn: col, selection: new vscode.Range(pos, pos), preserveFocus: false, preview: true });
    } catch (e) { vscode.window.showWarningMessage(`Skein: could not open ${m.path}: ${(e as Error).message}`); }
  }

  private async api(m: Extract<ViewerMessage, { type: "api" }>): Promise<void> {
    const root = this.folder.root;
    const reply = (x: { ok: boolean; data?: unknown; error?: string; code?: string }) => this.post({ type: "api:result", id: m.id, ...x });
    const plan = planApi(root, m.path, m.params, m.body);
    try {
      switch (plan.kind) {
        case "error": return reply({ ok: false, error: plan.message, code: plan.code });
        case "value": return reply({ ok: true, data: plan.value });
        case "meta": {
          const f = this.folder;
          if (!f.report && !f.indexing) return reply({ ok: false, error: `no index for ${root} yet`, code: "no_index" });
          if (f.indexing && !f.report) await f.indexing;
          return reply({ ok: true, data: { root, indexedAt: f.indexedAt, nodes: f.counts?.nodes ?? 0, edges: f.counts?.edges ?? 0, lspNodes: f.lsp?.lspNodes ?? 0, lspEdges: f.lsp?.lspEdges ?? 0 } });
        }
        case "reindex": {
          const rep = await this.host.reindex(this.folder);
          if (!rep) return reply({ ok: false, error: "indexing was cancelled", code: "cancelled" });
          return reply({ ok: true, data: rep });
        }
        case "tool": {
          // A view requested while the first index is still running waits for it instead of failing with no_index.
          if (this.folder.indexing && !this.folder.report) await this.folder.indexing;
          const data = await this.host.engine.call<Record<string, unknown>>(plan.tool, plan.args, { timeoutMs: 5 * 60_000 });
          return reply({ ok: true, data: plan.post === "matches" ? (data as { matches: unknown[] }).matches : data });
        }
      }
    } catch (e) {
      const code = e instanceof EngineError ? e.code : "error";
      reply({ ok: false, error: (e as Error).message, ...(code ? { code } : {}) });
    }
  }

  dispose(): void { if (!this.disposed) this.panel.dispose(); }
}
