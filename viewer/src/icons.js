// Inline SVG icons, drawn here (no icon font, no external asset). UI icons are 16px strokes in currentColor; kind
// icons draw the same silhouettes the 3D scene uses, so the legend matches the graph exactly.
import { svg } from "./dom.js";

const P = (d, extra = {}) => svg("path", { d, ...extra });
const UI = {
  search: () => [svg("circle", { cx: 7, cy: 7, r: 4.5 }), P("M10.5 10.5 14 14")],
  files: () => [P("M4 2.5h5l3 3v8a.5.5 0 0 1-.5.5h-7.5a.5.5 0 0 1-.5-.5v-10.5a.5.5 0 0 1 .5-.5z"), P("M9 2.5v3h3")],
  symbols: () => [svg("circle", { cx: 4, cy: 4.5, r: 1.8 }), svg("circle", { cx: 12, cy: 4.5, r: 1.8 }), svg("circle", { cx: 8, cy: 12, r: 1.8 }), P("M5.6 5.6 7 10.4M10.4 5.6 9 10.4M5.8 4.5h4.4")],
  cube: () => [P("M8 1.8 13.5 5v6L8 14.2 2.5 11V5z"), P("M2.5 5 8 8.2 13.5 5M8 8.2v6")],
  flat: () => [svg("rect", { x: 2.5, y: 2.5, width: 11, height: 11, rx: 1.5 }), P("M2.5 8h11M8 2.5v11")],
  map: () => [P("M2 4 6 2.5l4 1.5 4-1.5V12l-4 1.5L6 12l-4 1.5z"), P("M6 2.5V12M10 4v9.5")],
  library: () => [P("M2.8 2.5h3v11h-3zM5.8 2.5h3v11h-3zM9.2 3.6l2.7-.8 2.6 10-2.7.8z")],
  fit: () => [P("M2.5 6V3a.5.5 0 0 1 .5-.5h3M10 2.5h3a.5.5 0 0 1 .5.5v3M13.5 10v3a.5.5 0 0 1-.5.5h-3M6 13.5H3a.5.5 0 0 1-.5-.5v-3"), svg("circle", { cx: 8, cy: 8, r: 2 })],
  filter: () => [P("M2.5 3.5h11l-4.2 5v4.3l-2.6 1.2v-5.5z")],
  panel: () => [svg("rect", { x: 2, y: 2.5, width: 12, height: 11, rx: 1.5 }), P("M10 2.5v11")],
  more: () => [svg("circle", { cx: 3.5, cy: 8, r: 0.9, fill: "currentColor" }), svg("circle", { cx: 8, cy: 8, r: 0.9, fill: "currentColor" }), svg("circle", { cx: 12.5, cy: 8, r: 0.9, fill: "currentColor" })],
  sun: () => [svg("circle", { cx: 8, cy: 8, r: 2.8 }), P("M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1")],
  moon: () => [P("M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z")],
  monitor: () => [svg("rect", { x: 2, y: 3, width: 12, height: 8, rx: 1 }), P("M6 14h4M8 11v3")],
  refresh: () => [P("M13 8a5 5 0 1 1-1.5-3.6"), P("M13 2.5v3h-3")],
  keyboard: () => [svg("rect", { x: 1.5, y: 4, width: 13, height: 8.5, rx: 1.5 }), P("M4 7h1M7 7h1M10 7h2M4 9.8h8")],
  download: () => [P("M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10")],
  close: () => [P("M4 4l8 8M12 4l-8 8")],
  hide: () => [P("M2 8s2.2-4 6-4 6 4 6 4-2.2 4-6 4-6-4-6-4z"), svg("circle", { cx: 8, cy: 8, r: 1.8 }), P("M3 13 13 3")],
  pin: () => [P("M9.5 2.5 13.5 6.5 11 7.5 8.5 10l.5 2.5-1 1-5-5 1-1 2.5.5L9 5.5z"), P("M5 11 2.5 13.5")],
  expand: () => [svg("rect", { x: 2.5, y: 2.5, width: 11, height: 11, rx: 2 }), P("M8 5.5v5M5.5 8h5")],
  collapse: () => [svg("rect", { x: 2.5, y: 2.5, width: 11, height: 11, rx: 2 }), P("M5.5 8h5")],
  focus: () => [svg("circle", { cx: 8, cy: 8, r: 2.2 }), P("M8 1.5v2.5M8 12v2.5M1.5 8H4M12 8h2.5")],
  inside: () => [svg("rect", { x: 2, y: 2, width: 12, height: 12, rx: 2 }), P("M5 5.5h3M5 8h6M5 10.5h4")],
  breaks: () => [P("M8 2 14 13H2z"), P("M8 6.5v3M8 11.3v.2")],
  deps: () => [P("M3 8h8M8.5 5 11.5 8 8.5 11"), P("M13.5 3.5v9")],
  inspect: () => [svg("circle", { cx: 8, cy: 8, r: 5.5 }), svg("circle", { cx: 8, cy: 8, r: 1.5, fill: "currentColor" })],
  open: () => [P("M9 2.5h4.5V7M13.5 2.5 7.5 8.5M11.5 9.5v3.5a.5.5 0 0 1-.5.5H3a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5h3.5")],
  reset: () => [P("M3 8a5 5 0 1 0 1.5-3.6"), P("M3 2.5v3h3")],
  chevron: () => [P("M5 6.5 8 9.5l3-3")],
  check: () => [P("M3.5 8.5 6.5 11.5 12.5 4.5")],
};
/** <svg> for a UI icon (16px, stroked, currentColor). */
export function icon(name, size = 16) {
  const s = svg("svg", { viewBox: "0 0 16 16", width: size, height: size, fill: "none", stroke: "currentColor", "stroke-width": 1.4, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false", class: "ic" });
  for (const el of (UI[name] ?? UI.more)()) s.appendChild(el);
  return s;
}

// Kind silhouettes (24px). Fill = the kind's colour; a darker stroke gives the facets so they read in greyscale too.
const KIND = {
  folder: () => [P("M3 14.5 7 11h10l4 3.5-4 3.5H7z", { "fill-opacity": 0.55 }), P("M3 14.5v1.5l4 3.5h10l4-3.5v-1.5", { fill: "none" })],
  file: () => [svg("rect", { x: 6, y: 3.5, width: 12, height: 17, rx: 3 }), P("M9.5 8.5h5M9.5 12h5M9.5 15.5h3", { fill: "none" })],
  library_wall: () => [P("M9 3.5 15 6v14.5l-6-2.5z"), P("M15 6l2.5-1.5v14.5L15 20.5", { "fill-opacity": 0.6 })],
  class: () => [P("M12 2.8 20.6 9l-3.3 10.1H6.7L3.4 9z"), P("M12 7.4 16 10.3l-1.5 4.7h-5L8 10.3zM12 2.8v4.6M20.6 9 16 10.3M17.3 19.1l-2.8-4.1M6.7 19.1l2.8-4.1M3.4 9 8 10.3", { fill: "none" })],
  function: () => [svg("circle", { cx: 12, cy: 12, r: 7.5 }), P("M8.5 9.5a4.5 4.5 0 0 1 3.5-2", { fill: "none", "stroke-opacity": 0.55 })],
  method: () => [svg("rect", { x: 8.5, y: 4, width: 7, height: 16, rx: 3.5 })],
  module_code: () => [svg("ellipse", { cx: 12, cy: 15, rx: 8, ry: 3 }), P("M4 9.5v5.5M20 9.5v5.5", { fill: "none" }), svg("ellipse", { cx: 12, cy: 9.5, rx: 8, ry: 3 })],
  global: () => [P("M12 3.5 18.5 12 12 20.5 5.5 12z"), P("M5.5 12h13M12 3.5 10 12l2 8.5", { fill: "none" })],
  endpoint: () => [P("M12 3.5 19 19H5z")],
  entry_point: () => [svg("circle", { cx: 12, cy: 12, r: 5 }), svg("ellipse", { cx: 12, cy: 12, rx: 9.5, ry: 3.5, fill: "none" })],
  unknown: () => [svg("circle", { cx: 12, cy: 12, r: 6.5, fill: "none", "stroke-width": 3 })],
  entry: () => [svg("ellipse", { cx: 12, cy: 12, rx: 9.5, ry: 4, fill: "none", "stroke-width": 2 })],
};
export function kindIcon(kind, color, size = 18) {
  const s = svg("svg", { viewBox: "0 0 24 24", width: size, height: size, fill: color, stroke: "var(--shape-edge)", "stroke-width": 1.1, "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false", class: "kind-ic" });
  if (kind === "unknown") s.setAttribute("stroke", color);
  if (kind === "entry") s.setAttribute("stroke", color);
  for (const el of (KIND[kind] ?? KIND.function)()) s.appendChild(el);
  return s;
}

/** Fills every element carrying data-icon="name" with that icon (static markup stays free of SVG noise). */
export function hydrateIcons(root = document) {
  for (const el of root.querySelectorAll("[data-icon]")) { if (el.querySelector(":scope > svg.ic")) continue; el.prepend(icon(el.dataset.icon)); }
}
