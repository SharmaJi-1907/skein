// The guide's other look: the project as a printed visitor map. Your code is one district, code made by others another
// one across the water, and links are streets on the ground. Seen from a fixed angle without perspective, so equal parts
// look equal and height can mean "more code". Same methods as GuideScene; guide.js uses either.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { h, clear } from "./dom.js";
import { breakable, told } from "./guide-scene.js";
import { LIBRARY_R, PLOT_D, PLOT_W, STEP_X, rounded, street, townPlan } from "./town-plan.js";

const calm = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)") ?? { matches: true };
const ease = (t) => 1 - Math.pow(1 - t, 3);
const TILT = (48 * Math.PI) / 180, SIN = Math.sin(TILT), COS = Math.cos(TILT), LEAN = -0.2; // buildings lean a little, the ground stays straight
const NEAREST = 26, FURTHEST = 2, READABLE = 106 / STEP_X; // pixels per step on the ground
const TOKENS = ["plate", "water", "land", "ink", "road", "extra", "out", "in", "break", "change", "stripe", "own-top", "own-front", "own-side", "lib-top", "lib-front", "lib-side"];

export class TownScene {
  /** cb: { select(ref), open(ref), hover(ref | null) } */
  constructor(canvas, labels, cb) {
    this.canvas = canvas; this.labels = labels; this.cb = cb; this.blocks = new Map(); this.zones = []; this.selected = null; this.hovered = null; this.mode = null; this.dirty = true; this.alive = true;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true }); Object.assign(this.renderer.shadowMap, { enabled: true, type: THREE.PCFShadowMap, autoUpdate: false });
    this.scene = new THREE.Scene(); this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 1600); this.camera.position.set(0, SIN * 600, COS * 600);
    this.ground = new THREE.Group(); this.town = new THREE.Group(); this.town.matrixAutoUpdate = false; this.town.matrix.set(1, LEAN, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1); this.town.matrixWorldNeedsUpdate = true; this.lit = new THREE.Group(); this.scene.add(this.ground, this.lit, this.town);
    this.sun = new THREE.DirectionalLight(0xffffff, 1); this.sun.castShadow = true; this.sun.shadow.mapSize.set(2048, 2048); this.scene.add(this.sun, this.sun.target); // only for the shadows: the colours are flat
    this.controls = new OrbitControls(this.camera, canvas); Object.assign(this.controls, { enableRotate: false, enableDamping: false, screenSpacePanning: true, zoomToCursor: true, minZoom: FURTHEST, maxZoom: NEAREST, mouseButtons: { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN }, touches: { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_PAN } });
    this.controls.addEventListener("change", () => { this.dirty = true; }); this.controls.addEventListener("start", () => { this.fly = null; this.auto = false; });
    this.ray = new THREE.Raycaster(); let down = null;
    canvas.addEventListener("pointerdown", (e) => { down = [e.clientX, e.clientY]; });
    canvas.addEventListener("pointerup", (e) => { if (!down || e.button !== 0 || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) return; cb.select(this.pick(e)); });
    canvas.addEventListener("dblclick", (e) => { const r = this.pick(e); if (r) cb.open(r); });
    canvas.addEventListener("pointermove", (e) => { if (e.buttons) return; this.setHover(this.pick(e)); }); canvas.addEventListener("pointerleave", () => this.setHover(null));
    this.size = new ResizeObserver(() => this.resize()); this.size.observe(canvas.parentElement); this.resize();
    document.fonts?.ready.then(() => { this.dirty = true; });
    const loop = (t) => { if (!this.alive) return; requestAnimationFrame(loop); if (this.canvas.offsetParent) this.tick(t); }; requestAnimationFrame(loop);
  }
  dispose() { this.alive = false; this.size.disconnect(); this.controls.dispose(); this.empty(); this.stripes?.dispose(); this.renderer.dispose(); this.renderer.forceContextLoss(); }
  resize() { const r = this.canvas.parentElement.getBoundingClientRect(); if (!r.width || !r.height) return; this.renderer.setPixelRatio(Math.min(2, devicePixelRatio)); this.renderer.setSize(r.width, r.height, false); this.w = r.width; this.h = r.height; Object.assign(this.camera, { left: -r.width / 2, right: r.width / 2, top: r.height / 2, bottom: -r.height / 2 }); this.camera.updateProjectionMatrix(); this.dirty = true; if (this.auto) this.fit(false); }
  setTheme(t) {
    const css = getComputedStyle(this.labels); this.c = Object.fromEntries(TOKENS.map((k) => [k, new THREE.Color(css.getPropertyValue(`--t-${k}`).trim() || "#888888")])); this.dark = t.dark; this.edge = css.getPropertyValue("--t-edge").trim() || null;
    const cv = document.createElement("canvas"); cv.width = cv.height = 32; const x = cv.getContext("2d"); x.fillStyle = `#${this.c.change.getHexString()}`; x.fillRect(0, 0, 32, 32); x.strokeStyle = `#${this.c.stripe.getHexString()}`; x.lineWidth = 6; for (const d of [-32, 0, 32]) { x.beginPath(); x.moveTo(d - 4, 36); x.lineTo(d + 36, -4); x.stroke(); }
    this.stripes?.dispose(); this.stripes = new THREE.CanvasTexture(cv); this.stripes.colorSpace = THREE.SRGBColorSpace; if (this.map) this.show(this.map, { keep: true });
  }

  empty() { for (const g of [this.ground, this.town, this.lit]) { g.traverse((o) => { o.geometry?.dispose(); for (const m of [o.material].flat()) m?.dispose?.(); }); g.clear(); } this.blocks.clear(); this.litKey = ""; clear(this.labels); }

  /** Draw a map. keep: same place again (theme, refresh), so the camera and the selection stay. */
  show(map, { keep = false, from = null } = {}) {
    this.map = map; this.empty(); const plan = (this.plan = townPlan(map.nodes, map.links)); const biggest = Math.max(1, ...map.nodes.filter((n) => n.kind !== "library").map((n) => (n.tiles.length > 1 ? Math.max(...n.tiles.map((t) => t.size)) : n.size)));
    this.zones = plan.districts.map((d) => {
      if (d.id !== "quiet") this.ground.add(this.plate(d, d.id === "library" ? this.c.water : d.id === "inner" ? this.c.plate : this.c.plate.clone().lerp(this.c.land, 0.55)));
      const el = h("span.g-zone", { "aria-hidden": "true" }, { before: "Who uses it", inner: map.at ? `Inside ${map.title}` : "Your code", after: "What it uses", library: "Made by others", quiet: map.at ? "Tests and extras" : "Tests, settings and extras" }[d.id]); this.labels.append(el); return { d, el };
    });
    for (const n of map.nodes) this.block(n, plan.pos.get(n.ref), biggest);
    this.box = { x0: Math.min(...plan.districts.map((d) => d.x0)), x1: Math.max(...plan.districts.map((d) => d.x1)), z0: Math.min(...plan.districts.map((d) => d.z0)), z1: Math.max(...plan.districts.map((d) => d.z1)) }; if (!plan.districts.length) this.box = { x0: -30, x1: 30, z0: -20, z1: 20 };
    const { x0, x1, z0, z1 } = this.box, cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, r = Math.hypot(x1 - x0, z1 - z0) / 2 + 12;
    const shade = new THREE.Mesh(new THREE.PlaneGeometry(r * 3, r * 3).rotateX(-Math.PI / 2), new THREE.ShadowMaterial({ color: this.dark ? 0x000000 : this.c.ink, opacity: this.dark ? 0.4 : 0.16 })); shade.position.set(cx, 0.3, cz); shade.receiveShadow = true; this.ground.add(shade);
    this.sun.position.set(cx - r * 0.5, r, cz - r * 0.35); this.sun.target.position.set(cx, 0, cz); Object.assign(this.sun.shadow.camera, { left: -r, right: r, top: r, bottom: -r, near: 1, far: r * 3 }); this.sun.shadow.camera.updateProjectionMatrix(); this.renderer.shadowMap.needsUpdate = true;
    const rest = map.links.filter((l) => this.blocks.has(l.from) && this.blocks.has(l.to) && !this.blocks.get(l.from).n.quiet && !this.blocks.get(l.to).n.quiet); const v = []; for (const l of rest) this.lay(v, l, 0.42, 0, 1.0); this.roads = this.surface(v, this.c.road, 0); this.ground.add(this.roads);
    if (!keep) { this.selected = null; this.hovered = null; this.auto = true; this.fit(false); if (from && !calm.matches) { const z = this.camera.zoom, t = this.controls.target.clone(); this.camera.zoom = z * (from === "out" ? 1.35 : 0.72); this.camera.updateProjectionMatrix(); this.flyTo(t, z, 300, true); } }
    this.tintAt = 0; this.style(true);
  }

  plate({ x0, x1, z0, z1 }, color, r = 3) {
    const s = new THREE.Shape(); s.moveTo(x0 + r, z0); s.lineTo(x1 - r, z0); s.quadraticCurveTo(x1, z0, x1, z0 + r); s.lineTo(x1, z1 - r); s.quadraticCurveTo(x1, z1, x1 - r, z1); s.lineTo(x0 + r, z1); s.quadraticCurveTo(x0, z1, x0, z1 - r); s.lineTo(x0, z0 + r); s.quadraticCurveTo(x0, z0, x0 + r, z0);
    const m = new THREE.Mesh(new THREE.ShapeGeometry(s, 8).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide })); m.position.y = -0.4; return m;
  }

  block(n, p, biggest) {
    const g = new THREE.Group(); g.position.set(p.x, 0, p.z); const face = () => { const m = new THREE.MeshBasicMaterial(); m.userData = { from: new THREE.Color(), to: new THREE.Color() }; return m; };
    const body = { top: face(), front: face(), side: face() }, plot = { top: face(), front: face(), side: face() }; const box = (m) => [m.side, m.side, m.top, m.top, m.front, m.front], disc = (m) => [m.front, m.top, m.top];
    const add = (geo, m, x, y, z) => { const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); o.castShadow = true; o.userData.ref = n.ref; g.add(o); if (this.edge) { const e = new THREE.LineSegments(new THREE.EdgesGeometry(geo, 30), new THREE.LineBasicMaterial({ color: this.edge })); e.position.copy(o.position); e.raycast = () => {}; g.add(e); } };
    const tall = (s) => 1 + 6 * Math.sqrt(Math.max(0, s) / biggest); let half = PLOT_W / 2; const ground = () => add(new THREE.BoxGeometry(PLOT_W, 0.7, PLOT_D), box(plot), 0, 0.35, 0);
    if (n.kind === "library") { half = LIBRARY_R; add(new THREE.CylinderGeometry(LIBRARY_R, LIBRARY_R, 2.4, 40), disc(body), 0, 1.2, 0); }
    else if (n.kind === "more") { half = 3; for (let i = 0; i < 3; i++) add(new THREE.CylinderGeometry(3, 3, 0.5, 40), disc(body), 0, 0.3 + i * 0.95, 0); }
    else if (n.kind === "document") { add(new THREE.BoxGeometry(PLOT_W * 0.8, 0.7, PLOT_D * 0.9), box(body), 0, 0.35, 0); }
    else if (n.tiles.length > 1) { // one building for each thing inside, the biggest at the back
      ground(); const list = [...n.tiles].sort((a, b) => b.size - a.size).slice(0, 24), k = list.length, cols = Math.ceil(Math.sqrt((k * (PLOT_W - 1)) / (PLOT_D - 1))), rows = Math.ceil(k / cols), cw = (PLOT_W - 1.2) / cols, cd = (PLOT_D - 1.2) / rows;
      list.forEach((t, i) => { const y = tall(t.size); add(new THREE.BoxGeometry(cw * 0.8, y, cd * 0.8), box(body), -PLOT_W / 2 + 0.6 + cw * ((i % cols) + 0.5), 0.7 + y / 2, -PLOT_D / 2 + 0.6 + cd * (Math.floor(i / cols) + 0.5)); });
    } else { ground(); const y = tall(n.size), one = n.kind === "function" || n.kind === "code"; add(new THREE.BoxGeometry(one ? 6 : 8.6, y, one ? 5 : 6.4), box(body), 0, 0.7 + y / 2, 0); }
    const say = told(n.say); const many = n.kind === "folder" || n.kind === "more"; const tag = (cls, text) => h("span.g-badge." + cls, null, text);
    const label = h("button.g-label.g-sign", { type: "button", title: say, "aria-label": `${n.name}. ${say}`, onclick: (e) => { this.cb.select(n.ref); if (e.detail === 2) this.cb.open(n.ref); }, onkeydown: (e) => { if (e.key === "Enter" && this.selected === n.ref) { e.preventDefault(); this.cb.open(n.ref); } }, onpointerenter: () => this.setHover(n.ref), onpointerleave: () => this.setHover(null) },
      h("span.g-name", null, ...breakable(n.name)), n.name.includes("/") && n.kind !== "library" ? h("span.g-short", null, "…/", ...breakable(n.name.split("/").pop())) : null, n.start ? tag("start", "Starts here") : null, n.changed ? tag("changed", many ? `${n.changed} changed` : "Changed") : null, n.affected ? tag("affected", many ? `${n.affected} could break` : "Could break") : null);
    this.labels.append(label); this.town.add(g); this.blocks.set(n.ref, { n, x: p.x, z: p.z, half, body, plot, label });
  }

  /** Adds a street with its arrow head to a list of triangles. */
  lay(v, l, width, shift, head) {
    const ends = { from: this.blocks.get(l.from).half, to: this.blocks.get(l.to).half }; const pts = rounded(street(this.plan, l.from, l.to, shift, ends)); let run = 0; const tri = (...p) => { for (const [x, z] of p) v.push(x, 0, z); };
    const e = pts[pts.length - 1], q = pts[pts.length - 2], el = Math.hypot(e[0] - q[0], e[1] - q[1]) || 1, dx = (e[0] - q[0]) / el, dz = (e[1] - q[1]) / el; const line = [...pts.slice(0, -1), head ? [e[0] - dx * Math.min(el * 0.9, head * 1.2), e[1] - dz * Math.min(el * 0.9, head * 1.2)] : e];
    for (let i = 0; i < line.length - 1; i++) {
      const a = line[i], b = line[i + 1], len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 1e-4) continue; const nx = (-(b[1] - a[1]) / len) * width / 2, nz = ((b[0] - a[0]) / len) * width / 2; const steps = Math.max(1, Math.ceil(len / 0.5));
      for (let j = 0; j < steps; j++) { const s = j / steps, t = (j + 1) / steps; if (!l.sure && (run + s * len) % 3 > 1.7) continue; /* broken: probably */ const at = (k, side) => [a[0] + (b[0] - a[0]) * k + nx * side, a[1] + (b[1] - a[1]) * k + nz * side]; tri(at(s, 1), at(t, 1), at(t, -1), at(s, 1), at(t, -1), at(s, -1)); }
      run += len;
    }
    if (head) tri(e, [e[0] - dx * head * 1.6 - dz * head * 0.85, e[1] - dz * head * 1.6 + dx * head * 0.85], [e[0] - dx * head * 1.6 + dz * head * 0.85, e[1] - dz * head * 1.6 - dx * head * 0.85]);
  }
  surface(v, color, y) { const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(v, 3)); const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide })); m.position.y = y; m.frustumCulled = false; return m; }

  setHover(ref) { if (ref === this.hovered) return; this.hovered = ref; this.canvas.style.cursor = ref ? "pointer" : ""; this.style(); this.cb.hover?.(ref); }
  select(ref) { this.selected = ref; this.style(); }
  /** null, or "impact" (affected parts stand out) or "changes" (changed parts stand out). */
  setMode(mode) { this.mode = mode; this.style(); }

  tone(c, k) { return c.clone().lerp(k < 0 ? new THREE.Color(this.dark ? "#0a1518" : "#17262b") : new THREE.Color("#ffffff"), Math.abs(k)); }
  /** What stands out now: the part in hand with its streets, or the answer to a question. The rest goes pale, never see-through. */
  style(now = false) {
    if (!this.c || !this.plan) return; const c = this.c, mode = this.mode, sel = this.selected; const focus = sel ?? (mode ? null : this.hovered); const links = this.map.links.filter((l) => this.blocks.has(l.from) && this.blocks.has(l.to));
    const near = new Set(focus ? [focus] : []); for (const l of links) { if (l.from === focus) near.add(l.to); if (l.to === focus) near.add(l.from); }
    const hurt = (ref) => this.blocks.get(ref).n.affected > 0 || ref === this.origin;
    for (const [ref, b] of this.blocks) {
      const n = b.n; const on = mode === "changes" ? n.changed > 0 : mode === "impact" ? hurt(ref) : sel ? near.has(ref) : true; const chosen = mode === "impact" ? ref === this.origin || (ref === sel && !n.affected) : ref === sel; b.on = on || ref === sel; let faces, base;
      if (chosen) base = c.ink; else if (mode === "impact" && n.affected) base = c.break; else if (mode === "changes" && on) base = c.change; else if (!on) { base = c.extra.clone().lerp(c.plate, 0.74); faces = [this.tone(base, this.dark ? 0.05 : 0.2), base, this.tone(base, -0.1)]; }
      else if (n.quiet || n.kind === "document" || n.kind === "more") base = c.extra; else { const k = n.place === "library" ? "lib" : "own"; faces = [c[`${k}-top`], c[`${k}-front`], c[`${k}-side`]]; base = c[`${k}-front`]; }
      faces ??= [this.tone(base, this.dark ? 0.08 : 0.18), this.tone(base, -0.18), this.tone(base, -0.42)]; const under = base.clone().lerp(c.plate, on || chosen ? 0.66 : 0.4); const striped = mode === "changes" && on && !chosen; const roof = b.body.top; if (!!roof.map !== striped) { roof.map = striped ? this.stripes : null; roof.needsUpdate = true; }
      this.dye(b.body, striped ? [new THREE.Color("#ffffff"), faces[1], faces[2]] : faces, now || striped); this.dye(b.plot, [this.tone(under, this.dark ? 0.04 : 0.18), this.tone(under, -0.14), this.tone(under, -0.3)], now);
      b.label.classList.toggle("on", chosen); b.label.classList.toggle("far", !b.on); b.label.classList.toggle("hover", ref === this.hovered);
      b.rank = (chosen ? 1e6 : 0) + (ref === this.hovered ? 5e5 : 0) + (b.on ? 1e5 : 0) + (n.start ? 5e3 : 0) + (n.quiet ? 0 : 1e3) + (n.place === "inner" ? 500 : 0) + Math.min(400, n.size / 20);
    }
    this.labels.dataset.mode = mode ?? ""; const quiet = !!(mode || sel); this.roads.material.color.copy(quiet ? c.road.clone().lerp(c.plate, 0.74) : c.road);
    // the streets that answer the question, on top of the others: sure ones last, so a broken one never hides them
    const show = mode === "changes" ? [] : mode === "impact" ? links.filter((l) => hurt(l.from) && hurt(l.to)) : focus ? links.filter((l) => l.from === focus || l.to === focus) : []; const key = `${mode}|${focus}|${show.length}|${this.origin}`;
    if (key !== this.litKey) {
      this.litKey = key; this.lit.traverse((o) => { o.geometry?.dispose(); o.material?.dispose?.(); }); this.lit.clear(); let y = 0.06; const both = mode !== "impact" && show.some((l) => l.from === focus) && show.some((l) => l.to === focus);
      for (const l of [...show].sort((a, b) => Number(a.sure) - Number(b.sure))) { const inward = mode !== "impact" && l.to === focus, shift = both ? (inward ? 0.85 : -0.85) : 0; const under = []; this.lay(under, { ...l, sure: true }, 1.5, shift, 0); this.lit.add(this.surface(under, c.plate, 0.05)); const v = []; this.lay(v, l, 0.8, shift, 1.35); this.lit.add(this.surface(v, mode === "impact" ? c.break : inward ? c.in : c.out, (y += 0.004))); }
      this.drawn = calm.matches || !sel || now ? null : performance.now();
    }
    this.dirty = true;
  }
  dye(mats, colors, now) { [mats.top, mats.front, mats.side].forEach((m, i) => { m.userData.from.copy(m.color); m.userData.to.copy(colors[i]); if (now || calm.matches) m.color.copy(colors[i]); }); if (!now && !calm.matches) this.tintAt = performance.now(); }

  pick(e) {
    const r = this.canvas.getBoundingClientRect(); this.ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), this.camera);
    return this.ray.intersectObject(this.town, true)[0]?.object.userData.ref ?? null;
  }
  put(target, zoom) { this.controls.target.copy(target); this.camera.position.set(target.x, target.y + SIN * 600, target.z + COS * 600); this.camera.zoom = zoom; this.camera.updateProjectionMatrix(); this.camera.lookAt(target); this.camera.updateMatrixWorld(); this.dirty = true; }
  flyTo(target, zoom, ms = 280, keepAuto = false) { if (!keepAuto) this.auto = false; const z = Math.min(NEAREST, Math.max(FURTHEST, zoom)); if (calm.matches) { this.put(target, z); return; } this.fly = { t0: this.controls.target.clone(), z0: this.camera.zoom, t: target.clone(), z, at: performance.now(), ms }; }
  /** The whole map in view. When that would make it too small to read: the part that matters, and the rest is a drag away. */
  fit(smooth = true) {
    if (!this.box || !this.w) return; const { x0, x1, z0, z1 } = this.box; const wide = x1 - x0 + 5, high = (z1 - z0) * SIN + 3; const all = Math.min(this.w / wide, (this.h - (this.h > 420 ? 96 : 28)) / high); /* room for the notice above and the key below */ const least = this.w <= 900 ? READABLE : 4.8; const zoom = Math.min(8.4, Math.max(all, least));
    const main = this.blocks.get(this.selected ?? this.origin) ?? [...this.blocks.values()].find((b) => b.n.start) ?? [...this.blocks.values()].find((b) => b.n.place === "inner" && !b.n.quiet); const hold = (want, a, b, room) => (b - a <= room ? (a + b) / 2 : Math.max(a + room / 2, Math.min(b - room / 2, want)));
    const t = new THREE.Vector3(hold(main?.x ?? 0, x0 - 2.5, x1 + 2.5, this.w / zoom), 0, hold((main?.z ?? 0) + 4, z0 - 2, z1 + 2, this.h / zoom / SIN)); if (smooth) { this.flyTo(t, zoom, 280, true); this.auto = true; } else { this.fly = null; this.put(t, zoom); }
  }
  zoom(f) { this.flyTo(this.controls.target, this.camera.zoom / f, 220); }
  /** Bring one part into view, only when it is off the screen or too small to read. */
  look(ref) { const b = this.blocks.get(ref); if (!b) return; const q = new THREE.Vector3(b.x, 1, b.z).project(this.camera); if (Math.abs(q.x) < 0.86 && Math.abs(q.y) < 0.78 && this.camera.zoom > 4) return; this.flyTo(new THREE.Vector3(b.x, 0, b.z + 3), Math.max(this.camera.zoom, READABLE)); }
  /** Dive into a part; resolves when the camera is there. */
  dive(ref) { const b = this.blocks.get(ref); if (!b || calm.matches) return Promise.resolve(); this.flyTo(new THREE.Vector3(b.x, 0, b.z), this.camera.zoom * 2.4, 260); return new Promise((r) => setTimeout(r, 250)); }

  tick(now) {
    if (this.fly) { const f = this.fly, k = Math.min(1, Math.max(0, (now - f.at) / f.ms)), e = ease(k); this.put(f.t0.clone().lerp(f.t, e), f.z0 * Math.pow(f.z / f.z0, e)); if (k >= 1) this.fly = null; }
    if (this.tintAt) { const k = Math.min(1, Math.max(0, (now - this.tintAt) / 160)); for (const b of this.blocks.values()) for (const m of [...Object.values(b.body), ...Object.values(b.plot)]) m.color.copy(m.userData.from).lerp(m.userData.to, k); if (k >= 1) this.tintAt = 0; this.dirty = true; }
    if (this.drawn) { const k = Math.min(1, Math.max(0, (now - this.drawn) / 400)); for (const m of this.lit.children) { const n = m.geometry.attributes.position.count; m.geometry.setDrawRange(0, k >= 1 ? n : Math.floor((n / 3) * ease(k)) * 3); } if (k >= 1) this.drawn = null; this.dirty = true; }
    if (!this.dirty) return; this.dirty = false; this.renderer.render(this.scene, this.camera); this.place();
  }
  /** Name signs in front of their plots and district names at the top of theirs. A sign that would cover a more important one hides. */
  place() {
    const v = new THREE.Vector3(), zoom = this.camera.zoom; const at = (x, z) => { v.set(x, 0, z).project(this.camera); return [((v.x + 1) / 2) * this.w, ((1 - v.y) / 2) * this.h]; };
    for (const { d, el } of this.zones) { const [x, y] = at(d.x0 + (d.id === "quiet" ? 4 : 2.6), d.z0 + (d.id === "quiet" ? 2.6 : 3.4)); el.style.maxWidth = d.id === "quiet" ? "none" : `${((d.x1 - d.x0) * zoom - 2.6 * zoom).toFixed(0)}px`; el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translateY(-50%)`; el.style.visibility = zoom > 3.4 ? "visible" : "hidden"; }
    const taken = []; const hits = (r) => taken.some((t) => r[0] < t[2] && r[2] > t[0] && r[1] < t[3] && r[3] > t[1]);
    for (const b of [...this.blocks.values()].sort((a, c) => c.rank - a.rank)) {
      const [x, y] = at(b.x, b.z + PLOT_D / 2 + 0.8), el = b.label; if (x < -80 || x > this.w + 80 || y < -40 || y > this.h + 40) { el.style.visibility = "hidden"; continue; }
      el.classList.toggle("tight", zoom < 5.2); el.style.maxWidth = `${Math.max(72, Math.min(150, STEP_X * zoom - 4)).toFixed(0)}px`; const w = el.offsetWidth, r = [x - w / 2 + 1, y, x + w / 2 - 1, y + el.offsetHeight - 1]; const ok = !hits(r) || b.rank >= 5e5; if (ok) taken.push(r);
      el.style.visibility = ok ? "visible" : "hidden"; el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translateX(-50%)`; el.style.zIndex = b.rank >= 5e5 ? "2" : "1";
    }
  }
}
