// Force layout core. Pure functions over typed arrays; runs inside the Blob worker, or on the main thread in time slices
// when a worker cannot be created. Barnes-Hut repulsion (octree, or quadtree when dims = 2), springs for tree and
// dependency links, a radial shell for boundary nodes (library walls, links leaving a file), and centring.
// Deterministic: the same input gives the same output (no Math.random).

/** @typedef {{ n:number, dims:2|3, pos:Float32Array, radius:Float32Array, charge:Float32Array, shell:Float32Array,
 *   parent:Int32Array, linkA:Int32Array, linkB:Int32Array, linkRest:Float32Array, linkStrength:Float32Array,
 *   hasPos:Uint8Array, alpha:number, alphaMin:number, alphaDecay:number }} LayoutInput */

function hash32(i) { let h = (i + 0x9e3779b9) | 0; h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; }

/** Place nodes without a saved position: children on a Fibonacci shell (or ring) around their parent. */
export function initialPlacement(L) {
  const { n, dims, pos, parent, radius, hasPos } = L;
  const kids = new Map();
  const roots = [];
  for (let i = 0; i < n; i++) { const p = parent[i]; if (p >= 0) { let k = kids.get(p); if (!k) kids.set(p, k = []); k.push(i); } else roots.push(i); }
  const golden = Math.PI * (3 - Math.sqrt(5));
  const placeAround = (cx, cy, cz, list, baseR) => {
    let acc = 0; for (const c of list) acc += dims === 3 ? Math.pow(radius[c] * 2 + 6, 3) : Math.pow(radius[c] * 2 + 6, 2);
    const R = baseR + (dims === 3 ? Math.cbrt(acc) * 0.9 : Math.sqrt(acc) * 0.75) + 4;
    list.forEach((c, k) => {
      if (hasPos[c]) return;
      const m = list.length;
      if (dims === 3) {
        const y = 1 - (2 * (k + 0.5)) / m, r = Math.sqrt(Math.max(0, 1 - y * y)), th = golden * k;
        const jitter = 0.85 + 0.3 * hash32(c);
        pos[c * 3] = cx + Math.cos(th) * r * R * jitter; pos[c * 3 + 1] = cy + y * R * jitter; pos[c * 3 + 2] = cz + Math.sin(th) * r * R * jitter;
      } else {
        const th = golden * k, rr = R * Math.sqrt((k + 0.5) / m) * (0.85 + 0.3 * hash32(c));
        pos[c * 3] = cx + Math.cos(th) * rr; pos[c * 3 + 1] = cy + Math.sin(th) * rr; pos[c * 3 + 2] = 0;
      }
      hasPos[c] = 1;
    });
  };
  // roots: the first sits at the origin, others on a ring around it
  const unplacedRoots = roots.filter((r) => !hasPos[r]);
  if (unplacedRoots.length) {
    const first = unplacedRoots[0];
    if (!hasPos[first]) { pos[first * 3] = 0; pos[first * 3 + 1] = 0; pos[first * 3 + 2] = 0; hasPos[first] = 1; }
    placeAround(0, 0, 0, unplacedRoots.slice(1), 30);
  }
  const queue = [...roots];
  while (queue.length) {
    const p = queue.shift();
    const list = kids.get(p); if (!list) continue;
    placeAround(pos[p * 3], pos[p * 3 + 1], pos[p * 3 + 2], list, radius[p]);
    for (const c of list) queue.push(c);
  }
  for (let i = 0; i < n; i++) if (!hasPos[i]) { pos[i * 3] = (hash32(i) - 0.5) * 200; pos[i * 3 + 1] = (hash32(i + 7) - 0.5) * 200; pos[i * 3 + 2] = dims === 3 ? (hash32(i + 13) - 0.5) * 200 : 0; hasPos[i] = 1; }
}

/** Mutable simulation state built once per layout. */
export function createSim(L) {
  const n = L.n;
  const vel = new Float32Array(n * 3);
  const deg = new Float32Array(n);
  for (let k = 0; k < L.linkA.length; k++) { deg[L.linkA[k]]++; deg[L.linkB[k]]++; }
  const cap = Math.max(64, n * 4 * (L.dims === 3 ? 2 : 1) + 64);
  return {
    L, vel, deg, alpha: L.alpha, ticks: 0, shellR: 0,
    // tree storage (flat arrays, reallocated when too small)
    cap, child: new Int32Array(cap * 8), point: new Int32Array(cap), next: new Int32Array(n),
    mass: new Float32Array(cap), mx: new Float32Array(cap), my: new Float32Array(cap), mz: new Float32Array(cap), size: new Float32Array(cap),
    ccx: new Float32Array(cap), ccy: new Float32Array(cap), ccz: new Float32Array(cap), maxR: new Float32Array(cap),
  };
}

function growTree(S, need) {
  if (need <= S.cap) return;
  const cap = Math.ceil(need * 1.5);
  const grow = (a, k = 1) => { const b = new a.constructor(cap * k); b.set(a); return b; };
  S.child = grow(S.child, 8); S.point = grow(S.point); S.mass = grow(S.mass); S.mx = grow(S.mx); S.my = grow(S.my); S.mz = grow(S.mz);
  S.size = grow(S.size); S.ccx = grow(S.ccx); S.ccy = grow(S.ccy); S.ccz = grow(S.ccz); S.maxR = grow(S.maxR); S.cap = cap;
}

function buildTree(S) {
  const { n, dims, pos, charge, radius } = S.L;
  const octs = dims === 3 ? 8 : 4;
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) { const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; if (z < minZ) minZ = z; if (z > maxZ) maxZ = z; }
  const half = Math.max(maxX - minX, maxY - minY, dims === 3 ? maxZ - minZ : 0) / 2 + 1;
  let cells = 1;
  S.child.fill(-1, 0, 8); S.point[0] = -1; S.ccx[0] = (minX + maxX) / 2; S.ccy[0] = (minY + maxY) / 2; S.ccz[0] = dims === 3 ? (minZ + maxZ) / 2 : 0; S.size[0] = half;
  for (let i = 0; i < n; i++) {
    S.next[i] = -1;
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    let c = 0, depth = 0;
    for (;;) {
      const hasKids = S.child[c * 8] !== -1 || S.child[c * 8 + 1] !== -1 || S.point[c] === -2;
      if (!hasKids && S.point[c] === -1) { S.point[c] = i; break; }
      if (!hasKids) {
        // leaf holding a point: chain when too deep or coincident, else split
        const j = S.point[c];
        if (depth > 40 || (Math.abs(pos[j * 3] - x) < 1e-3 && Math.abs(pos[j * 3 + 1] - y) < 1e-3 && Math.abs(pos[j * 3 + 2] - z) < 1e-3)) { S.next[i] = S.next[j]; S.next[j] = i; break; }
        growTree(S, cells + octs + 1);
        const base = cells; cells += octs;
        for (let o = 0; o < octs; o++) { const b = base + o; S.point[b] = -1; for (let q = 0; q < 8; q++) S.child[b * 8 + q] = -1; const h = S.size[c] / 2; S.size[b] = h; S.ccx[b] = S.ccx[c] + (o & 1 ? h : -h); S.ccy[b] = S.ccy[c] + (o & 2 ? h : -h); S.ccz[b] = dims === 3 ? S.ccz[c] + (o & 4 ? h : -h) : 0; S.child[c * 8 + o] = b; }
        S.point[c] = -2;
        const oj = (pos[j * 3] > S.ccx[c] ? 1 : 0) | (pos[j * 3 + 1] > S.ccy[c] ? 2 : 0) | (dims === 3 && pos[j * 3 + 2] > S.ccz[c] ? 4 : 0);
        S.point[S.child[c * 8 + oj]] = j;
      }
      const o = (x > S.ccx[c] ? 1 : 0) | (y > S.ccy[c] ? 2 : 0) | (dims === 3 && z > S.ccz[c] ? 4 : 0);
      c = S.child[c * 8 + o]; depth++;
    }
  }
  // bottom-up masses (children are always allocated after their parent)
  for (let c = cells - 1; c >= 0; c--) {
    let m = 0, x = 0, y = 0, z = 0, mr = 0;
    if (S.point[c] >= 0) { for (let p = S.point[c]; p !== -1; p = S.next[p]) { const q = charge[p]; m += q; x += pos[p * 3] * q; y += pos[p * 3 + 1] * q; z += pos[p * 3 + 2] * q; if (radius[p] > mr) mr = radius[p]; } }
    else if (S.point[c] === -2) { for (let o = 0; o < octs; o++) { const b = S.child[c * 8 + o]; if (b < 0 || S.mass[b] === 0) continue; const q = S.mass[b]; m += q; x += S.mx[b] * q; y += S.my[b] * q; z += S.mz[b] * q; if (S.maxR[b] > mr) mr = S.maxR[b]; } }
    S.mass[c] = m; S.maxR[c] = mr;
    if (m > 0) { S.mx[c] = x / m; S.my[c] = y / m; S.mz[c] = z / m; }
  }
  return cells;
}

const STACK = new Int32Array(4096);

/** One simulation step. Returns false once alpha has cooled below alphaMin. */
export function tick(S) {
  const L = S.L, { n, dims, pos, radius, charge, shell } = L, vel = S.vel;
  const alpha = S.alpha;
  const octs = dims === 3 ? 8 : 4;
  buildTree(S);
  const theta2 = 0.81; // theta 0.9
  const K = 18 * alpha;
  for (let i = 0; i < n; i++) {
    const xi = pos[i * 3], yi = pos[i * 3 + 1], zi = pos[i * 3 + 2], ri = radius[i], qi = charge[i];
    let fx = 0, fy = 0, fz = 0, sp = 0;
    STACK[sp++] = 0;
    while (sp > 0) {
      const c = STACK[--sp];
      if (S.mass[c] === 0) continue;
      let dx = xi - S.mx[c], dy = yi - S.my[c], dz = zi - S.mz[c];
      let d2 = dx * dx + dy * dy + dz * dz;
      const w = S.size[c] * 2;
      if (S.point[c] === -2 && w * w / (d2 + 1e-6) > theta2) { for (let o = 0; o < octs; o++) { const b = S.child[c * 8 + o]; if (b >= 0 && sp < STACK.length) STACK[sp++] = b; } continue; }
      if (S.point[c] === -2) { // far cell: approximate
        const d = Math.sqrt(d2) || 1; const f = K * qi * S.mass[c] / Math.max(d, 1);
        fx += dx / d * f; fy += dy / d * f; fz += dz / d * f; continue;
      }
      for (let j = S.point[c]; j !== -1; j = S.next[j]) {
        if (j === i) continue;
        dx = xi - pos[j * 3]; dy = yi - pos[j * 3 + 1]; dz = zi - pos[j * 3 + 2];
        d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < 1e-4) { dx = hash32(i * 31 + j) - 0.5; dy = hash32(j * 17 + i) - 0.5; dz = dims === 3 ? hash32(i + j) - 0.5 : 0; d2 = dx * dx + dy * dy + dz * dz + 1e-4; }
        const d = Math.sqrt(d2);
        let f = K * qi * charge[j] / Math.max(d, 1);
        const minD = ri + radius[j] + 2;
        if (d < minD) f += (minD - d) * 0.5 * Math.max(alpha, 0.05) * 4; // collision: clusters do not overlap
        fx += dx / d * f; fy += dy / d * f; fz += dz / d * f;
      }
    }
    vel[i * 3] += fx / qi; vel[i * 3 + 1] += fy / qi; if (dims === 3) vel[i * 3 + 2] += fz / qi;
  }
  // springs
  const { linkA, linkB, linkRest, linkStrength } = L;
  for (let k = 0; k < linkA.length; k++) {
    const a = linkA[k], b = linkB[k];
    let dx = pos[b * 3] + vel[b * 3] - pos[a * 3] - vel[a * 3], dy = pos[b * 3 + 1] + vel[b * 3 + 1] - pos[a * 3 + 1] - vel[a * 3 + 1], dz = pos[b * 3 + 2] + vel[b * 3 + 2] - pos[a * 3 + 2] - vel[a * 3 + 2];
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-3;
    const s = (d - linkRest[k]) / d * alpha * linkStrength[k];
    dx *= s; dy *= s; dz *= s;
    const bias = S.deg[a] / (S.deg[a] + S.deg[b]);
    vel[b * 3] -= dx * bias; vel[b * 3 + 1] -= dy * bias; vel[b * 3 + 2] -= dz * bias;
    vel[a * 3] += dx * (1 - bias); vel[a * 3 + 1] += dy * (1 - bias); vel[a * 3 + 2] += dz * (1 - bias);
  }
  // shell for boundary nodes, gentle gravity for the rest
  if (S.ticks % 10 === 0) {
    let maxR = 0; for (let i = 0; i < n; i++) if (!shell[i]) { const r = Math.hypot(pos[i * 3], pos[i * 3 + 2]) + radius[i]; if (r > maxR) maxR = r; }
    S.shellR = maxR * 1.06 + 18;
  }
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    if (shell[i]) {
      // boundary nodes (library walls, links leaving a file) ride a horizontal ring around the graph
      const r = Math.hypot(x, z) || 1; const k = (S.shellR * shell[i] - r) / r * alpha * 0.3;
      vel[i * 3] += x * k; vel[i * 3 + 2] += z * k; vel[i * 3 + 1] -= y * 0.2;
    }
    else { const g = 0.004 * alpha; vel[i * 3] -= x * g; vel[i * 3 + 1] -= y * g; vel[i * 3 + 2] -= z * g; }
  }
  // integrate (pinned nodes stay where the user put them)
  const fixed = L.fixed; let anyFixed = false;
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < n; i++) {
    if (fixed && fixed[i]) { vel[i * 3] = vel[i * 3 + 1] = vel[i * 3 + 2] = 0; anyFixed = true; cx += pos[i * 3]; cy += pos[i * 3 + 1]; cz += pos[i * 3 + 2]; continue; }
    for (let a = 0; a < 3; a++) { let v = vel[i * 3 + a] * 0.6; if (v > 80) v = 80; else if (v < -80) v = -80; vel[i * 3 + a] = v; pos[i * 3 + a] += v; }
    if (dims !== 3) pos[i * 3 + 2] = 0;
    cx += pos[i * 3]; cy += pos[i * 3 + 1]; cz += pos[i * 3 + 2];
  }
  cx /= n || 1; cy /= n || 1; cz /= n || 1;
  if (!anyFixed) for (let i = 0; i < n; i++) { pos[i * 3] -= cx; pos[i * 3 + 1] -= cy; pos[i * 3 + 2] -= cz; } // re-centre unless something is pinned
  S.ticks++;
  S.alpha += (0 - S.alpha) * L.alphaDecay;
  return S.alpha > L.alphaMin;
}
