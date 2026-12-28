// The town map's plan: which plot each part gets and which way the streets run. Pure, so tests can check it.
// Every column shares the same rows. The ground between rows and between columns is therefore always free, and a street
// that keeps to it can never run through somebody's plot.
export const PLOT_W = 11, PLOT_D = 8.5, STEP_X = 18, STEP_Z = 23, LIBRARY_R = 3.7;
const ROWS = 4, GAP = STEP_X / 2, APART = 6, EDGE = 9.5, HEAD = 11, FOOT = 11.5;

/**
 * nodes, links: a guide map. Returns where each part stands ({ x, z } its middle, c its column) and the districts
 * around them, left to right: who uses this place, the place itself, what it uses, code made by others; below them the
 * quiet ones (tests, settings).
 */
export function townPlan(nodes, links) {
  const main = nodes.filter((n) => !n.quiet), quiet = nodes.filter((n) => n.quiet);
  const near = new Map(); const meet = (a, b) => (near.get(a) ?? near.set(a, []).get(a)).push(b); for (const l of links) { meet(l.from, l.to); meet(l.to, l.from); }
  const groups = []; // one per district and layer
  for (const place of ["before", "inner", "after", "library"]) {
    const here = main.filter((n) => (n.place ?? "inner") === place);
    for (const layer of [...new Set(here.map((n) => n.layer))].sort((a, b) => a - b)) groups.push({ place, list: here.filter((n) => n.layer === layer) });
  }
  // linked parts end up in neighbouring rows
  const rank = new Map(); const settle = (g) => g.list.forEach((n, i) => rank.set(n.ref, (i + 0.5) / g.list.length)); groups.forEach(settle);
  for (let pass = 0; pass < 6; pass++) for (const g of pass % 2 ? [...groups].reverse() : groups) {
    const score = new Map(g.list.map((n) => { const xs = (near.get(n.ref) ?? []).filter((r) => rank.has(r)).map((r) => rank.get(r)); return [n.ref, xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : rank.get(n.ref)]; }));
    g.list.sort((a, b) => score.get(a.ref) - score.get(b.ref)); settle(g);
  }
  for (const g of groups) { g.wide = Math.ceil(g.list.length / ROWS); g.rows = Math.ceil(g.list.length / g.wide); }
  const rows = Math.max(1, ...groups.map((g) => g.rows));
  const pos = new Map(), cols = [], districts = []; let x = 0, last = null;
  for (const g of groups) {
    if (last && g.place !== last.id) x += APART; if (g.place !== last?.id) { last = { id: g.place, x0: x - EDGE, x1: x + EDGE, z0: -PLOT_D / 2 - HEAD, z1: (rows - 1) * STEP_Z + PLOT_D / 2 + FOOT }; districts.push(last); }
    const first = cols.length, top = Math.floor((rows - g.rows) / 2); for (let i = 0; i < g.wide; i++) { cols.push(x); last.x1 = x + EDGE; x += STEP_X; }
    g.list.forEach((n, i) => { const c = first + (i % g.wide), r = top + Math.floor(i / g.wide); pos.set(n.ref, { x: cols[c], z: r * STEP_Z, c }); });
  }
  if (quiet.length) {
    const z = groups.length ? rows * STEP_Z + 9 : 0; quiet.forEach((n, i) => { while (cols.length <= i) { cols.push(x); x += STEP_X; } pos.set(n.ref, { x: cols[i], z, c: i }); });
    districts.push({ id: "quiet", x0: cols[0] - EDGE, x1: cols[quiet.length - 1] + EDGE, z0: z - PLOT_D / 2 - 9, z1: z + PLOT_D / 2 + FOOT });
  }
  return { pos, districts };
}

/**
 * The way from one plot to another, as corner points on the ground: out of its side, along the gap between columns, along
 * the lane behind the other one's row, into its side. shift moves it sideways, so that two streets can run next to each other.
 */
export function street(plan, from, to, shift = 0, half = { from: PLOT_W / 2, to: PLOT_W / 2 }) {
  const a = plan.pos.get(from), b = plan.pos.get(to); const out = b.c >= a.c ? 1 : -1, into = b.c > a.c ? -1 : 1;
  const x1 = a.x + out * GAP + shift, end = b.x + into * (half.to + 0.5), za = a.z + shift, zb = b.z + shift; const start = [a.x + out * half.from, za];
  if (Math.abs(b.c - a.c) <= 1) return Math.abs(za - zb) < 0.01 ? [start, [end, zb]] : [start, [x1, za], [x1, zb], [end, zb]];
  const x2 = b.x + into * GAP + shift, lane = b.z - PLOT_D / 2 - 2.6 + shift;
  return [start, [x1, za], [x1, lane], [x2, lane], [x2, zb], [end, zb]];
}

/** Rounds the corners of a street. */
export function rounded(pts, r = 2) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const [a, b, c] = [pts[i - 1], pts[i], pts[i + 1]]; const d1 = Math.hypot(b[0] - a[0], b[1] - a[1]), d2 = Math.hypot(c[0] - b[0], c[1] - b[1]), k = Math.min(r, d1 / 2, d2 / 2); if (k < 0.05) { out.push(b); continue; }
    const s = [b[0] + ((a[0] - b[0]) / d1) * k, b[1] + ((a[1] - b[1]) / d1) * k], e = [b[0] + ((c[0] - b[0]) / d2) * k, b[1] + ((c[1] - b[1]) / d2) * k];
    for (let j = 0; j <= 6; j++) { const t = j / 6, u = 1 - t; out.push([u * u * s[0] + 2 * t * u * b[0] + t * t * e[0], u * u * s[1] + 2 * t * u * b[1] + t * t * e[1]]); }
  }
  out.push(pts[pts.length - 1]); return out;
}

/** The same guide map without code made by others. What was selected there is no longer selected. */
export function withoutLibraries(map) {
  const gone = new Set(map.nodes.filter((n) => n.place === "library").map((n) => n.ref)); if (!gone.size) return map;
  return { ...map, nodes: map.nodes.filter((n) => !gone.has(n.ref)), links: map.links.filter((l) => !gone.has(l.from) && !gone.has(l.to)), select: gone.has(map.select) ? null : map.select };
}
