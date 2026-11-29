// Runs the layout in time slices with a hard time cap, reporting progress after every slice. Used by the worker and by
// the main-thread fallback; the only difference is the slice length and how the next slice is scheduled.
import { initialPlacement, createSim, tick } from "./layout-core.js";

export function runLayout(L, { maxMs = 6000, sliceMs = 40, schedule = (f) => setTimeout(f, 0), onProgress, onDone }) {
  initialPlacement(L);
  const S = createSim(L);
  const t0 = performance.now();
  let stopped = false;
  onProgress(L.pos, S.alpha, 0, true);
  const step = () => {
    if (stopped) return;
    const s0 = performance.now(); let going = true;
    while (going && performance.now() - s0 < sliceMs) going = tick(S);
    const elapsed = performance.now() - t0;
    if (!going || elapsed > maxMs) { stopped = true; onProgress(L.pos, S.alpha, S.ticks, false); onDone({ ticks: S.ticks, ms: elapsed, capped: going }); return; }
    onProgress(L.pos, S.alpha, S.ticks, false);
    schedule(step);
  };
  schedule(step);
  return { stop() { stopped = true; } };
}
