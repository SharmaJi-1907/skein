// The inside of one function: its steps down one street, in both looks. Every sentence comes from the engine
// (src/application/inside.ts); this file shows them, and marks where the values of a step come from and what relies on it.
import { h, clear, fmtInt } from "./dom.js";
import { icon } from "./icons.js";

const LONG = 60; // more steps than this, and the inner ones start folded
export const words = (say) => say.map((b) => (typeof b === "string" ? b : b.code)).join("");
export const bits = (say) => say.map((b) => (typeof b === "string" ? b : h("code", null, b.code)));

/** Every step in order, each with the steps it is inside of. */
export function flatten(steps, out = [], holders = []) { for (const s of steps) { out.push({ s, holders }); for (const a of s.arms) flatten(a.steps, out, [...holders, s.n]); } return out; }

/**
 * What a step has to do with the others. from: steps (0: what the function is given) that set the values it needs.
 * to: later steps that rely on it, directly or through others; the steps inside a check or a loop rely on it too.
 */
export function relations(data, n) {
  const all = flatten(data.steps); const by = new Map(all.map((x) => [x.s.n, x])); const me = by.get(n); const from = new Map(), to = new Map(); if (!me) return { from, to };
  for (const x of me.s.needs) for (const f of x.from) if (f !== n) from.set(f, [...(from.get(f) ?? []), x.name]);
  const todo = [n], seen = new Set([n]); const reach = (k, names) => { if (k === n) return; if (names) to.set(k, [...new Set([...(to.get(k) ?? []), ...names])]); else if (!to.has(k)) to.set(k, []); if (!seen.has(k)) { seen.add(k); todo.push(k); } };
  while (todo.length) { const at = todo.pop(); for (const v of by.get(at).s.sets) for (const k of v.usedBy) reach(k, at === n ? [v.name] : null); for (const x of all) if (x.holders.includes(at)) reach(x.s.n, null); }
  return { from, to };
}
/** The steps that use what the function is given, and all that relies on those. */
export function relationsOfInput(data, name) { const to = new Map(); for (const k of data.inputs.find((i) => i.name === name)?.usedBy ?? []) { to.set(k, [name]); for (const x of relations(data, k).to.keys()) if (!to.has(x)) to.set(x, []); } return { from: new Map(), to }; }

const SHAPE = { set: "value", run: "job", ask: "check", loop: "loop", try: "check", end: "end", line: "value" };
export class InsideView {
  /** on: { step(n | null), input(name), dive(ref) } */
  constructor(box, on) { this.box = box; this.on = on; this.data = null; this.chosen = null; this.rows = new Map(); this.box.addEventListener("keydown", (e) => this.keys(e)); this.box.addEventListener("click", (e) => { if (!e.target.closest("button, .in-code")) this.choose(null, true); }); }
  show(data) {
    this.data = data; this.chosen = null; this.rows.clear(); this.folds = []; const long = data.total > LONG;
    this.inputs = data.inputs.map((i) => h("button.in-input", { type: "button", title: i.usedBy.length ? `Show the steps that use ${i.name}` : "No step uses this", dataset: { name: i.name }, onclick: () => this.chooseInput(i.name) }, h("code", null, i.name), i.type ? h("small", null, i.type) : null));
    clear(this.box).append(h("div.in-page", null,
      ...data.notes.map((t) => h("p.in-note", null, t)),
      h("div.in-given", null, h("b", null, data.steps.length ? "Starts here" : "Nothing to show"), data.inputs.length ? h("span", null, "You give it") : data.steps.length ? h("span", null, "It needs nothing from you") : null, ...this.inputs),
      this.list(data.steps, 0, long))); this.box.scrollTop = 0;
  }
  list(steps, depth, long) { return h("ol.in-steps", null, ...steps.map((s) => this.row(s, depth, long))); }
  row(s, depth, long) {
    const tags = h("span.in-tags"); const first = s.code.split("\n")[0];
    const head = h("button.in-say", { type: "button", "aria-pressed": "false", dataset: { n: s.n }, onclick: () => this.choose(this.chosen === s.n ? null : s.n) }, h("i.in-n", { "aria-hidden": "true" }, String(s.n)), h("span.in-text", null, h("span", null, ...bits(s.say)), s.comment ? h("em", { title: "Written in the code by its author" }, s.comment) : null, h("span.in-code", null, first + (s.code.includes("\n") ? " …" : ""))), tags);
    const calls = s.calls.map((c) => h("button.in-dive", { type: "button", title: c.ref ? `Go inside ${c.name}` : c.name, disabled: !c.ref, onclick: () => c.ref && this.on.dive(c.ref) }, icon("inside"), h("b", null, c.name), c.sure ? null : h("small", null, "probably"), c.note ? h("span", null, c.note) : null));
    const libs = s.libraries.map((l) => h("span.in-lib", { title: l.note ?? "" }, l.name));
    const li = h(`li.in-step.${SHAPE[s.kind] ?? "value"}` + (s.changed ? ".changed" : ""), null, h("div.in-card", null, head, s.changed ? h("span.g-badge.changed", null, "changed") : null, calls.length || libs.length ? h("div.in-uses", null, ...calls, ...libs) : null)); this.rows.set(s.n, { li, head, tags, s });
    if (s.arms.length) li.append(this.arms(s, depth, long)); return li;
  }
  arms(s, depth, long) {
    const count = (a) => flatten(a.steps).length; const total = s.arms.reduce((n, a) => n + count(a), 0); const side = s.kind === "ask" && s.arms.length > 1 && s.arms.length <= 3 && depth < 2 && s.arms.every((a) => a.steps.every((x) => !x.arms.length) && a.steps.length <= 4);
    const box = h("div.in-arms" + (side ? ".side" : "") + (s.kind === "loop" ? ".again" : ""), null, ...s.arms.map((a, i) => h("section.in-arm", null, a.title || side || (s.kind === "ask" && s.arms.length > 1) ? h("h3", null, ...(a.title ? bits(a.title) : [i === 0 ? "If so" : "Then"])) : null, a.steps.length ? this.list(a.steps, depth + 1, long) : h("p.in-none", null, "Nothing happens"))), s.kind === "loop" ? h("p.in-back", null, icon("reset"), h("span", null, `Then back to step ${s.n} for the next round`)) : null);
    if (!long || total < 5) return box;
    const btn = h("button.in-fold", { type: "button", "aria-expanded": "false", onclick: () => fold(box.hidden) }); const fold = (open) => { box.hidden = !open; btn.setAttribute("aria-expanded", String(open)); btn.textContent = open ? "Hide the steps inside" : `Show the ${fmtInt(total)} steps inside`; }; fold(false); this.folds.push({ box, fold, steps: new Set(s.arms.flatMap((a) => flatten(a.steps).map((x) => x.s.n))), btn }); return h("div.in-folded", null, btn, box);
  }
  /** Select a step: its values' sources and everything that relies on it are marked. */
  choose(n, quiet = false) {
    if (n === null && this.chosen === null && this.input === null) return; if (n !== null && !this.rows.has(n)) return; this.chosen = n; this.input = null; for (const f of this.folds) if (n !== null && f.box.hidden && f.steps.has(n)) f.fold(true);
    this.mark(n === null ? null : relations(this.data, n)); if (n !== null) { const r = this.rows.get(n).head.getBoundingClientRect(), b = this.box.getBoundingClientRect(); if (r.top < b.top + 60 || r.bottom > b.bottom - 20) this.rows.get(n).li.scrollIntoView({ block: "center" }); } if (n !== null || !quiet || this.told) this.on.step(n); this.told = n !== null;
  }
  chooseInput(name) { const same = this.input === name; this.chosen = null; this.input = same ? null : name; this.mark(same ? null : relationsOfInput(this.data, name)); this.on.input(same ? null : name); }
  mark(rel) {
    for (const [n, r] of this.rows) { const on = n === this.chosen, from = rel?.from.get(n), to = rel?.to.get(n); r.li.classList.toggle("on", on); r.head.setAttribute("aria-pressed", String(on)); r.li.classList.toggle("from", !!from); r.li.classList.toggle("to", !!to && !on); clear(r.tags).append(from ? h("span.from", null, "gives it ", h("code", null, from.slice(0, 2).join(", "))) : null, to && !on ? h("span.to", null, ...(to.length ? ["uses ", h("code", null, to.slice(0, 2).join(", "))] : ["relies on it"])) : null); }
    for (const b of this.inputs) { const uses = this.input === b.dataset.name; b.classList.toggle("on", uses); b.classList.toggle("from", !!rel?.from.get(0)?.includes(b.dataset.name)); }
    for (const f of this.folds) { const k = rel ? [...f.steps].filter((n) => rel.to.has(n)).length : 0; f.btn.classList.toggle("to", k > 0 && f.box.hidden); }
  }
  keys(e) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return; const all = [...this.box.querySelectorAll(".in-say")].filter((b) => b.offsetParent); const i = all.indexOf(document.activeElement); const t = all[i < 0 ? 0 : i + (e.key === "ArrowDown" ? 1 : -1)]; if (t) { e.preventDefault(); t.focus(); this.choose(Number(t.dataset.n)); }
  }
}
