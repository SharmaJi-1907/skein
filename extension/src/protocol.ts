import * as path from "node:path";

/**
 * The webview protocol (viewer <-> host). Pure: validation of every message from the webview and the mapping of the
 * viewer's small API onto MCP tool calls. Unit-tested without an editor.
 */

export type ApiPath = "meta" | "view" | "layout.save" | "find" | "impact" | "node" | "facts" | "facts.md" | "reindex" | "guide" | "guide.reviewed";
const API_PATHS: readonly ApiPath[] = ["meta", "view", "layout.save", "find", "impact", "node", "facts", "facts.md", "reindex", "guide", "guide.reviewed"];

/** The two looks of the simple map; the person picks one in the panel. */
export type Look = "blocks" | "town";
export const asLook = (v: unknown): Look => (v === "town" ? "town" : "blocks");

export type ViewerMessage =
  | { type: "ready"; error?: string; message?: string }
  | { type: "open"; path: string; line: number }
  | { type: "look"; look: Look }
  | { type: "libraries"; on: boolean }
  | { type: "api"; id: number; path: ApiPath; params: Record<string, string>; body?: unknown };

const MAX_PARAM = 100_000; // `expand` can list many folders
const MAX_POSITIONS = 300_000;

/** Returns the message when it is well-formed, else null (dropped silently: the webview is untrusted input). */
export function parseViewerMessage(m: unknown): ViewerMessage | null {
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  const o = m as Record<string, unknown>;
  switch (o.type) {
    case "ready": {
      // The viewer reports a start-up failure (for example no WebGL) through `ready` with `error` and `message`.
      if (typeof o.error === "string" && o.error) return { type: "ready", error: o.error.slice(0, 64), message: typeof o.message === "string" ? o.message.slice(0, 500) : "" };
      return { type: "ready" };
    }
    case "open": {
      if (typeof o.path !== "string" || !o.path || o.path.length > 4096 || o.path.includes("\0")) return null;
      const line = typeof o.line === "number" ? o.line : Number(o.line ?? 1);
      if (!Number.isFinite(line)) return null;
      return { type: "open", path: o.path, line: Math.max(1, Math.min(10_000_000, Math.floor(line))) };
    }
    case "look": return o.look === "town" || o.look === "blocks" ? { type: "look", look: o.look } : null;
    case "libraries": return typeof o.on === "boolean" ? { type: "libraries", on: o.on } : null;
    case "api": {
      if (typeof o.id !== "number" || !Number.isSafeInteger(o.id)) return null;
      if (typeof o.path !== "string" || !API_PATHS.includes(o.path as ApiPath)) return null;
      const params: Record<string, string> = {};
      if (o.params !== undefined) {
        if (!o.params || typeof o.params !== "object" || Array.isArray(o.params)) return null;
        for (const [k, v] of Object.entries(o.params as Record<string, unknown>)) {
          if (typeof v !== "string" || v.length > MAX_PARAM || k.length > 64) return null;
          params[k] = v;
        }
      }
      const msg: ViewerMessage = { type: "api", id: o.id, path: o.path as ApiPath, params };
      if (o.body !== undefined) msg.body = o.body;
      return msg;
    }
    default: return null;
  }
}

/**
 * Resolve a workspace-relative path from the webview against the folder root. Null when it escapes the folder
 * (absolute paths, `..`, drive letters) — the webview must never open arbitrary files.
 */
export function resolveInside(root: string, rel: string, p: typeof path = path): string | null {
  if (!rel || p.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.startsWith("\\\\")) return null;
  const abs = p.resolve(root, rel);
  const r = p.relative(p.resolve(root), abs);
  if (!r || r.startsWith("..") || p.isAbsolute(r)) return null;
  return abs;
}

export type ApiPlan =
  | { kind: "tool"; tool: string; args: Record<string, unknown>; post?: "matches" }
  | { kind: "meta" }
  | { kind: "reindex" }
  | { kind: "value"; value: unknown }
  | { kind: "error"; message: string; code: string };

const num = (v: string | undefined, min: number, max: number): number | undefined => {
  if (v === undefined || v === "") return undefined;
  const n = Number(v); if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, Math.floor(n)));
};

/** Map one viewer API request onto an MCP tool call (same shapes the CLI viewer server returns). */
export function planApi(root: string, p: ApiPath, q: Record<string, string>, body: unknown): ApiPlan {
  switch (p) {
    case "meta": return { kind: "meta" };
    case "reindex": return { kind: "reindex" };
    case "view": {
      if (q.scope === "overview" || q.scope === "symbols" || q.scope === "file") {
        const args: Record<string, unknown> = { root, level: q.scope === "file" ? 2 : 1, scope: q.scope };
        if (q.focus) args.focusNodeId = q.focus;
        if (q.folder) args.folder = q.folder;
        args.expandFolders = (q.expand ?? "").split(",").filter(Boolean);
        const maxFiles = num(q.maxFiles, 1, 200_000); if (maxFiles !== undefined) args.maxFiles = maxFiles;
        const maxSymbols = num(q.maxSymbols, 1, 500_000); if (maxSymbols !== undefined) args.maxSymbols = maxSymbols;
        const maxEdges = num(q.maxEdges, 1, 2_000_000); if (maxEdges !== undefined) args.maxEdges = maxEdges;
        return { kind: "tool", tool: "get_view", args };
      }
      const args: Record<string, unknown> = { root, level: q.level === "3" ? 3 : q.level === "2" ? 2 : 1, expandFolders: (q.expand ?? "").split(",").filter(Boolean) };
      if (q.focus) args.focusNodeId = q.focus;
      return { kind: "tool", tool: "get_view", args };
    }
    case "guide": {
      const ask = q.ask ?? "map"; if (!["map", "card", "inside", "changes", "tour", "find"].includes(ask)) return { kind: "error", message: "unknown question", code: "bad_request" };
      const guide: Record<string, string> = { ask }; for (const k of ["ref", "show", "impactOf"] as const) if (q[k]) guide[k] = q[k].slice(0, 4096);
      return { kind: "tool", tool: "get_view", args: { root, guide } };
    }
    case "guide.reviewed": { const seen = (body as { seen?: unknown } | null | undefined)?.seen; return { kind: "tool", tool: "get_view", args: { root, personReviewed: true, ...(typeof seen === "string" ? { seen: seen.slice(0, 64) } : {}) } }; }
    case "layout.save": {
      const b = body as { level?: unknown; positions?: unknown } | null | undefined;
      if (!b || typeof b !== "object" || typeof b.level !== "number" || !Number.isInteger(b.level) || b.level < 1 || b.level > 3 || !Array.isArray(b.positions) || b.positions.length > MAX_POSITIONS)
        return { kind: "error", message: "expected { level, positions }", code: "bad_request" };
      for (const r of b.positions as unknown[]) {
        if (!Array.isArray(r) || r.length !== 4 || typeof r[0] !== "string" || !r.slice(1).every((x) => typeof x === "number" && Number.isFinite(x)))
          return { kind: "error", message: "positions must be [id, x, y, z] rows", code: "bad_request" };
      }
      return { kind: "tool", tool: "get_view", args: { root, level: 1, saveLayout: { level: b.level, positions: b.positions } } };
    }
    case "find": {
      const query = (q.q ?? "").trim();
      if (!query) return { kind: "value", value: [] };
      const args: Record<string, unknown> = { root, query, limit: num(q.limit, 1, 200) ?? 50 };
      if (q.kind) args.kind = q.kind;
      return { kind: "tool", tool: "find_symbol", args, post: "matches" };
    }
    case "impact": {
      if (!q.node) return { kind: "error", message: "node is required", code: "bad_request" };
      return { kind: "tool", tool: q.direction === "forward" ? "depends_on" : "impact_of", args: { root, nodeId: q.node, maxDepth: num(q.depth, 1, 30) ?? 12, limit: 100000 } };
    }
    case "node": {
      if (!q.id) return { kind: "error", message: "id is required", code: "bad_request" };
      return { kind: "tool", tool: "get_node", args: { root, nodeId: q.id, includeSource: q.source === "1", limit: 100000 } };
    }
    case "facts": return { kind: "tool", tool: "get_project_facts", args: { root, limit: 100000 } };
    case "facts.md": return { kind: "tool", tool: "export_facts_markdown", args: { root } };
  }
}

/** Escape a value for an HTML attribute (the webview HTML never receives unescaped values). */
export function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#39;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The webview Content-Security-Policy: same as the CLI viewer's, plus the webview's resource origin. */
export function webviewCsp(cspSource: string): string {
  return `default-src 'none'; img-src ${cspSource} blob: data:; style-src ${cspSource} 'unsafe-inline'; script-src ${cspSource}; font-src ${cspSource}; worker-src blob:; base-uri 'none'; form-action 'none'`;
}

/** Inject CSP and webview resource URIs into the viewer's index.html. All injected values are escaped. */
export function buildWebviewHtml(template: string, o: { csp: string; styleUri: string; scriptUri: string; look?: Look; hideLibraries?: boolean }): string {
  let html = template.replace(/<meta charset="utf-8">/i, `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeAttr(o.csp)}">`);
  html = html.replace(/href="style\.css"/, `href="${escapeAttr(o.styleUri)}"`).replace(/src="app\.js"/, `src="${escapeAttr(o.scriptUri)}"`);
  return o.look ? html.replace(/<body>/, `<body data-look="${o.look}"${o.hideLibraries ? ' data-libraries="off"' : ""}>`) : html;
}
