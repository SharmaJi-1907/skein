import * as vscode from "vscode";
import type { Folders } from "./folders.js";
import type { Queries } from "./queries.js";
import { lensTitle, lensTooltip } from "./wording.js";

/**
 * "N dependents" above every function, method and class. Computed in one batch per file and cached until the index
 * changes, so typing never asks the engine anything. Positions come from the index; while a file has unsaved edits the
 * lenses are hidden rather than drawn on the wrong lines.
 */
export class DependentsLens implements vscode.CodeLensProvider {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;
  /** Last computation time per file (ms), for the measurements in the report. */
  readonly timings = new Map<string, number>();
  constructor(private readonly folders: Folders, private readonly q: Queries) {}
  refresh(): void { this.emitter.fire(); }

  async provideCodeLenses(doc: vscode.TextDocument, token: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
    if (!vscode.workspace.getConfiguration("skein").get<boolean>("codeLens.enabled", true)) return [];
    if (doc.isDirty || doc.uri.scheme !== "file") return [];
    const f = this.folders.forUri(doc.uri); if (!f || !f.report) return [];
    const rel = f.rel(doc.uri);
    const t0 = Date.now();
    let units, sums;
    try { units = await this.q.fileUnits(f, rel); if (!units.length || token.isCancellationRequested) return []; sums = await this.q.lensSummaries(f, rel); }
    catch { return []; }
    this.timings.set(doc.uri.fsPath, Date.now() - t0);
    const out: vscode.CodeLens[] = [];
    for (const u of units) {
      if (u.kind === "class" && !vscode.workspace.getConfiguration("skein").get<boolean>("codeLens.classes", false)) continue;
      const s = sums.get(u.id); if (!s) continue;
      const line = Math.min(Math.max(0, u.line - 1), doc.lineCount - 1);
      const lens = new vscode.CodeLens(new vscode.Range(line, 0, line, 0), { title: lensTitle(s), tooltip: lensTooltip(s), command: "skein.showImpact", arguments: [f.root, u.id, "backward"] });
      out.push(lens);
    }
    return out;
  }
}
