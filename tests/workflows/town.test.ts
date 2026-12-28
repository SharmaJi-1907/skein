import { promises as fs } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module of the viewer
import { PLOT_D, PLOT_W, street, townPlan } from "../../viewer/src/town-plan.js";

type N = { ref: string; layer: number; quiet: boolean; place: string }; type L = { from: string; to: string };
type Plan = { pos: Map<string, { x: number; z: number; c: number }>; districts: { id: string; x0: number; x1: number; z0: number; z1: number }[] };

/** Maps like the engine's, from almost empty to more than it ever sends. The same numbers on every run. */
function maps(): { nodes: N[]; links: L[] }[] {
  let seed = 7; const rnd = (k: number) => { seed = (seed * 48271) % 2147483647; return seed % k; };
  return Array.from({ length: 150 }, () => {
    const nodes: N[] = []; const put = (k: number, place: string, layer: (i: number) => number, quiet = false) => { for (let i = 0; i < k; i++) nodes.push({ ref: `${quiet ? "quiet" : place}${i}`, layer: layer(i), quiet, place }); };
    const deep = 1 + rnd(6); put(rnd(8), "before", () => 0); put(rnd(17), "inner", () => 1 + rnd(deep)); put(rnd(8), "after", () => 8); put(rnd(7), "library", () => 9); put(rnd(5), "inner", () => 0, true);
    const links = nodes.length < 2 ? [] : Array.from({ length: rnd(50) }, () => ({ from: nodes[rnd(nodes.length)]!.ref, to: nodes[rnd(nodes.length)]!.ref })).filter((l) => l.from !== l.to);
    return { nodes, links };
  });
}

describe("the town map", () => {
  it("every part has a plot of its own, inside its district", () => {
    for (const { nodes, links } of maps()) {
      const plan = townPlan(nodes, links) as Plan; expect(plan.pos.size).toBe(nodes.length); const all = [...plan.pos.values()];
      for (let i = 0; i < all.length; i++) for (let j = 0; j < i; j++) expect(Math.abs(all[i]!.x - all[j]!.x) > PLOT_W + 2 || Math.abs(all[i]!.z - all[j]!.z) > PLOT_D + 10).toBe(true);
      for (const n of nodes) { const p = plan.pos.get(n.ref)!, d = plan.districts.find((x) => x.id === (n.quiet ? "quiet" : n.place))!; expect(p.x - PLOT_W / 2 > d.x0 && p.x + PLOT_W / 2 < d.x1 && p.z - PLOT_D / 2 > d.z0 && p.z + PLOT_D / 2 < d.z1).toBe(true); }
      for (const a of plan.districts) for (const b of plan.districts) if (a !== b) expect(a.x1 <= b.x0 || b.x1 <= a.x0 || a.z1 <= b.z0 || b.z1 <= a.z0, `${a.id} and ${b.id} overlap`).toBe(true);
    }
  });
  it("a street never runs through a part, and ends at the right one", () => {
    let streets = 0;
    for (const { nodes, links } of maps()) {
      const plan = townPlan(nodes, links) as Plan;
      for (const l of links) for (const shift of [-0.85, 0, 0.85]) {
        const pts = street(plan, l.from, l.to, shift) as [number, number][]; streets++; const b = plan.pos.get(l.to)!, end = pts[pts.length - 1]!; expect(Math.abs(end[0] - b.x)).toBeCloseTo(PLOT_W / 2 + 0.5); expect(Math.abs(end[1] - b.z)).toBeLessThan(1);
        for (let i = 1; i < pts.length; i++) {
          const [p, q] = [pts[i - 1]!, pts[i]!]; expect(Math.abs(p[0] - q[0]) < 1e-6 || Math.abs(p[1] - q[1]) < 1e-6, "streets are straight").toBe(true);
          for (const [ref, o] of plan.pos) expect(Math.max(p[0], q[0]) > o.x - PLOT_W / 2 + 0.01 && Math.min(p[0], q[0]) < o.x + PLOT_W / 2 - 0.01 && Math.max(p[1], q[1]) > o.z - PLOT_D / 2 + 0.01 && Math.min(p[1], q[1]) < o.z + PLOT_D / 2 - 0.01, `${l.from} to ${l.to} crosses ${ref}`).toBe(false);
        }
      }
    }
    expect(streets).toBeGreaterThan(1000);
  });
  it("its styles never touch the other look or the expert view", async () => {
    const css = (await fs.readFile(path.resolve(import.meta.dirname, "../../viewer/src/town.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "").replace(/@font-face\s*{[^}]*}/g, "").replace(/@media[^{]*{/g, "");
    const shared = [...css.matchAll(/([^{}]+){/g)].flatMap((m) => m[1]!.split(",")).map((s) => s.trim()).filter((s) => s && !s.includes("#guide.town")); expect(shared.length).toBeGreaterThan(0);
    for (const s of shared) expect(/g-look|g-libs|g-zone|^\.g-short$|^\.g-bar > \.g-(crumbs|find|acts)$/.test(s), s).toBe(true);
  });
});
