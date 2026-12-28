// Transport. In the browser: HTTP against the local CLI server (same origin, 127.0.0.1). In a VS Code webview: the host
// relays {type:"api"} messages to the MCP tools and answers with {type:"api:result"}. Request shapes are identical.
/* global acquireVsCodeApi */
export const vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
export const inWebview = !!vscode;

const pending = new Map(); let seq = 0;
const hostHandlers = new Map();
/** Register a handler for a host → viewer message type (focus, impact, reload, reveal). */
export function onHost(type, fn) { hostHandlers.set(`${scope}:${type}`, fn); }
/** The guide and the expert graph each answer the host while they are on screen; "*" answers always. */
export function hostScope(name) { scope = name; }
let scope = "*";

if (vscode) addEventListener("message", (ev) => {
  const m = ev.data; if (!m || typeof m !== "object" || typeof m.type !== "string") return;
  if (m.type === "api:result") {
    const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
    if (m.ok) p.resolve(m.data); else p.reject(apiError(m.error || "request failed", m.code));
    return;
  }
  (hostHandlers.get(`${scope}:${m.type}`) ?? hostHandlers.get(`*:${m.type}`))?.(m);
});

function apiError(message, code) {
  const e = new Error(String(message));
  e.code = code || (/no index for/i.test(String(message)) ? "no_index" : "error");
  return e;
}

/** api("view", { scope: "overview" }); api("layout.save", {}, { level, positions }) sends a JSON body. */
export async function api(path, params = {}, body = undefined) {
  const clean = {};
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") clean[k] = String(v);
  if (vscode) return new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    vscode.postMessage(body === undefined ? { type: "api", id, path, params: clean } : { type: "api", id, path, params: clean, body });
  });
  const u = new URL("api/" + path, location.href);
  for (const [k, v] of Object.entries(clean)) u.searchParams.set(k, v);
  let r;
  try { r = await fetch(u, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); }
  catch (e) { throw apiError("The Skein server is not reachable. Is `skein view` still running?", "offline"); }
  let j = null; try { j = await r.json(); } catch { /* not json */ }
  if (!r.ok || (j && j.error)) throw apiError(j?.error?.message ?? `HTTP ${r.status}`, j?.error?.code);
  return j;
}

/** Tell the host to open a file at a line (webview only). */
export function postOpen(path, line) { vscode?.postMessage({ type: "open", path, line: line || 1 }); }
/** How the guide looks, "blocks" or "town". The browser keeps it itself; the editor keeps it for all its panels. */
export const savedLook = () => { const q = new URLSearchParams(location.search).get("look"); const v = q ?? (vscode ? document.body.dataset.look : prefs.get("look", null)); return v === "town" ? "town" : "blocks"; };
export function saveLook(look) { if (vscode) { document.body.dataset.look = look; vscode.postMessage({ type: "look", look }); } else prefs.set("look", look); }
/** Whether the guide draws libraries. Kept like the look. */
export const savedLibraries = () => { const q = new URLSearchParams(location.search).get("libraries"); return q !== null ? q !== "0" : vscode ? document.body.dataset.libraries !== "off" : prefs.get("libraries", true) !== false; };
export function saveLibraries(on) { if (vscode) { document.body.dataset.libraries = on ? "on" : "off"; vscode.postMessage({ type: "libraries", on }); } else prefs.set("libraries", on); }
/** `extra` is `{ error, message }` when the viewer cannot start (for example no WebGL), so the host can explain it. */
export function postReady(extra) { vscode?.postMessage(extra ? { type: "ready", ...extra } : { type: "ready" }); }

// Small persisted preferences: webview state inside VS Code, localStorage in the browser.
export const prefs = {
  get(key, fb) {
    try { if (vscode) { const s = vscode.getState() || {}; return key in s ? s[key] : fb; } const v = localStorage.getItem("skein." + key); return v === null ? fb : JSON.parse(v); }
    catch { return fb; }
  },
  set(key, value) {
    try { if (vscode) { const s = vscode.getState() || {}; s[key] = value; vscode.setState(s); } else localStorage.setItem("skein." + key, JSON.stringify(value)); }
    catch { /* storage blocked: preference lasts for this session only */ }
  },
};
