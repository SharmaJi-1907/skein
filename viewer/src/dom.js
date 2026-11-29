// DOM helpers. Everything shown comes from the analysed project and is untrusted: text goes in through textContent and
// attributes through setAttribute, never through innerHTML. No inline handlers.
export const $ = (s, root = document) => root.querySelector(s);
export const $$ = (s, root = document) => [...root.querySelectorAll(s)];

/** h("div.a.b", { title, onclick, dataset }, ...children) — children may be strings (as text), nodes, arrays, null. */
export function h(tag, props, ...children) {
  const [name, ...classes] = tag.split(".");
  const el = document.createElement(name || "div");
  if (classes.length) el.className = classes.join(" ");
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className += (el.className ? " " : "") + v;
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k === "style") Object.assign(el.style, v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "text") el.textContent = String(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  append(el, children);
  return el;
}
function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else if (c instanceof Node) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  }
}
export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
export function svg(tag, attrs = {}, ...children) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const c of children) if (c) el.appendChild(c);
  return el;
}
/** A short line sample in the confidence's line style (solid / dashed / dotted), for legends and lists. */
export function lineSample(conf, w = 26) {
  const dash = conf === "probable" ? "6 4" : conf === "unknown" ? "1.5 3" : conf === "structure" ? "" : "";
  const line = svg("line", { x1: 1, y1: 5, x2: w - 1, y2: 5, class: "ls ls-" + conf, "stroke-width": conf === "unknown" ? 2 : 1.6, "stroke-linecap": conf === "unknown" ? "round" : "butt", ...(dash ? { "stroke-dasharray": dash } : {}) });
  const s = svg("svg", { width: w, height: 10, viewBox: `0 0 ${w} 10`, class: "line-sample", "aria-hidden": "true" }, line);
  return s;
}
export function fmtInt(n) { return Number(n).toLocaleString("en-US"); }
export function shorten(s, max) { s = String(s ?? ""); return s.length > max ? s.slice(0, max - 1) + "…" : s; }
