#!/usr/bin/env node
// Where index memory goes: heap, external (wasm, buffers) and RSS after a forced GC at every stage boundary, plus the size
// of what the run holds for every file (texts, adapter results). Run with --expose-gc.
// Usage: node --expose-gc scripts/bench-memory.mjs <skein build root> <workspace> <index file>
import { pathToFileURL } from "node:url";
import * as path from "node:path";
const [buildRoot, ws, idx] = process.argv.slice(2);
const { indexWorkspace } = await import(pathToFileURL(path.join(path.resolve(buildRoot), "dist/application/index.js")).href);
const mb = (n) => Math.round(n / 1048576);
let last = "";
const sample = (stage) => { globalThis.gc?.(); const m = process.memoryUsage(); console.log(`${stage.padEnd(28)} heapUsed ${mb(m.heapUsed)} MB  external ${mb(m.external)} MB  arrayBuffers ${mb(m.arrayBuffers)} MB  rss ${mb(m.rss)} MB`); };
sample("start");
const r = await indexWorkspace(ws, { reset: true, indexFile: path.resolve(idx), onProgress: (m) => { const s = m.startsWith("parsed ") ? "parse" : m; if (s !== last) { sample(`before ${s}`); last = s; } } });
sample("after index");
console.log(`peak rss ${mb(process.resourceUsage().maxRSS * 1024)} MB; files ${r.counts.files}, parsed ${r.counts.parsed}`);
