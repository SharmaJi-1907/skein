// Development tool: screenshot the viewer in headless Chrome over the DevTools protocol and print its timing record.
// Unlike `--screenshot --virtual-time-budget`, real time passes, so the layout worker runs and the numbers are honest.
//   node scripts/viewer-shot.mjs <url> <out.png> [--theme=light|dark] [--w=1400 --h=900] [--wait=<js>] [--after=ms]
//                                [--eval=<js>] [--eval2=<js> --after2=ms] [--flags="<chrome flags>"] [--timeout=ms]
// Prints "waited N ms; perf {...}" (document.body.dataset.perf) and any console errors. Needs google-chrome on PATH.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";

const [url, out, ...rest] = process.argv.slice(2);
if (!url || !out) { console.error("usage: node scripts/viewer-shot.mjs <url> <out.png> [options]"); process.exit(2); }
const opt = Object.fromEntries(rest.map((a) => { const m = a.match(/^--([^=]+)=(.*)$/s); return m ? [m[1], m[2]] : [a.replace(/^--/, ""), true]; }));
const W = Number(opt.w ?? 1400), H = Number(opt.h ?? 900);
const prof = mkdtempSync(join(tmpdir(), "skein-shot-"));
const port = 9300 + Math.floor(Math.random() * 600);
const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", `--user-data-dir=${prof}`, `--remote-debugging-port=${port}`, `--window-size=${W},${H}`, "--hide-scrollbars", ...(opt.flags ? String(opt.flags).split(" ") : []), "about:blank"], { stdio: "ignore" });
chrome.on("error", (e) => { console.error(e.code === "ENOENT" ? "viewer-shot needs google-chrome on PATH (it drives headless Chrome over the DevTools protocol)" : `could not start google-chrome: ${e.message}`); rmSync(prof, { recursive: true, force: true }); process.exit(1); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws, id = 0; const pend = new Map(); const logs = [];
try {
  let targets = [];
  for (let k = 0; k < 60; k++) { try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (targets.length) break; } catch { /* starting */ } await sleep(200); }
  const page = targets.find((t) => t.type === "page");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r));
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
    else if (m.method === "Runtime.exceptionThrown") logs.push("EXCEPTION: " + (m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text));
    else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") logs.push("console.error: " + m.params.args.map((a) => a.value ?? a.description).join(" "));
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send("Runtime.enable"); await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  if (opt.theme) await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: opt.theme }] });
  const t0 = Date.now();
  await send("Page.navigate", { url });
  const evalJs = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
  const wait = opt.wait ?? "document.body.dataset.perf";
  const deadline = Date.now() + Number(opt.timeout ?? 60000);
  while (Date.now() < deadline) { if (await evalJs(`!!(${wait})`)) break; await sleep(150); }
  const waited = Date.now() - t0;
  if (opt.eval) console.log("eval:", JSON.stringify(await evalJs(opt.eval)));
  await sleep(Number(opt.after ?? 600));
  if (opt.eval2) { console.log("eval2:", JSON.stringify(await evalJs(opt.eval2))); await sleep(Number(opt.after2 ?? 900)); }
  const perf = await evalJs("document.body.dataset.perf || null");
  const shot = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(out, Buffer.from(shot.result.data, "base64"));
  console.log(`waited ${waited} ms; perf ${perf}`);
  for (const l of logs) console.log(l);
} finally {
  try { ws?.close(); } catch { /* closed */ }
  chrome.kill("SIGKILL"); await sleep(300);
  try { rmSync(prof, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(0);
