import * as http from "node:http";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { openIndex, viewSlice, impactReport, nodeDetail, findSymbol, groupedFacts, factsMarkdown, graphSlice, saveViewLayout, level3Slice, sourceRoot, type ViewScope } from "../application/query.js";
import { CODE_LANGUAGES, indexWorkspace } from "../application/index.js";
import { guide, guideInside, setReviewed, type GuideQuery } from "../application/guide.js";

/**
 * Local viewer server. Binds 127.0.0.1 only (INV-4). Serves viewer/dist and a small JSON API that mirrors the MCP tools.
 * No outbound requests, no auth, single user (stack.md §5). Requests whose Host is not this loopback address are refused,
 * so a web page cannot reach the API through DNS rebinding.
 */

/** The same policy the VS Code webview applies, so the browser catches anything the webview would block. */
export const VIEWER_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self'; worker-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

class ApiError extends Error { constructor(readonly code: string, message: string, readonly status = 400) { super(message); } }

export async function viewerApi(abs: string, p: string, q: (k: string) => string | undefined, body: unknown): Promise<unknown> {
  if (p === "reindex") return indexWorkspace(abs, {});
  let store;
  try { store = await openIndex(abs); }
  catch (e) { const msg = (e as Error).message; throw /^(no index for|path not found)/.test(msg) ? new ApiError("no_index", msg, 404) : new ApiError("store_error", `could not open the index: ${msg}`, 500); }
  try {
    const num = (k: string) => { const v = q(k); const n = v === undefined ? NaN : Number(v); return Number.isFinite(n) && n > 0 ? n : undefined; };
    switch (p) {
      case "meta": return { root: abs, indexedAt: store.getMeta("indexed_at"), nodes: store.countNodes(), edges: store.countEdges() };
      case "view": {
        const scope = q("scope") as ViewScope | undefined;
        if (scope === "overview" || scope === "symbols" || scope === "file") {
          const s = graphSlice(store, { scope, focus: q("focus"), folder: q("folder"), expandFolders: (q("expand") ?? "").split(",").filter(Boolean), maxFiles: num("maxFiles"), maxSymbols: num("maxSymbols"), maxEdges: num("maxEdges") });
          if (!s) throw new ApiError("not_found", "that file is not in the index", 404);
          return s;
        }
        const level = Number(q("level") ?? 1) as 1 | 2;
        // Level 3 (the inside of one unit) is answered by the engine's viewSlice when it supports it; until then this
        // returns null and the viewer says so
        if ((level as number) === 3) {
          const f = q("focus"); if (!f) throw new ApiError("bad_request", "level 3 needs focus=<function, method or module-code node id>");
          const v3 = await level3Slice(store, await sourceRoot(store, abs), f);
          if (!v3) throw new ApiError("not_found", "level 3 needs a function, method or module-code node id as focus", 404);
          return v3;
        }
        let focus = q("focus");
        if (focus && !store.getNode(focus)) focus = store.fileNode(focus)?.id ?? focus; // allow a file path as focus
        return viewSlice(store, level, focus, (q("expand") ?? "").split(",").filter(Boolean));
      }
      case "guide": {
        const ask = q("ask") ?? "map"; const gone = () => new ApiError("not_found", "that part of the project is not in the index any more", 404);
        if (ask === "inside") { const r = await guideInside(store, CODE_LANGUAGES, await sourceRoot(store, abs), q("ref") ?? ""); if (!r) throw gone(); return r; }
        if (!["map", "card", "changes", "tour", "find"].includes(ask)) throw new ApiError("bad_request", "ask must be map, card, inside, changes, tour or find");
        const r = guide(store, CODE_LANGUAGES, { ask: ask as GuideQuery["ask"], ref: q("ref"), show: q("show"), impactOf: q("impactOf") });
        if (!r) throw gone();
        return r;
      }
      case "guide.reviewed": { const seen = (body as { seen?: unknown } | null)?.seen; return setReviewed(store, typeof seen === "string" ? seen : undefined); }
      case "layout.save": {
        const b = body as { level?: unknown; positions?: unknown } | null;
        if (!b || typeof b.level !== "number" || !Array.isArray(b.positions)) throw new ApiError("bad_request", "expected { level, positions }");
        return saveViewLayout(store, b.level, b.positions as [string, number, number, number][]);
      }
      case "impact": if (!["backward", "forward", undefined].includes(q("direction") || undefined)) throw new ApiError("bad_request", "direction must be backward or forward"); return impactReport(store, q("node") ?? "", (q("direction") as "backward" | "forward") ?? "backward", Number(q("depth") ?? 12));
      case "node": return await nodeDetail(store, await sourceRoot(store, abs), q("id") ?? "", q("source") === "1");
      case "find": return findSymbol(store, q("q") ?? "", (q("kind") || undefined) as never, Math.min(200, num("limit") ?? 50));
      case "facts": return { facts: groupedFacts(store), failures: store.listFailures() };
      case "facts.md": return { markdown: factsMarkdown(store, abs, { humanNumbers: true }) };
      default: throw new ApiError("unknown_api", `unknown api ${p}`, 404);
    }
  } finally { store.close(); }
}

async function readBody(req: http.IncomingMessage, limit = 64 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > limit) throw new ApiError("too_large", "request body too large", 413); chunks.push(c as Buffer); }
  if (!size) return null;
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new ApiError("bad_request", "body is not JSON"); }
}

export async function serveViewer(root: string, opts: { port: number; open: boolean; log: (s: string) => void }): Promise<void> {
  const abs = path.resolve(root);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const distCandidates = [path.join(here, "..", "..", "viewer", "dist"), path.join(here, "..", "..", "..", "viewer", "dist")];
  let dist: string | null = null;
  for (const c of distCandidates) if (await fs.stat(c).catch(() => null)) { dist = c; break; }
  if (!dist) throw new Error("viewer is not built; run `npm run build:viewer`");

  let allowedHosts = new Set<string>();
  let allowedOrigins = new Set<string>();
  const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".wasm": "application/wasm", ".woff2": "font/woff2" };
  const common = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
  const server = http.createServer(async (req, res) => {
    const send = (status: number, headers: Record<string, string>, body: string | Buffer) => { res.writeHead(status, { ...common, ...headers }); res.end(body); };
    try {
      if (!allowedHosts.has(req.headers.host ?? "")) { send(421, { "content-type": "text/plain" }, "wrong host"); return; }
      if (!URL.canParse(req.url ?? "/", "http://127.0.0.1")) throw new ApiError("bad_request", "not a valid address");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.startsWith("/api/")) {
        if (req.method !== "GET" && req.method !== "POST") { send(405, {}, ""); return; }
        // A page on another site can send simple requests here (an <img>, a text/plain form post) even though it cannot
        // read the answer. Refuse anything a browser marks as cross-site, and accept writes only as JSON POSTs, which
        // a foreign page cannot send without a CORS preflight that this server never grants.
        const origin = req.headers.origin; const site = req.headers["sec-fetch-site"];
        if ((origin !== undefined && !allowedOrigins.has(origin)) || (site !== undefined && site !== "same-origin" && site !== "none")) { send(403, { "content-type": "text/plain" }, "cross-site request refused"); return; }
        const api = url.pathname.replace(/^\/api\//, "");
        if ((api === "reindex" || api === "layout.save" || api === "guide.reviewed") && (req.method !== "POST" || !/^application\/json\b/i.test(req.headers["content-type"] ?? ""))) { send(405, { "content-type": "text/plain" }, `${api} needs a POST with a JSON body`); return; }
        const body = req.method === "POST" ? await readBody(req) : null;
        const data = await viewerApi(abs, api, (k) => url.searchParams.get(k) ?? undefined, body);
        send(200, { "content-type": "application/json" }, JSON.stringify(data));
        return;
      }
      if (req.method !== "GET") { send(405, {}, ""); return; }
      let file = url.pathname === "/" ? "/index.html" : url.pathname;
      file = path.normalize(file).replace(/^(\.\.[/\\])+/, "");
      const full = path.join(dist!, file);
      if (!full.startsWith(dist! + path.sep)) { send(403, {}, ""); return; }
      const body = await fs.readFile(full).catch(() => null);
      if (!body) { send(404, { "content-type": "text/plain" }, "not found"); return; }
      send(200, { "content-type": types[path.extname(full)] ?? "application/octet-stream", "content-security-policy": VIEWER_CSP }, body);
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError("server_error", (e as Error).message, 500);
      send(err.status, { "content-type": "application/json" }, JSON.stringify({ error: { code: err.code, message: err.message } }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", (e: NodeJS.ErrnoException) => reject(e.code === "EADDRINUSE"
      ? new Error(`port ${opts.port} is already in use on 127.0.0.1; pass --port <another port>, or --port 0 to pick a free one`)
      : e));
    server.listen(opts.port, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : opts.port;
  allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));
  const urlStr = `http://127.0.0.1:${port}/`;
  opts.log(`skein viewer at ${urlStr}  (Ctrl+C to stop)`);
  if (opts.open) openBrowser(urlStr);
  await new Promise<void>((resolve) => { process.on("SIGINT", () => { server.close(); resolve(); }); process.on("SIGTERM", () => { server.close(); resolve(); }); });
}

function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try { spawn(cmd, args, { stdio: "ignore", detached: true }).unref(); } catch { /* user opens it by hand */ }
}
