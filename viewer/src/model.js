// Decodes a compact slice (skein.slice/1) into typed arrays the renderer and layout use, adds "unknown" ghost nodes so
// unresolved edges are drawn (dotted) instead of dropped, and builds the layout input for a scope.
export const FLAG_WALL = 1, FLAG_STUB = 2, FLAG_COLLAPSED = 4, FLAG_GHOST = 8;
export const CONF = ["certain", "probable", "unknown", "structure"];
const SYMBOL_KINDS = new Set(["class", "function", "method", "module_code", "global", "endpoint", "entry_point"]);
export const isSymbolKind = (k) => SYMBOL_KINDS.has(k);

export function decodeSlice(s) {
  const N = s.nodes, base = N.id.length;
  const id = [...N.id], kind = N.kind.map((k) => s.kinds[k]), name = [...N.name], qname = N.qname.map((q, i) => q || N.name[i]);
  const path = N.path.map((p) => (p < 0 ? null : s.paths[p])), lang = N.lang.map((l) => s.langs[l]);
  const line = [...N.line], end = [...N.end], parent = [...N.parent], flags = [...N.flags], fanIn = [...N.fanIn], unk = [...N.unk], weight = [...N.weight];
  const ghostInfo = new Map(); // node index → { src, raws: [{raw, reason, line, kind, edgeId}] }
  const src = [...s.edges.src], dst = [...s.edges.dst], conf = [...s.edges.conf], count = [...s.edges.count], ekind = s.edges.kind.map((k) => s.edgeKinds[k]);
  const addGhost = (srcIdx, label, info) => {
    const g = id.length;
    id.push(`?${id[srcIdx]}|${label}`); kind.push("unknown"); name.push(label); qname.push(label); path.push(path[srcIdx]); lang.push(lang[srcIdx]);
    line.push(info.raws[0]?.line ?? 0); end.push(info.raws[0]?.line ?? 0); parent.push(srcIdx); flags.push(FLAG_GHOST); fanIn.push(0); unk.push(0); weight.push(0);
    ghostInfo.set(g, info);
    src.push(srcIdx); dst.push(g); conf.push(2); count.push(info.count); ekind.push(info.raws[0]?.kind ?? "calls");
    return g;
  };
  if (s.scope === "file") {
    // one ghost per (source, raw target): each unknown edge is visible with its raw text and reason
    const groups = new Map();
    for (const u of s.unknown) { const key = u.src + "\u0000" + u.raw; let g = groups.get(key); if (!g) groups.set(key, g = { src: u.src, raws: [], count: 0 }); g.raws.push(u); g.count++; }
    for (const g of groups.values()) addGhost(g.src, g.raws[0].raw, g);
  } else {
    for (let i = 0; i < base; i++) if (unk[i] > 0) addGhost(i, `${unk[i]} unresolved`, { src: i, raws: [], count: unk[i] });
  }
  // structure lines (not dependencies): folder → child in project scopes, class → member at file scope
  for (let i = 0; i < base; i++) {
    const p = parent[i]; if (p < 0) continue;
    const pk = kind[p], k = kind[i];
    const show = s.scope === "file" ? (pk === "class" || pk === "function" || pk === "method") : (pk === "folder" && (k === "folder" || k === "file" || k === "library_wall"));
    if (show) { src.push(p); dst.push(i); conf.push(3); count.push(1); ekind.push("contains"); }
  }
  // Folder bundles (project scopes): one link per pair of folders (a library wall is its own group), standing for every
  // dependency link between them. Drawn instead of the individual links when a graph is too dense to read (see main.js).
  const bundleFrom = src.length;
  if (s.scope !== "file") {
    const groupOf = new Int32Array(id.length).fill(-1);
    const resolve = (i) => {
      if (groupOf[i] !== -1) return groupOf[i];
      let g = -2;
      if (kind[i] === "library_wall" || flags[i] & FLAG_WALL) g = i;
      else if (kind[i] === "folder") g = i;
      else { const p = parent[i]; g = p >= 0 ? resolve(p) : -2; }
      groupOf[i] = g; return g;
    };
    const agg = new Map();
    for (let e = 0; e < bundleFrom; e++) {
      if (conf[e] > 1) continue;
      const a = resolve(src[e]), b = resolve(dst[e]);
      if (a < 0 || b < 0 || a === b) continue;
      const key = a < b ? a * 1048576 + b : b * 1048576 + a;
      const x = agg.get(key);
      if (x) { x.count += count[e]; if (conf[e] > x.conf) x.conf = conf[e]; x.links++; }
      else agg.set(key, { a: src[e] === a ? a : Math.min(a, b) === a ? a : b, b: a < b ? b : a, count: count[e], conf: conf[e], links: 1 });
    }
    for (const x of agg.values()) { const a = Math.min(x.a, x.b), b = Math.max(x.a, x.b); src.push(a); dst.push(b); conf.push(x.conf); count.push(x.links); ekind.push("bundle"); }
  }
  const n = id.length, m = src.length;
  const G = {
    scope: s.scope, focus: s.focus, notice: s.notice, aggregated: s.aggregated, totals: s.totals, budget: s.budget, coverage: s.coverage,
    layoutLevel: s.layout?.level ?? 1, base, n, m,
    id, kind, name, qname, path, lang, line: Int32Array.from(line), end: Int32Array.from(end), parent: Int32Array.from(parent),
    flags: Uint8Array.from(flags), fanIn: Int32Array.from(fanIn), unk: Int32Array.from(unk), weight: Int32Array.from(weight),
    esrc: Int32Array.from(src), edst: Int32Array.from(dst), econf: Uint8Array.from(conf), ecount: Int32Array.from(count), ekind,
    ghostInfo, index: new Map(), byPath: new Map(), saved: null,
    bundleFrom, ebundle: Uint8Array.from({ length: m }, (_, e) => (e >= bundleFrom ? 1 : 0)), depLinks: 0,
  };
  for (let i = 0; i < n; i++) { G.index.set(id[i], i); const p = path[i]; if (p !== null && !(flags[i] & FLAG_GHOST)) { let l = G.byPath.get(p); if (!l) G.byPath.set(p, l = []); l.push(i); } }
  // adjacency (CSR, undirected, dependency + unknown edges only) for neighbours, inspect and highlight
  const degc = new Int32Array(n + 1);
  for (let e = 0; e < m; e++) if (G.econf[e] !== 3 && !G.ebundle[e]) { degc[G.esrc[e]]++; degc[G.edst[e]]++; }
  for (let e = 0; e < bundleFrom; e++) if (G.econf[e] < 2) G.depLinks++;
  const start = new Int32Array(n + 1); for (let i = 0; i < n; i++) start[i + 1] = start[i] + degc[i];
  const fill = start.slice(0, n), adj = new Int32Array(start[n]), adjE = new Int32Array(start[n]);
  for (let e = 0; e < m; e++) if (G.econf[e] !== 3 && !G.ebundle[e]) { const a = G.esrc[e], b = G.edst[e]; adj[fill[a]] = b; adjE[fill[a]++] = e; adj[fill[b]] = a; adjE[fill[b]++] = e; }
  G.adjStart = start; G.adj = adj; G.adjE = adjE;
  const pos = s.layout?.pos;
  if (pos) { G.saved = new Float32Array(n * 3); G.hasSaved = new Uint8Array(n); for (let i = 0; i < base; i++) if (pos[i * 3] !== null && pos[i * 3] !== undefined) { G.saved[i * 3] = pos[i * 3]; G.saved[i * 3 + 1] = pos[i * 3 + 1]; G.saved[i * 3 + 2] = pos[i * 3 + 2]; G.hasSaved[i] = 1; } }
  G.entryPoints = s.entryPoints ?? null;
  // files below each folder (computed here so every scope has it; the overview's weight says the same)
  G.below = new Int32Array(n);
  for (let i = 0; i < base; i++) if (kind[i] === "file") { let p = G.parent[i]; while (p >= 0) { if (kind[p] === "folder") G.below[p]++; p = G.parent[p]; } }
  for (let i = 0; i < base; i++) if (kind[i] === "folder" && G.weight[i] > G.below[i]) G.below[i] = G.weight[i];
  G.langsPresent = countBy(G, (i) => (G.flags[i] & (FLAG_GHOST | FLAG_WALL)) || G.kind[i] === "folder" ? null : G.lang[i]);
  G.kindsPresent = countBy(G, (i) => G.kind[i]);
  return G;
}
function countBy(G, f) { const m = new Map(); for (let i = 0; i < G.n; i++) { const k = f(i); if (k !== null && k !== undefined) m.set(k, (m.get(k) ?? 0) + 1); } return [...m.entries()].sort((a, b) => b[1] - a[1]); }

/** Within-file cluster radius from a symbol count; shared by overview and symbols scope so both use one layout. */
export function clusterRadius(w, dims) { return dims === 3 ? 4 + 5.2 * Math.cbrt(w) : 4 + 4.2 * Math.sqrt(w); }

const GOLDEN = Math.PI * (3 - Math.sqrt(5));
function ballPoint(k, m, R, dims, out) {
  if (dims === 3) { const y = 1 - (2 * (k + 0.5)) / m, r = Math.sqrt(Math.max(0, 1 - y * y)), th = GOLDEN * k, rr = R * Math.cbrt((k + 0.5) / m); out[0] = Math.cos(th) * r * rr; out[1] = y * rr; out[2] = Math.sin(th) * r * rr; }
  else { const th = GOLDEN * k, rr = R * Math.sqrt((k + 0.5) / m); out[0] = Math.cos(th) * rr; out[1] = Math.sin(th) * rr; out[2] = 0; }
}

/**
 * Splits nodes into simulated nodes and satellites. In the symbols scope only folders, files and walls are simulated;
 * each symbol sits at a fixed offset inside its file's cluster (classes with their methods around them), so 20,000
 * symbols cost the layout no more than their files. Ghost nodes always ride next to their source.
 */
export function buildLayoutInput(G, dims) {
  const n = G.n;
  const sim = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (G.flags[i] & FLAG_GHOST) continue;
    sim[i] = G.scope === "symbols" ? (isSymbolKind(G.kind[i]) ? 0 : 1) : 1;
  }
  // a symbol with no file ancestor in the slice is simulated itself
  const anchor = new Int32Array(n).fill(-1), off = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) if (!sim[i] && !(G.flags[i] & FLAG_GHOST)) { let p = G.parent[i]; while (p >= 0 && !sim[p]) p = G.parent[p]; if (p < 0) sim[i] = 1; else anchor[i] = p; }
  const simIdx = new Int32Array(n).fill(-1); const simNodes = [];
  for (let i = 0; i < n; i++) if (sim[i]) { simIdx[i] = simNodes.length; simNodes.push(i); }
  const ns = simNodes.length;
  const radius = new Float32Array(ns), charge = new Float32Array(ns), shell = new Float32Array(ns), parent = new Int32Array(ns).fill(-1);
  for (let k = 0; k < ns; k++) {
    const i = simNodes[k], kd = G.kind[i];
    let r = 4;
    if (kd === "folder") r = G.flags[i] & FLAG_COLLAPSED ? 6 + 2 * Math.cbrt(G.weight[i]) : 3;
    else if (kd === "file") r = G.scope === "file" ? 5 : clusterRadius(G.weight[i], dims);
    else if (kd === "library_wall") r = 9;
    else if (kd === "class") r = 6;
    radius[k] = r; charge[k] = 1 + r / 6;
    if (G.flags[i] & (FLAG_WALL | FLAG_STUB)) shell[k] = 1;
    const p = G.parent[i]; if (p >= 0 && sim[p] && !(G.flags[i] & (FLAG_WALL | FLAG_STUB))) parent[k] = simIdx[p];
  }
  // satellite offsets: per anchor, top-level symbols in a filled ball, members in a small ball around their owner
  const byAnchorParent = new Map();
  for (let i = 0; i < n; i++) if (anchor[i] >= 0) { const key = G.parent[i]; let l = byAnchorParent.get(key); if (!l) byAnchorParent.set(key, l = []); l.push(i); }
  const tmp = [0, 0, 0];
  const placeChildren = (p, R, ox, oy, oz) => {
    const list = byAnchorParent.get(p); if (!list) return;
    list.sort((a, b) => G.line[a] - G.line[b]);
    list.forEach((c, k) => {
      ballPoint(k, list.length, R, dims, tmp);
      off[c * 3] = ox + tmp[0]; off[c * 3 + 1] = oy + tmp[1]; off[c * 3 + 2] = oz + tmp[2];
      const kids = byAnchorParent.get(c)?.length ?? 0;
      if (kids) placeChildren(c, 2.5 + 2.4 * (dims === 3 ? Math.cbrt(kids) : Math.sqrt(kids)), off[c * 3], off[c * 3 + 1], off[c * 3 + 2]);
    });
  };
  for (const i of simNodes) if (byAnchorParent.has(i)) placeChildren(i, Math.max(3, radius[simIdx[i]] * 0.85), 0, 0, 0);
  for (let i = 0; i < n; i++) if (anchor[i] >= 0) anchor[i] = simIdx[anchor[i]];
  // ghosts ride beside their source
  for (let i = 0; i < n; i++) if (G.flags[i] & FLAG_GHOST) {
    const s = G.parent[i]; const h = hash(i);
    const dx = Math.cos(h * 6.283), dy = Math.sin(h * 6.283), dz = dims === 3 ? (hash(i + 3) - 0.5) : 0;
    const L = G.scope === "file" ? 12 : G.scope === "symbols" ? 5 : 9;
    if (sim[s]) { anchor[i] = simIdx[s]; off[i * 3] = dx * L; off[i * 3 + 1] = dy * L; off[i * 3 + 2] = dz * L; }
    else { anchor[i] = anchor[s]; off[i * 3] = off[s * 3] + dx * L; off[i * 3 + 1] = off[s * 3 + 1] + dy * L; off[i * 3 + 2] = off[s * 3 + 2] + dz * L; }
  }
  // links: tree springs + dependency springs between simulated anchors (aggregated)
  const la = [], lb = [], lr = [], ls = [];
  for (let k = 0; k < ns; k++) if (parent[k] >= 0) { la.push(parent[k]); lb.push(k); lr.push(radius[parent[k]] * (G.kind[simNodes[parent[k]]] === "folder" ? 0.5 : 1) + radius[k] + 10); ls.push(0.9); }
  const pairCount = new Map(); const depDeg = new Float32Array(ns);
  const simOf = (i) => (sim[i] ? simIdx[i] : anchor[i]);
  for (let e = 0; e < G.m; e++) {
    if (G.econf[e] >= 2 || G.ebundle[e]) continue;
    const a = simOf(G.esrc[e]), b = simOf(G.edst[e]); if (a < 0 || b < 0 || a === b) continue;
    const key = a < b ? a * ns + b : b * ns + a;
    if (!pairCount.has(key)) { pairCount.set(key, 1); depDeg[a]++; depDeg[b]++; }
  }
  const depLinks = G.scope === "file" ? 0.6 : 0.35;
  let added = 0;
  for (const key of pairCount.keys()) {
    if (added > 250000) break;
    const a = Math.floor(key / ns), b = key % ns;
    const toShell = shell[a] || shell[b]; // walls and stubs stay on the boundary: their springs only set the bearing
    la.push(a); lb.push(b); lr.push(radius[a] + radius[b] + (G.scope === "file" ? 26 : 40)); ls.push(depLinks / Math.max(1, Math.min(depDeg[a], depDeg[b])) * (toShell ? 0.15 : 1)); added++;
  }
  // initial positions from the saved layout
  const pos = new Float32Array(ns * 3), hasPos = new Uint8Array(ns);
  let savedHit = 0;
  if (G.saved) for (let k = 0; k < ns; k++) { const i = simNodes[k]; if (G.hasSaved[i]) { pos[k * 3] = G.saved[i * 3]; pos[k * 3 + 1] = G.saved[i * 3 + 1]; pos[k * 3 + 2] = dims === 3 ? G.saved[i * 3 + 2] : 0; hasPos[k] = 1; savedHit++; } }
  const coverage = ns ? savedHit / ns : 0;
  const alpha = coverage > 0.95 ? (dims === 3 ? 0.04 : 0.25) : coverage > 0.6 ? 0.3 : 1;
  const ticks = coverage > 0.95 ? 80 : ns > 4000 ? 220 : 320; // a saved layout only needs to settle
  const alphaMin = 0.004;
  const L = { n: ns, dims, pos, radius, charge, shell, parent, linkA: Int32Array.from(la), linkB: Int32Array.from(lb), linkRest: Float32Array.from(lr), linkStrength: Float32Array.from(ls), hasPos, alpha, alphaMin, alphaDecay: 1 - Math.pow(alphaMin / Math.max(alpha, alphaMin * 1.01), 1 / ticks) };
  return { L, sim, simIdx, simNodes, anchor, off, savedCoverage: coverage };
}
function hash(i) { let h = (i * 2654435761) >>> 0; h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0; return (h >>> 0) / 4294967296; }

/** Full positions (3 per node) from simulated positions plus satellite offsets. */
export function expandPositions(G, LI, simPos, out) {
  const { simIdx, anchor, off } = LI;
  for (let i = 0; i < G.n; i++) {
    const k = simIdx[i];
    if (k >= 0) { out[i * 3] = simPos[k * 3]; out[i * 3 + 1] = simPos[k * 3 + 1]; out[i * 3 + 2] = simPos[k * 3 + 2]; }
    else { const a = anchor[i]; if (a < 0) continue; out[i * 3] = simPos[a * 3] + off[i * 3]; out[i * 3 + 1] = simPos[a * 3 + 1] + off[i * 3 + 1]; out[i * 3 + 2] = simPos[a * 3 + 2] + off[i * 3 + 2]; }
  }
  return out;
}

/** Undirected neighbourhood within `depth` hops from the seed set (dependency and unknown edges). */
export function neighbourhood(G, seeds, depth) {
  const seen = new Set(seeds); let frontier = [...seeds];
  for (let d = 0; d < depth && frontier.length; d++) {
    const next = [];
    for (const i of frontier) for (let k = G.adjStart[i]; k < G.adjStart[i + 1]; k++) { const j = G.adj[k]; if (!seen.has(j)) { seen.add(j); next.push(j); } }
    frontier = next;
  }
  // keep ghosts of visible nodes and the structural parents so clusters stay readable
  return seen;
}
