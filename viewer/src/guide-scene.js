// The guide's 3D scene: a small town of labelled blocks on a floor, read from left (what starts or uses) to right (what is
// used). At most a few dozen blocks at a time, so every one can be big, named and clickable. Names are real buttons laid
// over the canvas: readable at any zoom and reachable with the keyboard. Drawn on demand; motion stops when the system
// asks for reduced motion.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { h, clear } from "./dom.js";

/** A sentence where there is little room: a guess from a name says that it is one. */
export const told = (s) => (s.from === "name" && s.text ? `Probably: ${/^[A-Z][A-Z]/.test(s.text) ? s.text : s.text[0].toLowerCase() + s.text.slice(1)}` : s.text);

const W = 11, D = 8, STEP_X = 18, STEP_Z = 21, PER_COLUMN = 5;
const calm = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)") ?? { matches: true };
const ease = (t) => 1 - Math.pow(1 - t, 3);

/** Places for the blocks: a column per layer, rows ordered so that linked blocks sit near each other. Pure. */
export function arrange(nodes, links) {
  const main = nodes.filter((n) => !n.quiet), quiet = nodes.filter((n) => n.quiet); const cols = new Map();
  for (const n of main) { if (!cols.has(n.layer)) cols.set(n.layer, []); cols.get(n.layer).push(n); }
  const order = [...cols.keys()].sort((a, b) => a - b); const rank = new Map(); const near = new Map();
  for (const l of links) { (near.get(l.from) ?? near.set(l.from, []).get(l.from)).push(l.to); (near.get(l.to) ?? near.set(l.to, []).get(l.to)).push(l.from); }
  for (const k of order) cols.get(k).forEach((n, i, a) => rank.set(n.ref, (i + 0.5) / a.length));
  for (let pass = 0; pass < 6; pass++) for (const k of pass % 2 ? [...order].reverse() : order) {
    const list = cols.get(k); const score = new Map(list.map((n) => { const xs = (near.get(n.ref) ?? []).filter((r) => rank.has(r)).map((r) => rank.get(r)); return [n.ref, xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : rank.get(n.ref)]; }));
    list.sort((a, b) => score.get(a.ref) - score.get(b.ref)); list.forEach((n, i) => rank.set(n.ref, (i + 0.5) / list.length));
  }
  const pos = new Map(); let x = 0; let deepest = 0;
  for (const k of order) {
    const list = cols.get(k); const wide = Math.ceil(list.length / PER_COLUMN), rows = Math.ceil(list.length / wide); deepest = Math.max(deepest, rows);
    list.forEach((n, i) => { const c = i % wide, r = Math.floor(i / wide); const inRow = Math.ceil(list.length / wide); pos.set(n.ref, { x: x + c * (STEP_X - 2), z: (r - (inRow - 1) / 2) * STEP_Z + (wide > 1 && c % 2 ? STEP_Z / 3 : 0) }); });
    x += STEP_X + (wide - 1) * (STEP_X - 2);
  }
  const width = Math.max(0, x - STEP_X); const front = (deepest / 2) * STEP_Z + STEP_Z / 2;
  quiet.forEach((n, i) => pos.set(n.ref, { x: width / 2 + (i - (quiet.length - 1) / 2) * STEP_X, z: front }));
  return pos;
}

/** Long names wrap at their own joints: after / - and a single _, before the ending and before a capital. */
export const breakable = (s) => s.split(/(?<=[/-])|(?=\.\w)|(?<=[A-Za-z0-9]_)(?=[A-Za-z0-9])|(?<=[a-z])(?=[A-Z])/).flatMap((x, i) => (i ? [document.createElement("wbr"), x] : [x]));

export class GuideScene {
  /** cb: { select(ref), open(ref), hover(ref | null) } */
  constructor(canvas, labels, cb) {
    this.canvas = canvas; this.labels = labels; this.cb = cb; this.blocks = new Map(); this.arrows = []; this.selected = null; this.hovered = null; this.mode = null; this.dirty = true; this.alive = true;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true }); this.renderer.shadowMap.enabled = true; this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.scene = new THREE.Scene(); this.camera = new THREE.PerspectiveCamera(32, 1, 1, 4000); this.world = new THREE.Group(); this.scene.add(this.world);
    this.sky = new THREE.HemisphereLight(0xffffff, 0x8890a0, 2.1); this.sun = new THREE.DirectionalLight(0xffffff, 2.2); this.sun.castShadow = true; this.sun.shadow.mapSize.set(2048, 2048); this.sun.shadow.bias = -0.0006; this.scene.add(this.sky, this.sun, this.sun.target);
    this.controls = new OrbitControls(this.camera, canvas); Object.assign(this.controls, { enableDamping: !calm.matches, dampingFactor: 0.12, maxPolarAngle: 1.35, minPolarAngle: 0.05, minDistance: 18, maxDistance: 1500, screenSpacePanning: false });
    this.controls.addEventListener("change", () => { this.dirty = true; }); this.controls.addEventListener("start", () => { this.fly = null; });
    this.ray = new THREE.Raycaster(); let down = null;
    canvas.addEventListener("pointerdown", (e) => { down = [e.clientX, e.clientY]; });
    canvas.addEventListener("pointerup", (e) => { if (!down || e.button !== 0 || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) return; cb.select(this.pick(e)); });
    canvas.addEventListener("dblclick", (e) => { const r = this.pick(e); if (r) cb.open(r); });
    canvas.addEventListener("pointermove", (e) => { if (e.buttons) return; this.setHover(this.pick(e)); }); canvas.addEventListener("pointerleave", () => this.setHover(null));
    this.size = new ResizeObserver(() => this.resize()); this.size.observe(canvas.parentElement); this.resize();
    const loop = (t) => { if (!this.alive) return; requestAnimationFrame(loop); if (this.canvas.offsetParent) this.tick(t); }; requestAnimationFrame(loop);
  }
  dispose() { this.alive = false; this.size.disconnect(); this.controls.dispose(); this.clearWorld(); this.renderer.dispose(); this.renderer.forceContextLoss(); }
  resize() { const r = this.canvas.parentElement.getBoundingClientRect(); if (!r.width || !r.height) return; this.renderer.setPixelRatio(Math.min(2, devicePixelRatio)); this.renderer.setSize(r.width, r.height, false); this.camera.aspect = r.width / r.height; this.camera.updateProjectionMatrix(); this.w = r.width; this.h = r.height; this.dirty = true; if (this.auto) this.fit(false); }
  setTheme(t) { this.theme = t; this.sky.intensity = t.dark ? 1.5 : 2.3; this.sun.intensity = t.dark ? 1.9 : 2.0; if (this.map) this.show(this.map, { keep: true }); }
  color(n) { const k = this.theme.kinds; const g = this.theme.guide; return { folder: g.folder, file: k.file, document: this.theme.muted, class: k.class, function: g.function, code: k.module_code ?? g.function, library: k.library_wall, more: this.theme.muted }[n.kind] ?? k.file; }

  clearWorld() { this.world.traverse((o) => { o.geometry?.dispose(); for (const m of [o.material].flat()) m?.dispose?.(); }); this.world.clear(); this.blocks.clear(); this.arrows = []; clear(this.labels); }

  /** Draw a map. keep: same place again (theme, refresh), so the camera and the selection stay. */
  show(map, { keep = false, from = null } = {}) {
    this.map = map; this.clearWorld(); const pos = arrange(map.nodes, map.links); const biggest = Math.max(1, ...map.nodes.filter((n) => n.kind !== "library").map((n) => (n.tiles.length > 1 ? Math.max(...n.tiles.map((t) => t.size)) : n.size)));
    for (const n of map.nodes) this.block(n, pos.get(n.ref), biggest);
    const box = new THREE.Box3(); for (const b of this.blocks.values()) box.expandByPoint(new THREE.Vector3(b.x - W * 0.8, 0, b.z - D * 0.6)).expandByPoint(new THREE.Vector3(b.x + W * 0.8, b.top * 0.6, b.z + D * 1.5)); this.box = box;
    const c = box.getCenter(new THREE.Vector3()), r = Math.max(30, box.getSize(new THREE.Vector3()).length() / 2);
    const floor = new THREE.Mesh(new THREE.CircleGeometry(r * 4, 48).rotateX(-Math.PI / 2), new THREE.ShadowMaterial({ opacity: this.theme.dark ? 0.35 : 0.14 })); floor.position.set(c.x, -0.02, c.z); floor.receiveShadow = true; this.world.add(floor);
    const grid = new THREE.GridHelper(Math.ceil(r / 10) * 60, Math.ceil(r / 10) * 12, this.theme.grid, this.theme.grid); grid.material.transparent = true; grid.material.opacity = this.theme.dark ? 0.07 : 0.1; grid.position.set(c.x, -0.05, c.z); this.world.add(grid);
    this.sun.position.set(c.x - r * 0.7, r * 1.7, c.z + r * 0.9); this.sun.target.position.copy(c); Object.assign(this.sun.shadow.camera, { left: -r * 1.3, right: r * 1.3, top: r * 1.3, bottom: -r * 1.3, near: 1, far: r * 5 }); this.sun.shadow.camera.updateProjectionMatrix();
    for (const l of map.links) this.arrow(l);
    if (!keep) { this.selected = null; this.hovered = null; this.auto = true; this.fit(false); if (!calm.matches) { const p = this.camera.position.clone(), t = this.controls.target.clone(); const start = from === "out" ? t.clone().lerp(p, 1.5) : t.clone().lerp(p, 0.72); this.camera.position.copy(start); this.flyTo(p, t, 520, true); this.born = performance.now(); } }
    this.style();
  }

  block(n, p, biggest) {
    const g = new THREE.Group(); g.position.set(p.x, 0, p.z); const col = new THREE.Color(this.color(n)); const out = n.place === "before" || n.place === "after"; const mats = [];
    const mat = (c, extra = {}) => { const m = new THREE.MeshStandardMaterial({ color: c, roughness: 0.62, metalness: 0.04, transparent: true, ...extra }); m.userData.base = c.clone(); mats.push(m); return m; };
    const add = (geo, m, y, x = 0, z = 0) => { const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); o.castShadow = true; o.receiveShadow = true; o.userData.ref = n.ref; g.add(o); return o; };
    const tall = (s) => 0.9 + 9 * Math.sqrt(Math.max(0, s) / biggest); let top;
    if (n.kind === "library") { top = 2.6; add(new THREE.CylinderGeometry(D * 0.5, D * 0.5, top, 40), mat(col), top / 2); }
    else if (n.kind === "document") { top = 0.7; add(new RoundedBoxGeometry(W * 0.8, top, D * 0.9, 3, 0.25), mat(col), top / 2); }
    else if (n.kind === "more") { top = 2.6; for (let i = 0; i < 3; i++) add(new RoundedBoxGeometry(W * 0.75, 0.6, D * 0.7, 3, 0.2), mat(col), 0.3 + i * 0.95, i * 0.35, -i * 0.35); }
    else if (n.tiles.length > 1) { // a plate with what is inside standing on it, tall where there is much code
      add(new RoundedBoxGeometry(W, 0.9, D, 3, 0.3), mat(col.clone().lerp(new THREE.Color(this.theme.dark ? "#000000" : "#ffffff"), 0.28)), 0.45); top = 0.9;
      const k = n.tiles.length, cols = Math.ceil(Math.sqrt((k * (W - 1)) / (D - 1))), rows = Math.ceil(k / cols), cw = (W - 1.4) / cols, cd = (D - 1.4) / rows, inside = mat(col);
      n.tiles.forEach((t, i) => { const ht = tall(t.size) * 0.85; const o = add(new RoundedBoxGeometry(cw * 0.82, ht, cd * 0.82, 2, Math.min(cw, cd) * 0.1), inside, 0.9 + ht / 2, -W / 2 + 0.7 + cw * ((i % cols) + 0.5), -D / 2 + 0.7 + cd * (Math.floor(i / cols) + 0.5)); o.userData.tile = t; top = Math.max(top, 0.9 + ht); });
    } else { top = tall(n.size); add(new RoundedBoxGeometry(W * 0.82, top, D * 0.86, 3, Math.min(0.5, top / 3)), mat(col), top / 2); }
    if (n.start) { const flag = mat(new THREE.Color(this.theme.entry)); add(new THREE.CylinderGeometry(0.12, 0.12, 5, 8), flag, top + 2.5, -W / 2 + 1.4, -D / 2 + 1.4); const f = add(new THREE.ConeGeometry(1.1, 2.6, 4), flag, top + 4.3, -W / 2 + 2.7, -D / 2 + 1.4); f.rotation.z = -Math.PI / 2; }
    if (out) g.scale.setScalar(0.82);
    const say = told(n.say); const badge = (cls, text) => h("span.g-badge." + cls, null, text);
    const label = h("button.g-label.k-" + n.kind + (out ? ".out" : ""), { type: "button", title: say, "aria-label": `${n.name}. ${say}`, onclick: (e) => { this.cb.select(n.ref); if (e.detail === 2) this.cb.open(n.ref); }, onkeydown: (e) => { if (e.key === "Enter" && this.selected === n.ref) { e.preventDefault(); this.cb.open(n.ref); } }, onpointerenter: () => this.setHover(n.ref), onpointerleave: () => this.setHover(null) },
      h("span.g-name", null, ...breakable(n.name)), h("span.g-badges", null, n.start ? badge("start", "starts here") : null, n.changed ? badge("changed", n.kind === "folder" || n.kind === "more" ? `${n.changed} changed` : "changed") : null, n.affected ? badge("affected", n.kind === "folder" || n.kind === "more" ? `${n.affected} could break` : "could break") : null), h("span.g-sub", null, say));
    this.labels.append(label); this.world.add(g); this.blocks.set(n.ref, { n, g, mats, x: p.x, z: p.z, top: top * g.scale.x + (n.start ? 3 : 0), label, out, half: { x: (n.kind === "library" ? D * 0.5 : W * 0.5) * g.scale.x, z: D * 0.5 * g.scale.x } });
  }

  arrow(l) {
    const a = this.blocks.get(l.from), b = this.blocks.get(l.to); if (!a || !b) return;
    const dir = new THREE.Vector2(b.x - a.x, b.z - a.z); const len = dir.length() || 1; dir.divideScalar(len);
    const edge = (o, s) => { const t = Math.min(o.half.x / Math.max(1e-3, Math.abs(dir.x)), o.half.z / Math.max(1e-3, Math.abs(dir.y))) + 0.5; return new THREE.Vector3(o.x + dir.x * t * s, 0.7, o.z + dir.y * t * s); };
    const p0 = edge(a, 1), p2 = edge(b, -1); const lift = 2.5 + len * 0.2 + (dir.x < 0 ? len * 0.12 : 0); const mid = p0.clone().add(p2).multiplyScalar(0.5); mid.y = lift; mid.x -= dir.y * len * 0.06; mid.z += dir.x * len * 0.06;
    const curve = new THREE.QuadraticBezierCurve3(p0, mid, p2); const r = 0.13 + Math.min(0.24, Math.log2(1 + l.count) * 0.045); const g = new THREE.Group(); const m = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false });
    const end = 1 - Math.min(0.3, 1.7 / Math.max(2, curve.getLength())); const part = (s, e, n) => { const pts = []; for (let i = 0; i <= n; i++) pts.push(curve.getPoint(s + (e - s) * (i / n))); return new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), n * 2, r, 6); };
    if (l.sure) g.add(new THREE.Mesh(part(0, end, 14), m)); else for (let i = 0; i < 9; i++) g.add(new THREE.Mesh(part((end * i) / 9, (end * (i + 0.55)) / 9, 3), m)); // broken line: probably
    const tip = new THREE.Mesh(new THREE.ConeGeometry(r * 3.4, 1.9, 12), m); const dirEnd = curve.getPoint(1).sub(curve.getPoint(end)).normalize(); tip.position.copy(curve.getPoint((1 + end) / 2)); tip.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dirEnd); g.add(tip);
    const dots = [0, 1, 2].map(() => { const d = new THREE.Mesh(new THREE.SphereGeometry(r * 2.3, 10, 8), m); d.visible = false; g.add(d); return d; });
    this.world.add(g); this.arrows.push({ l, g, m, curve, dots, quiet: a.n.quiet || b.n.quiet, lib: b.n.kind === "library" });
  }

  setHover(ref) { if (ref === this.hovered) return; this.hovered = ref; this.canvas.style.cursor = ref ? "pointer" : ""; this.style(); this.cb.hover?.(ref); }
  select(ref) { this.selected = ref; this.style(); }
  /** null, or "impact" (affected blocks stand out) or "changes" (changed blocks stand out). */
  setMode(mode) { this.mode = mode; this.style(); }

  /** What stands out now: the block in hand with its arrows, or the answer to a question; the rest steps back. */
  style() {
    if (!this.theme) return; const t = this.theme; const focus = this.hovered ?? this.selected; const near = new Set(); this.moving = false;
    if (focus) { near.add(focus); for (const a of this.arrows) { if (a.l.from === focus) near.add(a.l.to); if (a.l.to === focus) near.add(a.l.from); } }
    const crowd = this.arrows.length > 34; const red = new THREE.Color(t.unknown), orange = new THREE.Color(t.probable);
    for (const [ref, b] of this.blocks) {
      const n = b.n; const hot = this.mode === "impact" ? n.affected > 0 || ref === this.origin : this.mode === "changes" ? n.changed > 0 : null; const dim = this.mode && !this.hovered ? !hot : focus ? !near.has(ref) : false;
      for (const m of b.mats) { m.color.copy(m.userData.base); if (this.mode === "impact" && n.affected) m.color.lerp(red, 0.75); else if (n.changed && this.mode !== "impact") m.color.lerp(orange, this.mode === "changes" ? 0.8 : 0.45); m.opacity = dim ? 0.22 : b.out ? 0.78 : 1; m.depthWrite = !dim; m.emissive.copy(m.color).multiplyScalar(ref === focus ? 0.28 : 0); }
      b.label.classList.toggle("dim", dim); b.label.classList.toggle("on", ref === this.selected); b.label.classList.toggle("near", !!focus && near.has(ref)); b.dim = dim;
      b.rank = (ref === this.selected ? 1e6 : 0) + (ref === this.hovered ? 5e5 : 0) + (dim ? 0 : near.has(ref) || hot ? 1e5 : 1e4) + (n.start ? 5e3 : 0) + (n.quiet ? 0 : 1e3) + (b.out ? 0 : 500) + Math.min(400, n.size / 20);
    }
    for (const a of this.arrows) {
      const out = a.l.from === focus, inc = a.l.to === focus; const lit = out || inc; const hurt = this.mode === "impact" && (this.blocks.get(a.l.from).n.affected || a.l.from === this.origin) && (this.blocks.get(a.l.to).n.affected || a.l.to === this.origin);
      a.g.visible = lit || hurt || (!a.quiet && !(crowd && a.lib)); a.lit = lit || hurt; if (a.lit) this.moving = true;
      a.m.color.set(lit ? (out ? t.accent : t.kinds.class) : hurt ? t.unknown : t.muted); a.m.opacity = lit ? 0.95 : hurt ? 0.7 : focus || this.mode ? 0.07 : crowd ? 0.28 : 0.55; for (const d of a.dots) d.visible = a.lit && !calm.matches;
    }
    this.dirty = true;
  }

  pick(e) {
    const r = this.canvas.getBoundingClientRect(); this.ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), this.camera);
    const hit = this.ray.intersectObjects([...this.blocks.values()].map((b) => b.g), true)[0]; this.tile = hit?.object.userData.tile ?? null; return hit?.object.userData.ref ?? null;
  }
  flyTo(p, t, ms = 420, keepAuto = false) { if (!keepAuto) this.auto = false; if (calm.matches) { this.camera.position.copy(p); this.controls.target.copy(t); this.controls.update(); this.dirty = true; return; } this.fly = { p0: this.camera.position.clone(), t0: this.controls.target.clone(), p, t, at: performance.now(), ms }; }
  /** The whole map in view, seen from the front and above. */
  fit(smooth = true) {
    if (!this.box) return; const dir = new THREE.Vector3(-0.08, 1.3, 1).normalize(); const c = this.box.getCenter(new THREE.Vector3()); const cam = this.camera.clone(); let lo = 20, hi = 3000;
    const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => new THREE.Vector3(i & 1 ? this.box.max.x : this.box.min.x, i & 2 ? this.box.max.y : 0, i & 4 ? this.box.max.z : this.box.min.z));
    for (let i = 0; i < 22; i++) { const d = (lo + hi) / 2; cam.position.copy(c).addScaledVector(dir, d); cam.lookAt(c); cam.updateMatrixWorld(); if (corners.every((v) => { const q = v.clone().project(cam); return Math.abs(q.x) < 0.97 && q.y < 0.95 && q.y > -0.95; })) hi = d; else lo = d; }
    const p = c.clone().addScaledVector(dir, Math.max(hi, 46)); if (smooth) { this.flyTo(p, c, 450, true); this.auto = true; } else { this.fly = null; this.camera.position.copy(p); this.controls.target.copy(c); this.controls.update(); this.dirty = true; }
  }
  zoom(f) { const t = this.controls.target; this.flyTo(t.clone().add(this.camera.position.clone().sub(t).multiplyScalar(f)), t.clone(), 220); }
  /** Bring one block close enough to read, only when it is far away or off the screen. */
  look(ref) { const b = this.blocks.get(ref); if (!b) return; const v = new THREE.Vector3(b.x, 1, b.z); const q = v.clone().project(this.camera); const px = this.scaleAt(v); if (Math.abs(q.x) < 0.8 && Math.abs(q.y) < 0.75 && px > 5) return; const off = this.camera.position.clone().sub(this.controls.target); this.flyTo(v.clone().add(off.setLength(Math.min(off.length(), 110))), v); }
  /** Dive into a block; resolves when the camera is there. */
  dive(ref) { const b = this.blocks.get(ref); if (!b || calm.matches) return Promise.resolve(); const v = new THREE.Vector3(b.x, b.top / 2, b.z); const off = this.camera.position.clone().sub(this.controls.target).setLength(24); this.flyTo(v.clone().add(off), v, 300); return new Promise((r) => setTimeout(r, 290)); }
  scaleAt(v) { return this.h / (2 * Math.tan((this.camera.fov * Math.PI) / 360) * this.camera.position.distanceTo(v)); }

  tick(now) {
    if (this.fly) { const f = this.fly, k = Math.min(1, (now - f.at) / f.ms), e = ease(Math.max(0, k)); this.camera.position.lerpVectors(f.p0, f.p, e); this.controls.target.lerpVectors(f.t0, f.t, e); if (k >= 1) this.fly = null; this.dirty = true; }
    if (this.born) { const age = now - this.born; let busy = false; for (const b of this.blocks.values()) { const k = Math.min(1, Math.max(0, (age - b.x * 2.2) / 340)); if (k < 1) busy = true; b.g.scale.y = Math.max(0.02, ease(k)) * (b.out ? 0.82 : 1); } if (!busy) this.born = 0; this.dirty = true; }
    if (this.controls.update()) this.dirty = true;
    if (this.moving && !calm.matches) { for (const a of this.arrows) if (a.lit) a.dots.forEach((d, i) => d.position.copy(a.curve.getPoint((now / 2200 + i / 3) % 1))); this.dirty = true; }
    if (!this.dirty) return; this.dirty = false; this.renderer.render(this.scene, this.camera); this.place();
  }
  /** Names under their blocks. The important ones first; a name that would cover another loses its second line, then hides. */
  place() {
    const taken = []; const hits = (r) => taken.some((t) => r[0] < t[2] && r[2] > t[0] && r[1] < t[3] && r[3] > t[1]); const v = new THREE.Vector3();
    for (const b of [...this.blocks.values()].sort((a, c) => c.rank - a.rank)) {
      v.set(b.x, 0, b.z + b.half.z + 0.6); const s = this.scaleAt(v); v.project(this.camera); const el = b.label; const x = ((v.x + 1) / 2) * this.w, y = ((1 - v.y) / 2) * this.h;
      if (v.z > 1 || x < -80 || x > this.w + 80 || y < -40 || y > this.h + 40) { el.style.visibility = "hidden"; continue; }
      const width = Math.max(104, Math.min(210, s * (STEP_X - 1.5))); el.style.maxWidth = `${width}px`; const strong = b.rank >= 1e5; let ok = false;
      for (const full of s > 5.5 || strong ? [true, false] : [false]) { el.classList.toggle("short", !full); const bw = el.offsetWidth, bh = el.offsetHeight; const r = [x - bw / 2, y, x + bw / 2, y + bh]; if (!hits(r)) { taken.push(r); ok = true; break; } }
      if (!ok && b.rank >= 5e5) ok = true; el.style.visibility = ok ? "visible" : "hidden"; el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translateX(-50%)`; el.style.zIndex = b.rank >= 5e5 ? "2" : "1";
    }
  }
}
