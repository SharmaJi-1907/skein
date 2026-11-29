import { describe, it, expect, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fixture } from "../helpers.js";
import { indexWorkspace } from "../../src/application/index.js";

/** The local viewer server (skein view) must not let a page on another site change anything (cross-site request forgery). */
const repo = path.resolve(__dirname, "..", "..");
const built = existsSync(path.join(repo, "viewer", "dist", "index.html"));
let child: ChildProcess | null = null;
afterAll(() => { child?.kill(); });

async function start(): Promise<{ base: string; root: string }> {
  const root = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "skein-sec-view-")), "ws");
  await fs.cp(fixture("f1_single_python"), root, { recursive: true, filter: (s) => path.basename(s) !== ".skein" && path.basename(s) !== "expected-graph.json" });
  await indexWorkspace(root, {});
  const script = `import(${JSON.stringify(path.join(repo, "src", "cli", "serve.ts"))}).then((m) => m.serveViewer(${JSON.stringify(root)}, { port: 0, open: false, log: (s) => process.stdout.write(s + "\\n") }))`;
  child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
  const base = await new Promise<string>((resolve, reject) => {
    let out = ""; const t = setTimeout(() => reject(new Error("server did not start: " + out)), 20_000);
    child!.stdout!.on("data", (d) => { out += String(d); const m = /http:\/\/127\.0\.0\.1:\d+/.exec(out); if (m) { clearTimeout(t); resolve(m[0]); } });
    child!.stderr!.on("data", (d) => { out += String(d); });
  });
  return { base, root };
}

describe.skipIf(!built)("security: viewer server and foreign pages", () => {
  it("refuses cross-site requests and non-JSON writes, keeps same-origin use working", async () => {
    const { base, root } = await start();
    const indexFile = path.join(root, ".skein", "index.db");
    const before = (await fs.stat(indexFile)).mtimeMs;
    const foreign = { origin: "https://evil.example", "sec-fetch-site": "cross-site" };
    // an <img src> or no-cors fetch from another site
    expect((await fetch(`${base}/api/reindex`, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    // a text/plain POST (no preflight) from another site
    expect((await fetch(`${base}/api/layout.save`, { method: "POST", headers: { ...foreign, "content-type": "text/plain" }, body: JSON.stringify({ level: 1, positions: [] }) })).status).toBe(403);
    // reads from another site are refused too
    expect((await fetch(`${base}/api/meta`, { headers: foreign })).status).toBe(403);
    // writes need a JSON POST even without browser headers
    expect((await fetch(`${base}/api/reindex`)).status).toBe(405);
    expect((await fetch(`${base}/api/layout.save`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status).toBe(405);
    expect((await fs.stat(indexFile)).mtimeMs).toBe(before);
    // the viewer itself (same origin)
    const same = { origin: base, "sec-fetch-site": "same-origin" };
    expect((await fetch(`${base}/api/meta`, { headers: same })).status).toBe(200);
    const r = await fetch(`${base}/api/reindex`, { method: "POST", headers: { ...same, "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(200);
    // DNS rebinding: a foreign Host is refused
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve) => { const u = new URL(base); request({ host: "127.0.0.1", port: u.port, path: "/api/meta", headers: { host: "evil.example" } }, (res) => resolve(res.statusCode ?? 0)).end(); });
    expect(status).toBe(421);
  });
});
