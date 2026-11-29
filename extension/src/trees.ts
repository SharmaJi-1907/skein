import * as vscode from "vscode";
import * as path from "node:path";
import type { Engine } from "./engine.js";
import type { FolderState, Folders } from "./folders.js";
import type { GraphEdgeOut, ImpactOut } from "./queries.js";
import { CONFIDENCE_COLOR, CONFIDENCE_ICON, CONFIDENCE_LABEL, impactHeadline, summarize, type Confidence } from "./wording.js";

/** Tree views in the Skein activity-bar container: the Impact tree and Entry points & facts. */

type Loc = { root: string; path: string; line: number };
const openCmd = (l: Loc): vscode.Command => ({ command: "skein.openLocation", title: "Open", arguments: [l.root, l.path, l.line] });
const icon = (c: Confidence) => new vscode.ThemeIcon(CONFIDENCE_ICON[c], new vscode.ThemeColor(CONFIDENCE_COLOR[c]));

class Item extends vscode.TreeItem {
  children: Item[] = [];
  constructor(label: string, collapsible = vscode.TreeItemCollapsibleState.None) { super(label, collapsible); }
}

export class ImpactTree implements vscode.TreeDataProvider<Item> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private roots: Item[] = [];
  /** The last result, for tests and for re-rendering. */
  last: { folder: string; result: ImpactOut } | null = null;

  show(f: FolderState, r: ImpactOut): void {
    this.last = { folder: f.root, result: r };
    const s = summarize(r.hops, r.frontier, r.depthLimitReached);
    const head = new Item(impactHeadline(r.origin.qualifiedName, s, r.direction));
    head.iconPath = new vscode.ThemeIcon(r.direction === "backward" ? "references" : "type-hierarchy-sub");
    head.tooltip = `${r.direction === "backward" ? "Everything that depends on" : "Everything used by"} ${r.origin.qualifiedName}, transitively (max depth ${r.maxDepth}).\n${r.coverage.limitations.join("\n")}`;
    if (r.origin.anchor) head.command = openCmd({ root: f.root, path: r.origin.anchor.path, line: r.origin.anchor.startLine });
    const roots: Item[] = [head];
    const byFile = new Map<string, ImpactOut["hops"]>();
    for (const h of r.hops) { const p = h.node.anchor?.path ?? "(outside the workspace)"; const a = byFile.get(p) ?? []; a.push(h); byFile.set(p, a); }
    for (const [file, hops] of [...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const weakest: Confidence = hops.some((h) => h.pathConfidence === "probable") ? "probable" : "certain";
      const fi = new Item(file, vscode.TreeItemCollapsibleState.Expanded);
      fi.description = `${hops.length} · ${weakest === "probable" ? "some probable" : "all certain"}`;
      fi.resourceUri = vscode.Uri.file(path.join(f.root, file)); fi.iconPath = vscode.ThemeIcon.File;
      fi.contextValue = "skein.file";
      for (const h of hops.sort((a, b) => (a.node.anchor?.startLine ?? 0) - (b.node.anchor?.startLine ?? 0))) {
        const it = new Item(h.node.qualifiedName);
        it.description = `${h.pathConfidence} · depth ${h.depth} · ${h.via.kind}${h.via.authority === "lsp" ? " (language server)" : ""}`;
        it.iconPath = icon(h.pathConfidence);
        it.tooltip = `${CONFIDENCE_LABEL[h.pathConfidence]}\nvia ${h.via.kind} edge, ${h.via.confidence}, found by ${h.via.authority}${h.via.reason ? `\n${h.via.reason}` : ""}`;
        if (h.node.anchor) it.command = openCmd({ root: f.root, path: h.node.anchor.path, line: h.node.anchor.startLine });
        it.contextValue = "skein.hop";
        fi.children.push(it);
      }
      roots.push(fi);
    }
    // The unknown frontier is always listed, even when empty.
    const fr = new Item(`Unknown frontier (${r.frontier.length})`, r.frontier.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    fr.iconPath = icon("unknown");
    fr.description = r.frontier.length ? "may hide more" : "none met on the way";
    fr.tooltip = "Edges whose target could not be determined from source. Each may hide further impact; Skein never guesses them.";
    for (const e of r.frontier) fr.children.push(frontierItem(f.root, e));
    roots.push(fr);
    if (!r.hops.length) {
      const none = new Item(r.frontier.length ? "No dependent found, but unresolved calls exist: this does not mean it is unused" : "No dependent found in the indexed code");
      none.iconPath = new vscode.ThemeIcon("info");
      roots.splice(1, 0, none);
    }
    this.roots = roots;
    this.emitter.fire();
  }

  clear(): void { this.roots = []; this.last = null; this.emitter.fire(); }
  getTreeItem(e: Item): vscode.TreeItem { return e; }
  getChildren(e?: Item): Item[] { return e ? e.children : this.roots; }
  /** Labels of the visible tree, for tests. */
  snapshot(): { label: string; description?: string; children: { label: string; description?: string }[] }[] {
    const lab = (i: Item) => typeof i.label === "string" ? i.label : i.label?.label ?? "";
    return this.roots.map((r) => ({ label: lab(r), description: r.description as string | undefined, children: r.children.map((c) => ({ label: lab(c), description: c.description as string | undefined })) }));
  }
}

function frontierItem(root: string, e: GraphEdgeOut): Item {
  const it = new Item(e.rawTarget ?? "?");
  it.iconPath = icon("unknown");
  it.description = e.anchor ? `${e.anchor.path}:${e.anchor.startLine}` : "";
  it.tooltip = `${CONFIDENCE_LABEL.unknown}${e.reason ? `\n${e.reason}` : ""}`;
  if (e.anchor) it.command = openCmd({ root, path: e.anchor.path, line: e.anchor.startLine });
  return it;
}

interface Fact { category: string; key: string; value: string; path: string | null; line: number | null }

export class FactsTree implements vscode.TreeDataProvider<Item> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private cache = new Map<string, { gen: number; items: Item[] }>();
  constructor(private readonly engine: Engine, private readonly folders: Folders) {}
  refresh(): void { this.emitter.fire(); }
  getTreeItem(e: Item): vscode.TreeItem { return e; }

  async getChildren(e?: Item): Promise<Item[]> {
    if (e) return e.children;
    const fs = this.folders.all();
    if (fs.length === 1) return this.folderItems(fs[0]!);
    return Promise.all(fs.map(async (f) => { const it = new Item(f.name, vscode.TreeItemCollapsibleState.Collapsed); it.iconPath = vscode.ThemeIcon.Folder; it.children = await this.folderItems(f); return it; }));
  }

  private async folderItems(f: FolderState): Promise<Item[]> {
    if (!f.report) { const it = new Item(f.indexing ? "Indexing…" : "Not indexed yet"); it.iconPath = new vscode.ThemeIcon(f.indexing ? "sync~spin" : "circle-slash"); it.command = { command: "skein.reindex", title: "Index" }; return [it]; }
    const hit = this.cache.get(f.root); if (hit && hit.gen === f.generation) return hit.items;
    let res: { facts: Record<string, Fact[]> };
    try { res = await this.engine.call("get_project_facts", { root: f.root, limit: 100000 }); }
    catch (err) { const it = new Item(`Facts unavailable: ${(err as Error).message}`); it.iconPath = new vscode.ThemeIcon("warning"); return [it]; }
    const items: Item[] = [];
    const group = (title: string, cats: string[], iconId: string, expanded: boolean) => {
      const facts = cats.flatMap((c) => res.facts[c] ?? []);
      const g = new Item(`${title} (${facts.length})`, facts.length ? (expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed) : vscode.TreeItemCollapsibleState.None);
      g.iconPath = new vscode.ThemeIcon(iconId);
      for (const x of facts.slice(0, 500)) {
        const it = new Item(x.key === x.value ? x.key : `${x.key}: ${x.value}`);
        if (x.path) { it.description = x.line ? `${x.path}:${x.line}` : x.path; it.command = openCmd({ root: f.root, path: x.path, line: x.line ?? 1 }); }
        it.tooltip = `${x.category}: ${x.key} = ${x.value}`;
        g.children.push(it);
      }
      if (facts.length > 500) { const more = new Item(`… ${facts.length - 500} more (Skein: Project Facts (Markdown) lists them all)`); more.iconPath = new vscode.ThemeIcon("ellipsis"); g.children.push(more); }
      items.push(g);
    };
    group("Entry points", ["entry_points"], "debug-start", true);
    group("Exit points", ["exit_points"], "debug-step-out", false);
    const known = new Set(["entry_points", "exit_points", "coverage"]);
    // The same section titles as `skein facts` and the Markdown export.
    const titles: Record<string, string> = { ai_usage: "AI usage in the analysed code", config_undefined: "Config keys defined nowhere", database_tables: "Tables with no definition", dynamic_identifiers: "Identifiers built at runtime", dependencies: "Dependencies declared", build: "Build and configuration", walls: "Library walls", git: "Git", docker: "Docker", languages: "Languages", manifests: "Manifests", environments: "Environments", size: "Size" };
    for (const cat of Object.keys(res.facts).filter((c) => !known.has(c)).sort()) group(titles[cat] ?? cat.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase()), [cat], "info", false);
    const cov = new Item("Resolution coverage", vscode.TreeItemCollapsibleState.Collapsed); cov.iconPath = new vscode.ThemeIcon("graph");
    for (const x of res.facts.coverage ?? []) {
      let v = x.value; try { const j = JSON.parse(x.value) as Record<string, unknown>; v = Object.entries(j).map(([k, n]) => `${k} ${n}`).join(", "); } catch { /* plain */ }
      const it = new Item(x.key === "lsp" ? "language servers" : x.key); it.description = v; cov.children.push(it);
    }
    items.push(cov);
    this.cache.set(f.root, { gen: f.generation, items });
    return items;
  }
}
