/**
 * Shapes for the language-server tier. Pure (no vscode import): flattening document symbols into Skein units,
 * and turning call-hierarchy results into merge_lsp_edges input. Unit-tested.
 */

/** vscode.SymbolKind values (stable since 1.0). */
export const SK = { Module: 1, Namespace: 2, Package: 3, Class: 4, Method: 5, Constructor: 8, Enum: 9, Interface: 10, Function: 11, Struct: 22 } as const;

export interface Pos { line: number; character: number }
export interface Rng { start: Pos; end: Pos }
/** The parts of vscode.DocumentSymbol we read. */
export interface DocSym { name: string; kind: number; range: Rng; selectionRange: Rng; children?: DocSym[]; detail?: string }
/** The parts of vscode.SymbolInformation we read (flat providers). */
export interface SymInfo { name: string; kind: number; containerName?: string; location: { range: Rng } }

export type UnitKind = "class" | "function" | "method";
export interface Unit { kind: UnitKind; name: string; container?: string; startLine: number; endLine: number; select: Pos; callable: boolean }

export function unitKind(kind: number, insideClass: boolean): UnitKind | null {
  switch (kind) {
    case SK.Class: case SK.Struct: case SK.Interface: return "class";
    case SK.Method: case SK.Constructor: return "method";
    case SK.Function: return insideClass ? "method" : "function";
    default: return null;
  }
}

const clean = (n: string) => n.replace(/\s+/g, " ").trim().slice(0, 300) || "?";

/** Flatten a symbol tree (or a flat SymbolInformation list) into units, 1-based lines, containers as dotted chains. */
export function flattenSymbols(input: (DocSym | SymInfo)[] | undefined | null, maxUnits = 5000): Unit[] {
  const out: Unit[] = [];
  if (!input?.length) return out;
  // VS Code hands back objects that are both DocumentSymbol and SymbolInformation; the tree (selectionRange + children)
  // wins whenever it is there. Only genuinely flat providers take the SymbolInformation path.
  if (!("selectionRange" in input[0]!) && "location" in input[0]!) {
    for (const s of input as SymInfo[]) {
      const k = unitKind(s.kind, false); if (!k || out.length >= maxUnits) continue;
      const r = s.location.range;
      const u: Unit = { kind: k, name: clean(s.name), startLine: r.start.line + 1, endLine: r.end.line + 1, select: r.start, callable: k !== "class" };
      if (s.containerName) u.container = clean(s.containerName);
      out.push(u);
    }
    return out;
  }
  const walk = (syms: DocSym[], chain: string[], insideClass: boolean) => {
    for (const s of syms) {
      if (out.length >= maxUnits) return;
      const k = unitKind(s.kind, insideClass);
      if (k) {
        const u: Unit = { kind: k, name: clean(s.name), startLine: s.range.start.line + 1, endLine: s.range.end.line + 1, select: s.selectionRange.start, callable: k !== "class" };
        if (chain.length) u.container = chain.join(".");
        out.push(u);
        walk(s.children ?? [], [...chain, u.name], k === "class");
      } else {
        // Namespaces/modules are not units but still name their contents' container; variables etc. are skipped.
        const isScope = s.kind === SK.Module || s.kind === SK.Namespace || s.kind === SK.Package;
        walk(s.children ?? [], isScope ? [...chain, clean(s.name)] : chain, insideClass);
      }
    }
  };
  walk(input as DocSym[], [], false);
  return out;
}

export interface MergeEdge { kind: "calls"; fromPath: string; fromLine: number; toPath: string; toLine: number; callee?: string }

/** The identifier at a call site, when it is one (used only to pick which static unknown edge the call supersedes). */
export function calleeToken(text: string): string | undefined {
  const t = text.trim();
  return /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(t) && t.length <= 200 ? t : undefined;
}

/** Data and documentation files are never asked for symbols: they have no callables and opening thousands of them is costly. */
const SKIP_LANG = new Set(["json", "yaml", "toml", "xml", "markdown", "html", "css", "sql", "dockerfile", "cmake", "make", "proto", "launch"]);
const SKIP_EXT = /\.(txt|text|log|csv|tsv|lock|svg|ini|cfg|conf|env|properties|gitignore|gitattributes|editorconfig|npmrc|nvmrc|license|rst|adoc|org|tex|bib|map|min\.js|d\.ts|pb|pem|crt|key|pub)$/i;

export function worthAsking(file: { path: string; language: string }): boolean {
  if (SKIP_LANG.has(file.language)) return false;
  if (SKIP_EXT.test(file.path)) return false;
  const base = file.path.split("/").pop() ?? "";
  if (file.language === "unknown" && !base.includes(".")) return false; // LICENSE, AUTHORS, ... (Makefile/Dockerfile are classified by name)
  return true;
}

/** Run `fn` over items with at most `limit` in flight; stops early when `stop()` turns true. */
export async function pool<T>(items: T[], limit: number, stop: () => boolean, fn: (item: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (!stop()) {
      const i = next++; if (i >= items.length) return;
      await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}
