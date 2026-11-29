// Scene: instanced nodes (one InstancedMesh per shape), all edges in one LineSegments with a screen-space dash shader
// (solid certain, dashed probable, dotted unknown: the pattern is in pixels so it holds at every zoom), an emphasis layer
// drawn twice with a one-pixel offset for highlighted edges, DOM labels placed with overlap culling, screen-space
// picking, and render-on-demand (the loop stops when nothing moves).
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { FLAG_GHOST, FLAG_STUB, FLAG_COLLAPSED } from "./model.js";

/** One silhouette per kind, so kinds stay apart in greyscale and when colour shows language. Mirrored by icons.js. */
export const SHAPE_OF = { folder: "plate", file: "card", library_wall: "slab", class: "dodeca", function: "sphere", method: "capsule", module_code: "disc", global: "diamond", endpoint: "cone", entry_point: "sphere", unknown: "ring" };
const SHAPES = ["sphere", "plate", "card", "slab", "dodeca", "capsule", "disc", "diamond", "cone", "ring"];
const shapeOf = (k) => SHAPE_OF[k] ?? "sphere";
const FLAT_SHADED = new Set(["plate", "slab", "dodeca", "diamond", "cone"]);
/** Shapes lying in the XZ plane in 3D; in flat mode they are turned to face the camera. */
const LIES_FLAT = new Set(["plate", "disc"]);
function roundedCard(w, h, d, r) {
  const sh = new THREE.Shape(); const x = -w / 2, y = -h / 2;
  sh.moveTo(x + r, y); sh.lineTo(x + w - r, y); sh.quadraticCurveTo(x + w, y, x + w, y + r); sh.lineTo(x + w, y + h - r); sh.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  sh.lineTo(x + r, y + h); sh.quadraticCurveTo(x, y + h, x, y + h - r); sh.lineTo(x, y + r); sh.quadraticCurveTo(x, y, x + r, y);
  const g = new THREE.ExtrudeGeometry(sh, { depth: d, bevelEnabled: true, bevelThickness: 0.1, bevelSize: 0.1, bevelSegments: 1, curveSegments: 3 });
  g.translate(0, 0, -d / 2); g.computeVertexNormals(); return g;
}
const GEOMETRY = {
  sphere: (n) => new THREE.IcosahedronGeometry(1, n > 5000 ? 1 : 2), // 80 or 320 triangles: large graphs stay cheap
  plate: () => new THREE.CylinderGeometry(1.3, 1.3, 0.26, 6),
  card: () => roundedCard(1.45, 1.85, 0.6, 0.32),
  slab: () => new THREE.BoxGeometry(0.5, 2.5, 1.9),
  dodeca: () => new THREE.DodecahedronGeometry(1.25, 0),
  capsule: () => new THREE.CapsuleGeometry(0.48, 0.85, 2, 8),
  disc: () => new THREE.CylinderGeometry(1.05, 1.05, 0.48, 16),
  diamond: () => new THREE.OctahedronGeometry(1.1, 0),
  cone: () => new THREE.ConeGeometry(0.95, 1.7, 10),
  ring: () => new THREE.TorusGeometry(0.8, 0.26, 6, 16),
};

const EDGE_VS = `
attribute vec3 aOther; attribute float aSide; attribute vec4 aColor; attribute float aPattern;
uniform vec2 uViewport; uniform float uOffset;
varying vec4 vColor; varying float vPattern; varying float vDistW; varying float vW; varying float vDepth;
void main() {
  vDepth = -(modelViewMatrix * vec4(position, 1.0)).z;
  vec4 c0 = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  vec4 c1 = projectionMatrix * modelViewMatrix * vec4(aOther, 1.0);
  vec2 s0 = c0.xy / max(abs(c0.w), 1e-4) * 0.5 * uViewport;
  vec2 s1 = c1.xy / max(abs(c1.w), 1e-4) * 0.5 * uViewport;
  vec2 dir = s1 - s0; float L = length(dir);
  vec2 perp = L > 0.0 ? vec2(-dir.y, dir.x) / L : vec2(0.0);
  if (aSide > 0.5) perp = -perp; // the far vertex sees the segment reversed
  gl_Position = c0;
  gl_Position.xy += perp * uOffset * 2.0 / uViewport * c0.w;
  vDistW = aSide * L * c0.w; vW = c0.w;
  vColor = aColor; vPattern = aPattern;
}`;
const EDGE_FS = `
varying vec4 vColor; varying float vPattern; varying float vDistW; varying float vW; varying float vDepth;
uniform vec3 uFogColor; uniform float uFogNear; uniform float uFogFar;
void main() {
  if (vColor.a <= 0.003) discard;
  float d = vDistW / vW;
  if (vPattern > 1.5) { if (mod(d, 6.0) > 2.2) discard; }        // dotted: unknown
  else if (vPattern > 0.5) { if (mod(d, 14.0) > 8.0) discard; }  // dashed: probable
  float f = smoothstep(uFogNear, uFogFar, vDepth); // distance fog: far links recede
  gl_FragColor = vec4(mix(vColor.rgb, uFogColor, f * 0.8), vColor.a * (1.0 - f * 0.55));
}`;

// The floor: a receding grid that fades out radially and with distance (a calm cue that this is a space).
const GRID_VS = `varying vec3 vWorld; varying float vDepth;
void main() { vec4 w = modelMatrix * vec4(position, 1.0); vWorld = w.xyz; vec4 mv = viewMatrix * w; vDepth = -mv.z; gl_Position = projectionMatrix * mv; }`;
const GRID_FS = `varying vec3 vWorld; varying float vDepth;
uniform vec3 uColor; uniform float uCell; uniform vec2 uCenter; uniform float uRadius; uniform float uOpacity;
uniform vec3 uFogColor; uniform float uFogNear; uniform float uFogFar;
float line(vec2 p, float cell) { vec2 q = p / cell; vec2 g = abs(fract(q - 0.5) - 0.5) / max(fwidth(q), vec2(1e-4)); return 1.0 - min(min(g.x, g.y), 1.0); }
void main() {
  vec2 p = vWorld.xz;
  float a = line(p, uCell) * 0.45 + line(p, uCell * 5.0) * 0.9;
  float d = length(p - uCenter);
  a *= 1.0 - smoothstep(uRadius * 0.55, uRadius * 1.9, d);
  a *= 1.0 - smoothstep(uFogNear, uFogFar * 1.15, vDepth) * 0.9;
  a *= uOpacity;
  if (a < 0.004) discard;
  gl_FragColor = vec4(uColor, a);
}`;
// Folder shadows on the floor: soft discs with a faint rim, one per folder cluster.
const SHADOW_VS = `varying vec2 vUv; varying vec3 vCol;
void main() {
  vUv = uv * 2.0 - 1.0; vec4 p = vec4(position, 1.0);
  #ifdef USE_INSTANCING
  p = instanceMatrix * p;
  #endif
  #ifdef USE_INSTANCING_COLOR
  vCol = instanceColor;
  #else
  vCol = vec3(1.0);
  #endif
  gl_Position = projectionMatrix * modelViewMatrix * p;
}`;
const SHADOW_FS = `varying vec2 vUv; varying vec3 vCol; uniform float uOpacity;
void main() {
  float r = length(vUv); if (r > 1.0) discard;
  float a = (1.0 - smoothstep(0.2, 1.0, r)) * 0.7 + smoothstep(0.86, 0.92, r) * (1.0 - smoothstep(0.94, 0.99, r)) * 0.35;
  gl_FragColor = vec4(vCol, a * uOpacity);
}`;

export class GraphScene {
  constructor(canvas, labelLayer) {
    this.canvas = canvas; this.labelLayer = labelLayer;
    // preserveDrawingBuffer: the last frame stays on the canvas while the loop is idle (screenshots, hidden webviews).
    // alpha: the stage's CSS gradient shows through, so the background follows the theme tokens.
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true, powerPreference: "high-performance" });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.5, 200000);
    this.camera.position.set(0, 0, 800);
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x404050, 1.6); this.scene.add(this.hemi);
    this.dirLight = new THREE.DirectionalLight(0xffffff, 1.4); this.camera.add(this.dirLight); this.dirLight.position.set(0.4, 0.8, 1);
    this.scene.add(this.camera);
    this.controls = new OrbitControls(this.camera, canvas);
    Object.assign(this.controls, { enableDamping: true, dampingFactor: 0.12, zoomToCursor: true, screenSpacePanning: true, rotateSpeed: 0.7, zoomSpeed: 1.1, minDistance: 2, maxDistance: 150000 });
    this.controls.addEventListener("start", () => { this.interacting = true; this.onInteract?.(true); this.invalidate(); });
    this.controls.addEventListener("end", () => { this.interacting = false; this.onInteract?.(false); this.invalidate(); });
    this.controls.addEventListener("change", () => { this.projDirty = true; this.labelsDirty = true; this.cameraMoved = performance.now(); this.invalidate(); });
    this.meshes = {}; this.edges = null; this.emph = null; this.labels = []; this.anim = null;
    this.running = false; this.needs = true; this.projDirty = true; this.labelsDirty = true; this.cameraMoved = 0; this.lastLabelAt = 0;
    this.mode3d = true; this.thinWhileMoving = false;
    this.hoverRing = this.makeRing(); this.selectRing = this.makeRing(); this.scene.add(this.hoverRing, this.selectRing);
    this.fogU = { uFogColor: { value: new THREE.Color(0x15181e) }, uFogNear: { value: 1e9 }, uFogFar: { value: 2e9 } };
    this.buildSpace();
    this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(canvas.parentElement);
    this.resize();
  }
  makeRing() {
    const g = new THREE.RingGeometry(1.25, 1.5, 40);
    const m = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.95, depthTest: false, side: THREE.DoubleSide, fog: false });
    const r = new THREE.Mesh(g, m); r.visible = false; r.renderOrder = 10; return r;
  }
  setInsetLeft(px) { if (Math.abs((this.insetLeft || 0) - px) < 2) return; this.insetLeft = px; this.resize(); }
  setTheme(t) {
    this.theme = t;
    this.fogU.uFogColor.value.set(t.fog);
    if (this.scene.fog) this.scene.fog.color.set(t.fog);
    this.gridMat.uniforms.uColor.value.set(t.grid); this.gridMat.uniforms.uOpacity.value = t.dark ? 0.16 : 0.2;
    this.shadowMat.uniforms.uOpacity.value = t.dark ? 0.24 : 0.16;
    this.dropMat.color.set(t.grid); this.dropMat.opacity = t.dark ? 0.16 : 0.2;
    if (this.entryMesh) this.entryMesh.material.color.set(t.entry);
    this.hemi.groundColor = new THREE.Color(t.dark ? 0x30303a : 0x9a9aa6);
    this.hemi.intensity = t.dark ? 1.5 : 1.9; this.dirLight.intensity = t.dark ? 1.3 : 0.9;
    this.hoverRing.material.color = new THREE.Color(t.muted); this.selectRing.material.color = new THREE.Color(t.accent);
    this.invalidate();
  }
  resize() {
    const el = this.canvas.parentElement; const w = el.clientWidth || 1, h = el.clientHeight || 1;
    this.renderer.setSize(w, h, false); this.camera.aspect = w / h;
    // keep the graph centred in the part of the stage not covered by the legend card
    const inset = Math.min(this.insetLeft || 0, w * 0.4);
    // the full virtual frame is w + inset wide, so the aspect must be too (else the picture is stretched)
    if (inset > 0) { this.camera.aspect = (w + inset) / h; this.camera.setViewOffset(w + inset, h, 0, 0, w, h); } else this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
    this.w = w; this.h = h;
    for (const m of [this.edges, ...(this.emph ?? [])]) if (m) m.material.uniforms.uViewport.value.set(w, h);
    this.projDirty = true; this.labelsDirty = true; this.invalidate();
  }

  // ---------- graph ----------
  setGraph(G) {
    this.dispose();
    this.G = G;
    const n = G.n;
    this.pos = new Float32Array(n * 3); this.scale = new Float32Array(n); this.colors = new Float32Array(n * 3);
    this.slot = new Int32Array(n); this.shapeIx = new Uint8Array(n);
    const shapes = SHAPES;
    const lists = shapes.map(() => []);
    for (let i = 0; i < n; i++) { const s = shapes.indexOf(shapeOf(G.kind[i])); this.shapeIx[i] = s; this.slot[i] = lists[s].length; lists[s].push(i); }
    this.shapeLists = lists.map((l) => Int32Array.from(l));
    this.meshes = shapes.map((s, k) => {
      if (!lists[k].length) return null;
      const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: FLAT_SHADED.has(s) });
      if (s === "plate") Object.assign(mat, { transparent: true, opacity: 0.6, depthWrite: false }); // folders: translucent platforms
      const mesh = new THREE.InstancedMesh(GEOMETRY[s](n), mat, lists[k].length);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(lists[k].length * 3), 3);
      mesh.frustumCulled = false; mesh.renderOrder = s === "plate" ? 1 : 2;
      this.scene.add(mesh); return mesh;
    });
    // edges: 2 vertices per edge
    const m = G.m;
    const geo = new THREE.BufferGeometry();
    this.ePos = new Float32Array(m * 6); this.eOther = new Float32Array(m * 6); this.eColor = new Float32Array(m * 8);
    const side = new Float32Array(m * 2), pattern = new Float32Array(m * 2);
    for (let e = 0; e < m; e++) { side[e * 2] = 0; side[e * 2 + 1] = 1; const c = G.econf[e]; pattern[e * 2] = pattern[e * 2 + 1] = c === 1 ? 1 : c === 2 ? 2 : 0; }
    geo.setAttribute("position", new THREE.BufferAttribute(this.ePos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute("aOther", new THREE.BufferAttribute(this.eOther, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute("aColor", new THREE.BufferAttribute(this.eColor, 4).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute("aSide", new THREE.BufferAttribute(side, 1));
    geo.setAttribute("aPattern", new THREE.BufferAttribute(pattern, 1));
    this.edges = new THREE.LineSegments(geo, this.edgeMaterial(0));
    this.edges.frustumCulled = false; this.edges.renderOrder = 1;
    this.scene.add(this.edges);
    this.ePattern = pattern;
    this.proj = new Float32Array(n * 3); // screen x, y, radius px (NaN when behind)
    this.projDirty = true; this.labelsDirty = true;
    this.importance = new Float32Array(n);
    const KW = { folder: 2.6, file: 2.2, library_wall: 2.4, class: 1.6, function: 1.25, method: 1.0, module_code: 0.7, global: 0.6, endpoint: 1.2, entry_point: 1.2, unknown: 0.25 };
    for (let i = 0; i < n; i++) this.importance[i] = (KW[G.kind[i]] ?? 1) * Math.log2(2 + G.fanIn[i] + (G.kind[i] === "file" ? G.weight[i] * 0.05 : 0) + (G.kind[i] === "folder" ? G.below[i] * 2 : 0));
    // On larger projects a folder holding a single file is not a landmark; its file is labelled instead.
    this.skipLabel = new Uint8Array(n);
    let folders = 0; for (let i = 0; i < n; i++) if (G.kind[i] === "folder") folders++;
    if (folders > 40) for (let i = 0; i < n; i++) if (G.kind[i] === "folder" && G.below[i] < 2) this.skipLabel[i] = 1;
    this.ensureLabelPool(90);
  }
  edgeMaterial(offset) {
    return new THREE.ShaderMaterial({ vertexShader: EDGE_VS, fragmentShader: EDGE_FS, transparent: true, depthWrite: false, depthTest: true,
      uniforms: { uViewport: { value: new THREE.Vector2(this.w || 1, this.h || 1) }, uOffset: { value: offset }, ...this.fogU } });
  }
  dispose() {
    for (const m of Object.values(this.meshes ?? {})) if (m) { this.scene.remove(m); m.geometry.dispose(); m.material.dispose(); }
    if (this.edges) { this.scene.remove(this.edges); this.edges.geometry.dispose(); this.edges.material.dispose(); this.edges = null; }
    this.clearEmphasis();
    this.meshes = {};
  }

  /** Positions (3 per node), visual radius per node (0 hides it), colours (3 per node). */
  updateNodes(pos, scale, colors) {
    const G = this.G; if (!G) return;
    if (pos) this.pos.set(pos);
    if (scale) this.scale.set(scale);
    if (colors) this.colors.set(colors);
    for (let s = 0; s < this.meshes.length; s++) {
      const mesh = this.meshes[s]; if (!mesh) continue;
      const list = this.shapeLists[s], arr = mesh.instanceMatrix.array, col = mesh.instanceColor.array;
      const turn = !this.mode3d && LIES_FLAT.has(SHAPES[s]); // flat mode looks down -z: stand plates and discs up to face it
      for (let k = 0; k < list.length; k++) {
        const i = list[k], r = this.scale[i], o = k * 16;
        arr[o] = r; arr[o + 1] = 0; arr[o + 2] = 0; arr[o + 3] = 0;
        if (turn) { arr[o + 4] = 0; arr[o + 5] = 0; arr[o + 6] = r; arr[o + 7] = 0; arr[o + 8] = 0; arr[o + 9] = -r; arr[o + 10] = 0; arr[o + 11] = 0; }
        else { arr[o + 4] = 0; arr[o + 5] = r; arr[o + 6] = 0; arr[o + 7] = 0; arr[o + 8] = 0; arr[o + 9] = 0; arr[o + 10] = r; arr[o + 11] = 0; }
        arr[o + 12] = this.pos[i * 3]; arr[o + 13] = this.pos[i * 3 + 1]; arr[o + 14] = this.pos[i * 3 + 2]; arr[o + 15] = 1;
        col[k * 3] = this.colors[i * 3]; col[k * 3 + 1] = this.colors[i * 3 + 1]; col[k * 3 + 2] = this.colors[i * 3 + 2];
      }
      mesh.instanceMatrix.needsUpdate = true; mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere?.();
    }
    if (pos) this.updateEdgePositions();
    this.updateEntries(); this.spaceDirty = true;
    this.projDirty = true; this.labelsDirty = true; this.invalidate();
  }

  // ---------- the space: floor grid, folder shadows, drop lines (3D only) ----------
  buildSpace() {
    this.space = new THREE.Group(); this.scene.add(this.space);
    this.gridMat = new THREE.ShaderMaterial({ vertexShader: GRID_VS, fragmentShader: GRID_FS, transparent: true, depthWrite: false, side: THREE.DoubleSide,
      uniforms: { uColor: { value: new THREE.Color(0x9aa7bf) }, uCell: { value: 20 }, uCenter: { value: new THREE.Vector2() }, uRadius: { value: 500 }, uOpacity: { value: 0.16 }, ...this.fogU } });
    const pg = new THREE.PlaneGeometry(1, 1); pg.rotateX(-Math.PI / 2);
    this.grid = new THREE.Mesh(pg, this.gridMat); this.grid.renderOrder = -2; this.grid.frustumCulled = false;
    this.shadowMat = new THREE.ShaderMaterial({ vertexShader: SHADOW_VS, fragmentShader: SHADOW_FS, transparent: true, depthWrite: false, uniforms: { uOpacity: { value: 0.16 } } });
    this.dropMat = new THREE.LineBasicMaterial({ color: 0x9aa7bf, transparent: true, opacity: 0.16, depthWrite: false });
    this.space.add(this.grid);
    this.groups = [];
  }
  /** Folder clusters to ground: [{ hub: node index, members: node indices, extra: radius added per member }]. */
  setGroups(groups, color) {
    this.groups = groups; this.groupColor = color;
    if (this.shadows) { this.space.remove(this.shadows); this.shadows.geometry.dispose(); this.shadows = null; }
    if (this.drops) { this.space.remove(this.drops); this.drops.geometry.dispose(); this.drops = null; }
    if (groups.length) {
      const pg = new THREE.PlaneGeometry(2, 2); pg.rotateX(-Math.PI / 2);
      this.shadows = new THREE.InstancedMesh(pg, this.shadowMat, groups.length);
      this.shadows.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(groups.length * 3), 3);
      this.shadows.frustumCulled = false; this.shadows.renderOrder = -1;
      const dg = new THREE.BufferGeometry(); dg.setAttribute("position", new THREE.BufferAttribute(new Float32Array(groups.length * 6), 3));
      this.drops = new THREE.LineSegments(dg, this.dropMat); this.drops.frustumCulled = false; this.drops.renderOrder = -1;
      this.space.add(this.shadows, this.drops);
    }
    this.spaceDirty = true; this.invalidate();
  }
  updateSpace() {
    this.spaceDirty = false;
    const G = this.G; if (!G) return;
    this.space.visible = this.mode3d;
    if (!this.mode3d) return;
    const P = this.pos, S = this.scale;
    let cx = 0, cz = 0, k = 0, minY = Infinity;
    const ground = (i) => S[i] > 0 && !(G.flags[i] & (FLAG_GHOST | FLAG_STUB)) && G.kind[i] !== "library_wall"; // walls and stubs sit on the boundary
    for (let i = 0; i < G.n; i++) if (ground(i)) { cx += P[i * 3]; cz += P[i * 3 + 2]; k++; if (P[i * 3 + 1] - S[i] < minY) minY = P[i * 3 + 1] - S[i]; }
    if (!k) return;
    cx /= k; cz /= k;
    let R = 1; for (let i = 0; i < G.n; i++) if (ground(i)) { const d = Math.hypot(P[i * 3] - cx, P[i * 3 + 2] - cz) + S[i]; if (d > R) R = d; }
    const floor = minY - Math.max(R * 0.05, 4);
    this.spaceInfo = { cx, cz, R, floor };
    this.grid.position.set(cx, floor, cz); this.grid.scale.set(R * 8, 1, R * 8);
    const u = this.gridMat.uniforms; u.uCenter.value.set(cx, cz); u.uRadius.value = R; u.uCell.value = niceStep(R / 6);
    if (this.shadows) {
      const m = this.shadows.instanceMatrix.array, col = this.shadows.instanceColor.array, dp = this.drops.geometry.attributes.position.array;
      const c = this.groupColor ?? [0.6, 0.65, 0.75];
      this.groups.forEach((g, j) => {
        let x = 0, z = 0, n = 0;
        for (const i of g.members) if (S[i] > 0) { x += P[i * 3]; z += P[i * 3 + 2]; n++; }
        let r = 0;
        if (n) { x /= n; z /= n; for (let t = 0; t < g.members.length; t++) { const i = g.members[t]; if (S[i] > 0) { const d = Math.hypot(P[i * 3] - x, P[i * 3 + 2] - z) + S[i] + (g.extra ? g.extra[t] : 0); if (d > r) r = d; } } }
        const h = g.hub, show = n > 0 && S[h] > 0;
        const rad = show ? Math.max(r * 1.12, 6) : 0;
        m.set([rad, 0, 0, 0, 0, 1, 0, 0, 0, 0, rad, 0, x, floor + 0.05 + j * 0.002, z, 1], j * 16);
        col[j * 3] = c[0]; col[j * 3 + 1] = c[1]; col[j * 3 + 2] = c[2];
        const hy = show ? P[h * 3 + 1] - S[h] : floor;
        dp.set([P[h * 3], hy, P[h * 3 + 2], P[h * 3], show ? floor : hy, P[h * 3 + 2]], j * 6);
      });
      this.shadows.instanceMatrix.needsUpdate = true; this.shadows.instanceColor.needsUpdate = true; this.drops.geometry.attributes.position.needsUpdate = true;
    }
  }
  /** Fog follows the camera: the graph's far side recedes, the near side stays crisp. Off in flat mode. */
  updateFog() {
    const on = this.mode3d && this.spaceInfo;
    if (!on) { this.scene.fog = null; this.fogU.uFogNear.value = 1e9; this.fogU.uFogFar.value = 2e9; return; }
    const d = this.camera.position.distanceTo(this.controls.target), R = this.spaceInfo.R;
    const near = Math.max(1, d - R * 0.2), far = d + R * 2.6;
    if (!this.scene.fog) this.scene.fog = new THREE.Fog(this.fogU.uFogColor.value.clone(), near, far);
    this.scene.fog.color.copy(this.fogU.uFogColor.value); this.scene.fog.near = near; this.scene.fog.far = far;
    this.fogU.uFogNear.value = near; this.fogU.uFogFar.value = far;
  }
  /** A thin halo around nodes that are entry points (from the facts), in the entry accent colour. */
  setEntryNodes(list) {
    if (this.entryMesh) { this.scene.remove(this.entryMesh); this.entryMesh.geometry.dispose(); this.entryMesh.material.dispose(); this.entryMesh = null; }
    this.entryList = list ?? [];
    if (!this.entryList.length) return;
    const g = new THREE.TorusGeometry(1, 0.06, 4, 40);
    this.entryMesh = new THREE.InstancedMesh(g, new THREE.MeshBasicMaterial({ color: this.theme?.entry ?? 0xf5cf62, fog: false }), this.entryList.length);
    this.entryMesh.frustumCulled = false; this.entryMesh.renderOrder = 3;
    this.scene.add(this.entryMesh); this.updateEntries();
  }
  updateEntries() {
    if (!this.entryMesh) return;
    const a = this.entryMesh.instanceMatrix.array;
    this.entryList.forEach((i, k) => {
      const r = this.scale[i] > 0 ? this.scale[i] * 1.9 : 0, x = this.pos[i * 3], y = this.pos[i * 3 + 1], z = this.pos[i * 3 + 2];
      if (this.mode3d) a.set([r, 0, 0, 0, 0, 0, r, 0, 0, -r, 0, 0, x, y, z, 1], k * 16); // horizontal halo
      else a.set([r, 0, 0, 0, 0, r, 0, 0, 0, 0, r, 0, x, y, z, 1], k * 16);
    });
    this.entryMesh.instanceMatrix.needsUpdate = true;
  }
  updateEdgePositions() {
    const G = this.G, P = this.pos, ep = this.ePos, eo = this.eOther;
    for (let e = 0; e < G.m; e++) {
      const a = G.esrc[e] * 3, b = G.edst[e] * 3, o = e * 6;
      ep[o] = P[a]; ep[o + 1] = P[a + 1]; ep[o + 2] = P[a + 2]; ep[o + 3] = P[b]; ep[o + 4] = P[b + 1]; ep[o + 5] = P[b + 2];
      eo[o] = P[b]; eo[o + 1] = P[b + 1]; eo[o + 2] = P[b + 2]; eo[o + 3] = P[a]; eo[o + 4] = P[a + 1]; eo[o + 5] = P[a + 2];
    }
    const g = this.edges.geometry; g.attributes.position.needsUpdate = true; g.attributes.aOther.needsUpdate = true;
    if (this.emphList) this.setEmphasis(this.emphList, this.emphColors);
  }
  /** rgba per edge (4 floats); the source end is drawn at 55% of the alpha so direction reads as "fades toward the caller". */
  updateEdgeColors(rgba) {
    const c = this.eColor;
    for (let e = 0; e < this.G.m; e++) {
      const o = e * 8, s = e * 4;
      c[o] = rgba[s]; c[o + 1] = rgba[s + 1]; c[o + 2] = rgba[s + 2]; c[o + 3] = rgba[s + 3] * 0.55;
      c[o + 4] = rgba[s]; c[o + 5] = rgba[s + 1]; c[o + 6] = rgba[s + 2]; c[o + 7] = rgba[s + 3];
    }
    this.edges.geometry.attributes.aColor.needsUpdate = true; this.invalidate();
  }
  /** Highlighted edges drawn again, twice with a sub-pixel offset either side, so they read about 2 px wide. */
  setEmphasis(list, colors) {
    this.clearEmphasis();
    this.emphList = list; this.emphColors = colors;
    if (!list || !list.length) return;
    const G = this.G, P = this.pos, k = list.length;
    const pos = new Float32Array(k * 6), oth = new Float32Array(k * 6), col = new Float32Array(k * 8), side = new Float32Array(k * 2), pat = new Float32Array(k * 2);
    list.forEach((e, j) => {
      const a = G.esrc[e] * 3, b = G.edst[e] * 3, o = j * 6;
      pos.set([P[a], P[a + 1], P[a + 2], P[b], P[b + 1], P[b + 2]], o); oth.set([P[b], P[b + 1], P[b + 2], P[a], P[a + 1], P[a + 2]], o);
      const c = colors[j]; col.set([c[0], c[1], c[2], c[3] * 0.7, c[0], c[1], c[2], c[3]], j * 8);
      side[j * 2 + 1] = 1; pat[j * 2] = pat[j * 2 + 1] = this.ePattern[e * 2];
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3)); geo.setAttribute("aOther", new THREE.BufferAttribute(oth, 3));
    geo.setAttribute("aColor", new THREE.BufferAttribute(col, 4)); geo.setAttribute("aSide", new THREE.BufferAttribute(side, 1)); geo.setAttribute("aPattern", new THREE.BufferAttribute(pat, 1));
    this.emph = [-0.5, 0.5].map((off) => { const l = new THREE.LineSegments(geo, this.edgeMaterial(off)); l.frustumCulled = false; l.renderOrder = 3; this.scene.add(l); return l; });
    this.invalidate();
  }
  clearEmphasis() {
    if (this.emph) { this.emph[0].geometry.dispose(); for (const l of this.emph) { this.scene.remove(l); l.material.dispose(); } }
    this.emph = null; this.emphList = null;
  }

  // ---------- camera ----------
  setMode3d(on) {
    this.mode3d = on; this.spaceDirty = true;
    this.canvas.parentElement.classList.toggle("flat", !on);
    const c = this.controls;
    c.enableRotate = on;
    c.mouseButtons = on ? { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN } : { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    c.touches = on ? { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN } : { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_PAN };
  }
  /** Bounding sphere of the nodes with scale > 0 (or of `only`). */
  bounds(only) {
    const P = this.pos, S = this.scale; let cx = 0, cy = 0, cz = 0, k = 0;
    const each = (f) => { if (only) { for (const i of only) f(i); } else for (let i = 0; i < this.G.n; i++) if (S[i] > 0) f(i); };
    each((i) => { cx += P[i * 3]; cy += P[i * 3 + 1]; cz += P[i * 3 + 2]; k++; });
    if (!k) return null;
    cx /= k; cy /= k; cz /= k; let r = 0;
    each((i) => { const d = Math.hypot(P[i * 3] - cx, P[i * 3 + 1] - cy, P[i * 3 + 2] - cz) + S[i]; if (d > r) r = d; });
    return { c: new THREE.Vector3(cx, cy, cz), r: Math.max(r, 12) };
  }
  /** Smallest camera distance (along the current view direction) that keeps every node in the frustum. */
  fit(only, animate = true, resetDir = false) {
    const P = this.pos, S = this.scale;
    const ids = only ?? (() => { const l = []; for (let i = 0; i < this.G.n; i++) if (S[i] > 0) l.push(i); return l; })();
    if (!ids.length) return;
    let dir = this.camera.position.clone().sub(this.controls.target);
    if (!this.mode3d) dir.set(0, 0, 1); else if (resetDir || dir.lengthSq() < 1e-6) dir.set(0.2, 1.15, 1); // from above at about 50 degrees: the floor and the clusters both read
    dir.normalize();
    if (resetDir) this.camera.up.set(0, 1, 0);
    const up = this.mode3d ? this.camera.up.clone() : new THREE.Vector3(0, 1, 0);
    const right = new THREE.Vector3().crossVectors(up, dir).normalize(); up.crossVectors(dir, right).normalize();
    // Frame the project's own code; boundary nodes (walls, stubs, unresolved markers) may widen the frame by 30% at most.
    const G = this.G, core = ids.filter((i) => !(G.flags[i] & (FLAG_GHOST | FLAG_STUB)) && G.kind[i] !== "library_wall");
    const base = core.length ? core : ids;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, cz = 0;
    const v = new THREE.Vector3();
    for (const i of base) { v.set(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]); const x = v.dot(right), y = v.dot(up), r = S[i]; if (x - r < minX) minX = x - r; if (x + r > maxX) maxX = x + r; if (y - r < minY) minY = y - r; if (y + r > maxY) maxY = y + r; cz += v.dot(dir); }
    cz /= base.length;
    const mx = (minX + maxX) / 2, my = (minY + maxY) / 2;
    const target = right.clone().multiplyScalar(mx).add(up.clone().multiplyScalar(my)).add(dir.clone().multiplyScalar(cz));
    const tanY = Math.tan(this.camera.fov * Math.PI / 360) * 0.9, inset = Math.min(this.insetLeft || 0, this.w * 0.4);
    const tanX = tanY * Math.max(0.2, (this.w - inset) / this.h);
    const need = (list) => { let d = 10; for (const i of list) { v.set(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]).sub(target); const x = Math.abs(v.dot(right)) + S[i], y = Math.abs(v.dot(up)) + S[i], z = v.dot(dir); d = Math.max(d, z + x / tanX, z + y / tanY); } return d; };
    const dCore = need(base);
    // small graphs: everything in frame; large ones: distant library walls may sit at the edge (up to 1.6× the core frame)
    let d = base === ids ? dCore : ids.length < 400 ? need(ids) : Math.min(need(ids), dCore * 1.6);
    d *= only && ids.length < 50 ? 1.25 : 1.04;
    this.flyTo(target, target.clone().add(dir.multiplyScalar(d)), animate ? 650 : 0);
  }
  /** Moves the camera to look at node i from `dist` away, keeping the current viewing direction. */
  flyToNode(i, dist) {
    const p = new THREE.Vector3(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]);
    const dir = this.mode3d ? this.camera.position.clone().sub(this.controls.target).normalize() : new THREE.Vector3(0, 0, 1);
    this.flyTo(p, p.clone().add(dir.multiplyScalar(dist)), 650);
  }
  flyTo(target, position, ms) {
    if (!this.mode3d) { position.x = target.x; position.y = target.y; this.camera.up.set(0, 1, 0); }
    if (!ms) { this.controls.target.copy(target); this.camera.position.copy(position); this.controls.update(); this.projDirty = true; this.labelsDirty = true; this.invalidate(); return; }
    this.anim = { t0: performance.now(), ms, fromT: this.controls.target.clone(), toT: target.clone(), fromP: this.camera.position.clone(), toP: position.clone() };
    this.invalidate();
  }
  /** Where the pointer (stage px) meets the plane through p facing the camera: the drop point while dragging a node. */
  dragPoint(px, py, p) {
    const ndc = new THREE.Vector2(px / this.w * 2 - 1, -(py / this.h) * 2 + 1);
    const ray = new THREE.Raycaster(); ray.setFromCamera(ndc, this.camera);
    const normal = this.camera.getWorldDirection(new THREE.Vector3());
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, new THREE.Vector3(p[0], p[1], p[2]));
    const hit = ray.ray.intersectPlane(plane, new THREE.Vector3());
    return hit ? [hit.x, hit.y, hit.z] : null;
  }
  isOnScreen(i, margin = 40) {
    this.project(); const x = this.proj[i * 3], y = this.proj[i * 3 + 1];
    return Number.isFinite(x) && x > margin && y > margin && x < this.w - margin && y < this.h - margin;
  }

  // ---------- render loop (on demand) ----------
  invalidate() { this.needs = true; if (!this.running) { this.running = true; nextFrame((t) => this.frame(t)); } }
  frame(t) {
    let active = false;
    if (this.anim) {
      const a = this.anim, k = Math.min(1, (t - a.t0) / a.ms), e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      this.controls.target.lerpVectors(a.fromT, a.toT, e); this.camera.position.lerpVectors(a.fromP, a.toP, e);
      if (k >= 1) this.anim = null; active = true; this.projDirty = true; this.labelsDirty = true;
    }
    const moved = this.controls.update();
    if (moved) active = true;
    if (active || this.needs) {
      this.needs = false;
      const moving = this.interacting || this.anim || performance.now() - this.cameraMoved < 120;
      if (this.edges) this.edges.visible = !(this.thinWhileMoving && moving);
      this.faceRings();
      if (this.spaceDirty) this.updateSpace();
      this.updateFog();
      this.renderer.render(this.scene, this.camera);
      this.frames = (this.frames ?? 0) + 1;
      this.onFrame?.();
      if (this.labelsDirty && (!moving || t - this.lastLabelAt > (this.G && this.G.n > 5000 ? 250 : 60))) { this.lastLabelAt = t; this.labelsDirty = false; this.placeLabels(moving); }
      if (moving && this.thinWhileMoving) setTimeout(() => this.invalidate(), 140);
      if (this.labelsDirty) setTimeout(() => this.invalidate(), 90);
    }
    if (active || this.needs) nextFrame((t2) => this.frame(t2)); else this.running = false;
  }
  faceRings() {
    for (const [ring, i] of [[this.hoverRing, this.hoverIdx], [this.selectRing, this.selectIdx]]) {
      if (i === undefined || i < 0 || !this.G || i >= this.G.n || this.scale[i] <= 0) { ring.visible = false; continue; }
      ring.visible = true; ring.position.set(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]);
      const s = Math.max(this.scale[i] * 1.35, 0.8); ring.scale.set(s, s, s); ring.quaternion.copy(this.camera.quaternion);
    }
  }
  setRings(hover, select) { this.hoverIdx = hover; this.selectIdx = select; this.invalidate(); }

  // ---------- projection, picking, labels ----------
  project() {
    if (!this.projDirty || !this.G) return;
    this.projDirty = false;
    this.camera.updateMatrixWorld(); const m = new THREE.Matrix4().multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse).elements;
    const P = this.pos, out = this.proj, w = this.w, h = this.h, S = this.scale;
    const focal = h / (2 * Math.tan(this.camera.fov * Math.PI / 360));
    for (let i = 0; i < this.G.n; i++) {
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
      const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (cw <= 0.5 || S[i] <= 0) { out[i * 3] = NaN; continue; }
      const cx = (m[0] * x + m[4] * y + m[8] * z + m[12]) / cw, cy = (m[1] * x + m[5] * y + m[9] * z + m[13]) / cw;
      out[i * 3] = (cx + 1) / 2 * w; out[i * 3 + 1] = (1 - cy) / 2 * h; out[i * 3 + 2] = S[i] * focal / cw;
    }
  }
  /** Node under the pointer: the nearest projected node within its radius plus a small tolerance. */
  pick(px, py) {
    if (!this.G) return -1;
    this.project();
    let best = -1, bestScore = Infinity; const pr = this.proj;
    for (let i = 0; i < this.G.n; i++) {
      const x = pr[i * 3]; if (!(x === x)) continue;
      const dx = x - px, dy = pr[i * 3 + 1] - py, r = Math.max(pr[i * 3 + 2], 3) + 4;
      const d2 = dx * dx + dy * dy; if (d2 > r * r) continue;
      const score = Math.sqrt(d2) / r - pr[i * 3 + 2] * 0.001;
      if (score < bestScore) { bestScore = score; best = i; }
    }
    return best;
  }
  ensureLabelPool(k) {
    while (this.labels.length < k) { const el = document.createElement("div"); el.className = "lbl"; el.hidden = true; this.labelLayer.appendChild(el); this.labels.push(el); }
  }
  /** priority(i) → number (higher first) for forced labels; candidates otherwise ranked by importance × on-screen size. */
  setLabelPolicy(forced, dimmed, showDimmed = false) { this.forcedLabels = forced; this.dimmedLabels = dimmed; this.showDimmed = showDimmed; this.labelsDirty = true; this.invalidate(); }
  placeLabels(moving) {
    if (!this.G) return;
    this.project();
    const G = this.G, pr = this.proj, w = this.w, h = this.h;
    // fewer labels on small graphs (they would cover the shapes), more on big screens
    const maxLabels = moving ? 24 : Math.min(80, Math.max(12, Math.round(w * h / 14000)), Math.max(12, Math.round(G.n * 0.4)));
    const placed = [];
    const used = new Set();
    let li = 0;
    const tryPlace = (i, cls) => {
      if (li >= this.labels.length || used.has(i)) return;
      const x = pr[i * 3]; if (!(x === x)) return;
      const y = pr[i * 3 + 1]; if (x < -20 || y < -20 || x > w + 20 || y > h + 20) return;
      const text = labelText(G, i);
      const tw = Math.min(280, text.length * 7.1 + 12), th = 17, gap = 4; // a small gap keeps neighbouring labels apart
      const rr = Math.max(pr[i * 3 + 2], 2);
      // below, above, then right of the node: the first spot that does not overlap a placed label
      // unresolved markers read best to the side of the marker (away from their source's label below)
      const spots = G.flags[i] & FLAG_GHOST ? [[x + rr + 4, y - th / 2], [x - rr - 4 - tw, y - th / 2], [x - tw / 2, y - rr - 3 - th]] : [[x - tw / 2, y + rr + 3], [x - tw / 2, y - rr - 3 - th], [x + rr + 4, y - th / 2]];
      let lx = 0, ly = 0, ok = false;
      for (const [sx, sy] of spots) { if (placed.every((r) => !(sx - gap < r[0] + r[2] && sx + tw + gap > r[0] && sy - gap < r[1] + r[3] && sy + th + gap > r[1]))) { lx = sx; ly = sy; ok = true; break; } }
      if (!ok) return;
      placed.push([lx, ly, tw, th]); used.add(i);
      const el = this.labels[li++];
      if (el.textContent !== text) el.textContent = text;
      el.className = "lbl" + cls + (!cls && this.dimmedLabels && this.dimmedLabels(i) ? " dim" : "") + (G.flags[i] & FLAG_GHOST ? " ghost" : "") + (G.kind[i] === "library_wall" ? " wall" : "") + (G.kind[i] === "folder" ? " folder" : "") + (G.flags[i] & FLAG_STUB ? " stub" : "");
      el.style.transform = `translate(${Math.round(lx)}px, ${Math.round(ly)}px)`;
      el.style.maxWidth = tw + "px";
      el.hidden = false;
    };
    for (const [i, cls] of this.forcedLabels ?? []) tryPlace(i, cls);
    if (li < maxLabels) {
      const cand = [];
      const dim = this.dimmedLabels;
      for (let i = 0; i < G.n; i++) {
        const x = pr[i * 3]; if (!(x === x) || x < 0 || x > w || pr[i * 3 + 1] < 0 || pr[i * 3 + 1] > h) continue;
        if (dim && dim(i) && !this.showDimmed) continue;
        if (this.skipLabel[i]) continue;
        const r = pr[i * 3 + 2]; if (r < 1.2 && G.kind[i] !== "folder" && G.kind[i] !== "library_wall") continue;
        cand.push(i);
      }
      const dimF = this.dimmedLabels;
      const score = (i) => (dimF && dimF(i) ? 0.01 : 1) * this.importance[i] * (0.6 + Math.min(pr[i * 3 + 2], 30) / 6) * (G.kind[i] === "folder" && G.scope !== "file" ? 40 : 1); // folders are the landmarks: label them first
      cand.sort((a, b) => score(b) - score(a));
      for (const i of cand) { if (li >= maxLabels) break; tryPlace(i, ""); }
    }
    for (let k = li; k < this.labels.length; k++) this.labels[k].hidden = true;
  }
}

/**
 * requestAnimationFrame with a timer backstop: whichever fires first runs. Browsers that throttle or withhold
 * animation frames (headless capture, some embedded views) still get the frame drawn and the layout advanced.
 */
export function nextFrame(f) {
  let done = false;
  const run = (t) => { if (done) return; done = true; f(t ?? performance.now()); };
  requestAnimationFrame(run); setTimeout(() => run(performance.now()), 100);
}

/** "averyverylongfoldername" → "averyver…dername": keeps both ends, which is where names differ. */
function middle(s, max) { s = String(s); if (s.length <= max) return s; const k = Math.floor((max - 1) / 2); return s.slice(0, k) + "…" + s.slice(s.length - (max - 1 - k)); }

function niceStep(x) { const p = Math.pow(10, Math.floor(Math.log10(Math.max(x, 1e-3)))); const m = x / p; return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p; }

export function labelText(G, i) {
  const k = G.kind[i];
  if (G.flags[i] & FLAG_GHOST) return "? " + G.name[i];
  if (k === "folder") { const p = G.path[i] ? G.path[i].split("/").slice(-2).map((seg) => middle(seg, 18)).join("/") : G.name[i]; return (G.flags[i] & FLAG_COLLAPSED ? "▸ " : "") + p + "/"; }
  // in a file view, methods carry their class (two classes in one file often share method names)
  if (k === "method" && G.scope === "file" && G.qname?.[i]) return G.qname[i].split(".").slice(-2).join(".") + "()";
  if (k === "method" || k === "function") return G.name[i] + "()";
  return G.name[i];
}
