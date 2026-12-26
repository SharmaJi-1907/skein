// Skein viewer controller. One three.js scene over one graph store: the scopes (files, symbols, one file) are slices
// the engine returns; everything here is presentation. Untrusted text (names, paths, reasons, source) only reaches the
// DOM through textContent / setAttribute (see dom.js).
/* global __SKEIN_LAYOUT_WORKER__ */
import { GraphScene, nextFrame } from "./render.js";
import { decodeSlice, buildLayoutInput, expandPositions, neighbourhood, isSymbolKind, clusterRadius, FLAG_WALL, FLAG_STUB, FLAG_COLLAPSED, FLAG_GHOST } from "./model.js";
import { icon, kindIcon, hydrateIcons } from "./icons.js";
import { api, onHost, inWebview, postOpen, postReady, prefs } from "./api.js";
import { h, $, $$, clear, lineSample, fmtInt, fmtText, shorten } from "./dom.js";
import { readTheme, rgb, languageColor, applyThemeClass } from "./theme.js";
import { runLayout } from "./layout-run.js";
import { initialPlacement } from "./layout-core.js";
import { buildFlow, renderFlow } from "./flow.js";

const CONF_NAMES = ["certain", "probable", "unknown", "structure"];
const KIND_LABEL = { folder: "folder", file: "file", library_wall: "library wall", class: "class", function: "function", method: "method", module_code: "module code", global: "global", endpoint: "endpoint", entry_point: "entry point", unknown: "unresolved" };
const KIND_ORDER = ["folder", "file", "library_wall", "class", "function", "method", "module_code", "global", "endpoint", "entry_point", "unknown"];
/** Files whose language Skein does not recognise are "unknown" in the engine; "other" keeps that apart from unknown links. */
const langLabel = (l) => (l === "unknown" ? "other" : l);
/** Readable name for any node kind, including kinds added to the engine after this viewer was built. */
const kindLabel = (k) => KIND_LABEL[k] ?? String(k).replace(/_/g, " ");
/** Kinds present in the slice: known ones in a fixed order, then any new kind, so nothing is silently left out. */
const kindsIn = (G) => [...KIND_ORDER.filter((k) => G.kindsPresent.some(([x]) => x === k)), ...G.kindsPresent.map(([k]) => k).filter((k) => !KIND_ORDER.includes(k))];
/** Above this many drawn dependency links, a project scope shows folder bundles instead (the user can choose either). */
const LINK_BUDGET = 6000;
const SIZE = { folder: 2.2, file: 3.0, library_wall: 6, class: 2.3, function: 1.7, method: 1.45, module_code: 1.5, global: 1.15, endpoint: 1.7, entry_point: 1.9, unknown: 0.85 };

// ---------- state ----------
const q = new URLSearchParams(location.search);
const S = {
  scope: ["overview", "symbols", "file"].includes(q.get("scope")) ? q.get("scope") : "overview",
  folder: q.get("folder") || null, file: q.get("file") ? { id: q.get("file"), path: q.get("file") } : null,
  expand: new Set(), dims: q.get("mode") === "flat" ? 2 : prefs.get("dims", 3) === 2 && !q.get("mode") ? 2 : 3,
  colorBy: q.get("colour") === "language" ? "language" : prefs.get("colorBy", "kind"), sizeBy: prefs.get("sizeBy", "fanin"),
  hidden: { kinds: new Set(), langs: new Set(), conf: new Set(), walls: false },
  G: null, LI: null, pos: null, selected: -1, hovered: -1, highlight: null, inspect: null, history: [],
  linkMode: ["auto", "all", "bundled"].includes(q.get("links")) ? q.get("links") : prefs.get("linkMode", "auto"),
  view: null, // per-scope edits by the user: hidden, pinned, collapsed and expanded nodes (see viewKey)
  tab: q.get("tab") || "node", entryPoints: [], perf: {}, userCamera: false, loading: false, detail: null,
};
if (q.get("file")) S.scope = "file";
// The 3D scene needs WebGL 2. Without it (GPU acceleration off, blocked drivers) the viewer cannot draw at all: tell the
// host (`ready` with an error, so the editor can explain) and the user (a blocking overlay), then stop here.
let scene;
try {
  if (!document.createElement("canvas").getContext("webgl2")) throw new Error("WebGL 2 is not available in this window");
  scene = new GraphScene($("#gl"), $("#labels"));
} catch (e) {
  const message = String((e && e.message) || e || "WebGL could not start");
  postReady({ error: "webgl", message });
  const o = $("#overlay"); clear(o);
  o.append(h("div.box.card", null, h("h2", null, "The graph cannot be drawn here"),
    h("p", null, "Skein's viewer needs WebGL 2, which this window does not provide (GPU acceleration may be turned off or blocked)."),
    h("p.err", null, message),
    h("p.muted", null, inWebview ? "CodeLens, the Impact view and all Skein commands still work." : "Try another browser, or enable hardware acceleration.")));
  o.hidden = false;
  throw new Error(`skein viewer stopped: ${message}`);
}
let theme = null;

// ---------- theme ----------
function applyTheme() {
  const pref = inWebview ? null : (q.get("theme") || prefs.get("theme", null));
  S.themeName = applyThemeClass(pref);
  theme = readTheme();
  theme.rgb = { bg: rgb(theme.bg), accent: rgb(theme.accent), certain: rgb(theme.certain), probable: rgb(theme.probable), unknown: rgb(theme.unknown), structure: rgb(theme.structure), kinds: Object.fromEntries(Object.entries(theme.kinds).map(([k, v]) => [k, rgb(v)])), langs: new Map() };
  scene.setTheme(theme);
  if (S.G) { applyStyle(); renderLegend(); setSceneGroups(); }
  if (!$("#menu").hidden) renderMenu();
}
const langRGB = (l) => { let c = theme.rgb.langs.get(l); if (!c) { c = rgb(languageColor(l, theme.dark)); theme.rgb.langs.set(l, c); } return c; };
new MutationObserver(() => applyTheme()).observe(document.body, { attributes: true, attributeFilter: ["class"] });
matchMedia("(prefers-color-scheme: light)").addEventListener?.("change", () => applyTheme());

// ---------- Level 3: the inside of one unit, flat (D11) ----------
function openUnit(u) { pushHistory(); S.scope = "unit"; S.unit = u; S.highlight = null; S.inspect = null; load(); }
function showFlow(on) {
  let host = $("#flowhost");
  if (!host && on) { host = h("div", { id: "flowhost" }); $("#stage").append(host); }
  if (host) host.hidden = !on;
  for (const sel of ["#gl", "#labels", "#legend"]) { const el = $(sel); if (el) el.style.visibility = on ? "hidden" : ""; }
  const ln = $("#linknote"); if (ln && on) ln.hidden = true;
  $("#dim-btn").parentElement.hidden = on; // the whole view group (3D/flat, fit, filters): Level 3 is a flat page
  if (on) statusRight("");
  if (on) toggleFilters(false);
}
async function loadUnit() {
  const my = ++loadSeq; stopLayout();
  overlay("loading", "Reading the inside of this unit…");
  let resp;
  try { resp = await api("view", { level: 3, focus: S.unit.id }); }
  catch (e) { if (my !== loadSeq) return; return overlay("error", e.message); }
  if (my !== loadSeq) return;
  overlay(null);
  if (!resp || resp.level !== 3) {
    showFlow(true); clear($("#flowhost")).append(h("div.fl-empty.card", null, h("h2", null, "The inside of a unit is not available yet"), h("p.muted", null, "This engine does not answer Level 3 (the flowchart of one function). Update Skein; Levels 1 and 2 are unaffected."), h("div.actions", null, h("button.primary", { onclick: goBack }, "Back"))));
    renderCrumbs(); return;
  }
  showUnit(resp);
}
/** Draws a Level-3 response (also used with a hand-made response during development: window.__skein.showUnit). */
function showUnit(resp) {
  S.unitData = resp; S.scope = "unit";
  if (!S.unit) S.unit = { id: resp.focus?.id, name: resp.focus?.qualifiedName ?? resp.focus?.name, path: resp.focus?.anchor?.path };
  const flow = buildFlow(resp);
  showFlow(true);
  const host = $("#flowhost");
  const head = h("div.fl-head", null,
    h("div.fl-title", null, h("span.tag", null, kindIcon(resp.focus?.kind ?? "function", kindColor(resp.focus?.kind ?? "function"), 14), kindLabel(resp.focus?.kind ?? "function")), h("h2", null, resp.focus?.qualifiedName ?? resp.focus?.name ?? ""),
      flow.recursive ? h("span.tag.warn", { title: flow.recursive === "direct" ? "calls itself" : "on a cycle of calls through other functions" }, `recursive (${flow.recursive})`) : null),
    h("div.fl-stats.muted", null, `${flow.params.length} parameter(s) · ${flow.locals.length} local(s) · ${flow.rows.length} step(s) · ${flow.rows.reduce((n, r) => n + r.calls.length, 0)} call(s)`));
  const limits = flow.coverage?.limitations?.length ? h("div.limits", null, ...flow.coverage.limitations.map((l) => h("div", null, fmtText(l)))) : null;
  const hint = $("#hint"); if (hint) hint.hidden = true; // the 3D tips do not apply here
  clear(host).append(head, limits ?? "", h("div.fl-scroll"));
  renderFlow(host.querySelector(".fl-scroll"), flow, {
    select: (node, row) => renderStepPanel(node, row, flow),
    // a call chip leaves the flowchart for the callee's file (Esc comes back here)
    call: (targetId) => focusNode(targetId, { leaveUnit: true }),
    open: (path, line) => inWebview ? openInEditor(path, line) : copyText(`${path}:${line}`).then((ok) => toast(ok ? `Copied ${path}:${line}` : "Copy failed")),
  });
  renderCrumbs(); renderStatusUnit(flow); renderStepPanel(resp.focus, null, flow);
  $("#banner").hidden = true;
}
function renderStatusUnit(flow) {
  $("#status-text").textContent = [S.unit?.path ?? "", `${flow.rows.length} steps`, `${flow.rows.reduce((n, r) => n + r.calls.filter((c) => c.confidence === "unknown").length, 0)} unknown call(s)`, flow.coverage?.status === "partial" ? "partial" : ""].filter(Boolean).join("  ·  ");
}
function renderStepPanel(node, row, flow) {
  if (S.tab !== "node") setTab("node", false);
  const B = body(); if (!node) return;
  B.append(h("div.tags", null, h("span.tag", null, kindLabel(row?.kind ?? node.kind)), row?.form ? h("span.tag", null, row.form) : null), h("h2", null, node.qualifiedName ?? node.name));
  B.append(locationBox(node.anchor?.path, node.anchor?.startLine, node.anchor?.endLine));
  if (node.meta?.text) B.append(h("pre.src", null, h("span.ln", { "data-n": String(node.anchor?.startLine ?? "") }, String(node.meta.text))));
  if (row) {
    B.append(h("h3", null, "Calls ", h("span.n", null, `(${row.calls.length})`)));
    if (!row.calls.length) B.append(h("div.empty", null, "none"));
    for (const c of row.calls) B.append(h("div.row-item" + (c.targetId ? "" : ".static"), { onclick: c.targetId ? () => focusNode(c.targetId) : null }, lineSample(c.confidence, 22), h("span.t", null, c.rawTarget ?? "?"), h("span.r", null, c.targetId ? "go" : "unresolved")));
    const uses = []; for (const v of [...flow.params, ...flow.locals]) { const m = flow.rw.get(v.id)?.get(row.row); if (m) uses.push([v, m]); }
    B.append(h("h3", null, "Reads and writes ", h("span.n", null, `(${uses.length})`)));
    if (!uses.length) B.append(h("div.empty", null, "none"));
    for (const [v, m] of uses) B.append(h("div.row-item.static", null, h("span.k", null, m === "w" ? "writes" : m === "r" ? "reads" : "reads, writes"), h("span.t", null, v.name), h("span.r", null, v.kind)));
  } else {
    B.append(h("p.note", null, "Click a step to see its calls and the variables it reads and writes. Double-click a step to open it in the editor. Esc goes back."));
    B.append(h("h3", null, "Parameters ", h("span.n", null, `(${flow.params.length})`)), ...flow.params.map((p) => h("div.row-item.static", null, h("span.t", null, p.name), h("span.r", null, p.meta?.type ?? ""))));
    B.append(h("h3", null, "Locals ", h("span.n", null, `(${flow.locals.length})`)), ...flow.locals.map((p) => h("div.row-item.static", null, h("span.t", null, p.name), h("span.r", null, [p.meta?.type, p.meta?.form].filter(Boolean).join(" · ")))));
  }
}

// ---------- the user's edits to a view (hide, pin, collapse, expand), kept per scope until "Reset view" ----------
function viewKey() { return `view:${S.scope}:${S.folder ?? ""}:${S.scope === "file" ? (S.file?.path ?? S.file?.id ?? "") : ""}`; }
function loadViewEdits() {
  const v = prefs.get(viewKey(), null) ?? {};
  return { hidden: new Set(v.hidden ?? []), pinned: new Set(v.pinned ?? []), collapsed: new Set(v.collapsed ?? []), expanded: new Set(v.expanded ?? []), flat: new Map(v.flat ?? []) };
}
function saveViewEdits() { const v = S.view; prefs.set(viewKey(), { hidden: [...v.hidden], pinned: [...v.pinned], collapsed: [...v.collapsed], expanded: [...v.expanded], flat: [...v.flat] }); }
function viewEdited() { const v = S.view; return !!v && (v.hidden.size + v.pinned.size + v.collapsed.size + v.expanded.size) > 0; }

// ---------- loading a scope ----------
let loadSeq = 0;
async function load({ keepCamera = false, then = null } = {}) {
  if (S.scope === "unit") return loadUnit();
  showFlow(false);
  const my = ++loadSeq;
  stopLayout();
  S.loading = true;
  const t0 = performance.now();
  overlay("loading", S.G ? "Loading…" : "Reading the graph…");
  let slice;
  try {
    S.view = loadViewEdits();
    // files expanded in place travel in `expand` with the folders (the engine tells them apart), so no new parameter
    const expand = [...S.expand, ...(S.scope === "overview" ? S.view.expanded : [])];
    slice = await api("view", { scope: S.scope, level: S.scope === "file" ? 2 : 1, focus: S.scope === "file" ? S.file?.id : undefined, folder: S.scope === "symbols" ? S.folder : undefined, expand: expand.join(","), maxFiles: q.get("budget") || undefined });
  } catch (e) {
    if (my !== loadSeq) return;
    S.loading = false;
    if (apiFailed(e)) return;
    return overlay("error", e.message);
  }
  if (my !== loadSeq) return;
  const t1 = performance.now();
  if (!slice || slice.format !== "skein.slice/1") { S.loading = false; return overlay("error", "The engine answered with an older view format. Update the Skein engine (npm run build) and reload."); }
  const G = decodeSlice(slice);
  const t2 = performance.now();
  S.G = G; if (slice.entryPoints) S.entryPoints = slice.entryPoints; S.selected = -1; S.hovered = -1; S.inspect = null; S.detail = null;
  if (S.highlight) S.highlight = remapHighlight(S.highlight);
  if (G.scope === "file" && G.focus) S.file = { id: G.focus.id, path: G.focus.anchor?.path ?? S.file?.path, name: G.focus.name };
  scene.setGraph(G);
  scene.thinWhileMoving = G.m > 15000;
  scene.setMode3d(S.dims === 3);
  S.perf = { nodes: G.n, edges: G.m, fetchMs: Math.round(t1 - t0), decodeMs: Math.round(t2 - t1) };
  if (!keepCamera) S.userCamera = false;
  startLayout(!keepCamera || !S.userCamera, t0);
  S.loading = false;
  overlay(null);
  if (G.base === 0 || (G.scope !== "file" && G.totals.files === 0)) overlay("empty");
  updateChrome();
  ensureEntryPoints();
  setTitle();
  if (then) then();
}
/** The browser tab names the project (and the open file), so several viewers can be told apart. */
let projectName = "";
function setTitle() {
  const G = S.G; if (!G) return;
  if (G.scope !== "file") for (let i = 0; i < G.base; i++) if (G.kind[i] === "folder" && G.parent[i] < 0 && G.name[i]) { projectName = G.name[i]; break; }
  const file = G.scope === "file" ? (G.focus?.name ?? S.file?.name ?? "") : "";
  document.title = [file, projectName, "Skein"].filter(Boolean).join(" · ");
}

// ---------- layout (Blob worker, main-thread fallback) ----------
let worker, layoutJob = null, layoutId = 0;
function getWorker() {
  if (worker !== undefined) return worker;
  try {
    const url = URL.createObjectURL(new Blob([__SKEIN_LAYOUT_WORKER__], { type: "text/javascript" }));
    worker = new Worker(url);
    worker.onmessage = (ev) => { if (S.layoutState && ev.data?.id === S.layoutState.id) S.layoutState.workerSeen = true; layoutMessage(ev.data); };
    worker.onerror = (ev) => { ev.preventDefault?.(); worker = null; S.perf.layoutThread = "main (worker failed)"; if (layoutJob?.kind === "worker") { const j = layoutJob; layoutJob = null; runOnMainThread(j.id, j.L, j.maxMs); } };
  } catch { worker = null; }
  return worker;
}
function stopLayout() { if (layoutJob?.kind === "worker") worker?.postMessage({ type: "stop" }); else layoutJob?.stop?.(); layoutJob = null; }
function startLayout(fit, t0) {
  const G = S.G;
  if (S.freshLayout) { G.saved = null; S.freshLayout = false; } // Reset view: lay out again from scratch
  const LI = buildLayoutInput(G, S.dims);
  // flat mode: the places of dragged nodes are kept with the view's edits (the shared layout table holds the 3D ones)
  if (S.dims === 2 && S.view) for (const [id, p] of S.view.flat) { const k = LI.simIdx[G.index.get(id) ?? -1] ?? -1; if (k >= 0) { LI.L.pos[k * 3] = p[0]; LI.L.pos[k * 3 + 1] = p[1]; LI.L.hasPos[k] = 1; } }
  // pinned nodes keep their saved place; the rest of the layout settles around them
  if (S.view?.pinned.size) { LI.L.fixed = new Uint8Array(LI.L.n); for (const id of S.view.pinned) { const i = G.index.get(id); if (i !== undefined && LI.simIdx[i] >= 0 && LI.L.hasPos[LI.simIdx[i]]) LI.L.fixed[LI.simIdx[i]] = 1; } }
  S.LI = LI; S.pos = new Float32Array(G.n * 3); S.room = null;
  const id = ++layoutId;
  S.layoutState = { id, fit, t0, first: true, started: performance.now(), progress: 0 };
  const maxMs = LI.L.n > 3000 ? 7000 : LI.L.n > 600 ? 5000 : 2500;
  const w = getWorker();
  S.perf.layoutSentMs = Math.round(performance.now() - t0);
  // First frame without waiting for the worker: the deterministic initial placement (the worker starts from the same one).
  if (w) { const first = cloneL(LI.L); initialPlacement(first); layoutMessage({ type: "progress", id, pos: first.pos, alpha: first.alpha }); }
  S.perf.layoutThread = w ? "worker" : "main";
  if (w) {
    layoutJob = { kind: "worker", id, L: cloneL(LI.L), maxMs }; w.postMessage({ type: "start", id, L: LI.L, maxMs });
    // Watchdog: if the worker has said nothing at all within 8 s (blocked or never started), finish on the main thread.
    setTimeout(() => { if (layoutId === id && layoutJob?.kind === "worker" && !S.layoutState.workerSeen) { const j = layoutJob; layoutJob = null; try { worker?.terminate(); } catch { /* gone */ } worker = null; S.perf.layoutThread = "main (worker silent)"; runOnMainThread(j.id, j.L, j.maxMs); } }, 8000);
  } else runOnMainThread(id, LI.L, maxMs);
}
function cloneL(L) { const c = { ...L }; for (const k of Object.keys(c)) if (ArrayBuffer.isView(c[k])) c[k] = c[k].slice(); return c; }
function runOnMainThread(id, L, maxMs) {
  layoutJob = { kind: "main", id, ...runLayout(L, { maxMs, sliceMs: 10, schedule: (f) => nextFrame(() => f()),
    onProgress: (pos, alpha) => layoutMessage({ type: "progress", id, pos, alpha }), onDone: (info) => layoutMessage({ type: "done", id, info }) }) };
}
function layoutMessage(m) {
  if (m.id !== layoutId || !S.G || m.type === "alive") return;
  const st = S.layoutState;
  if (m.type === "progress") {
    S.simPos = m.pos;
    expandPositions(S.G, S.LI, m.pos, S.pos);
    // Project scopes in 3D are drawn as a landscape: height is compressed so clusters sit over the floor (not saved).
    const sq = ySquash(); if (sq !== 1) for (let i = 1; i < S.pos.length; i += 3) S.pos[i] *= sq;
    scene.updateNodes(S.pos, null, null);
    if (st.first) {
      st.first = false;
      computeSpacing(); applyStyle(); setSceneGroups(); setSceneEntries();
      if (st.fit) { scene.fit(visibleSet(), false, !S.userCamera); st.lastFit = performance.now(); }
      S.perf.firstFrameMs = Math.round(performance.now() - st.t0);
      restoreAfterLoad();
    }
    else if (performance.now() - (st.lastSpacing ?? 0) > 400) {
      // sizes follow the spacing while the layout spreads out, and the framing follows too (unless the user moved the camera)
      st.lastSpacing = performance.now(); computeSpacing(); applyStyle();
      if (st.fit && !S.userCamera && !S.highlight && !S.inspect) { scene.fit(visibleSet(), false); st.lastFit = performance.now(); }
    }
    st.progress = Math.max(st.progress, 1 - Math.log(Math.max(m.alpha, 0.004)) / Math.log(0.004));
    if (!toastTimer) statusRight(`arranging ${Math.round(Math.min(1, Math.max(0, 1 - m.alpha / (S.LI.L.alpha || 1))) * 100)}%`);
  } else if (m.type === "done") {
    layoutJob = null;
    computeSpacing(); applyStyle();
    S.perf.layoutMs = Math.round(m.info.ms); S.perf.ticks = m.info.ticks; S.perf.layoutCapped = m.info.capped;
    if (st.fit && !S.userCamera) scene.fit(S.highlight ? highlightFitSet() : visibleSet(), true);
    if (!toastTimer) statusRight(`layout ${(m.info.ms / 1000).toFixed(1)} s${m.info.capped ? " (time cap)" : ""} · first frame ${(S.perf.firstFrameMs / 1000).toFixed(2)} s`);
    document.body.dataset.perf = JSON.stringify(S.perf);
    saveLayout();
    if (S.selected >= 0) scene.setRings(S.hovered, S.selected);
  }
}
/**
 * Room around each node: 0.36 × the distance (shapes reach up to 1.25 × their radius, so neighbours keep a 10% gap) to its nearest neighbour (ghost markers excluded, since they sit next to
 * their source on purpose). Node radii are capped by it, so two neighbours can never overlap whatever the project size;
 * small projects still get big shapes when there is space for them. Uniform grid, about O(n).
 */
function computeSpacing() {
  const G = S.G, P = S.pos; if (!G || !P) return;
  const n = G.n, room = new Float32Array(n).fill(Infinity);
  const ids = []; for (let i = 0; i < n; i++) if (!(G.flags[i] & FLAG_GHOST)) ids.push(i);
  if (ids.length < 2) { S.room = null; return; }
  // cell size from the bounding box and the count (about one node per cell on average)
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const i of ids) for (let a = 0; a < 3; a++) { const v = P[i * 3 + a]; if (v < lo[a]) lo[a] = v; if (v > hi[a]) hi[a] = v; }
  const ext = [0, 1, 2].map((a) => Math.max(hi[a] - lo[a], 1e-3));
  const dims = ext.filter((e) => e > 1).length || 1;
  const cell = Math.max(1e-3, Math.pow(ext.reduce((x, y) => x * Math.max(y, 1)), 1 / dims) / Math.pow(ids.length, 1 / dims)) * 1.5;
  const key = (x, y, z) => `${Math.floor((x - lo[0]) / cell)},${Math.floor((y - lo[1]) / cell)},${Math.floor((z - lo[2]) / cell)}`;
  const grid = new Map();
  for (const i of ids) { const k = key(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]); let l = grid.get(k); if (!l) grid.set(k, l = []); l.push(i); }
  for (const i of ids) {
    const cx = Math.floor((P[i * 3] - lo[0]) / cell), cy = Math.floor((P[i * 3 + 1] - lo[1]) / cell), cz = Math.floor((P[i * 3 + 2] - lo[2]) / cell);
    let best = Infinity;
    for (let r = 1; r <= 3 && best === Infinity; r++) {
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) for (let dz = -r; dz <= r; dz++) {
        const l = grid.get(`${cx + dx},${cy + dy},${cz + dz}`); if (!l) continue;
        for (const j of l) { if (j === i) continue; const d = Math.hypot(P[i * 3] - P[j * 3], P[i * 3 + 1] - P[j * 3 + 1], P[i * 3 + 2] - P[j * 3 + 2]); if (d < best) best = d; }
      }
    }
    room[i] = best === Infinity ? cell * 3 * 0.36 : Math.max(best * 0.36, 0.02);
  }
  // an unresolved-link marker sits beside its source: the source must leave room for it, and the marker stays small
  for (let i = 0; i < n; i++) if (G.flags[i] & FLAG_GHOST) {
    const p = G.parent[i]; if (p < 0) continue;
    const d = Math.hypot(P[i * 3] - P[p * 3], P[i * 3 + 1] - P[p * 3 + 1], P[i * 3 + 2] - P[p * 3 + 2]);
    room[p] = Math.min(room[p], Math.max(d * 0.55, 0.25)); room[i] = Math.min(1.2, Math.max(d * 0.25, 0.2));
  }
  S.room = room;
}
function saveLayout(force = false) {
  const G = S.G, LI = S.LI;
  if (S.dims !== 3 || !G || !force && LI.savedCoverage > 0.999 && S.perf.ticks < 40) return;
  const positions = [];
  for (const i of LI.simNodes) {
    if (i >= G.base || G.flags[i] & (FLAG_GHOST | FLAG_STUB)) continue;
    if (G.scope === "file" && (G.kind[i] === "file" || G.path[i] !== S.file?.path)) continue;
    positions.push([G.id[i], round(S.pos[i * 3]), round(S.pos[i * 3 + 1] / ySquash()), round(S.pos[i * 3 + 2])]);
  }
  if (positions.length) api("layout.save", {}, { level: G.layoutLevel, positions }).catch(() => { /* cache only */ });
}
const round = (v) => Math.round(v * 100) / 100;
const ySquash = () => (S.dims === 3 && S.G && S.G.scope !== "file" ? 0.45 : 1);

// ---------- style: colours, sizes, visibility, highlight ----------
function nodeVisible(i) {
  const G = S.G, k = G.kind[i], H = S.hidden;
  if (G.flags[i] & FLAG_GHOST) { if (H.conf.has("unknown")) return false; return nodeVisible(G.parent[i]); }
  if (H.kinds.has(k)) return false;
  if (H.walls && (k === "library_wall" || G.flags[i] & FLAG_WALL)) return false;
  if (H.langs.size && k !== "folder" && k !== "library_wall" && H.langs.has(G.lang[i])) return false;
  if (S.inspect && !S.inspect.set.has(i)) return false;
  const V = S.view;
  if (V) {
    if (V.hidden.size && V.hidden.has(G.id[i])) return false;
    // inside a collapsed or hidden class, file or folder: hiding a container hides what it holds
    if (V.collapsed.size || V.hidden.size) for (let p = G.parent[i]; p >= 0; p = G.parent[p]) if (V.collapsed.has(G.id[p]) || V.hidden.has(G.id[p])) return false;
  }
  return true;
}
function visibleSet() { const out = []; for (let i = 0; i < S.G.n; i++) if (nodeVisible(i)) out.push(i); return out; }
function nodeSize(i) {
  const G = S.G, k = G.kind[i];
  let s = SIZE[k] ?? 1.5;
  if (k === "folder") s = G.flags[i] & FLAG_COLLAPSED ? 2.6 + 1.1 * Math.cbrt(G.weight[i]) : G.scope === "symbols" ? 1.4 : 2.2;
  if (k === "file") s = G.scope === "symbols" ? 2.0 : G.scope === "file" ? s : 2.4 + 0.3 * clusterRadius(G.weight[i], 3); // a file card grows with what it holds
  if (S.sizeBy === "fanin" && !(G.flags[i] & FLAG_GHOST) && k !== "folder") s *= 1 + 0.3 * Math.log2(1 + G.fanIn[i]);
  if (G.flags[i] & FLAG_STUB) s *= 0.85;
  if (G.scope !== "file") s *= G.n < 60 ? 1.15 : G.n < 300 ? 1.4 : G.n < 2000 ? 1.2 : 1; // small projects: shapes readable at the default framing
  if (G.scope === "file") s = k === "file" || k === "library_wall" ? (G.flags[i] & FLAG_STUB ? 2.6 : 2.2) : s * 1.5;
  return s;
}
function baseColor(i) {
  const G = S.G, k = G.kind[i];
  if (G.flags[i] & FLAG_GHOST) return theme.rgb.unknown;
  if (S.colorBy === "language" && k !== "folder" && k !== "library_wall") return langRGB(G.lang[i]);
  return theme.rgb.kinds[k] ?? [0.6, 0.6, 0.6];
}
/** True when individual links are replaced by folder bundles (dense project scopes, or the user asked for it). */
function linksBundled() {
  const G = S.G; if (!G || G.scope === "file" || G.bundleFrom === G.m) return false;
  return S.linkMode === "bundled" || (S.linkMode === "auto" && G.depLinks > LINK_BUDGET);
}
function applyStyle() {
  const G = S.G; if (!G || !theme) return;
  const n = G.n, m = G.m, bg = theme.rgb.bg;
  const vis = new Uint8Array(n); for (let i = 0; i < n; i++) vis[i] = nodeVisible(i) ? 1 : 0;
  const hl = currentHighlight(); // Map index → rgb | null
  const colors = new Float32Array(n * 3), scale = new Float32Array(n);
  const boost = hl && G.scope !== "file" && G.n > 400 ? (hl.nodes.size < 60 ? 2.2 : hl.nodes.size < 600 ? 1.5 : 1.15) : 1.15; // small sets spread over a big graph stay visible
  for (let i = 0; i < n; i++) {
    let c = baseColor(i);
    if (hl) { const hc = hl.nodes.get(i); if (hc) c = hc === true ? c : hc; else c = mix(c, bg, theme.dark ? 0.8 : 0.78); }
    else if (G.flags[i] & FLAG_STUB) c = mix(c, bg, 0.35);
    colors[i * 3] = c[0]; colors[i * 3 + 1] = c[1]; colors[i * 3 + 2] = c[2];
    scale[i] = vis[i] ? nodeSize(i) * (hl && hl.nodes.has(i) ? boost : 1) * (S.inspect ? 2.4 : 1) : 0;
    if (S.room && scale[i] > S.room[i]) scale[i] = S.room[i]; // never larger than the space around the node: nothing overlaps
  }
  const rgba = new Float32Array(m * 4);
  const baseA = m > 30000 ? 0.07 : m > 8000 ? 0.11 : m > 1500 ? 0.2 : 0.5; // quiet by default; selection and impact brighten their paths
  const emph = [], emphCol = [];
  const confRGB = [theme.rgb.certain, theme.rgb.probable, theme.rgb.unknown, theme.rgb.structure];
  const bundled = linksBundled(), hov = S.hovered;
  let maxB = 1; if (bundled) for (let e = G.bundleFrom; e < m; e++) if (G.ecount[e] > maxB) maxB = G.ecount[e];
  for (let e = 0; e < m; e++) {
    const a = G.esrc[e], b = G.edst[e], c = G.econf[e];
    const shown = vis[a] && vis[b] && !S.hidden.conf.has(CONF_NAMES[c]);
    const col = confRGB[c];
    let alpha;
    if (G.ebundle[e]) {
      // a bundle: stronger the more links it stands for; it keeps the weakest confidence's colour and line style
      alpha = bundled && shown ? (0.1 + 0.45 * Math.log1p(G.ecount[e]) / Math.log1p(maxB)) * (theme.dark ? 1 : 1.15) * (hl ? 0.3 : 1) : 0;
      if (G.kind[a] === "library_wall" || G.kind[b] === "library_wall") alpha *= 0.35; // library use stays in the background
    } else {
      alpha = shown ? (c === 3 ? baseA * 0.8 : baseA) : 0;
      if (G.kind[b] === "library_wall" && G.scope !== "file") alpha *= 0.35; // many files use a library: keep those links in the background
      let lit = false;
      if (alpha && hl) {
        if (hl.edges ? hl.edges.has(e) : hl.nodes.has(a) && hl.nodes.has(b) && (!hl.weak.size || (!hl.weak.has(a) && !hl.weak.has(b)) || (G.flags[b] & FLAG_GHOST))) { if (c !== 3) { emph.push(e); emphCol.push([col[0], col[1], col[2], 0.95]); lit = true; } alpha = c === 3 ? 0.25 : 0; }
        else alpha *= c === 3 ? 0.35 : 0.1;
      }
      if (bundled && c < 2 && !lit) alpha = shown && hov >= 0 && (a === hov || b === hov) ? 0.75 : 0; // bundled: a node's own links show on hover
    }
    rgba[e * 4] = col[0]; rgba[e * 4 + 1] = col[1]; rgba[e * 4 + 2] = col[2]; rgba[e * 4 + 3] = alpha;
  }
  // Large highlighted sets: thinner and more transparent, so the set reads as a region instead of a solid blob.
  const ek = emph.length, ea = ek < 400 ? 0.95 : ek < 3000 ? 0.55 : 0.2;
  if (ek >= 3000) { for (let k = 0; k < ek; k++) rgba[emph[k] * 4 + 3] = ea; emph.length = 0; }
  else for (const c of emphCol) c[3] = ea;
  scene.updateNodes(null, scale, colors);
  scene.updateEdgeColors(rgba);
  scene.setEmphasis(emph, emphCol);
  const forced = [];
  if (S.selected >= 0) forced.push([S.selected, " sel"]);
  if (S.hovered >= 0) forced.push([S.hovered, " hov"]);
  // unresolved markers keep their label on small graphs (where there is room): the frontier stays readable
  // (only a handful; many would crowd out the file names: then they compete like any other label)
  { const gs = []; for (let i = G.base; i < G.n; i++) if (G.flags[i] & FLAG_GHOST && vis[i] && !(hl && !hl.nodes.has(i))) gs.push(i); if (gs.length <= 8) for (const i of gs) forced.push([i, ""]); }
  if (hl) { const imp = [...hl.nodes.keys()].filter((i) => vis[i] && i !== S.selected).sort((x, y) => (hl.weak?.has(x) ? 1 : 0) - (hl.weak?.has(y) ? 1 : 0) || scene.importance[y] - scene.importance[x]).slice(0, 40); for (const i of imp) forced.push([i, " hl"]); }
  scene.setLabelPolicy(forced, hl ? (i) => !hl.nodes.has(i) : null, G.n < 400 && !S.highlight);
  scene.setRings(S.hovered, S.selected);
  renderLinkNote();
}
/** Says on screen what is bundled and offers the other mode. Hidden when every link is drawn and nothing is dense. */
function renderLinkNote() {
  let el = $("#linknote");
  if (!el) { el = h("div.card", { id: "linknote", role: "status" }); $("#stage").append(el); }
  const G = S.G;
  if (!G || G.scope === "file" || G.bundleFrom === G.m) { el.hidden = true; return; }
  const bundles = G.m - G.bundleFrom, dense = G.depLinks > LINK_BUDGET;
  clear(el);
  if (linksBundled()) el.append(h("span", null, `${fmtInt(G.depLinks)} links shown as ${fmtInt(bundles)} folder-to-folder bundles. Hover or select a node to see its own links.`),
    h("button.sm", { onclick: () => setLinkMode("all"), title: "Draw every link (may be hard to read)" }, "Show all links"));
  else if (dense || S.linkMode === "all") el.append(h("span", null, `All ${fmtInt(G.depLinks)} links drawn.`), h("button.sm", { onclick: () => setLinkMode(dense ? "auto" : "bundled"), title: "One link per pair of folders" }, "Bundle by folder"));
  else { el.hidden = true; return; }
  el.hidden = false;
}
function setLinkMode(mode) { S.linkMode = mode; prefs.set("linkMode", mode); applyStyle(); renderFilters(); renderStatus(); }
const mix = (a, b, t) => [a[0] * (1 - t) + b[0] * t, a[1] * (1 - t) + b[1] * t, a[2] * (1 - t) + b[2] * t];

/** The active highlight as node → colour (true keeps the base colour) and optionally the exact edges to emphasise. */
function currentHighlight() {
  const G = S.G;
  if (S.highlight) {
    const H = S.highlight, nodes = new Map(), weak = new Set();
    for (const [i, conf] of H.nodes) { nodes.set(i, conf === "origin" ? theme.rgb.accent : conf === "unknown" || conf === "frontier" ? theme.rgb.unknown : conf === "probable" ? theme.rgb.probable : theme.rgb.certain); if (conf === "frontier") weak.add(i); }
    return { nodes, weak };
  }
  if (S.selected >= 0) {
    const i = S.selected, nodes = new Map([[i, true]]), edges = new Set();
    for (let k = G.adjStart[i]; k < G.adjStart[i + 1]; k++) { nodes.set(G.adj[k], true); edges.add(G.adjE[k]); }
    if (nodes.size === 1 && G.kind[i] === "folder") return null; // a folder: nothing to dim against
    return { nodes, edges };
  }
  return null;
}

// ---------- mapping engine nodes to what is on screen ----------
/** Index of the node, or of the closest visible stand-in: its file, else the folder that contains it. */
function indexFor(id, path) {
  const G = S.G; if (!G) return -1;
  const i = G.index.get(id); if (i !== undefined) return i;
  if (path) {
    const list = G.byPath.get(path);
    if (list) { const f = list.find((j) => G.kind[j] === "file"); if (f !== undefined) return f; }
    // collapsed folder (scope "folders"): longest visible folder prefix
    let best = -1, bestLen = -1;
    for (let j = 0; j < G.base; j++) if (G.kind[j] === "folder" && G.path[j] && (path === G.path[j] || path.startsWith(G.path[j] + "/")) && G.path[j].length > bestLen) { best = j; bestLen = G.path[j].length; }
    return best;
  }
  return -1;
}
function ghostOf(i) { const G = S.G; for (let k = G.adjStart[i]; k < G.adjStart[i + 1]; k++) { const j = G.adj[k]; if (G.flags[j] & FLAG_GHOST && G.parent[j] === i) return j; } return -1; }
const rank = { origin: 4, unknown: 3, probable: 2, certain: 1 };
function buildHighlight(report, kind, extra = {}) {
  const nodes = new Map();
  const put = (i, conf) => { if (i < 0) return; const cur = nodes.get(i); if (!cur || (cur !== "origin" && rank[conf] > rank[cur] && conf !== "unknown") || (conf === "origin")) nodes.set(i, conf); };
  for (const hop of report.hops) put(indexFor(hop.node.id, hop.node.anchor?.path), hop.pathConfidence);
  // unknown frontier: shown on the ghost of each source (or on the source itself)
  for (const f of report.frontier) { const s = indexFor(f.sourceId, f.anchor?.path); if (s < 0) continue; const g = S.G.index.has(f.sourceId) ? ghostOf(s) : -1; if (g >= 0) nodes.set(g, "unknown"); if (!nodes.has(s)) nodes.set(s, "frontier"); }
  put(indexFor(report.origin.id, report.origin.anchor?.path), "origin");
  return { kind, report, nodes, ...extra };
}
function remapHighlight(H) { return buildHighlight(H.report, H.kind, { direction: H.direction, entry: H.entry }); }

// ---------- selection, navigation ----------
function select(i, { fly = false, quiet = false, tab = true } = {}) {
  const G = S.G; if (!G) return;
  S.selected = i; applyStyle();
  if (i < 0) { if (!quiet && S.tab === "node") renderNodeTab(); return; }
  if (fly === true || (fly === "if-offscreen" && !scene.isOnScreen(i))) scene.flyToNode(i, flyDistance(i));
  if (tab && !quiet) setTab("node", false);
  if (S.tab === "node") renderNodeTab();
}
function flyDistance(i) { const k = S.G.kind[i]; return k === "folder" ? 260 : k === "file" ? (S.G.scope === "symbols" ? 120 : 160) : k === "library_wall" ? 200 : S.G.scope === "file" ? 90 : 60; }

async function focusNode(id, options = {}) {
  const { leaveUnit, ...opts } = options;
  const G = S.G;
  const i = G?.index.get(id);
  if (i !== undefined && !(leaveUnit && S.scope === "unit") && nodeVisibleOrReveal(i)) return select(i, { fly: opts.fly ?? true, ...opts });
  let d; try { d = await api("node", { id }); } catch (e) { return apiFailed(e) || toast(e.message); }
  if (!d) return toast("That node is no longer in the index. Re-index?");
  const n = d.node;
  if (n.kind === "folder") { setScope("overview"); return; }
  if (n.isWall) { const j = indexFor(n.id); if (j >= 0) return select(j, { fly: true }); return toast("Library walls are shown in the Files scope."); }
  const path = n.kind === "file" ? n.anchor?.path : n.anchor?.path;
  if (!path) return;
  await openFile({ id: n.kind === "file" ? n.id : path, path }, () => { const j = S.G.index.get(id); if (j !== undefined) select(j, { fly: true }); });
}
function nodeVisibleOrReveal(i) { if (nodeVisible(i)) return true; if (S.inspect) { S.inspect = null; updateBanner(); } if (!nodeVisible(i)) { S.hidden.kinds.delete(S.G.kind[i]); S.hidden.langs.delete(S.G.lang[i]); S.hidden.walls = false; renderFilters(); } return true; }

function pushHistory() { S.history.push({ scope: S.scope, folder: S.folder, file: S.file, unit: S.unit, expand: new Set(S.expand) }); if (S.history.length > 30) S.history.shift(); }
async function openFile(file, then) { pushHistory(); S.scope = "file"; S.file = file; S.highlight = null; await load({ then }); }
function setScope(scope, folder = null) {
  if (scope === S.scope && folder === S.folder) return;
  pushHistory(); S.scope = scope; S.folder = folder; if (scope !== "file") S.file = null;
  load({ keepCamera: false });
}
function goBack() {
  const prev = S.history.pop();
  if (prev) { Object.assign(S, { scope: prev.scope, folder: prev.folder, file: prev.file, unit: prev.unit ?? null, expand: prev.expand }); return load(); }
  if (S.scope === "unit" && S.unit?.path) { S.scope = "file"; S.file = { id: S.unit.path, path: S.unit.path }; return load(); }
  if (S.scope !== "overview" || S.folder) { S.scope = "overview"; S.folder = null; S.file = null; return load(); }
}
/** Double-click / Enter: go into the node. */
function enter(i) {
  const G = S.G; if (i < 0) return;
  const k = G.kind[i];
  if (G.flags[i] & FLAG_GHOST) return select(i);
  if (k === "folder") {
    if (G.flags[i] & FLAG_COLLAPSED) { S.expand.add(G.id[i]); return load({ keepCamera: true }); }
    const sub = []; for (let j = 0; j < G.n; j++) if (G.path[j] && G.path[i] !== null && (G.path[j] === G.path[i] || G.path[j].startsWith(G.path[i] + "/")) && nodeVisible(j)) sub.push(j);
    if (!G.path[i]) return scene.fit(visibleSet());
    select(i, { quiet: true }); return scene.fit(sub.length ? sub : [i]);
  }
  if (k === "library_wall") { select(i); return toast("A library wall is a boundary: Skein does not look inside libraries."); }
  if (k === "file") return openFile({ id: G.id[i], path: G.path[i], name: G.name[i] });
  // a function, method or module block: go inside (Level 3); other symbols open their file (a stub opens the other file)
  if (UNIT_KINDS.has(k) && !(G.flags[i] & FLAG_STUB)) return openInside(i);
  if (G.scope === "file" && !(G.flags[i] & FLAG_STUB)) return runImpact(G.id[i], "backward");
  if (G.path[i]) { const id = G.id[i]; return openFile({ id: G.path[i], path: G.path[i] }, () => { const j = S.G.index.get(id); if (j !== undefined) select(j, { fly: true }); }); }
}

// ---------- impact / dependencies / entry trace ----------
async function runImpact(id, direction = "backward", { depth = 12, entry = null, tab = true } = {}) {
  let r;
  statusRight(direction === "backward" ? "computing impact…" : "tracing…");
  try { r = await api("impact", { node: id, direction, depth }); } catch (e) { statusRight(""); return apiFailed(e) || toast(e.message); }
  statusRight("");
  if (!r) return toast("node not found");
  if (r.refused) { S.highlight = null; applyStyle(); updateBanner(); setTab("impact", false); renderTabs(); return renderImpactTab({ refused: r.refused }); }
  S.highlight = buildHighlight(r, direction === "backward" ? "impact" : entry ? "trace" : "deps", { direction, depth, entry });
  S.inspect = null;
  const oi = indexFor(r.origin.id, r.origin.anchor?.path);
  if (oi >= 0) S.selected = oi;
  applyStyle(); updateBanner();
  const set = highlightFitSet();
  if (set.length > 1) scene.fit(set); else if (oi >= 0) scene.flyToNode(oi, flyDistance(oi));
  if (entry) { setTab("entry", false); renderEntryTab(); } else if (tab) { setTab("impact", false); renderImpactTab(); }
}
/** What the camera frames for an impact or trace: the origin and its results; the code around unknown calls only when there is nothing else. */
function highlightFitSet() {
  const all = [...S.highlight.nodes].filter(([i]) => nodeVisible(i));
  const core = all.filter(([, c]) => c !== "frontier" && c !== "unknown").map(([i]) => i);
  return core.length > 1 ? core : all.map(([i]) => i);
}
function clearHighlight() { S.highlight = null; applyStyle(); updateBanner(); renderTabs(); if (S.tab === "impact") renderImpactTab(); if (S.tab === "entry") renderEntryTab(); }

// ---------- inspect mode ----------
function inspect(i, depth = 1) {
  if (i < 0) return;
  S.highlight = null; renderTabs(); if (S.tab === "impact") renderImpactTab();
  S.inspect = { seeds: new Set([i]), depth, extra: 0 };
  computeInspect(); select(i, { quiet: true }); scene.fit(visibleSet()); updateBanner();
}
function computeInspect() {
  const G = S.G, I = S.inspect;
  const set = neighbourhood(G, I.seeds, I.depth + I.extra);
  for (let j = 0; j < G.n; j++) if (G.flags[j] & FLAG_GHOST && set.has(G.parent[j])) set.add(j);
  I.set = set; applyStyle();
}
/** Keep only a file or folder (everything in it) and its direct neighbours: Inspect at file or folder level. */
function focusOn(i) {
  const G = S.G; if (!G || i < 0) return;
  const k = G.kind[i], path = G.path[i];
  const seeds = new Set([i]);
  if ((k === "folder" || k === "file") && path !== null) for (let j = 0; j < G.base; j++) { const pj = G.path[j]; if (pj !== null && (pj === path || (k === "folder" && pj.startsWith(path + "/")))) seeds.add(j); }
  else if (k === "folder") { inspect(i, 1); return; } // the root folder: that is everything
  S.highlight = null;
  S.inspect = { seeds, depth: 1, extra: 0, label: `Focus on ${k === "folder" ? (path ?? G.name[i]) + "/" : G.name[i]}` };
  computeInspect(); select(i, { quiet: true }); scene.fit(visibleSet()); updateBanner();
}
function hideNode(i) {
  const G = S.G; if (!G || i < 0 || G.flags[i] & FLAG_GHOST) return;
  S.view.hidden.add(G.id[i]); saveViewEdits();
  if (S.selected === i) S.selected = -1;
  applyStyle(); renderFilters(); renderStatus();
  toast(`Hidden: ${G.name[i]}. Filters lists hidden nodes; Reset view brings everything back.`);
}
function showNode(id) { S.view.hidden.delete(id); saveViewEdits(); applyStyle(); renderFilters(); renderStatus(); }
/** The simulated node that carries i's position (a symbol in Symbols scope rides on its file). */
function simNodeOf(i) { const LI = S.LI; if (!LI) return -1; const k = LI.simIdx[i] >= 0 ? LI.simIdx[i] : LI.anchor[i]; return k >= 0 ? LI.simNodes[k] : -1; }
function togglePin(i, on) {
  const j = simNodeOf(i); if (j < 0) return;
  const id = S.G.id[j], pinned = on ?? !S.view.pinned.has(id);
  if (pinned) S.view.pinned.add(id); else { S.view.pinned.delete(id); S.view.flat.delete(id); }
  saveViewEdits(); renderStatus();
  if (on === undefined) toast(pinned ? `Pinned ${S.G.name[j]}: it stays where it is. Drag it to move it.` : `Unpinned ${S.G.name[j]}: the layout may move it next time.`);
  if (S.selected === i && S.tab === "node") renderNodeTab();
}
function canExpand(i) {
  const G = S.G, k = G.kind[i];
  if ((G.scope === "overview" || G.scope === "folders") && k === "file") return true;
  for (let j = 0; j < G.base; j++) if (G.parent[j] === i && !(G.flags[j] & FLAG_GHOST) && k !== "folder") return true;
  return false;
}
function isExpanded(i) {
  const G = S.G, id = G.id[i];
  if ((G.scope === "overview" || G.scope === "folders") && G.kind[i] === "file") return S.view.expanded.has(id);
  return !S.view.collapsed.has(id);
}
/** Files scope: show a file's classes and functions in place. Elsewhere: fold a class's or file's members away and back. */
function toggleExpand(i) {
  const G = S.G; if (!G || i < 0) return;
  const id = G.id[i];
  if (G.kind[i] === "folder" && G.flags[i] & FLAG_COLLAPSED) return enter(i);
  if (!canExpand(i)) return toast("Nothing inside to expand here.");
  if ((G.scope === "overview" || G.scope === "folders") && G.kind[i] === "file") {
    if (S.view.expanded.has(id)) S.view.expanded.delete(id); else S.view.expanded.add(id);
    saveViewEdits(); return load({ keepCamera: true, then: () => { const j = S.G.index.get(id); if (j !== undefined) select(j, { tab: false }); } });
  }
  if (S.view.collapsed.has(id)) S.view.collapsed.delete(id); else S.view.collapsed.add(id);
  saveViewEdits(); applyStyle(); renderStatus();
}
function resetView() {
  prefs.set(viewKey(), null);
  S.view = loadViewEdits(); S.inspect = null; S.highlight = null; S.freshLayout = true; S.userCamera = false;
  toast("View reset: nothing hidden, pinned, folded or expanded; laid out afresh.");
  load();
}
const UNIT_KINDS = new Set(["function", "method", "module_code"]);
function openInside(i) { const G = S.G; if (!G || i < 0 || !UNIT_KINDS.has(G.kind[i])) return; openUnit({ id: G.id[i], name: G.qname[i] || G.name[i], path: G.path[i] }); }
function exitInspect() { S.inspect = null; applyStyle(); updateBanner(); scene.fit(visibleSet()); }

// ---------- editor sync ----------
/** Innermost node at path:line (cheap; no request). Selects without moving the camera unless the node is off screen. */
function reveal(path, line) {
  const G = S.G; if (!G || !path) return;
  const list = G.byPath.get(path);
  let best = -1, span = Infinity;
  if (list) for (const i of list) { if (!isSymbolKind(G.kind[i]) || G.flags[i] & FLAG_STUB) continue; if (G.line[i] <= line && line <= G.end[i] && G.end[i] - G.line[i] < span) { best = i; span = G.end[i] - G.line[i]; } }
  if (best < 0) best = indexFor(null, path);
  if (best < 0 || best === S.selected) return;
  if (!nodeVisible(best)) return;
  select(best, { fly: "if-offscreen", tab: false });
}
function openInEditor(path, line) { if (inWebview) postOpen(path, line); }

// ---------- pointer & keyboard ----------
const canvas = $("#gl"), tooltip = $("#tooltip");
let down = null, hoverRaf = 0, lastMove = null;
canvas.addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; hideTooltip(); });
canvas.addEventListener("pointermove", (e) => {
  lastMove = e;
  if (down || e.buttons) return;
  if (!hoverRaf) hoverRaf = requestAnimationFrame(() => { hoverRaf = 0; hoverAt(lastMove); });
});
canvas.addEventListener("pointerleave", () => { hideTooltip(); if (S.hovered >= 0) { S.hovered = -1; if (linksBundled()) applyStyle(); else scene.setRings(-1, S.selected); } });
canvas.addEventListener("pointerup", (e) => {
  const d = down; down = null; if (!d) return;
  if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) return;
  const i = pickAt(e);
  if (e.detail >= 2) return; // handled by dblclick
  if (i >= 0) select(i); else if (S.selected >= 0 && !S.highlight) select(-1);
});
canvas.addEventListener("dblclick", (e) => { const i = pickAt(e); if (i >= 0) enter(i); });
scene.onInteract = (on) => { if (on) { S.userCamera = true; hideTooltip(); } };
// Drag a node to move it (and pin it there). Capture phase: decide before the orbit controls start rotating.
let drag = null;
$("#stage").addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || e.target !== canvas || !S.G || !S.LI) return;
  const i = pickAt(e); if (i < 0 || S.G.flags[i] & FLAG_GHOST) return;
  drag = { i, x: e.clientX, y: e.clientY, moved: false };
  scene.controls.enabled = false;
}, true);
addEventListener("pointermove", (e) => {
  if (!drag) return;
  if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) return;
  if (!drag.moved) { drag.moved = true; stopLayout(); hideTooltip(); canvas.style.cursor = "grabbing"; }
  moveNodeTo(drag.i, e);
});
addEventListener("pointerup", () => {
  if (!drag) return;
  const d = drag; drag = null; scene.controls.enabled = true; canvas.style.cursor = "";
  if (d.moved) { computeSpacing(); applyStyle(); if (S.dims === 2) { const j = simNodeOf(d.i); if (j >= 0) S.view.flat.set(S.G.id[j], [round(S.pos[j * 3]), round(S.pos[j * 3 + 1])]); } togglePin(d.i, true); saveLayout(true); toast(`Moved and pinned ${S.G.name[simNodeOf(d.i)] ?? ""}. P unpins; Reset view undoes it.`); }
});
function moveNodeTo(i, e) {
  const G = S.G, LI = S.LI; if (!S.simPos) return;
  const k = LI.simIdx[i] >= 0 ? LI.simIdx[i] : LI.anchor[i]; if (k < 0) return;
  const r = canvas.getBoundingClientRect();
  const p = [S.pos[i * 3], S.pos[i * 3 + 1], S.pos[i * 3 + 2]];
  const hit = scene.dragPoint(e.clientX - r.left, e.clientY - r.top, p); if (!hit) return;
  const sq = ySquash();
  S.simPos[k * 3] += hit[0] - p[0]; S.simPos[k * 3 + 1] += (hit[1] - p[1]) / sq; if (S.dims === 3) S.simPos[k * 3 + 2] += hit[2] - p[2];
  expandPositions(G, LI, S.simPos, S.pos);
  if (sq !== 1) for (let j = 1; j < S.pos.length; j += 3) S.pos[j] *= sq;
  scene.updateNodes(S.pos, null, null);
}
// Right-click (without dragging) opens the node menu; the browser's own menu never shows, in the webview either.
let rdown = null;
canvas.addEventListener("pointerdown", (e) => { if (e.button === 2) rdown = { x: e.clientX, y: e.clientY }; });
canvas.addEventListener("pointerup", (e) => { if (e.button !== 2 || !rdown) return; const d = rdown; rdown = null; if (Math.hypot(e.clientX - d.x, e.clientY - d.y) <= 4) openContextMenu(pickAt(e), e); });
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
function closeContextMenu() { $("#ctxmenu")?.remove(); }
document.addEventListener("mousedown", (e) => { const m = $("#ctxmenu"); if (m && !m.contains(e.target)) closeContextMenu(); });
function openContextMenu(i, e) {
  closeContextMenu();
  const G = S.G; if (!G) return;
  const m = h("div.menu.ctx", { id: "ctxmenu", role: "menu" });
  const item = (ic, label, fn, k) => h("button.mi", { role: "menuitem", onclick: () => { closeContextMenu(); fn(); } }, icon(ic), h("span", null, label), k ? h("kbd.k", null, k) : null);
  if (i >= 0) {
    const k = G.kind[i], ghost = G.flags[i] & FLAG_GHOST, wall = k === "library_wall";
    m.append(h("div.mh", null, shorten(G.qname[i] || G.name[i], 40)));
    if (!ghost && !wall && k !== "folder") m.append(item("breaks", "What breaks?", () => runImpact(G.id[i], "backward"), "B"), item("deps", "Depends on", () => runImpact(G.id[i], "forward"), "D"));
    if (!ghost) m.append(item("inspect", "Inspect neighbours", () => inspect(i, 1), "N"));
    if (k === "file" || k === "folder") m.append(item("focus", `Focus on this ${k}`, () => focusOn(i), "F"));
    if (UNIT_KINDS.has(k) && !(G.flags[i] & FLAG_STUB)) m.append(item("inside", "Inside (flowchart)", () => openInside(i), "I"));
    if (canExpand(i)) m.append(item(isExpanded(i) && !(G.kind[i] === "file" && G.scope === "overview" && !S.view.expanded.has(G.id[i])) ? "collapse" : "expand", (G.scope === "overview" || G.scope === "folders") && k === "file" ? (S.view.expanded.has(G.id[i]) ? "Collapse in place" : "Expand in place") : (S.view.collapsed.has(G.id[i]) ? "Show members" : "Fold members"), () => toggleExpand(i), "E"));
    if (!ghost) m.append(h("hr"), item("pin", S.view.pinned.has(G.id[simNodeOf(i)] ?? "") ? "Unpin" : "Pin here", () => togglePin(i), "P"), item("hide", "Hide", () => hideNode(i), "H"));
    if (G.path[i] && !G.path[i].startsWith("<") && !ghost && k !== "folder") m.append(inWebview ? item("open", "Open in editor", () => openInEditor(G.path[i], G.line[i]), "O") : item("open", "Copy path:line", () => copyText(G.path[i] + (G.line[i] ? ":" + G.line[i] : "")).then((ok) => toast(ok ? "Copied" : "Copy failed"))));
    m.append(h("hr"));
  }
  if (S.view.hidden.size) m.append(item("hide", `Show hidden (${S.view.hidden.size})`, () => { for (const id of [...S.view.hidden]) S.view.hidden.delete(id); saveViewEdits(); applyStyle(); renderFilters(); renderStatus(); }));
  m.append(item("fit", "Fit to view", () => scene.fit(visibleSet()), "Z"), item("reset", "Reset view", resetView));
  $("#stage").append(m);
  const r = $("#stage").getBoundingClientRect(), mw = m.offsetWidth, mh = m.offsetHeight;
  m.style.left = Math.max(8, Math.min(e.clientX - r.left, r.width - mw - 8)) + "px";
  m.style.top = Math.max(8, Math.min(e.clientY - r.top, r.height - mh - 8)) + "px";
  if (i >= 0 && S.selected !== i) select(i, { tab: false });
}
function pickAt(e) { const r = canvas.getBoundingClientRect(); return scene.pick(e.clientX - r.left, e.clientY - r.top); }
function hoverAt(e) {
  if (!S.G) return;
  const i = pickAt(e);
  if (i !== S.hovered && linksBundled()) { S.hovered = i; applyStyle(); } // bundled: hovering reveals the node's own links
  else if (i !== S.hovered) { S.hovered = i; scene.setRings(i, S.selected); const pol = scene.forcedLabels?.filter(([j, c]) => c !== " hov") ?? []; if (i >= 0) pol.push([i, " hov"]); scene.setLabelPolicy(pol, scene.dimmedLabels); }
  canvas.style.cursor = i >= 0 ? "pointer" : "";
  if (i < 0) return hideTooltip();
  showTooltip(i, e);
}
function showTooltip(i, e) {
  const G = S.G; clear(tooltip);
  const k = G.kind[i];
  tooltip.append(h("div.t", null, kindIcon(k, kindColor(k), 16), h("span", null, G.flags[i] & FLAG_GHOST ? "unresolved: " + G.name[i] : G.qname[i] || G.name[i])));
  const bits = [KIND_LABEL[k] ?? k]; if (G.lang[i] && G.lang[i] !== "unknown" && k !== "folder") bits.push(G.lang[i]);
  tooltip.append(h("div.k", null, bits.join(" · ")));
  if (G.path[i] && k !== "folder" && !(G.flags[i] & FLAG_GHOST)) tooltip.append(h("div.k.mono", null, G.path[i] + (G.line[i] ? ":" + G.line[i] : "")));
  const facts = [];
  if (G.flags[i] & FLAG_GHOST) { const info = G.ghostInfo.get(i); if (info?.raws?.[0]?.reason) facts.push(info.raws[0].reason); else facts.push(`${G.unk[G.parent[i]]} reference(s) from ${G.name[G.parent[i]]} could not be resolved; they may hide dependents`); }
  else {
    if (k === "folder") facts.push(`${fmtInt(G.weight[i])} file(s)` + (G.flags[i] & FLAG_COLLAPSED ? " · double-click to expand" : ""));
    if (k === "file" && G.scope !== "file") facts.push(`${fmtInt(G.weight[i])} symbol(s) · double-click to open`);
    if (G.fanIn[i]) facts.push(`${fmtInt(G.fanIn[i])} dependent${G.fanIn[i] === 1 ? "" : "s"}`);
    if (G.unk[i]) facts.push(`${fmtInt(G.unk[i])} unresolved reference(s)`);
    if (G.flags[i] & FLAG_STUB) facts.push("in another file · double-click to go there");
  }
  for (const f of facts) tooltip.append(h("div", null, f));
  tooltip.hidden = false;
  const r = canvas.getBoundingClientRect();
  let x = e.clientX - r.left + 14, y = e.clientY - r.top + 14;
  const tw = tooltip.offsetWidth, th = tooltip.offsetHeight;
  if (x + tw > r.width - 6) x = e.clientX - r.left - tw - 12; if (y + th > r.height - 6) y = e.clientY - r.top - th - 12;
  tooltip.style.left = Math.max(4, x) + "px"; tooltip.style.top = Math.max(4, y) + "px";
}
function hideTooltip() { tooltip.hidden = true; }

const typing = (e) => { const t = e.target; return t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable); };
addEventListener("keydown", (e) => {
  if (document.body.classList.contains("in-guide")) return; // the simple view is on screen and has its own keys
  if (!$("#palette").hidden || !$("#sheet").hidden) { if (e.key === "Escape") { closePalette(); closeSheet(); e.preventDefault(); } return; }
  if ((e.key === "k" || e.key === "K") && (e.ctrlKey || e.metaKey)) { e.preventDefault(); return openPalette(); }
  if (typing(e)) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (S.scope === "unit") { // Level 3 is a flat page: search, help and going back only
    if (e.key === "/") { e.preventDefault(); openPalette(); } else if (e.key === "?") { e.preventDefault(); openSheet(); }
    else if (e.key === "Escape" || e.key === "Backspace") { e.preventDefault(); if ($("#ctxmenu")) closeContextMenu(); else goBack(); }
    return;
  }
  const i = S.selected;
  switch (e.key) {
    case "/": e.preventDefault(); return openPalette();
    case "?": e.preventDefault(); return openSheet();
    case "Escape": e.preventDefault(); return escape();
    case "Backspace": e.preventDefault(); return goBack();
    case "Enter": if (i >= 0) { e.preventDefault(); enter(i); } return;
    case "z": case "Z": return scene.fit(i >= 0 && e.shiftKey ? [i] : visibleSet());
    case "f": case "F": if (i >= 0) focusOn(i); return;
    case "h": case "H": if (i >= 0) hideNode(i); return;
    case "e": case "E": if (i >= 0) toggleExpand(i); return;
    case "i": case "I": if (i >= 0 && UNIT_KINDS.has(S.G.kind[i])) openInside(i); else if (i >= 0) toast("Inside works on a function, method or module code."); return;
    case "b": case "B": if (i >= 0 && !(S.G.flags[i] & FLAG_GHOST)) runImpact(S.G.id[i], "backward"); return;
    case "d": if (i >= 0 && !(S.G.flags[i] & FLAG_GHOST)) runImpact(S.G.id[i], "forward"); return;
    case "n": if (i >= 0) inspect(i, 1); return;
    case "+": case "=": if (S.inspect) { S.inspect.extra++; computeInspect(); updateBanner(); } return;
    case "-": if (S.inspect && S.inspect.depth + S.inspect.extra > 1) { if (S.inspect.extra) S.inspect.extra--; else S.inspect.depth--; computeInspect(); updateBanner(); } return;
    case "1": return setScope("overview");
    case "2": return setScope("symbols");
    case "3": return setDims(S.dims === 3 ? 2 : 3);
    case "c": S.colorBy = S.colorBy === "kind" ? "language" : "kind"; prefs.set("colorBy", S.colorBy); applyStyle(); renderLegend(); renderFilters(); return;
    case "p": case "P": if (i >= 0) togglePin(i); return;
    case "\\": return togglePanel();
    case "o": if (i >= 0 && S.G.path[i]) openInEditor(S.G.path[i], S.G.line[i]); return;
  }
});
function escape() {
  if ($("#ctxmenu")) return closeContextMenu();
  if (!$("#menu").hidden) return toggleMenu(false);
  if (!$("#filters").hidden) return toggleFilters(false);
  if (S.inspect) return exitInspect();
  if (S.highlight) return clearHighlight();
  if (S.selected >= 0) return select(-1);
  goBack();
}

// ---------- chrome: top bar, breadcrumb, banner, status ----------
function updateChrome() {
  for (const b of $$("#scope-seg button")) b.classList.toggle("on", b.dataset.scope === (S.scope === "file" ? "" : S.scope));
  updateDimButton();
  renderCrumbs(); renderLegend(); renderFilters(); updateBanner(); renderStatus(); renderTabs();
  if (S.tab === "node") renderNodeTab(); else if (S.tab === "entry") renderEntryTab(); else if (S.tab === "impact") renderImpactTab();
}
function renderCrumbs() {
  const c = clear($("#crumbs")); const G = S.G;
  const crumb = (label, fn, title) => h("button", { onclick: fn, title: title ?? label }, label);
  const sep = () => h("span.sep", null, "›");
  c.append(crumb("Project", () => { S.history = []; S.scope = "overview"; S.folder = null; S.file = null; load(); }, "Back to the whole project (Backspace)"));
  if (S.scope === "symbols") { c.append(sep(), S.folder ? crumb("Symbols", () => setScope("symbols", null)) : h("span.here", null, "Symbols")); if (S.folder) c.append(sep(), h("span.here", null, S.folder + "/")); }
  if (S.scope === "unit") {
    const p = S.unit?.path ?? "";
    if (p) c.append(sep(), crumb(p.split("/").pop(), () => openFile({ id: p, path: p }), p));
    c.append(sep(), h("span.here.mono", { title: S.unit?.name ?? "" }, shorten(S.unit?.name ?? "unit", 48)));
    return;
  }
  if (S.scope === "file") {
    const p = G?.focus?.anchor?.path ?? S.file?.path ?? "";
    const parts = p.split("/");
    if (parts.length > 1) c.append(sep(), h("span.muted.mono", { title: parts.slice(0, -1).join("/") }, shorten(parts.slice(0, -1).join("/"), 40) + "/"));
    c.append(sep(), h("span.here.mono", { title: p }, parts[parts.length - 1]));
  }
}
function updateBanner() {
  const b = clear($("#banner")); b.className = ""; const G = S.G;
  if (!G) { b.hidden = true; return; }
  if (S.inspect) {
    const I = S.inspect, i = [...I.seeds][0];
    b.append(h("span.txt", null, `${I.label ?? `Inspecting ${G.name[i] ?? ""}`}: ${fmtInt(I.set.size)} nodes within`),
      ...[1, 2, 3].map((d) => h("button" + (I.depth === d && !I.extra ? ".primary" : ""), { onclick: () => { I.depth = d; I.extra = 0; computeInspect(); updateBanner(); scene.fit(visibleSet()); }, title: `Everything within ${d} ${d === 1 ? "hop" : "hops"}` }, d === 1 ? "1 hop" : `${d} hops`)),
      h("button", { onclick: () => { I.extra++; computeInspect(); updateBanner(); scene.fit(visibleSet()); }, title: "Add the next ring of connected nodes (+)" }, "+ connected"),
      h("button", { onclick: exitInspect, title: "Show everything again (Esc)" }, "Exit"));
  } else if (S.highlight) {
    const H = S.highlight, r = H.report;
    const what = H.kind === "impact" ? "What breaks if" : H.kind === "trace" ? "Traced from" : "What";
    const tail = H.kind === "deps" ? " depends on" : H.kind === "impact" ? " changes" : "";
    const offView = G.scope === "file" ? r.hops.filter((hp) => indexFor(hp.node.id, hp.node.anchor?.path) < 0).length : 0;
    b.append(h("span.txt", null, `${what} ${r.origin.qualifiedName}${tail}: ${countText(r, (H.direction ?? (H.kind === "deps" ? "forward" : "backward")) === "backward")}${offView ? ` · ${fmtInt(offView)} outside this file (listed in the side panel)` : ""}`), h("button", { onclick: clearHighlight, title: "Esc" }, "Clear highlight"));
  } else if (G.notice) { b.classList.add("warn"); b.append(h("span.txt", null, fmtText(G.notice))); if (S.scope === "symbols" && G.scope !== "symbols") b.append(h("button", { onclick: () => setScope("overview") }, "OK")); }
  else { b.hidden = true; return; }
  b.hidden = false;
}
function renderStatus() {
  const G = S.G, t = G.totals; const conf = [0, 0, 0];
  for (let e = 0; e < G.bundleFrom; e++) if (G.econf[e] < 3) conf[G.econf[e]]++;
  const parts = [];
  if (G.scope === "file") parts.push(`${G.focus?.anchor?.path ?? ""}`, `${fmtInt(G.base - 1)} nodes`, `${fmtInt(conf[0] + conf[1])} links`, `${fmtInt(t.unknownEdges)} unknown links`);
  else parts.push(`${fmtInt(t.files)} files`, `${fmtInt(t.symbols)} symbols${G.scope === "symbols" ? "" : " (in Symbols scope)"}`, linksBundled() ? `${fmtInt(conf[0] + conf[1])} links, bundled into ${fmtInt(G.m - G.bundleFrom)}` : `${fmtInt(conf[0] + conf[1])} links drawn`, `${fmtInt(t.unknownEdges)} unknown links`, `${fmtInt(t.walls)} library walls`);
  if (G.aggregated) parts.push("aggregated");
  if (S.view && viewEdited()) parts.push([S.view.hidden.size && `${S.view.hidden.size} hidden`, S.view.pinned.size && `${S.view.pinned.size} pinned`, S.view.collapsed.size && `${S.view.collapsed.size} folded`, S.view.expanded.size && `${S.view.expanded.size} expanded`].filter(Boolean).join(", "));
  $("#status-text").textContent = parts.join("  ·  ");
}
function statusRight(s) { $("#status-right").textContent = s; }
let toastTimer;
function toast(msg) { statusRight(msg); clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastTimer = 0; statusRight(""); }, 5000); }

// ---------- legend & filters ----------
const kindColor = (k) => (k === "unknown" ? theme.unknown : theme.kinds[k] ?? theme.muted);
/** Folder clusters for the floor shadows: each folder with at least two files (or collapsed folders) directly inside. */
function setSceneGroups() {
  const G = S.G; if (!G || !theme) return;
  if (G.scope === "file") return scene.setGroups([], null);
  const kids = new Map();
  for (let i = 0; i < G.base; i++) { const p = G.parent[i]; if (p < 0 || G.kind[p] !== "folder" || G.parent[p] < 0) continue; if (G.kind[i] !== "file" && !(G.kind[i] === "folder" && G.flags[i] & FLAG_COLLAPSED)) continue; /* not the root: its shadow would cover everything */ let l = kids.get(p); if (!l) kids.set(p, l = []); l.push(i); }
  const groups = [];
  for (const [hub, members] of kids) {
    if (members.length < 2) continue;
    const extra = G.scope === "symbols" ? Float32Array.from(members, (i) => (G.kind[i] === "file" ? clusterRadius(G.weight[i], 3) * 0.85 : 0)) : null;
    groups.push({ hub, members: Int32Array.from(members), extra });
  }
  scene.setGroups(groups, rgb(theme.kinds.folder));
}
function setSceneEntries() {
  const G = S.G; if (!G) return;
  const list = []; for (const e of S.entryPoints) if (e.category === "entry_points" && e.nodeId) { const i = G.index.get(e.nodeId); if (i !== undefined && !list.includes(i)) list.push(i); }
  scene.setEntryNodes(list);
}
function renderLegend() {
  const L = clear($("#legend")); const G = S.G; if (!G || !theme) return;
  const mode = prefs.get("legend", "compact"); // compact | full | hidden
  const set = (m) => { prefs.set("legend", m); renderLegend(); };
  L.classList.toggle("collapsed", mode === "hidden");
  const head = h("div.lg-head", null, h("span.lg-title", null, "Legend"),
    h("span", null, mode !== "hidden" ? h("button", { onclick: () => set(mode === "full" ? "compact" : "full"), title: mode === "full" ? "Fewer details" : "Counts and notes" }, mode === "full" ? "Less" : "More") : null,
      h("button", { onclick: () => set(mode === "hidden" ? "compact" : "hidden"), title: mode === "hidden" ? "Show legend" : "Hide legend", "aria-label": mode === "hidden" ? "Show legend" : "Hide legend" }, icon(mode === "hidden" ? "chevron" : "close", 14))));
  L.append(head);
  if (mode === "hidden") { requestAnimationFrame(() => scene.setInsetLeft(0)); return; }
  const full = mode === "full";
  // shapes = kind (always); colour = kind or language
  const kinds = kindsIn(G);
  const grid = h("div.shape-grid");
  for (const k of kinds) {
    const count = G.kindsPresent.find(([x]) => x === k)[1], hidden = S.hidden.kinds.has(k);
    grid.append(h("button.shape" + (hidden ? ".off" : ""), { onclick: () => { toggleKey(S.hidden.kinds, k); }, title: `${fmtInt(count)} ${kindLabel(k)} · click to ${hidden ? "show" : "hide"}` },
      kindIcon(k, S.colorBy === "kind" || k === "folder" || k === "library_wall" || k === "unknown" ? kindColor(k) : "var(--c-text-faint)"), h("span", null, kindLabel(k)), full ? h("span.count", null, fmtInt(count)) : null));
  }
  if (S.entryPoints.some((e) => e.category === "entry_points" && e.nodeId && G.index.has(e.nodeId))) grid.append(h("div.shape", { title: "A ring marks code where execution starts (see Entry points)" }, kindIcon("entry", theme.entry), h("span", null, "entry point")));
  L.append(h("div.lg-sec", null, grid));
  if (S.colorBy === "language") {
    const langs = h("div.shape-grid");
    for (const [l, c] of G.langsPresent.slice(0, full ? 24 : 8)) { const hidden = S.hidden.langs.has(l); langs.append(h("button.shape" + (hidden ? ".off" : ""), { onclick: () => toggleKey(S.hidden.langs, l), title: `${fmtInt(c)} · click to ${hidden ? "show" : "hide"}` }, h("span.dot", { style: { background: languageColor(l, theme.dark) } }), h("span", null, langLabel(l)), full ? h("span.count", null, fmtInt(c)) : null)); }
    const more = G.langsPresent.length - (full ? 24 : 8);
    if (more > 0) langs.append(h("button.shape", { onclick: () => full ? toggleFilters(true) : set("full"), title: full ? "All languages are in Filters" : "Show more languages" }, h("span.muted", null, `+${more} more`)));
    L.append(h("div.lg-sec", null, h("div.lg-sub", null, "Colour: language"), langs));
  }
  const counts = [0, 0, 0]; for (let e = 0; e < G.bundleFrom; e++) if (G.econf[e] < 3) counts[G.econf[e]] += 1;
  const tips = { certain: "Solid: the target was located unambiguously", probable: "Dashed: the link rests on an assumption; the reason is stored with it", unknown: "Dotted: the target could not be determined from source; may hide more" };
  const lines = h("div.lines");
  for (const c of ["certain", "probable", "unknown"]) lines.append(h("div.ln-row" + (S.hidden.conf.has(c) ? ".muted" : ""), { title: tips[c] }, lineSample(c, 28), h("span", null, c), full ? h("span.count", null, fmtInt(c === "unknown" ? G.totals.unknownEdges : counts[CONF_NAMES.indexOf(c)])) : null));
  if (full) lines.append(h("div.ln-row", null, lineSample("structure", 28), h("span.muted", null, G.scope === "file" ? "member of" : "in folder")));
  L.append(h("div.lg-sec", null, h("div.lg-sub", null, "Links: line style = confidence"), lines));
  if (full) L.append(h("div.lg-note", null, (S.sizeBy === "fanin" ? "Size: number of dependents. " : "") + "Links fade toward the caller." + (G.scope !== "file" ? " Rolled-up links keep their weakest confidence." : "") + (S.dims === 3 && G.scope !== "file" ? " Shadows on the floor group each folder." : "")));
  requestAnimationFrame(() => { if ($("#filters").hidden) scene.setInsetLeft($("#legend").hidden ? 0 : $("#legend").offsetWidth + 12); });
}
function toggleKey(set, key) { if (set.has(key)) set.delete(key); else set.add(key); applyStyle(); renderLegend(); renderFilters(); }
function renderFilters() {
  const F = clear($("#filters")); const G = S.G; if (!G) return;
  const check = (label, checked, onchange, count, lead) => h("label", null, h("input", { type: "checkbox", checked: checked || null, onchange }), lead ?? null, h("span", null, label), count !== undefined ? h("span.count", null, fmtInt(count)) : null);
  const seg = (opts, cur, set) => h("div.seg", null, ...opts.map(([v, l]) => h("button" + (cur === v ? ".on" : ""), { onclick: () => { set(v); applyStyle(); renderLegend(); renderFilters(); } }, l)));
  const title = (t) => h("div.sec-title", null, t);
  F.append(h("div.fl-head", null, title("Filters"), h("button.icon-btn", { onclick: () => toggleFilters(false), title: "Close (Esc)", "aria-label": "Close filters" }, icon("close", 14))));
  F.append(title("Colour by"), seg([["kind", "Kind"], ["language", "Language"]], S.colorBy, (v) => { S.colorBy = v; prefs.set("colorBy", v); }));
  if (G.scope !== "file") F.append(title("Links"), seg([["auto", "Auto"], ["all", "All"], ["bundled", "By folder"]], S.linkMode, (v) => { S.linkMode = v; prefs.set("linkMode", v); }),
    h("div.note", null, `Auto bundles links by folder above ${fmtInt(LINK_BUDGET)} links (this view: ${fmtInt(G.depLinks)}).`));
  F.append(title("Size by"), seg([["fanin", "Dependents"], ["uniform", "Uniform"]], S.sizeBy, (v) => { S.sizeBy = v; prefs.set("sizeBy", v); }));
  F.append(title("Kinds"), h("div.grid", null, ...kindsIn(G).map((k) => check(kindLabel(k), !S.hidden.kinds.has(k), (e) => { toggleSet(S.hidden.kinds, k, !e.target.checked); }, G.kindsPresent.find(([x]) => x === k)[1], kindIcon(k, kindColor(k), 16)))));
  if (G.langsPresent.length) F.append(title("Languages"), h("div.grid", null, ...G.langsPresent.map(([l, c]) => check(langLabel(l), !S.hidden.langs.has(l), (e) => toggleSet(S.hidden.langs, l, !e.target.checked), c, h("span.dot", { style: { background: languageColor(l, theme.dark) } })))));
  F.append(title("Confidence"), ...["certain", "probable", "unknown"].map((c) => h("label", null, h("input", { type: "checkbox", checked: !S.hidden.conf.has(c) || null, onchange: (e) => toggleSet(S.hidden.conf, c, !e.target.checked) }), lineSample(c), h("span", null, c))));
  if (S.hidden.conf.has("unknown")) F.append(h("div.note", null, "Unknown links are hidden from the picture only. Impact results still list the unknown frontier."));
  F.append(title("Boundaries"), check("Hide library walls", S.hidden.walls, (e) => { S.hidden.walls = e.target.checked; applyStyle(); renderLegend(); }));
  if (S.view?.hidden.size) {
    F.append(title(`Hidden nodes (${S.view.hidden.size})`), ...[...S.view.hidden].slice(0, 30).map((id) => { const j = G.index.get(id); return h("div.row-item", null, h("span.t", null, j !== undefined ? G.qname[j] || G.name[j] : id), h("button.sm", { onclick: () => showNode(id) }, "Show")); }),
      h("div.actions", null, h("button.sm", { onclick: () => { S.view.hidden.clear(); saveViewEdits(); applyStyle(); renderFilters(); renderStatus(); } }, "Show all")));
  }
  F.append(h("div.actions", null, h("button.sm", { onclick: () => { S.hidden = { kinds: new Set(), langs: new Set(), conf: new Set(), walls: false }; applyStyle(); renderLegend(); renderFilters(); } }, "Reset filters"), viewEdited() ? h("button.sm", { onclick: resetView, title: "Undo every hide, pin, fold and expand in this view" }, "Reset view") : null));
}
function toggleSet(set, key, hide) { if (hide) set.add(key); else set.delete(key); applyStyle(); renderLegend(); }
function toggleFilters(on) {
  const f = $("#filters"); f.hidden = on === undefined ? !f.hidden : !on; $("#filters-btn").classList.toggle("on", !f.hidden);
  $("#legend").hidden = !f.hidden || !S.G; // the filters panel carries the same keys; one card on the left at a time
  scene.setInsetLeft(!f.hidden ? f.offsetWidth + 12 : $("#legend").hidden ? 0 : $("#legend").offsetWidth + 12);
}

// ---------- side panel ----------
function togglePanel(on) { const p = $("#panel"); const open = on === undefined ? p.classList.contains("closed") : on; p.classList.toggle("closed", !open); $("#panel-btn").classList.toggle("on", open); S.panelOpen = open; prefs.set("panel", open); }
function setTab(tab, render = true) {
  S.tab = tab; if ($("#panel").classList.contains("closed")) togglePanel(true);
  renderTabs();
  if (!render) return;
  if (tab === "node") renderNodeTab(); else if (tab === "impact") renderImpactTab(); else if (tab === "entry") renderEntryTab(); else if (tab === "facts") renderFactsTab();
}
function renderTabs() {
  for (const b of $$("#tabs button")) {
    b.classList.toggle("on", b.dataset.tab === S.tab);
    const badge = b.dataset.tab === "entry" ? S.entryPoints.length : b.dataset.tab === "impact" && S.highlight && S.highlight.kind !== "trace" ? S.highlight.report.hops.length : null;
    clear(b).append(b.dataset.tab === "node" ? "Node" : b.dataset.tab === "impact" ? "Impact" : b.dataset.tab === "entry" ? "Entry points" : "Facts");
    if (badge !== null) b.append(h("span.badge", null, fmtInt(badge)));
  }
}
const body = () => clear($("#tab-body"));

function locationBox(path, line, end) {
  if (!path || path.startsWith("<")) return null;
  const text = path + (line ? ":" + line + (end && end !== line ? "-" + end : "") : "");
  if (inWebview) return h("div.loc", null, h("span.path", null, text), h("button.primary", { onclick: () => openInEditor(path, line), title: "Open in the editor (O)" }, "Open in editor"));
  const copy = h("button", { onclick: async () => { const ok = await copyText(path + (line ? ":" + line : "")); copy.textContent = ok ? "Copied" : "Select and copy"; setTimeout(() => { copy.textContent = "Copy"; }, 1500); }, title: "Copy path:line" }, "Copy");
  return h("div.loc", null, h("div.copybox", null, h("code", { title: text }, text), copy));
}
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch { /* fall through */ }
  try { const ta = h("textarea", { style: { position: "fixed", opacity: "0" } }); ta.value = t; document.body.append(ta); ta.select(); const ok = document.execCommand("copy"); ta.remove(); return ok; } catch { return false; }
}

async function renderNodeTab() {
  const B = body(); const G = S.G; const i = S.selected;
  if (!G) return;
  if (i < 0) {
    B.append(h("p.muted", null, G.scope === "file" ? "Click a class or function to see its links and source." : "Click a node to see its links. Double-click a file (or press Enter) to open it."),
      h("h3", null, "Getting around"),
      h("div.note", null, "Drag to orbit, right-drag to pan, scroll to zoom. ", h("kbd", null, "/"), " search · ", h("kbd", null, "Esc"), " back · ", h("kbd", null, "?"), " all shortcuts"));
    return;
  }
  if (G.flags[i] & FLAG_GHOST) return renderGhost(B, i);
  if (G.kind[i] === "folder" && G.flags[i] & FLAG_COLLAPSED) {
    B.append(h("div.tags", null, h("span.tag", null, "folder (collapsed)")), h("h2", null, (G.path[i] ?? G.name[i]) + "/"), h("p.note", null, `${fmtInt(G.weight[i])} files inside. This folder is collapsed to keep the overview within its budget.`),
      h("div.actions", null, h("button.primary", { onclick: () => enter(i) }, "Expand"), h("button", { onclick: () => setScope("symbols", G.path[i]) }, "Symbols of this folder")));
    return;
  }
  const id = G.id[i];
  B.append(h("p.muted", null, "Loading…"));
  let d; try { d = await api("node", { id, source: 1 }); } catch (e) { clear(B).append(h("p.muted", null, e.message)); apiFailed(e); return; }
  if (S.selected !== i || S.G !== G || S.tab !== "node") return;
  clear(B);
  if (!d) { B.append(h("p.muted", null, "This node is no longer in the index. Re-index to refresh.")); return; }
  const n = d.node; S.detail = d;
  const isEntry = S.entryPoints.some((e) => e.nodeId === n.id && e.category === "entry_points");
  B.append(h("div.tags", null, h("span.tag", null, kindIcon(n.kind, kindColor(n.kind), 14), KIND_LABEL[n.kind] ?? n.kind), n.language !== "unknown" ? h("span.tag", null, n.language) : null, n.isWall && n.kind !== "library_wall" ? h("span.tag.warn", null, "library wall") : null, isEntry ? h("span.tag", null, "entry point") : null, G.flags[i] & FLAG_STUB ? h("span.tag", null, "in another file") : null));
  B.append(h("h2", null, n.qualifiedName === "<root>" ? n.name : n.qualifiedName));
  if (n.kind !== "folder") B.append(locationBox(n.anchor?.path, n.anchor?.startLine, n.anchor?.endLine));
  if (n.meta) { const meta = Object.entries(n.meta).filter(([k]) => k !== "params" && k !== "fieldTypes" && k !== "attrTypes").map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : v}`); if (meta.length) B.append(h("div.note", null, meta.join(" · "))); }
  const acts = h("div.actions");
  if (n.isWall) B.append(h("p.note", null, "A library wall is where the project's own code ends. Skein records that code uses it but never looks inside, so impact does not pass through it."));
  else if (n.kind !== "folder") acts.append(h("button.primary", { onclick: () => runImpact(n.id, "backward"), title: "I" }, "What breaks?"), h("button", { onclick: () => runImpact(n.id, "forward"), title: "D" }, "Depends on"));
  acts.append(h("button", { onclick: () => inspect(i, 1), title: "Show only this node and its neighbours (N)" }, "Inspect"));
  if (UNIT_KINDS.has(n.kind) && !(G.flags[i] & FLAG_STUB)) acts.append(h("button", { onclick: () => openInside(i), title: "The flowchart inside this unit (I)" }, "Inside"));
  const tools = h("div.actions.tools",
    null,
    n.kind === "file" || n.kind === "folder" ? h("button.sm.quiet", { onclick: () => focusOn(i), title: "Only this and its direct neighbours (F)" }, icon("focus", 14), "Focus") : null,
    canExpand(i) ? h("button.sm.quiet", { onclick: () => toggleExpand(i), title: "E" }, icon("expand", 14), (G.scope === "overview" || G.scope === "folders") && n.kind === "file" ? (S.view.expanded.has(n.id) ? "Collapse in place" : "Expand in place") : (S.view.collapsed.has(n.id) ? "Show members" : "Fold members")) : null,
    h("button.sm.quiet", { onclick: () => togglePin(i), title: "P" }, icon("pin", 14), S.view.pinned.has(S.G.id[simNodeOf(i)] ?? "") ? "Unpin" : "Pin"),
    h("button.sm.quiet", { onclick: () => hideNode(i), title: "H" }, icon("hide", 14), "Hide"));
  if (n.kind === "file" && G.scope !== "file") acts.append(h("button", { onclick: () => enter(i), title: "Enter" }, "Open file view"));
  if (isSymbolKind(n.kind) && (G.scope !== "file" || G.flags[i] & FLAG_STUB)) acts.append(h("button", { onclick: () => openFile({ id: n.anchor.path, path: n.anchor.path }, () => { const j = S.G.index.get(n.id); if (j !== undefined) select(j, { fly: true }); }) }, "Open its file"));
  if (n.kind === "folder") acts.append(h("button", { onclick: () => setScope("symbols", n.anchor?.path ?? null) }, "Symbols of this folder"), h("button", { onclick: () => enter(i) }, "Zoom to folder"));
  B.append(acts, tools);
  if (d.fields) {
    // declared field types: a link when exactly one project class matches; otherwise said plainly
    B.append(h("h3", null, "Fields ", h("span.n", null, `(${d.fields.length})`)));
    if (!d.fields.length) B.append(h("div.empty", null, "no typed fields recorded"));
    for (const f of d.fields) B.append(h("div.row-item" + (f.target ? "" : ".static"), { onclick: f.target ? () => focusNode(f.target.id) : null, title: f.from === "self-attribute" ? "type seen in an assignment to self" : "declared type" },
      h("span.t", null, f.name), h("span.ftype", null, f.type), f.target ? h("span.r.flink", null, "→ " + f.target.qualifiedName) : h("span.r", null, f.candidates > 1 ? `(${f.candidates} candidates)` : "(not in the project)")));
    B.append(h("h3", null, "Constructed in ", h("span.n", null, `(${d.constructedIn.length})`)));
    if (!d.constructedIn.length) B.append(h("div.empty", null, "no construction found (calls through variables or factories may hide some)"));
    for (const x of d.constructedIn.slice(0, 100)) B.append(h("div.row-item", { onclick: x.other ? () => focusNode(x.other.id) : null }, lineSample(x.edge.confidence, 22), h("span.t", null, x.other ? x.other.qualifiedName : "?"), x.edge.anchor ? h("span.r", null, `${x.edge.anchor.path.split("/").pop()}:${x.edge.anchor.startLine}`) : null));
  }
  const edgeRows = (list, dir) => {
    if (!list.length) return [h("div.empty", null, "none")];
    const out = [];
    for (const x of list.slice(0, 300)) {
      const e = x.edge, other = x.other;
      const name = other ? other.qualifiedName : "? " + (e.rawTarget ?? "");
      const row = h("div.row-item" + (other ? "" : ".static"), { onclick: other ? () => focusNode(other.id) : null, title: other ? `${other.path ?? ""}${other.line ? ":" + other.line : ""}` : "unresolved" },
        lineSample(e.confidence, 22), h("span.k", null, e.kind.replace(/_/g, " ")), h("span.t", null, (dir === "out" ? "→ " : "← ") + name), e.anchor?.startLine ? h("span.r", null, "line " + e.anchor.startLine) : null);
      out.push(row);
      if (e.reason && e.confidence !== "certain") out.push(h("div.reason", null, e.reason));
    }
    if (list.length > 300) out.push(h("div.note", null, `${fmtInt(list.length - 300)} more not shown`));
    return out;
  };
  const unk = d.outgoing.filter((x) => x.edge.confidence === "unknown").length;
  B.append(h("h3", null, "Uses ", h("span.n", null, `(${fmtInt(d.outgoing.length)}${unk ? `, ${fmtInt(unk)} unknown` : ""})`)), ...edgeRows(d.outgoing, "out"));
  B.append(h("h3", null, "Used by ", h("span.n", null, `(${fmtInt(d.incoming.length)})`)), ...edgeRows(d.incoming, "in"));
  if (d.children.length) B.append(h("h3", null, "Contains ", h("span.n", null, `(${fmtInt(d.children.length)})`)), ...d.children.slice(0, 150).map((c) => h("div.row-item", { onclick: () => focusNode(c.id) }, h("span.k", null, KIND_LABEL[c.kind] ?? c.kind), h("span.t", null, c.name), c.line ? h("span.r", null, "line " + c.line) : null)));
  if (d.source) {
    const pre = h("pre.src"); const lines = d.source.text.split("\n").slice(0, 600);
    lines.forEach((l, k) => pre.append(h("span.ln", { "data-n": String(d.source.startLine + k) }, l || " ")));
    B.append(h("h3", null, "Source ", h("span.n", null, `${d.source.path}:${d.source.startLine}-${d.source.endLine}`)), pre);
  }
}
function renderGhost(B, i) {
  const G = S.G, info = G.ghostInfo.get(i), src = G.parent[i];
  B.append(h("div.tags", null, h("span.tag.bad", null, "unresolved")), h("h2", null, G.name[i]));
  B.append(h("p.note", null, `From ${G.qname[src] || G.name[src]}. Skein could not determine what this refers to, so it is recorded as unknown instead of guessed. It may hide further dependents.`));
  if (info?.raws?.length) for (const u of info.raws) B.append(h("div.row-item.static", null, lineSample("unknown", 22), h("span.k", null, u.kind), h("span.t", null, u.raw), u.line ? h("span.r", null, "line " + u.line) : null), u.reason ? h("div.reason", null, u.reason) : null);
  B.append(locationBox(G.path[src], G.line[i] || G.line[src]));
  B.append(h("div.actions", null, h("button", { onclick: () => select(src, { fly: true }) }, "Select the source")));
}

function renderImpactTab(extra) {
  const B = body();
  if (extra?.refused) { B.append(h("p.note", null, extra.refused)); return; }
  const H = S.highlight;
  if (!H || H.kind === "trace") {
    B.append(h("p.muted", null, "Select a node and press ", h("b", null, "What breaks?"), " (or I) to see everything that depends on it, or ", h("b", null, "Depends on"), " (D) for what it uses."));
    if (H?.kind === "trace") B.append(h("p.note", null, "An entry-point trace is active; see the Entry points tab."));
    return;
  }
  const r = H.report, back = H.direction === "backward";
  B.append(h("div.tags", null, h("span.tag", null, back ? "impact" : "dependencies"), h("span.tag" + (r.coverage.status === "partial" ? ".warn" : ""), { title: r.coverage.status === "partial" ? "Partial: unknown links or the depth limit mean there may be more than listed here" : "Complete: every link on the way was resolved" }, r.coverage.status)));
  B.append(h("h2", null, r.origin.qualifiedName));
  B.append(h("div.note", null, countText(r, back)));
  const depthSel = h("select", { onchange: (e) => runImpact(r.origin.id, H.direction, { depth: Number(e.target.value) }), title: "Maximum depth" }, ...[1, 2, 3, 4, 6, 8, 12, 20, 30].map((d) => h("option", { value: d, selected: d === (H.depth ?? r.maxDepth) || null }, `depth ${d}`)));
  B.append(h("div.actions", null,
    h("div.seg", null, h("button" + (back ? ".on" : ""), { onclick: () => runImpact(r.origin.id, "backward", { depth: H.depth }) }, "What breaks"), h("button" + (!back ? ".on" : ""), { onclick: () => runImpact(r.origin.id, "forward", { depth: H.depth }) }, "Depends on")),
    depthSel, h("button", { onclick: clearHighlight, title: "Esc" }, "Clear highlight")));
  if (r.coverage.limitations.length) B.append(h("div.limits", null, ...r.coverage.limitations.map((l) => h("div", null, fmtText(l)))));
  B.append(h("div.keyline", null, h("span", null, lineSample("certain", 20), "certain path"), h("span", null, lineSample("probable", 20), "via a probable link"), h("span", null, lineSample("unknown", 20), "unknown frontier")));
  B.append(frontierBlock(r));
  B.append(h("h3", null, "By file ", h("span.n", null, `(${fmtInt(r.byFile.length)})`)));
  B.append(...hopsByFile(r));
}
/** "7 dependents (5 certain, 2 probable) in 4 files · 1 unknown": the CLI's wording. */
function countText(r, back) {
  const n = r.hops.length, certain = r.hops.filter((hp) => hp.pathConfidence === "certain").length;
  const noun = back ? (n === 1 ? "dependent" : "dependents") : (n === 1 ? "dependency" : "dependencies");
  const files = r.byFile.length;
  return `${fmtInt(n)} ${noun}${n ? ` (${fmtInt(certain)} certain, ${fmtInt(n - certain)} probable)` : ""} in ${fmtInt(files)} ${files === 1 ? "file" : "files"} · ${fmtInt(r.frontier.length)} unknown`;
}
/** The last two segments of a path ("…/task_app/views.py"), so a narrow column still shows which file. */
function tailPath(p) { const parts = String(p).split("/"); return parts.length > 2 ? "…/" + parts.slice(-2).join("/") : String(p); }
function frontierBlock(r) {
  const wrap = h("div");
  wrap.append(h("h3", null, "Unknown frontier ", h("span.n", null, `(${fmtInt(r.frontier.length)}) may hide more`)));
  if (!r.frontier.length) { wrap.append(h("div.empty", null, "none: every link on the way was resolved")); return wrap; }
  const rows = r.frontier.map((f) => [h("div.row-item", { onclick: () => focusNode(f.sourceId), title: "Go to the code that makes this call" }, lineSample("unknown", 22), h("span.k", null, f.kind), h("span.t", { title: f.rawTarget ?? "" }, f.rawTarget ?? "?"), h("span.r", { title: `${f.anchor?.path ?? ""}${f.anchor?.startLine ? ":" + f.anchor.startLine : ""}` }, `${tailPath(f.anchor?.path ?? "")}${f.anchor?.startLine ? ":" + f.anchor.startLine : ""}`)), f.reason ? h("div.reason", null, f.reason) : null]);
  wrap.append(...rows.slice(0, 40).flat());
  if (rows.length > 40) { const more = h("button.link", { onclick: () => { more.replaceWith(...rows.slice(40).flat()); } }, `show ${fmtInt(rows.length - 40)} more`); wrap.append(more); }
  return wrap;
}
function hopsByFile(r) {
  const byFile = new Map();
  for (const hp of r.hops) { const p = hp.node.anchor?.path ?? "<none>"; let l = byFile.get(p); if (!l) byFile.set(p, l = []); l.push(hp); }
  const out = [];
  for (const f of r.byFile) {
    const list = byFile.get(f.path) ?? [];
    const g = h("div.group");
    g.append(h("div.gh", { onclick: () => { const i = indexFor(null, f.path); if (i >= 0) select(i, { fly: true, tab: false }); } }, lineSample(f.weakest, 20), h("span", null, f.path), h("span.r", null, fmtInt(f.count))));
    for (const hp of list.sort((a, b) => a.depth - b.depth).slice(0, 200)) g.append(h("div.row-item", { onclick: () => focusNode(hp.node.id, { tab: false }), title: `${hp.via.kind} via ${hp.via.confidence} link` }, h("span.depth", null, String(hp.depth)), lineSample(hp.pathConfidence, 20), h("span.t", null, hp.node.qualifiedName), h("span.r", null, hp.node.anchor?.startLine ? "line " + hp.node.anchor.startLine : "")));
    if (list.length > 200) g.append(h("div.note", null, `${fmtInt(list.length - 200)} more`));
    out.push(g);
  }
  if (!out.length) out.push(h("div.empty", null, "nothing found"));
  return out;
}

let entryFetch = null;
/** Entry points come with the project slices. Opened straight into a file, fetch them once in the background so the tab count is right. */
function ensureEntryPoints() {
  if (S.entryPoints.length || entryFetch || S.G?.scope !== "file") return;
  entryFetch = api("view", { scope: "overview", level: 1 }).then((v) => { if (!S.entryPoints.length) S.entryPoints = v.entryPoints ?? []; renderTabs(); setSceneEntries(); if (S.tab === "entry") renderEntryTab(); }).catch(() => { entryFetch = null; });
}
function renderEntryTab() {
  const B = body();
  if (!S.entryPoints.length && S.G?.scope === "file" && (!entryFetch || entryFetch.pending !== false)) { ensureEntryPoints(); if (entryFetch) { B.append(h("p.muted", null, "Loading…")); entryFetch.then(() => { entryFetch.pending = false; if (S.tab === "entry") renderEntryTab(); }); return; } }
  B.append(h("p.note", null, "Found by Skein from the code and project files. Choose one to trace what it triggers and which files it touches."));
  const active = S.highlight?.entry;
  const card = (e, idx) => {
    const isOn = active && active.idx === idx;
    const c = h("div.ep" + (isOn ? ".on" : ""), { tabindex: 0, role: "button", onclick: (ev) => { if (ev.target.closest(".trace")) return; if (!e.nodeId) { S.highlight = null; applyStyle(); updateBanner(); S.entryNoUnit = idx; renderEntryTab(); return; } runImpact(e.nodeId, e.category === "exit_points" ? "backward" : "forward", { entry: { idx, e } }); }, onkeydown: (ev) => { if (ev.key === "Enter") c.click(); } },
      h("div.val", { title: String(e.value ?? "") }, String(e.value ?? "")), e.path ? h("div.where", null, `${e.path}${e.line ? ":" + e.line : ""}${e.nodeName ? " · " + e.nodeName : ""}`) : null);
    if (isOn) c.append(traceBlock(S.highlight.report, e));
    else if (S.entryNoUnit === idx && !e.nodeId) c.append(h("div.trace.note", null, "There is no parsed code unit at this location, so there is nothing to trace from here."));
    return c;
  };
  // Any category the engine adds later is shown as its own section rather than dropped.
  const cats = [...new Set(["entry_points", "exit_points", ...S.entryPoints.map((e) => String(e.category))])];
  const title = { entry_points: "Entry points", exit_points: "Exit points" };
  const notes = { exit_points: "Outbound calls with no provider in the project. Choose one to see what reaches it." };
  for (const cat of cats) {
    const list = S.entryPoints.filter((e) => e.category === cat);
    if (!list.length && cat !== "entry_points" && cat !== "exit_points") continue;
    B.append(h("h3", null, title[cat] ?? cat.replace(/_/g, " "), h("span.n", null, `(${fmtInt(list.length)})`)));
    if (notes[cat]) B.append(h("div.note", null, notes[cat]));
    if (!list.length) { B.append(h("div.empty", null, "none found")); continue; }
    // group by kind (the fact key: "main function", "docker CMD", "http route GET", ...), largest groups first
    const groups = new Map();
    for (const e of list) { const k = String(e.key ?? "other"); let g = groups.get(k); if (!g) groups.set(k, g = []); g.push(e); }
    const many = list.length > 12;
    for (const [k, g] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
      const hasActive = active && g.some((e) => S.entryPoints.indexOf(e) === active.idx);
      const det = h("details.ep-group", { open: !many || g.length <= 3 || hasActive || null },
        h("summary", null, h("span.ep-kind", null, k), h("span.count", null, fmtInt(g.length))));
      for (const e of g.slice(0, 200)) det.append(card(e, S.entryPoints.indexOf(e)));
      if (g.length > 200) det.append(h("div.note", null, `${fmtInt(g.length - 200)} more not listed; search for them by name`));
      B.append(det);
    }
  }
}
function traceBlock(r, e) {
  const fwd = e.category !== "exit_points";
  const t = h("div.trace");
  t.append(h("div.note", null, fwd ? `Triggers ${countText(r, false)}.` : `Reached from ${countText(r, true)}.`, " ", h("button.link", { onclick: clearHighlight }, "clear")));
  if (r.coverage.limitations.length) t.append(h("div.limits", null, ...r.coverage.limitations.map((l) => h("div", null, fmtText(l)))));
  t.append(h("h3", null, "Files touched"));
  for (const f of r.byFile) t.append(h("div.row-item", { onclick: () => { const i = indexFor(null, f.path); if (i >= 0) select(i, { fly: true, tab: false }); } }, lineSample(f.weakest, 20), h("span.t", null, f.path), h("span.r", null, fmtInt(f.count))));
  if (!r.byFile.length) t.append(h("div.empty", null, "none"));
  t.append(h("h3", null, fwd ? "Step by step (by depth)" : "Callers (by depth)"));
  for (const hp of r.hops.slice(0, 150)) t.append(h("div.row-item", { onclick: () => focusNode(hp.node.id, { tab: false }) }, h("span.depth", null, String(hp.depth)), lineSample(hp.pathConfidence, 20), h("span.t", null, hp.node.qualifiedName), h("span.r", null, hp.node.anchor?.path?.split("/").pop() ?? "")));
  if (r.hops.length > 150) t.append(h("div.note", null, `${fmtInt(r.hops.length - 150)} more in the graph`));
  t.append(frontierBlock(r));
  return t;
}

let factsCache = null;
/** Rows shown per facts section before "show more" (Django has about a thousand entry points and failures). */
const FACTS_SHOWN = 50;
/** Languages and coverage facts are stored as JSON; show them as the Markdown export does. */
function factValue(f) {
  if (/^\d{4,}$/.test(String(f.value ?? ""))) return fmtInt(Number(f.value));
  let v; try { v = JSON.parse(f.value); } catch { return String(f.value ?? ""); }
  if (!v || typeof v !== "object" || Array.isArray(v)) return String(f.value ?? "");
  if (f.category === "languages" && "files" in v) return `${fmtInt(v.files)} ${v.files === 1 ? "file" : "files"}, ${fmtInt(v.lines ?? 0)} lines (${v.share ?? 0}% of bytes)`;
  if (f.category === "coverage" && f.key === "bridges") return `${fmtInt(v.edges ?? 0)} matched, ${fmtInt(v.providers ?? 0)} providers, ${fmtInt(v.consumers ?? 0)} consumers, ${fmtInt(v.unmatched ?? 0)} unmatched`;
  if (f.category === "coverage" && "edges" in v) return `${fmtInt(v.edges)} edges: ${fmtInt(v.certain ?? 0)} certain, ${fmtInt(v.probable ?? 0)} probable, ${fmtInt(v.unknown ?? 0)} unknown${v.unknownShare !== undefined ? ` (${v.unknownShare}%)` : ""}`;
  return Object.entries(v).map(([k, x]) => `${k.replace(/_/g, " ")} ${typeof x === "number" ? fmtInt(x) : String(x)}`).join(", ");
}
async function renderFactsTab() {
  const B = body();
  B.append(h("p.muted", null, "Loading…"));
  let res; try { res = factsCache ?? (factsCache = await api("facts")); } catch (e) { clear(B).append(h("p.muted", null, e.message)); apiFailed(e); return; }
  if (S.tab !== "facts") return;
  clear(B);
  const { facts, failures } = res;
  const dl = async (copy) => { try { const { markdown } = await api("facts.md"); if (copy) { toast((await copyText(markdown)) ? "Markdown copied" : "Copy failed"); return; } const a = h("a", { href: URL.createObjectURL(new Blob([markdown], { type: "text/markdown" })), download: "skein-facts.md" }); document.body.append(a); a.click(); a.remove(); } catch (e) { toast(e.message); } };
  B.append(h("div.actions", null, h("button.primary", { onclick: () => dl(false) }, "Download Markdown"), h("button", { onclick: () => dl(true) }, "Copy Markdown")));
  const order = ["size", "languages", "manifests", "dependencies", "build", "environments", "docker", "git", "entry_points", "exit_points", "ai_usage", "walls", "coverage"];
  for (const c of [...order.filter((k) => facts[k]), ...Object.keys(facts).filter((k) => !order.includes(k)).sort()]) {
    const row = (f) => h("tr", null, h("td", null, c === "languages" ? langLabel(String(f.key)).replace(/_/g, " ") : String(f.key).replace(/_/g, " ")), h("td.mono", null, shorten(factValue(f), 160), f.path ? h("div.muted", null, f.path + (f.line ? ":" + f.line : "")) : null));
    const table = h("table.facts", null, ...facts[c].slice(0, FACTS_SHOWN).map(row));
    B.append(h("h3", null, c.replace(/_/g, " "), facts[c].length > FACTS_SHOWN ? h("span.n", null, ` (${fmtInt(facts[c].length)})`) : null), table);
    if (facts[c].length > FACTS_SHOWN) { const more = h("button.link", { onclick: () => { table.append(...facts[c].slice(FACTS_SHOWN).map(row)); more.remove(); } }, `show ${fmtInt(facts[c].length - FACTS_SHOWN)} more`); B.append(more); }
  }
  B.append(h("h3", null, "Not fully analysed ", h("span.n", null, `(${fmtInt(failures.length)})`)));
  if (!failures.length) B.append(h("div.empty", null, "none"));
  const failRow = (f) => [h("div.row-item.static", null, lineSample("unknown", 20), h("span.t", { title: f.path }, f.path), h("span.r", null, f.severity)), h("div.reason", null, f.reason)];
  B.append(...failures.slice(0, FACTS_SHOWN).flatMap(failRow));
  if (failures.length > FACTS_SHOWN) { const more = h("button.link", { onclick: () => { more.replaceWith(...failures.slice(FACTS_SHOWN).flatMap(failRow)); } }, `show ${fmtInt(failures.length - FACTS_SHOWN)} more`); B.append(more); }
}

// ---------- search palette ----------
const pal = { results: [], on: 0, timer: 0, seq: 0 };
function openPalette() { $("#palette").hidden = false; const inp = $("#palette-input"); inp.value = ""; inp.focus(); pal.results = []; renderPalette(); }
function closePalette() { $("#palette").hidden = true; }
$("#palette").addEventListener("mousedown", (e) => { if (e.target === $("#palette")) closePalette(); });
$("#palette-input").addEventListener("input", () => {
  const text = $("#palette-input").value.trim();
  pal.results = localSearch(text); pal.on = 0; renderPalette();
  clearTimeout(pal.timer);
  if (!text) return;
  const my = ++pal.seq;
  pal.timer = setTimeout(async () => {
    let r; try { r = await api("find", { q: text, limit: 40 }); } catch { return; }
    if (my !== pal.seq) return;
    const seen = new Set(pal.results.map((x) => x.id));
    for (const m of r) if (!seen.has(m.id)) pal.results.push({ id: m.id, kind: m.kind, name: m.qualifiedName, path: m.path, line: m.line, remote: true });
    renderPalette();
  }, 140);
});
$("#palette-input").addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") { pal.on = Math.min(pal.results.length - 1, pal.on + 1); renderPalette(); e.preventDefault(); }
  else if (e.key === "ArrowUp") { pal.on = Math.max(0, pal.on - 1); renderPalette(); e.preventDefault(); }
  else if (e.key === "Enter") { const r = pal.results[pal.on]; if (r) choose(r); e.preventDefault(); }
  else if (e.key === "Escape") { closePalette(); e.preventDefault(); }
});
function localSearch(text) {
  const G = S.G; if (!G || !text) return [];
  const t = text.toLowerCase(); const out = [];
  for (let i = 0; i < G.base; i++) {
    const nm = G.name[i].toLowerCase(); let score;
    if (nm === t) score = 0; else if (nm.startsWith(t)) score = 1; else if (nm.includes(t)) score = 2; else if ((G.qname[i] || "").toLowerCase().includes(t) || (G.path[i] ?? "").toLowerCase().includes(t)) score = 3; else continue;
    out.push({ i, score, id: G.id[i], kind: G.kind[i], name: G.qname[i] || G.name[i], path: G.path[i], line: G.line[i] });
    if (out.length > 4000) break;
  }
  out.sort((a, b) => a.score - b.score || a.name.length - b.name.length);
  return out.slice(0, 30);
}
function renderPalette() {
  const R = clear($("#palette-results"));
  if (!pal.results.length) { R.append(h("div.res.muted", null, $("#palette-input").value.trim() ? "No match in this view yet; searching the whole index…" : "Type a name. Results in the current view come first.")); return; }
  pal.results.forEach((r, k) => {
    const el = h("div.res" + (k === pal.on ? ".on" : ""), { role: "option", onmousemove: () => { if (pal.on !== k) { pal.on = k; renderPalette(); } }, onclick: () => choose(r) },
      h("span.k", null, kindIcon(r.kind, kindColor(r.kind), 14), KIND_LABEL[r.kind] ?? r.kind), h("span.n", null, r.name), h("span.p", null, r.path ? `${r.path}${r.line ? ":" + r.line : ""}` : ""));
    R.append(el);
    if (k === pal.on) requestAnimationFrame(() => el.scrollIntoView({ block: "nearest" }));
  });
}
function choose(r) { closePalette(); if (r.i !== undefined) { nodeVisibleOrReveal(r.i); select(r.i, { fly: true }); } else focusNode(r.id); }

// ---------- overlays, hints, shortcut sheet ----------
function overlay(kind, msg) {
  const o = $("#overlay");
  $("#legend").hidden = !!kind && kind !== "loading" || !S.G || !$("#filters").hidden;
  const blocking = !!kind && kind !== "loading";
  if (blocking) $("#hint").hidden = true; else if (!kind) showHint();
  if (!kind) { o.hidden = true; return; }
  const box = h("div.box.card");
  if (kind === "loading") {
    if (S.G && !S.loading) return;
    box.append(h("div.spinner"), h("p.muted", null, msg));
  } else if (kind === "noindex") {
    box.append(h("h2", null, "This folder has not been indexed yet"), h("p.muted", null, "Skein reads the code once, locally, and keeps the result in a local index (.skein/index.db, or under SKEIN_INDEX_DIR). Nothing leaves this machine."),
      h("div.actions", { style: { justifyContent: "center" } }, h("button.primary", { onclick: (e) => doReindex(e.target) }, "Index now")), h("p.muted.small", { title: msg ?? "" }, "Or run ", h("code", null, "skein index <folder>"), " in a terminal."));
  } else if (kind === "offline") {
    box.append(h("h2", null, "The Skein server has stopped"), h("p.muted", null, "This page talks to the local server started by ", h("code", null, "skein view"), ". Start it again in a terminal, then try again."),
      h("div.actions", { style: { justifyContent: "center" } }, h("button.primary", { onclick: () => load({ keepCamera: true }) }, "Try again")));
  } else if (kind === "empty") {
    box.append(h("h2", null, "No source files here"), h("p.muted", null, "Skein found no own-code files to show. Library folders (venvs, node_modules, vendored code) are walls and are not opened."),
      h("div.actions", { style: { justifyContent: "center" } }, h("button", { onclick: (e) => doReindex(e.target) }, "Re-index"), h("button", { onclick: () => { o.hidden = true; } }, "Show anyway")));
  } else {
    box.append(h("h2", null, "Something went wrong"), h("div.err", null, msg ?? "unknown error"),
      h("div.actions", { style: { justifyContent: "center" } }, h("button.primary", { onclick: () => load() }, "Try again"), h("button", { onclick: () => { S.history = []; S.scope = "overview"; S.folder = null; S.file = null; load(); } }, "Back to the project")));
  }
  clear(o).append(box); o.hidden = false;
}
/** The index was deleted or the server stopped while the page was open: say so in the blocking overlay. True when handled. */
function apiFailed(e) {
  if (e?.code === "no_index") { overlay("noindex", e.message); return true; }
  if (e?.code === "offline") { overlay("offline", e.message); return true; }
  return false;
}
async function doReindex(btn) {
  if (btn) { btn.disabled = true; btn.textContent = "Indexing…"; }
  statusRight("indexing…");
  try { const r = await api("reindex", {}, {}); /* a JSON POST: the server refuses state changes any other way */ factsCache = null; toast(`indexed: ${fmtInt(r.counts.nodes)} nodes, ${fmtInt(r.counts.edges)} edges in ${fmtInt(r.durationMs)} ms`); await load({ keepCamera: true }); }
  catch (e) { if (!apiFailed(e)) overlay("error", e.message); }
  finally { if (btn) { btn.disabled = false; btn.textContent = "Re-index"; } }
}
function showHint() {
  // the orbit / open-a-file tips do not apply to a Level-3 flowchart
  if (prefs.get("hintSeen", false) || q.get("hints") === "0" || S.scope === "unit" || !$("#overlay").hidden && $("#overlay").querySelector("h2")) return;
  const el = clear($("#hint"));
  el.append(h("h3", null, "Getting around"), h("ul", null,
    h("li", null, "Drag to orbit, right-drag to pan, scroll to zoom."),
    h("li", null, "Click a node to see its links; the rest dims."),
    h("li", null, "Double-click (or Enter) to open a file. Esc or Backspace goes back."),
    h("li", null, h("kbd", null, "/"), " searches, ", h("kbd", null, "?"), " lists every shortcut."),
    h("li", null, "Solid links are certain, dashed probable, dotted unknown.")),
    h("div.actions", null, h("button.primary", { onclick: () => { prefs.set("hintSeen", true); el.hidden = true; } }, "Got it")));
  el.hidden = false;
}
function openSheet() {
  const rows = [["/ or Ctrl+K", "Search"], ["Click", "Select; neighbours highlighted, the rest dims"], ["Right-click a node", "Menu: impact, inspect, focus, expand, pin, hide, open, inside"], ["Drag a node", "Move it; it stays pinned there"],
    ["Double-click or Enter", "Open: file view, expand a folder, go to a link's file"], ["Esc", "Close, clear highlight, then go back"], ["Backspace", "Go back a level"],
    ["B", "What breaks if the selection changes (impact)"], ["D", "What the selection depends on"], ["N", "Inspect: only the selection and its neighbours"], ["+ / -", "Inspect: grow or shrink by one hop"],
    ["F", "Focus: only this file or folder and its direct neighbours"], ["E", "Expand a file in place (Files) or fold a class's members"], ["H", "Hide the selection (Filters lists hidden nodes)"], ["P", "Pin or unpin the selection"], ["I", "Inside: the flowchart of a function"],
    ["Z", "Fit everything (Shift+Z: the selection)"], ["1 / 2", "Files scope / Symbols scope"], ["3", "Toggle 3D and flat"], ["C", "Colour by kind or language"], ["O", "Open the selection in the editor (VS Code)"], ["\\", "Show or hide the side panel"], ["?", "This sheet"],
    ["Drag / right-drag / wheel", "Orbit / pan / zoom (flat: drag pans)"], ["Reset view (right-click menu)", "Undo every hide, pin, fold and expand in this view"]];
  const s = clear($("#sheet"));
  s.append(h("div.card", { role: "dialog", "aria-label": "Keyboard shortcuts" }, h("h3", null, "Keyboard and mouse"), h("table", null, ...rows.map(([k, v]) => h("tr", null, h("td", null, h("kbd", null, k)), h("td", null, v)))), h("div.actions", null, h("button", { onclick: closeSheet }, "Close"))));
  s.hidden = false;
}
function closeSheet() { $("#sheet").hidden = true; }
$("#sheet").addEventListener("mousedown", (e) => { if (e.target === $("#sheet")) closeSheet(); });

// ---------- top bar wiring ----------
for (const b of $$("#scope-seg button")) b.addEventListener("click", () => setScope(b.dataset.scope, null));
$("#dim-btn").addEventListener("click", () => setDims(S.dims === 3 ? 2 : 3));
for (const b of $$("#tabs button")) b.addEventListener("click", () => setTab(b.dataset.tab));
$("#search-btn").addEventListener("click", openPalette);
$("#filters-btn").addEventListener("click", () => toggleFilters());
$("#fit-btn").addEventListener("click", () => scene.fit(visibleSet()));
$("#panel-btn").addEventListener("click", () => togglePanel());
$("#menu-btn").addEventListener("click", (e) => { e.stopPropagation(); toggleMenu(); });
document.addEventListener("mousedown", (e) => { const m = $("#menu"); if (!m.hidden && !m.contains(e.target) && !$("#menu-btn").contains(e.target)) toggleMenu(false); });
function toggleMenu(on) { const m = $("#menu"); const open = on === undefined ? m.hidden : on; m.hidden = !open; $("#menu-btn").classList.toggle("on", open); if (open) renderMenu(); }
/** Secondary actions: theme (browser only; VS Code decides there), re-index, shortcuts. */
function renderMenu() {
  const M = clear($("#menu"));
  const item = (ic, label, fn, k) => h("button.mi", { role: "menuitem", onclick: () => { toggleMenu(false); fn(); } }, icon(ic), h("span", null, label), k ? h("kbd.k", null, k) : null);
  if (!inWebview) {
    const cur = prefs.get("theme", null);
    const opt = (v, ic, label) => h("button" + ((cur ?? "system") === v ? ".on" : ""), { onclick: () => { prefs.set("theme", v === "system" ? null : v); q.delete("theme"); applyTheme(); renderMenu(); }, title: `${label} theme` }, icon(ic, 14), label);
    M.append(h("div.mh", null, "Theme"), h("div.theme-row", null, opt("system", "monitor", "System"), opt("light", "sun", "Light"), opt("dark", "moon", "Dark")), h("hr"));
  }
  M.append(item("refresh", "Re-index workspace", () => doReindex(null)), item("keyboard", "Keyboard shortcuts", openSheet, "?"), item("panel", S.panelOpen ? "Hide side panel" : "Show side panel", () => togglePanel(), "P"));
}
function updateDimButton() {
  const b = $("#dim-btn"); clear(b).append(icon(S.dims === 3 ? "cube" : "flat"));
  b.title = S.dims === 3 ? "3D view · click for flat (3)" : "Flat view · click for 3D (3)";
}
function setDims(d) {
  if (d === S.dims || !S.G) return;
  S.dims = d; prefs.set("dims", d);
  updateDimButton();
  scene.setMode3d(d === 3);
  stopLayout(); S.userCamera = false;
  if (d === 2) scene.flyTo(scene.controls.target.clone(), scene.controls.target.clone().setZ(scene.controls.target.z + scene.camera.position.distanceTo(scene.controls.target)), 0);
  startLayout(true, performance.now());
}

// ---------- host messages (VS Code) ----------
onHost("focus", (m) => { if (typeof m.nodeId === "string") focusNode(m.nodeId); });
onHost("impact", (m) => { if (typeof m.nodeId === "string") runImpact(m.nodeId, m.direction === "forward" ? "forward" : "backward"); });
onHost("reload", () => { factsCache = null; load({ keepCamera: true }); });
onHost("reveal", (m) => { if (typeof m.path === "string") reveal(m.path, Number(m.line) || 1); });

// ---------- deep links after the first load ----------
let restored = false;
function restoreAfterLoad() {
  if (restored) return; restored = true;
  const node = q.get("node"), imp = q.get("impact"), deps = q.get("deps"), ent = q.get("entry"), insp = q.get("inspect");
  if (node) focusNode(node, { fly: true });
  if (imp) runImpact(imp, "backward");
  if (deps) runImpact(deps, "forward");
  if (ent !== null) { const e = S.entryPoints.filter((x) => x.nodeId)[Number(ent) || 0]; if (e) runImpact(e.nodeId, e.category === "exit_points" ? "backward" : "forward", { entry: { idx: S.entryPoints.indexOf(e), e } }); }
  if (insp) { const i = S.G.index.get(insp); if (i !== undefined) inspect(i, 1); }
  if (q.get("search")) { openPalette(); $("#palette-input").value = q.get("search"); $("#palette-input").dispatchEvent(new Event("input")); }
  if (q.get("sheet")) openSheet();
  if (q.get("filters")) toggleFilters(true);
  if (q.get("tab") && !imp && !deps && ent === null) setTab(q.get("tab"));
  if (q.get("hover")) { const i = S.G.index.get(q.get("hover")); if (i !== undefined) setTimeout(() => { scene.project(); const r = canvas.getBoundingClientRect(); showTooltip(i, { clientX: r.left + scene.proj[i * 3], clientY: r.top + scene.proj[i * 3 + 1] }); S.hovered = i; scene.setRings(i, S.selected); }, 1500); }
}

// ---------- boot ----------
applyTheme();
togglePanel(q.get("panel") === "0" ? false : prefs.get("panel", true));
hydrateIcons();
updateDimButton();
scene.setMode3d(S.dims === 3);
renderTabs();
showHint();
postReady();
window.__skein = { S, scene, openUnit, select, runImpact, reveal, load, showUnit, openContextMenu, toggleExpand, hideNode, focusOn, togglePin, resetView }; // for debugging and headless checks // for debugging from devtools only
load();
