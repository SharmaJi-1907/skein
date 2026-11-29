// Level 3: the inside of one unit (function, method or module code), drawn flat as a flowchart (D11).
// buildFlow() turns the engine's level-3 response (see the Level 3 contract) into rows and links; it is pure and tested.
// renderFlow() draws it as SVG with DOM APIs only (CSP-safe; every name and source text goes in through textContent).
import { svg, h, clear } from "./dom.js";

const STEP_KINDS = new Set(["statement", "branch", "loop", "exit"]);
const RAIL_KINDS = new Set(["parameter", "local"]);
const CONF = ["certain", "probable", "unknown"];

/**
 * resp: { level: 3, focus, nodes, edges, steps: { [id]: { calls: [{ edgeId, rawTarget, targetId, confidence }] } }, coverage }
 * Steps are ordered as in the source (line, then column), indented by how many branches and loops enclose them.
 */
export function buildFlow(resp) {
  const unit = resp.focus;
  const nodes = resp.nodes ?? [], edges = resp.edges ?? [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const params = nodes.filter((n) => n.kind === "parameter").sort((a, b) => (a.meta?.position ?? 0) - (b.meta?.position ?? 0) || line(a) - line(b));
  const locals = nodes.filter((n) => n.kind === "local").sort((a, b) => (a.meta?.line ?? line(a)) - (b.meta?.line ?? line(b)) || a.name.localeCompare(b.name));
  // steps: the four step kinds, plus any kind added later that is neither a rail nor the unit itself (drawn as a statement)
  const steps = nodes.filter((n) => n.id !== unit?.id && (STEP_KINDS.has(n.kind) || !RAIL_KINDS.has(n.kind)))
    .sort((a, b) => line(a) - line(b) || (a.meta?.column ?? 0) - (b.meta?.column ?? 0) || endLine(b) - endLine(a));
  const containers = steps.filter((n) => n.kind === "branch" || n.kind === "loop");
  const rows = steps.map((n, row) => {
    let depth = 0;
    for (const c of containers) if (c.id !== n.id && line(c) <= line(n) && endLine(c) >= endLine(n) && (line(c) < line(n) || endLine(c) > endLine(n) || containers.indexOf(c) < containers.indexOf(n))) depth++;
    const calls = (resp.steps?.[n.id]?.calls ?? []).map((c) => ({ ...c, confidence: CONF.includes(c.confidence) ? c.confidence : "unknown" }));
    return { id: n.id, node: n, kind: STEP_KINDS.has(n.kind) ? n.kind : "statement", row, depth, label: n.name ?? "", form: n.meta?.form ?? null, calls };
  });
  const rowOf = new Map(rows.map((r) => [r.id, r]));
  // control flow; the unit is the entry ("start")
  const links = [];
  for (const e of edges) {
    if (e.kind !== "flows_to") continue;
    const from = e.sourceId === unit?.id ? "start" : rowOf.has(e.sourceId) ? e.sourceId : null;
    const to = rowOf.has(e.targetId) ? e.targetId : e.targetId === unit?.id || e.targetId === null ? "end" : null;
    if (!from || !to) continue;
    const label = e.meta?.label ?? "next";
    const back = label === "back" || (from !== "start" && to !== "end" && rowOf.get(to).row <= rowOf.get(from).row);
    links.push({ from, to, label, back });
  }
  // reads and writes per local or parameter, by step row
  const rw = new Map();
  for (const e of edges) {
    if (e.kind !== "reads_local" && e.kind !== "writes_local") continue;
    const r = rowOf.get(e.sourceId), v = byId.get(e.targetId);
    if (!r || !v) continue;
    let m = rw.get(v.id); if (!m) rw.set(v.id, m = new Map());
    const cur = m.get(r.row); const mode = e.kind === "writes_local" ? "w" : "r";
    m.set(r.row, cur && cur !== mode ? "rw" : mode);
  }
  const recursive = unit?.meta?.recursive ?? null;
  return { unit, params, locals, rows, links, rw, recursive, coverage: resp.coverage ?? { status: "unknown", limitations: [] } };
}
const line = (n) => n.anchor?.startLine ?? 0;
const endLine = (n) => n.anchor?.endLine ?? line(n);

// ---------- drawing ----------
const ROW_H = 40, CHIP_H = 22, INDENT = 26, BOX_W = 360, GAP = 18;
const EXIT_TONE = { return: "ok", yield: "ok", throw: "bad", raise: "bad", break: "plain", continue: "plain", goto: "plain" };

/** Draws the flow into `host`. on.select(node), on.call(targetId) and on.open(path, line) are the hooks into the app. */
export function renderFlow(host, flow, on) {
  clear(host);
  const { rows, params, locals, rw, links } = flow;
  const railLeft = params.length ? 170 : 24;
  const lanes = locals.slice(0, 10);
  // vertical placement: each row's height grows with its call chips
  let y = 70; const pos = new Map();
  pos.set("start", { x: railLeft, y: 18, w: BOX_W, hgt: 34 });
  for (const r of rows) {
    const hgt = (r.kind === "branch" ? 36 : 32) + (r.calls.length ? CHIP_H * Math.ceil(r.calls.length / 3) : 0);
    pos.set(r.id, { x: railLeft + r.depth * INDENT, y, w: BOX_W - Math.min(r.depth, 6) * 8, hgt });
    y += hgt + GAP;
  }
  pos.set("end", { x: railLeft, y, w: 120, hgt: 30 });
  const maxDepth = rows.reduce((m, r) => Math.max(m, r.depth), 0);
  const flowRight = railLeft + Math.min(maxDepth, 12) * INDENT + BOX_W + 40;
  const laneX = (k) => flowRight + 20 + k * 34;
  const width = laneX(lanes.length) + (lanes.length ? 30 : 0) + 20, height = y + 60;

  const root = svg("svg", { class: "flow", width, height, viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": "Flowchart" });
  const defs = svg("defs");
  for (const id of ["arrow", "arrow-hl"]) { const m = svg("marker", { id: "flow-" + id, viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" }); m.appendChild(svg("path", { d: "M0 0 10 5 0 10z", class: id === "arrow" ? "fl-arrow" : "fl-arrow hl" })); defs.appendChild(m); }
  root.appendChild(defs);
  const gLinks = svg("g", { class: "fl-links" }), gNodes = svg("g"), gRail = svg("g", { class: "fl-rails" });
  root.append(gRail, gLinks, gNodes);

  // locals: one lane per local, ticks on the rows that read (○) or write (●) it
  lanes.forEach((v, k) => {
    const x = laneX(k);
    gRail.appendChild(svg("line", { x1: x, y1: 60, x2: x, y2: y - GAP, class: "fl-lane" }));
    const t = svg("text", { x, y: 52, class: "fl-lane-name", transform: `rotate(-35 ${x} 52)` }); t.textContent = v.name; gRail.appendChild(t);
    const m = rw.get(v.id); if (!m) return;
    for (const [row, mode] of m) {
      const p = pos.get(rows[row].id), cy = p.y + 16;
      gRail.appendChild(svg("line", { x1: p.x + p.w, y1: cy, x2: x, y2: cy, class: "fl-tie" }));
      gRail.appendChild(svg("circle", { cx: x, cy, r: 4.5, class: "fl-tick " + (mode === "r" ? "read" : mode === "w" ? "write" : "both") }));
    }
  });

  // control flow
  const arrive = new Map();
  for (const l of links) {
    const a = pos.get(l.from), b = pos.get(l.to); if (!a || !b) continue;
    let d;
    if (l.back) { // loop back edge: out of the left side, up, into the loop header's left side
      const xL = Math.min(a.x, b.x) - 14 - (l.from === "start" ? 0 : 6);
      d = `M ${a.x} ${a.y + 16} H ${xL} V ${b.y + 16} H ${b.x}`;
    } else {
      const sx = a.x + 16, sy = a.y + a.hgt, tx = b.x + 16, ty = b.y;
      d = sx === tx ? `M ${sx} ${sy} V ${ty}` : `M ${sx} ${sy} C ${sx} ${sy + 14}, ${tx} ${ty - 14}, ${tx} ${ty}`;
      // the arm's label sits at its arrival end, so two arms leaving one branch never overprint each other
      // several arms into one step (`case A: case B:`) share one label text instead of overprinting
      if (l.label && l.label !== "next" && l.label !== "body" && l.label !== "start") { const a2 = arrive.get(l.to) ?? arrive.set(l.to, { x: tx + 8, y: ty - 5, t: [] }).get(l.to); if (!a2.t.includes(l.label)) a2.t.push(l.label); }
    }
    gLinks.appendChild(svg("path", { d, class: "fl-link" + (l.back ? " back" : ""), "marker-end": "url(#flow-arrow)" }));
  }
  for (const a of arrive.values()) { const t = svg("text", { x: a.x, y: a.y, class: "fl-label" }); t.textContent = a.t.length > 3 ? `${a.t.slice(0, 3).join(" · ")} +${a.t.length - 3}` : a.t.join(" · "); const tt = svg("title"); tt.textContent = a.t.join("\n"); t.appendChild(tt); gLinks.appendChild(t); }

  // the entry (the unit), steps, the end
  const u = flow.unit;
  const start = pos.get("start");
  const entry = svg("g", { class: "fl-node fl-entry", tabindex: 0 });
  entry.appendChild(svg("rect", { x: start.x, y: start.y, width: start.w, height: start.hgt, rx: 17 }));
  const et = svg("text", { x: start.x + 16, y: start.y + 22, class: "fl-text strong" }); et.textContent = "▶ " + (u?.qualifiedName ?? u?.name ?? "unit"); entry.appendChild(et);
  entry.addEventListener("click", () => on.select?.(u));
  gNodes.appendChild(entry);
  for (const r of rows) gNodes.appendChild(stepNode(r, pos.get(r.id), on));
  const end = pos.get("end");
  const eg = svg("g", { class: "fl-node fl-end" });
  eg.appendChild(svg("rect", { x: end.x, y: end.y, width: end.w, height: end.hgt, rx: 15 }));
  const ett = svg("text", { x: end.x + 16, y: end.y + 20, class: "fl-text" }); ett.textContent = "end"; eg.appendChild(ett);
  gNodes.appendChild(eg);

  // parameters on the left rail
  const rail = h("div.fl-params", null, h("div.fl-rail-title", null, "Parameters"), ...(params.length ? params.map((p) => h("div.fl-param", { title: p.meta?.default !== undefined ? `default ${p.meta.default}` : "" },
    h("span.n", null, p.name), p.meta?.type ? h("span.t", null, ": " + p.meta.type) : null, p.meta?.default !== undefined ? h("span.d", null, " = " + p.meta.default) : null,
    rw.get(p.id) ? h("span.uses", null, `${rw.get(p.id).size}×`) : null)) : [h("div.empty", null, "none")]));
  const more = locals.length > lanes.length ? h("div.fl-more", null, `${locals.length - lanes.length} more local(s): ${locals.slice(lanes.length).map((l) => l.name).join(", ")}`) : null;
  // the note naming locals without a lane goes above the chart, not under thousands of pixels of steps
  if (more) host.append(more);
  host.append(h("div.fl-canvas", null, rail, root));
  if (!rows.length) host.append(h("div.fl-more", null, "No steps to show for this unit (see the note above)."));
  return { width, height };
}

function stepNode(r, p, on) {
  const g = svg("g", { class: `fl-node fl-${r.kind}` + (r.kind === "exit" ? " " + (EXIT_TONE[r.form] ?? "plain") : ""), tabindex: 0, role: "button" });
  const top = 32;
  if (r.kind === "branch") { // a hexagon reads as a decision and still fits a line of text
    const x = p.x, w = p.w, yy = p.y, hh = 36;
    g.appendChild(svg("path", { d: `M ${x + 12} ${yy} H ${x + w - 12} L ${x + w} ${yy + hh / 2} L ${x + w - 12} ${yy + hh} H ${x + 12} L ${x} ${yy + hh / 2} Z`, class: "fl-shape" }));
  } else g.appendChild(svg("rect", { x: p.x, y: p.y, width: p.w, height: top, rx: r.kind === "exit" ? 16 : 6, class: "fl-shape" }));
  const badge = { branch: r.form ?? "if", loop: "↻ " + (r.form ?? "loop"), exit: r.form ?? "exit", statement: "" }[r.kind];
  let tx = p.x + 12;
  if (badge) { const b = svg("text", { x: tx, y: p.y + 20, class: "fl-badge" }); b.textContent = badge; g.appendChild(b); tx += Math.min(100, badge.length * 8.5 + 12); } // bold upper-case badge: wider than 7 px per character
  const t = svg("text", { x: tx, y: p.y + 20, class: "fl-text mono" });
  // leave room for the line number at the right edge
  const lnW = String(r.node.anchor?.startLine ?? "").length * 7 + 10;
  t.textContent = fit(r.label, Math.floor((p.w - (tx - p.x) - 12 - lnW) / 7));
  g.appendChild(t);
  const ln = svg("text", { x: p.x + p.w - 8, y: p.y + 20, class: "fl-line", "text-anchor": "end" }); ln.textContent = r.node.anchor?.startLine ?? ""; g.appendChild(ln);
  const tip = svg("title"); tip.textContent = `${r.node.meta?.text ?? r.label}  (line ${r.node.anchor?.startLine ?? "?"})`; g.appendChild(tip);
  g.addEventListener("click", () => on.select?.(r.node, r));
  g.addEventListener("dblclick", () => r.node.anchor && on.open?.(r.node.anchor.path, r.node.anchor.startLine));
  // calls as chips under the step; unresolved callees are always shown (dotted)
  r.calls.forEach((c, k) => {
    const col = k % 3, rowK = Math.floor(k / 3), cw = (p.w - 16) / 3 - 6;
    const cx = p.x + 8 + col * (cw + 6), cy = p.y + top + 4 + rowK * CHIP_H;
    const chip = svg("g", { class: `fl-chip ${c.confidence}` + (c.targetId ? " link" : ""), tabindex: c.targetId ? 0 : -1 });
    chip.appendChild(svg("rect", { x: cx, y: cy, width: cw, height: CHIP_H - 4, rx: 9 }));
    const ct = svg("text", { x: cx + 9, y: cy + 13, class: "fl-chip-text" }); ct.textContent = (c.confidence === "unknown" ? "? " : "→ ") + fit(c.rawTarget ?? "?", Math.floor((cw - 18) / 6.4)); chip.appendChild(ct);
    const tt = svg("title"); tt.textContent = `${c.confidence} call: ${c.rawTarget ?? "?"}${c.targetId ? " · click to go there" : " · target not determined"}`; chip.appendChild(tt);
    if (c.targetId) chip.addEventListener("click", (ev) => { ev.stopPropagation(); on.call?.(c.targetId); });
    g.appendChild(chip);
  });
  return g;
}
const fit = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, Math.max(1, n - 1)) + "…" : s; };
