#!/usr/bin/env node
// Time one index run of a Skein build and print per-stage durations (from the progress messages), peak RSS and db size.
// Usage: node scripts/bench-index.mjs <skein build root> <workspace> <index file> [--reset]
// Measurement only: never part of the product.
import { pathToFileURL } from "node:url";
import { statSync } from "node:fs";
import * as path from "node:path";
const [buildRoot, ws, idx, ...rest] = process.argv.slice(2);
const { indexWorkspace } = await import(pathToFileURL(path.join(path.resolve(buildRoot), "dist/application/index.js")).href);
const t0 = performance.now(); let last = t0; let stage = "start"; const stages = {};
const mark = (next) => { const now = performance.now(); stages[stage] = (stages[stage] ?? 0) + (now - last); last = now; stage = next; };
const r = await indexWorkspace(ws, { reset: rest.includes("--reset"), indexFile: path.resolve(idx), onProgress: (m) => {
  const s = m.startsWith("parsed ") ? "parse" : m.startsWith("stage: ") ? m.slice(7) : m;
  if (s !== stage) mark(s);
} });
mark("end");
let db = 0; for (const s of ["", "-wal"]) { try { db += statSync(path.resolve(idx) + s).size; } catch {} }
const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v)]));
console.log(JSON.stringify({ totalMs: Math.round(performance.now() - t0), reportMs: r.durationMs, files: r.counts.files, parsed: r.counts.parsed, reused: r.counts.reused,
  nodes: r.counts.nodes, edges: r.counts.edges, failures: r.counts.failures, peakRssMB: Math.round(process.resourceUsage().maxRSS / 1024), dbMB: Math.round(db / 1048576), stages: round(stages) }));
