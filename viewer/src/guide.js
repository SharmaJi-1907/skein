// The guide: the screen for people who did not write the code. A few big blocks at a time, one simple explanation beside
// them, and three questions answered: what is this, what could break, what changed. The engine writes every sentence
// (src/application/guide.ts); this file only shows them. Project text reaches the page through dom.js only.
import { api, hostScope, inWebview, onHost, postOpen, prefs, saveLibraries, saveLook, savedLibraries, savedLook } from "./api.js";
import { h, $, clear, fmtInt } from "./dom.js";
import { icon } from "./icons.js";
import { applyThemeClass, readTheme } from "./theme.js";
import { told, GuideScene } from "./guide-scene.js";
import { TownScene } from "./town-scene.js";
import { withoutLibraries } from "./town-plan.js";
import { InsideView, bits, flatten, relations, words } from "./inside.js";

const G = { map: null, full: null, libraries: true, card: null, view: "card", history: [], tour: null, step: 0, impact: null, changes: null, seq: 0, active: true, look: "blocks", side: "inside", inside: null };
/** A function has two sides: its steps, and what is around it. */
const isCode = (m) => !!m && m.at.startsWith("n:") && (m.kind === "function" || m.kind === "module_code");
const onSteps = () => G.side === "inside" && !G.impact && isCode(G.map) && !!G.inside;
/** The two looks of the same map. The person chooses; everything they say is the same. */
const LOOKS = [["blocks", "cube", "Blocks", "Blocks: a 3D model you can turn"], ["town", "map", "Town map", "Town map: a flat map with streets"]];
const town = () => G.look === "town";
let scene = null; let steps = null; let root, el = {}; let toExpert = () => {};
const KIND_WORD = { folder: "Folder", file: "File", document: "Not code", class: "Class", function: "Function", code: "Loose code", library: "Library", more: "More" };
const say = (s) => (s.from === "name" ? `Judging by its name: ${s.text[0].toLowerCase()}${s.text.slice(1)}` : s.text);
const stop = (t) => (/[.!?…]$/.test(t) ? t : t + ".");

export function startGuide(o) {
  toExpert = o.expert; root = $("#guide"); G.look = savedLook(); G.libraries = savedLibraries(); build(); dress(); theme(); hostScope("guide"); draw();
  new MutationObserver(theme).observe(document.body, { attributes: true, attributeFilter: ["class"] }); matchMedia("(prefers-color-scheme: light)").addEventListener?.("change", theme);
  addEventListener("keydown", keys);
  onHost("focus", (m) => { if (typeof m.nodeId === "string") find(`n:${m.nodeId}`); });
  onHost("impact", async (m) => { if (typeof m.nodeId === "string" && await find(`n:${m.nodeId}`)) showImpact(); });
  onHost("reload", () => refresh());
  onHost("reveal", (m) => { if (typeof m.path === "string") follow(m.path, Number(m.line) || 1); });
  window.__guide = { G, get steps() { return steps; }, setSide, get scene() { return scene; }, setLook, setLibraries, find, open, select, showImpact, showChanges, startTour };
}
export async function openGuide(first) {
  G.active = true; if (G.map) { scene?.resize(); return; }
  if (first?.changes) { await load("", {}); showChanges(); return; }
  if (first?.show && await find(first.show)) { if (first.impact) showImpact(); return; }
  if (!(await load("", {}))) return; document.body.dataset.guide = "ready";
  if (!prefs.get("tourSeen", false) && !first?.quiet) startTour();
}
export function leaveGuide() { G.active = false; }
/** Starts the picture for the chosen look. Without 3D: the same parts as a list. */
function draw() {
  try { if (!document.createElement("canvas").getContext("webgl2")) throw new Error("no WebGL 2"); scene = new (town() ? TownScene : GuideScene)(el.canvas, el.labels, { select, open }); scene.setTheme(readTheme()); }
  catch { scene = null; el.stage.classList.add("flat"); }
}
function dress() { root.classList.toggle("town", town()); root.classList.toggle("nolibs", !G.libraries); for (const b of el.look.children) b.setAttribute("aria-pressed", String(b.dataset.look === G.look)); el.libs.setAttribute("aria-pressed", String(G.libraries)); el.libs.title = G.libraries ? "Hide the libraries: show only this project's own code" : "Show the libraries this project uses"; el.libs.setAttribute("aria-label", "Libraries"); }
/** Libraries are code made by others: with them hidden, the picture holds this project's own code only. */
function setLibraries(on) {
  if (on === G.libraries) return; G.libraries = on; saveLibraries(on); dress(); if (!G.full) return; const chosen = scene?.selected ?? null; const before = G.map; G.map = on ? G.full : withoutLibraries(G.full); const kept = chosen && G.map.nodes.some((n) => n.ref === chosen) ? chosen : null;
  if (scene) { scene.show(G.map); scene.setMode(G.impact ? "impact" : G.view === "changes" && G.changes?.files.length ? "changes" : null); if (kept) scene.select(kept); scene.fit?.(false); } else flat(G.map);
  legend(G.map); if (chosen && !kept && G.view === "card") card(G.map.at);
  if (!on && before.nodes.length === G.map.nodes.length) note("This place uses no libraries.", null, 3000);
}
/** The other look, at the same place with the same part selected and the same question open. */
function setLook(look) {
  if (look === G.look || !LOOKS.some(([k]) => k === look)) return; G.look = look; saveLook(look); const chosen = scene?.selected ?? null; dress();
  if (scene) { const old = scene; const canvas = h("canvas", { "aria-hidden": "true" }); old.dispose(); el.canvas.replaceWith(canvas); el.canvas = canvas; draw(); }
  if (!G.map) return; if (scene) { scene.origin = G.impact; scene.show(G.map); scene.setMode(G.impact ? "impact" : G.view === "changes" && G.changes?.files.length ? "changes" : null); if (chosen) { scene.select(chosen); if (town()) scene.fit(false); } } else flat(G.map);
  legend(G.map); if (G.view === "card" && G.card && !G.map.nodes.some((n) => n.ref === chosen && n.kind === "more")) { const at = el.panel.scrollTop; renderCard(G.card); el.panel.scrollTop = at; }
  if (G.impact) impactNote(); else if (G.view === "changes") changesNote(); else note(null);
}

function theme() { applyThemeClass(inWebview ? null : new URLSearchParams(location.search).get("theme") || prefs.get("theme", null)); if (scene) scene.setTheme(readTheme()); }

function build() {
  const b = (cls, ic, label, fn, title) => h("button" + cls, { type: "button", title: title ?? label, "aria-label": title ?? label, onclick: fn }, ic ? icon(ic) : null, label ? h("span", null, label) : null);
  el.crumbs = h("nav.g-crumbs", { "aria-label": "Where you are" }); el.back = b(".quiet", "reset", "Back", () => back(), "Go back (Esc)");
  el.input = h("input.g-search", { type: "search", placeholder: "Find a file, function or library", "aria-label": "Find a file, function or library", autocomplete: "off", spellcheck: "false" }); el.results = h("div.g-results", { hidden: true });
  el.changed = b(".g-changed", "refresh", "What changed", () => showChanges(), "What is different since you last looked"); el.count = h("span.g-count", { hidden: true }); el.changed.append(el.count);
  el.canvas = h("canvas", { "aria-hidden": "true" }); el.labels = h("div.g-labels"); el.note = h("div.g-note", { hidden: true, role: "status" }); el.tour = h("div.g-tour", { hidden: true }); el.follow = h("div.g-follow", { hidden: true }); el.menu = h("div.g-menu", { hidden: true }); el.over = h("div.g-over", { hidden: true });
  el.inside = h("div.g-inside", { hidden: true, tabindex: "-1", "aria-label": "The steps, in order" }); steps = new InsideView(el.inside, { step: stepCard, input: inputNote, dive: (ref) => { const at = steps.chosen; load(ref, { how: "in", step: at }); } });
  el.side = h("div.g-side", { role: "group", "aria-label": "What to show", hidden: true }, ...[["inside", "What happens inside"], ["around", "What is around it"]].map(([k, t]) => { const x = b("", null, t, () => setSide(k)); x.dataset.side = k; return x; }));
  el.legend = h("div.g-legend");
  el.stage = h("div.g-stage", null, h("div.g-view", null, el.canvas, el.labels), el.inside, el.side, el.note, el.legend, h("div.g-zoom", null, b("", null, "+", () => scene?.zoom(0.75), "Closer"), b("", null, "−", () => scene?.zoom(1.33), "Further away"), b(".fit", "fit", "", () => scene?.fit(), "Show everything (Z)")), el.follow, el.tour, el.over);
  el.panel = h("aside.g-panel", { "aria-label": "Explanation", tabindex: "-1" });
  el.look = h("div.g-look", { role: "group", "aria-label": "How the map looks" }, ...LOOKS.map(([k, ic, t, title]) => { const x = b("", ic, t, () => setLook(k), title); x.dataset.look = k; return x; }));
  el.libs = b(".g-libs", "library", "Libraries", () => setLibraries(!G.libraries));
  clear(root).append(h("header.g-bar", null, el.look, el.libs, el.back, el.crumbs, h("div.g-find", null, icon("search"), el.input, el.results), h("div.g-acts", null, b("", "inside", "Tour", () => startTour(), "A short walk through this project"), el.changed, b(".quiet", "more", "", (e) => { e.stopPropagation(); menu(el.menu.hidden); }, "More"), el.menu)), h("div.g-main", null, el.stage, el.panel));
  let timer = 0; el.input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(search, 140); }); el.input.addEventListener("keydown", (e) => { if (e.key === "Escape") { el.input.value = ""; el.results.hidden = true; el.input.blur(); } if (e.key === "Enter") el.results.querySelector("button")?.click(); if (e.key === "ArrowDown") { e.preventDefault(); el.results.querySelector("button")?.focus(); } e.stopPropagation(); });
  el.results.addEventListener("keydown", (e) => { const s = document.activeElement; if (e.key === "ArrowDown") { e.preventDefault(); s.nextElementSibling?.focus(); } if (e.key === "ArrowUp") { e.preventDefault(); (s.previousElementSibling ?? el.input).focus(); } if (e.key === "Escape") { el.results.hidden = true; el.input.focus(); } e.stopPropagation(); });
  document.addEventListener("mousedown", (e) => { if (!el.results.hidden && !e.target.closest?.(".g-find")) el.results.hidden = true; if (!el.menu.hidden && !e.target.closest?.(".g-acts")) menu(false); });
}
function menu(on) {
  el.menu.hidden = !on; if (!on) return; const item = (ic, t, fn) => h("button", { type: "button", onclick: () => { menu(false); fn(); } }, icon(ic), h("span", null, t)); clear(el.menu);
  el.menu.append(item("refresh", "Read the code again", () => reread()), item("symbols", "Expert view: every link", () => toExpert({})));
  if (!inWebview) for (const [v, t, ic] of [["light", "Light colours", "sun"], ["dark", "Dark colours", "moon"]]) el.menu.append(item(ic, t, () => { prefs.set("theme", v); theme(); }));
}
function keys(e) {
  if (!G.active || e.target.closest?.("input, textarea, select") || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "Escape" || e.key === "Backspace") { e.preventDefault(); if (G.tour) endTour(); else if (G.impact) endImpact(); else if (onSteps() && steps.chosen !== null) steps.choose(null); else back(); }
  else if (e.key === "/") { e.preventDefault(); el.input.focus(); } else if (e.key === "z") scene?.fit(); else if (e.key === "ArrowRight" && G.tour) step(1); else if (e.key === "ArrowLeft" && G.tour) step(-1);
}

// ---------- moving about
async function ask(params) {
  try { return await api("guide", params); }
  catch (e) { fail(e); return null; }
}
function fail(e) {
  const box = (title, text, act, fn) => { clear(el.over).append(h("div.g-box", null, h("h2", null, title), h("p", null, text), act ? h("button.primary", { type: "button", onclick: fn }, act) : null)); el.over.hidden = false; };
  if (e.code === "no_index") box("This project has not been read yet", "Skein reads the files on this computer. Nothing is sent anywhere. It usually takes a few seconds.", "Read it now", reread);
  else if (e.code === "offline") box("The connection to Skein stopped", "Start it again in the terminal with: skein view", "Try again", () => { el.over.hidden = true; G.map = null; openGuide(); });
  else if (/not in the index/.test(e.message)) note("That is no longer in the project.", null, 4000); else box("Something went wrong", e.message, "Back to the project", () => { el.over.hidden = true; load("", {}); });
}
async function reread() {
  clear(el.over).append(h("div.g-box", null, h("h2", null, "Reading the code…"), h("p", null, "Files that did not change are skipped."))); el.over.hidden = false;
  try { await api("reindex", {}, {}); el.over.hidden = true; if (G.map) await refresh(); else await openGuide(); } catch (e) { fail(e); }
}
/** Open a map. show: the block to select there. */
async function load(at, { show = null, push = true, how = null, impactOf = null, viaFind = false, step = null, side = null, tour = false } = {}) {
  if (G.tour && !tour) endTour();
  const n = ++G.seq; let m = await ask(viaFind ? { ask: "find", show, impactOf } : { ask: "map", ref: at, show, impactOf }); if (!m || n !== G.seq) return false;
  const before = G.map; if (push && before && before.at !== m.at) G.history.push({ at: before.at, show: scene?.selected ?? null, side: G.side, step: step ?? (onSteps() ? steps.chosen : null) }); G.full = m; if (!G.libraries) m = withoutLibraries(m); G.map = m; el.over.hidden = true; const same = before?.at === m.at; if (side) G.side = side; else if (!same) G.side = "inside";
  const kept = same ? steps.chosen : null; G.inside = isCode(m) ? await ask({ ask: "inside", ref: m.at }) : null; if (n !== G.seq) return false; if (G.inside) { steps.show(G.inside); if (!G.inside.steps.length && !same) G.side = "around"; }
  if (scene) { scene.origin = impactOf; scene.show(m, { keep: same, from: how }); scene.setMode(impactOf ? "impact" : G.view === "changes" ? "changes" : null); } else flat(m);
  showSide(); crumbs(); legend(m); count(m.changedTotal); if (m.select) await select(m.select, { keepImpact: true }); else if (G.view !== "changes") await card(viaFind && show ? show : m.at);
  if (kept && onSteps()) steps.choose(kept); for (const t of m.notes) if (!impactOf && !onSteps()) note(t, null, 5000); return true;
}
/** Go to wherever a reference is shown, and select it. */
export async function find(ref) { const inside = onSteps(); G.impact = null; note(null); if (inside && ref === G.map.at) { steps.choose(null, true); await card(ref); return true; } if (!inside && G.map?.nodes.some((n) => n.ref === ref)) { scene?.setMode(null); await select(ref); return true; } return load("", { show: ref, viaFind: true }); }
export async function select(ref, { keepImpact = false } = {}) {
  if (!ref) { scene?.select(null); legend(G.map); if (!G.impact && G.map && G.view === "card") await card(G.map.at); return; }
  const n = G.map?.nodes.find((x) => x.ref === ref); if (G.impact && !keepImpact) endImpact(false); scene?.select(ref); if (n) scene?.look(ref); legend(G.map); G.view = "card"; if (n?.kind === "more") more(n); else await card(ref);
}
async function open(ref) {
  const n = G.map?.nodes.find((x) => x.ref === ref); if (!n) { await find(ref); return; }
  if (!n.canOpen || ref === G.map.at) { if (n.kind === "document" || n.kind === "code") return; note(n.kind === "library" ? "Libraries are made by others, so Skein does not go inside them." : "There is nothing smaller inside this one.", null, 3000); return; }
  const keyboard = el.stage.contains(document.activeElement); G.impact = null; note(null); await scene?.dive(ref); await load(ref, { how: "in" }); if (keyboard) el.panel.focus({ preventScroll: true });
}
function back() { G.impact = null; note(null); const p = G.history.pop(); if (p) load(p.at, { show: p.show, push: false, how: "out", side: p.side }).then((ok) => { if (ok && p.step && onSteps()) steps.choose(p.step); }); else if (G.map?.at) load("", { push: false, how: "out" }); }
async function refresh() { if (!G.map) { await openGuide({ quiet: true }); return; } const sel = scene?.selected; if (!(await load(G.map.at, { show: sel, push: false, impactOf: G.impact }))) await load("", { push: false }); if (G.view === "changes") showChanges(true); }
function crumbs() { clear(el.crumbs); G.map.crumbs.forEach((c, i, a) => el.crumbs.append(i ? h("span.sep", { "aria-hidden": "true" }, "›") : null, i === a.length - 1 ? h("b", null, c.name) : h("button.link", { type: "button", onclick: () => load(c.ref, { how: "out" }) }, c.name))); el.back.disabled = !G.history.length && !G.map.at; el.crumbs.scrollLeft = el.crumbs.scrollWidth; }
/** Steps or surroundings: which of the two is on the stage. */
function showSide() {
  const on = onSteps(); el.side.hidden = !isCode(G.map) || !G.inside; el.inside.hidden = !on; el.stage.classList.toggle("steps", on); for (const b of el.side.children) b.setAttribute("aria-pressed", String((b.dataset.side === "inside") === on));
}
function setSide(k) { if (!isCode(G.map)) return; if (G.impact) endImpact(false); G.side = k; if (k === "around") steps.choose(null, true); showSide(); legend(G.map); if (k === "around") { scene?.resize(); scene?.fit?.(false); } if (G.view === "card") card(G.map.at); }
/** One line under the picture: only the colours that are in it. */
function legend(m) {
  if (onSteps()) { clear(el.legend).append(h("span", null, h("b", null, "Click a step"), " to see what it needs and what relies on it"), h("span", null, h("i.sw.uses"), "gives it a value"), h("span", null, h("i.sw.usedby"), "relies on it")); return; }
  if (town()) { clear(el.legend).append(...(scene?.selected && !G.impact ? [h("span", null, h("i.sw.uses"), "what it uses"), h("span", null, h("i.sw.usedby"), "what uses it")] : [h("span", null, h("b", null, "Taller"), " = more code"), h("span", null, h("b", null, "Arrow"), " = uses"), h("span", null, h("b", null, "Double-click"), " = go inside")]), m.links.some((l) => !l.sure) ? h("span", null, h("i.sw.broken"), "probably") : null); return; }
  const has = new Set(m.nodes.map((n) => n.kind)); const L = { folder: "Folder", file: "File", class: "Class: functions kept together", function: "Function: does one job", library: "Library: made by others" }; clear(el.legend).append(...Object.entries(L).filter(([k]) => has.has(k)).map(([k, t]) => h("span", null, h("i.sw.k-" + k), t)), ...(scene?.selected ? [h("span", null, h("i.sw.uses"), "what it uses"), h("span", null, h("i.sw.usedby"), "what uses it")] : []), h("span", null, h("b", null, "Arrow"), " = uses", m.links.some((l) => !l.sure) ? " (broken = probably)" : ""), h("span", null, h("b", null, "Taller"), " = more code"), h("span", null, h("b", null, "Double-click"), " = go inside")); }
function count(k) { el.count.hidden = !k; el.count.textContent = fmtInt(k); el.changed.classList.toggle("has", k > 0); }
function note(text, act, ms, look = "") { clearTimeout(G.noteTimer); el.note.className = "g-note" + (look ? " " + look : ""); if (!text) { el.note.hidden = true; return; } clear(el.note).append(h("span", null, text), act); el.note.hidden = false; if (ms) G.noteTimer = setTimeout(() => { el.note.hidden = true; }, ms); }
/** The editor's cursor moved: offer to go there, never jump by itself. */
function follow(path, line) { const ref = `at:${path}:${line}`; if (G.map?.at === `f:${path}` || G.tour) { el.follow.hidden = true; return; } clear(el.follow).append(h("span", null, `You are in ${path.split("/").pop()}`), h("button", { type: "button", onclick: () => { el.follow.hidden = true; find(ref); } }, "Show it here")); el.follow.hidden = false; clearTimeout(G.followTimer); G.followTimer = setTimeout(() => { el.follow.hidden = true; }, 9000); }
async function search() {
  const text = el.input.value.trim(); if (!text) { el.results.hidden = true; return; } let rows; try { rows = await api("find", { q: text, limit: 30 }); } catch { return; } if (el.input.value.trim() !== text) return;
  const list = rows.filter((r) => ["file", "class", "function", "method"].includes(r.kind)).slice(0, 12); clear(el.results);
  for (const r of list) el.results.append(h("button", { type: "button", onclick: () => { el.results.hidden = true; el.input.value = ""; find(r.kind === "file" ? `f:${r.path}` : `n:${r.id}`); } }, h("i.sw.k-" + (r.kind === "method" ? "function" : r.kind)), h("b", null, r.kind === "method" ? r.qualifiedName : r.name), h("span", null, r.path ?? "")));
  if (!list.length) el.results.append(h("p", null, "Nothing has that name. Try a shorter part of it.")); el.results.hidden = false;
}
/** Without 3D: the same blocks as a plain list. */
function flat(m) { clear(el.labels).append(...m.nodes.map((n) => h("button.g-card", { type: "button", onclick: () => select(n.ref), ondblclick: () => open(n.ref) }, h("small", null, KIND_WORD[n.kind]), h("b", null, n.name), n.start ? h("span.g-badge.start", null, "starts here") : null, n.changed ? h("span.g-badge.changed", null, "changed") : null, n.affected ? h("span.g-badge.affected", null, "could break") : null, h("span", null, told(n.say))))); }

// ---------- the explanation
async function card(ref) { G.view = "card"; if (el.note.classList.contains("change")) note(null); if (scene && !G.impact) scene.setMode(null); const n = ++G.cardSeq || (G.cardSeq = 1); const c = await ask({ ask: "card", ref }); if (!c || n !== G.cardSeq || G.view !== "card") return; G.card = c; renderCard(c); }
const item = (i) => h("li.g-item" + (/^(lib|std):/.test(i.ref ?? "") ? ".lib" : ""), null, i.ref ? h("button.link", { type: "button", onclick: () => find(i.ref) }, i.name) : h("b", null, i.name), i.sure ? null : h("small.maybe", { title: "Skein is not completely sure about this link" }, "probably"), i.note ? h("span", null, i.note) : null);
function section(title, items, more, open) { return h("details.g-sec", open ? { open: true } : null, h("summary", null, title, h("small", null, fmtInt(items.length + more))), h("ul", null, ...items.map(item), more > 0 ? h("li.muted", null, `and ${fmtInt(more)} more`) : null)); }
function copy(text, btn) { const ok = () => { const t = (btn.dataset.label ??= btn.lastChild.textContent); btn.lastChild.textContent = "Copied. Paste it into your AI chat"; clearTimeout(btn.copied); btn.copied = setTimeout(() => { btn.lastChild.textContent = t; }, 2600); }; const old = () => { const a = h("textarea", { style: { position: "fixed", opacity: "0" } }); a.value = text; document.body.append(a); a.select(); document.execCommand("copy"); a.remove(); ok(); }; if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(ok, old); else old(); }
const act = (cls, ic, t, fn, title) => h("button" + cls, { type: "button", title: title ?? t, onclick: fn }, icon(ic), h("span", null, t));
function renderCard(c) {
  const here = G.map?.at === c.ref; const code = h("div.g-code", { hidden: true }); const P = clear(el.panel); P.scrollTop = 0;
  const changed = c.changed ? h("p.g-box-changed", null, h("b", null, stop(c.changed)), h("button.link", { type: "button", onclick: () => showChanges() }, "See all changes")) : null;
  const breaks = c.risk && c.risk.level !== "none" ? act(town() ? ".primary" : "", "breaks", "What could break?", () => showImpact(), "Colour everything that relies on this") : null;
  const risk = c.risk ? h("section.g-risk." + c.risk.level, null, h("h2", null, "If you change this"), h("p", null, c.risk.text), c.risk.tests ? h("p", null, c.risk.tests) : null, town() ? breaks : null, c.risk.items.length ? h("details", null, h("summary", null, "Show the list"), h("ul", null, ...c.risk.items.map(item), c.risk.more > 0 ? h("li.muted", null, `and ${fmtInt(c.risk.more)} more`) : null)) : null) : null;
  P.append(h("small.g-kind.k-" + c.kind, null, c.label), h("h1", null, c.title), h("p.g-say", null, stop(say(c.say))), c.say.from === "comment" ? h("small.g-from", null, "Written in the code by its author") : null, changed, town() ? risk : null,
    h("div.g-actions", null, c.canOpen && !here ? act(town() ? "" : ".primary", "inside", "Go inside", () => (G.map?.nodes.some((n) => n.ref === c.ref) ? open(c.ref) : load(c.ref, { how: "in" }))) : null,
      town() ? null : breaks,
      c.source ? act("", "open", inWebview ? "Open the code" : "Show the code", (e) => (inWebview ? postOpen(c.source.path, c.source.line) : source(c, code, e.currentTarget))) : null,
      act("", "download", "Copy for my AI", (e) => copy(c.ai, e.currentTarget), "Copies these facts and a question to paste into any AI chat")), code,
    h("ul.g-points", null, ...c.points.map((p) => h("li", null, p))),
    town() ? null : risk,
    ...c.sections.map((s, i) => section(s.title, s.items, s.more, i < 2 || s.items.length <= 5)),
    c.unsure.length ? h("section.g-unsure", null, h("h2", null, "What Skein could not tell"), ...c.unsure.map((u) => h("p", null, u))) : null,
    c.steps ? h("p.muted", null, h("button.link", { type: "button", onclick: () => toExpert({ unit: { id: c.steps, name: c.title, path: c.source?.path } }) }, "See it as a flowchart"), " (for experts)") : null);
}
/** One step of a function, explained. */
function stepCard(n) {
  if (n === null) { if (G.map) card(G.map.at); return; } const d = G.inside, all = flatten(d.steps), s = all.find((x) => x.s.n === n)?.s; if (!s) return; G.view = "card"; G.cardSeq = (G.cardSeq ?? 0) + 1; const rel = relations(d, n); const P = clear(el.panel); P.scrollTop = 0;
  const jump = (k, note) => { const t = all.find((x) => x.s.n === k)?.s; return h("li.g-item", null, h("button.link", { type: "button", onclick: () => steps.choose(k) }, `Step ${k}`), h("span", null, ...(note ? [note, ". "] : []), ...bits(t.say))); };
  const later = [...rel.to.keys()].sort((a, b) => a - b); const gives = [...rel.from].filter(([k]) => k).sort((a, b) => a[0] - b[0]); const given = rel.from.get(0) ?? []; const uses = (xs) => `Uses ${xs.join(", ")}`; const end = s.kind === "end";
  const risk = h("section.g-risk." + (later.length > 5 ? "many" : later.length ? "some" : "none"), null, h("h2", null, "If you change this"), h("p", null, later.length ? `${fmtInt(later.length)} other ${later.length === 1 ? "step" : "steps"} in here ${later.length === 1 ? "relies" : "rely"} on it.` : end ? "This is where the function stops. Whoever called it gets something else." : "No other step in here takes a value from this one."), !later.length && !end && s.kept?.usedBy.length ? h("p", null, `But ${s.kept.name} is kept after this function ends, and ${fmtInt(s.kept.usedBy.length)} other ${s.kept.usedBy.length === 1 ? "function uses" : "functions use"} it.`) : !later.length && !end ? h("p", null, "It can still matter outside, for example when it writes a file, sends a message or changes something that is kept.") : null, later.length ? h("details", later.length <= 6 ? { open: true } : null, h("summary", null, "Show the list"), h("ul", null, ...later.slice(0, 30).map((k) => jump(k, rel.to.get(k).length ? uses(rel.to.get(k)) : null)), later.length > 30 ? h("li.muted", null, `and ${fmtInt(later.length - 30)} more`) : null)) : null);
  const ai = [`I am reading the function ${d.title} in ${d.path}. This is step ${n} of ${d.total}, line ${s.line}:`, "", s.code, "", `Skein, which reads the code without AI, says: ${words(s.say)}.`, s.comment ? `The author's comment: ${s.comment}` : "", given.length || gives.length ? `It needs: ${[...given.map((x) => `${x} (given to the function)`), ...gives.map(([k, v]) => `${v.join(", ")} from step ${k}`)].join("; ")}.` : "", later.length ? `Steps that rely on it: ${later.slice(0, 20).map((k) => `${k} (${words(all.find((x) => x.s.n === k).s.say)})`).join("; ")}.` : "", "", "Explain in simple words what this step does, why it is needed here, and what could go wrong if I change it."].filter((x, i, a) => x || a[i - 1]).join("\n");
  P.append(h("small.g-kind", null, `Step ${n} of ${d.total} in ${d.title}`), h("h1.g-step", null, ...bits(s.say)), s.comment ? h("p.g-say", null, s.comment) : null, s.comment ? h("small.g-from", null, "Written in the code by its author") : null, h("div.g-code", null, h("pre", null, ...s.code.split("\n").map((t, i) => h("div" + (s.changed ? ".new" : ""), null, h("i", null, String(s.line + i)), t || " ")))),
    h("div.g-actions", null, inWebview ? act("", "open", "Open the code", () => postOpen(d.path, s.line)) : null, act("", "download", "Copy for my AI", (e) => copy(ai, e.currentTarget), "Copies these facts and a question to paste into any AI chat"), act("", "inside", `All of ${d.title}`, () => steps.choose(null))), risk,
    s.calls.length ? section("It runs", s.calls, 0, true) : null, given.length || gives.length ? h("details.g-sec", { open: true }, h("summary", null, "Where its values come from"), h("ul", null, ...given.map((x) => h("li.g-item", null, h("b", null, x), h("span", null, `Given to ${d.title} by whoever runs it`))), ...gives.map(([k, v]) => jump(k, `Sets ${v.join(", ")}`)))) : null,
    s.kept?.usedBy.length ? section(`${s.kept.name} is kept. Also used in`, s.kept.usedBy, 0, true) : null, s.libraries.length && G.libraries ? section("Libraries it uses", s.libraries, 0, true) : null, s.unclear.length ? h("section.g-unsure", null, h("h2", null, "What Skein could not tell"), h("p", null, `Where ${s.unclear.slice(0, 4).join(", ")} ${s.unclear.length === 1 ? "leads" : "lead"} is decided while the program runs, or outside this project.`)) : null);
}
/** What the function is given: which steps use it. */
function inputNote(name) { if (!name) { card(G.map.at); return; } card(G.map.at); }
async function source(c, box, btn) {
  if (!box.hidden) { box.hidden = true; btn.lastChild.textContent = "Show the code"; return; } let d; try { d = await api("node", { id: c.source.id, source: 1 }); } catch (e) { fail(e); return; }
  const s = d.source; clear(box).append(s ? h("pre", null, ...s.text.split("\n").slice(0, 600).map((t, i) => h("div" + (c.source.changedLines.includes(s.startLine + i) ? ".new" : ""), null, h("i", null, String(s.startLine + i)), t || " "))) : h("p.muted", null, d.sourceNote ?? "The code could not be read.")); box.hidden = false; btn.lastChild.textContent = "Hide the code";
}
function more(n) { clear(el.panel).append(h("small.g-kind", null, "More"), h("h1", null, n.name), h("p.g-say", null, "These did not fit in the picture. Click one to see it."), h("ul.g-list", null, ...n.items.map((i) => h("li.g-item" + (/^(lib|std):/.test(i.ref) ? ".lib" : ""), null, h("button.link", { type: "button", onclick: () => find(i.ref) }, i.name))))); }

// ---------- what could break
async function showImpact() {
  const c = G.card; if (!c?.risk) return; const ref = c.ref; const inside = ref.startsWith("n:") && G.map.at !== "" ? G.map.at : G.map.at; G.impact = ref; await load(inside, { show: G.map.nodes.some((n) => n.ref === ref) ? ref : null, push: false, impactOf: ref }); if (!G.map) return;
  G.impact = ref; G.impactName = c.title; impactNote();
}
function impactNote() {
  showSide(); legend(G.map);
  const ref = G.impact, k = G.map.nodes.filter((n) => n.affected).length;
  note(k ? `Red ${town() ? "parts" : "blocks"} could break if you change ${G.impactName}.` : `Nothing in this picture relies on ${G.impactName}.`, h("span.g-note-acts", null, G.map.at ? h("button", { type: "button", onclick: async () => { G.impact = ref; await load("", { impactOf: ref, how: "out" }); G.impact = ref; impactNote(); } }, "See the whole project") : null, h("button", { type: "button", onclick: () => endImpact() }, "Done")), 0, k ? "break" : "");
}
/** In the town map the changed parts are striped, which has to be said once. */
function changesNote() { if (town() && scene && G.map.nodes.some((n) => n.changed)) note("Striped parts changed since you last looked.", null, 0, "change"); else if (el.note.classList.contains("change")) note(null); }
function endImpact(redraw = true) { if (G.impact && isCode(G.map)) G.side = "around"; G.impact = null; note(null); if (scene) { scene.origin = null; for (const b of scene.blocks.values()) { b.n.affected = 0; b.label.querySelector(".affected")?.remove(); } scene.setMode(null); } if (redraw && G.map && !scene?.selected) card(G.map.at); }

// ---------- what changed
async function showChanges(fresh = false) {
  if (G.tour) endTour(); if (G.impact) endImpact(false); G.view = "changes";
  // the editor reads edited files by itself; in the browser, read them now (unchanged files are skipped)
  if (!inWebview && !fresh) { clear(el.panel).append(h("p.muted", null, "Reading the code again…")); try { await api("reindex", {}, {}); } catch (e) { fail(e); return; } if (G.view !== "changes") return; await load(G.map?.at ?? "", { push: false }); }
  const c = await ask({ ask: "changes" }); if (!c || G.view !== "changes") return; G.changes = c; scene?.select(null); scene?.setMode(c.files.length ? "changes" : null); count(c.files.length + c.moreFiles); changesNote();
  const WORD = { new: "new", changed: "changed", removed: "removed" }; const P = clear(el.panel); P.scrollTop = 0; const when = c.since ? new Date(c.since).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : null;
  P.append(h("small.g-kind", null, when ? `Compared with ${when}` : "Changes"), h("h1", null, "What changed"), h("p.g-say", null, c.summary));
  if (!c.files.length) { P.append(h("p.muted", null, "When you or an AI edit the code, the edited files and functions are listed here, with what they can break.")); return; }
  P.append(h("div.g-actions", null, act(".primary", "check", "I have looked at this", reviewed, "Clears this list. The next one starts from now"), act("", "download", "Copy for my AI", (e) => copy(c.ai, e.currentTarget), "Copies the list and asks your AI to check it")));
  const warn = c.files.flatMap((f) => f.units.filter((u) => u.warning).map((u) => ({ f, u }))); const link = (ref, t) => (ref ? h("button.link", { type: "button", onclick: () => find(ref) }, t) : h("b", null, t));
  if (warn.length) P.append(h("section.g-risk.many", null, h("h2", null, "Check these first"), h("ul", null, ...warn.slice(0, 12).map(({ f, u }) => h("li", null, link(u.ref ?? f.ref, u.name), h("span", null, u.warning))))));
  if (c.reaches.length) P.append(section("Not changed, but uses changed code", c.reaches, c.moreReaches, true));
  for (const f of c.files) P.append(h("details.g-sec.g-file", c.files.length <= 6 ? { open: true } : null, h("summary", null, h("span", null, f.path), h("small." + f.change, null, WORD[f.change])), h("ul", null, f.ref ? h("li", null, link(f.ref, "Show this file"), h("span", null, (f.size || "Only blank lines or settings that are not shown") + (f.approximate ? " (about)" : ""))) : null, ...f.units.slice(0, 30).map((u) => h("li", null, link(u.ref, u.name), h("span", null, u.text + (u.reach ? `. ${fmtInt(u.reach)} other ${u.reach === 1 ? "place" : "places"} could be affected` : "")))), f.units.length > 30 ? h("li.muted", null, `and ${fmtInt(f.units.length - 30)} more`) : null)));
  if (c.moreFiles) P.append(h("p.muted", null, `and ${fmtInt(c.moreFiles)} more files`));
}
async function reviewed() {
  let r; try { r = await api("guide.reviewed", {}, { seen: G.changes?.version }); } catch (e) { fail(e); return; }
  if (r.stale) { await load(G.map?.at ?? "", { push: false }); await showChanges(true); note("More code changed after this list was made. Please look at the new list.", null, 6000); return; }
  G.view = "card"; await load(G.map.at, { push: false }); note("Noted. The next list starts from now.", null, 3500); }

// ---------- the tour
async function startTour() { const t = await ask({ ask: "tour" }); if (!t?.steps.length) return; if (G.impact) endImpact(false); G.view = "card"; scene?.setMode(null); if (el.note.classList.contains("change")) note(null); G.tour = t.steps; G.step = 0; el.stage.classList.add("touring"); showStep(); }
function step(d) { if (!G.tour) return; const n = G.step + d; if (n < 0) return; if (n >= G.tour.length) { endTour(); return; } G.step = n; showStep(); }
async function showStep() {
  const s = G.tour[G.step]; const last = G.step === G.tour.length - 1; clear(el.tour).append(h("small", null, `${G.step + 1} of ${G.tour.length}`), h("h2", null, s.title), h("p", null, s.text), h("div", null, h("button.quiet", { type: "button", onclick: endTour }, "Close"), h("span.fill"), h("button", { type: "button", disabled: G.step === 0, onclick: () => step(-1) }, "Back"), h("button.primary", { type: "button", onclick: () => step(1) }, last ? "Done" : "Next"))); el.tour.hidden = false;
  if (G.map?.at !== s.at) await load(s.at, { show: s.select, tour: true }); else await select(s.select); if (!s.select) scene?.fit();
}
function endTour() { G.tour = null; el.tour.hidden = true; el.stage.classList.remove("touring"); prefs.set("tourSeen", true); }
