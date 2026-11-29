// Layout worker. Bundled to a string at build time and started from a Blob URL, so it runs under the webview CSP
// (worker-src blob:) without a separate file. Receives typed arrays, posts positions after every slice.
import { runLayout } from "./layout-run.js";

let job = null;
self.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === "stop") { job?.stop(); job = null; return; }
  if (m.type !== "start") return;
  job?.stop();
  const id = m.id;
  self.postMessage({ type: "alive", id }); // lets the page tell a slow worker from a silent one
  job = runLayout(m.L, {
    maxMs: m.maxMs, sliceMs: 45,
    onProgress: (pos, alpha, ticks) => { const copy = pos.slice(); self.postMessage({ type: "progress", id, pos: copy, alpha, ticks }, [copy.buffer]); },
    onDone: (info) => self.postMessage({ type: "done", id, info }),
  });
};
