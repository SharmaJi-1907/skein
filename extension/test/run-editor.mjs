// Runs the Skein integration tests inside a real editor with an isolated profile (never the owner's profile).
//   node extension/test/run-editor.mjs --editor code [--suite full|smoke] [--vsix path] [--keep]
// --editor: code | cursor | antigravity. Without --vsix the extension runs in development mode from extension/;
// with --vsix it is installed into the isolated extensions dir and tested as users get it.
// Prepares a multi-root workspace in the scratch dir: py (F2 copy), ts (F13 + F15 tripwire copy), empty, toy (.skt files).
import { spawn, spawnSync } from "node:child_process";
import { promises as fs, existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const ext = path.resolve(here, "..");
const repo = path.resolve(ext, "..");
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const editor = opt("editor", "code");
const suite = opt("suite", "full");
const vsix = opt("vsix", null);
const keep = args.includes("--keep");
const scratch = process.env.SKEIN_SCRATCH ?? path.join(ext, ".vscode-test");
const BIN = { code: "/snap/code/current/usr/share/code/code", cursor: "/usr/share/cursor/cursor", antigravity: "/usr/share/antigravity/antigravity" };
const bin = opt("bin", BIN[editor]);
if (!bin || !existsSync(bin)) { console.error(`editor binary not found: ${bin}`); process.exit(2); }
function cleanEnv() { const e = { ...process.env }; for (const k of ["ELECTRON_RUN_AS_NODE", "VSCODE_IPC_HOOK_CLI", "VSCODE_PID", "VSCODE_CWD", "LD_LIBRARY_PATH", "NODE_OPTIONS"]) delete e[k]; return e; }
// The snap build of VS Code needs the snap's desktop environment (GIO modules, schemas): run the real binary through the
// snap's own electron-launch wrapper inside `snap run --shell code`. Other editors are started directly.
const isSnap = bin.startsWith("/snap/");
const launch = (a) => isSnap ? ["snap", ["run", "--shell", "code", "-c", 'exec "$SNAP/electron-launch" "$@"', "sh", bin, ...a]] : [bin, a];

// A fresh profile per run: a profile still held by a previous instance would hand the launch over to it and exit.
const runDir = path.join(scratch, `run-${editor}-${Date.now().toString(36)}`);
await fs.rm(runDir, { recursive: true, force: true });
const ws = path.join(runDir, "ws");
const profile = path.join(runDir, "profile"), extsDir = path.join(runDir, "exts");
await fs.mkdir(ws, { recursive: true }); await fs.mkdir(profile, { recursive: true }); await fs.mkdir(extsDir, { recursive: true });
const cp = (src, dst) => fs.cp(src, dst, { recursive: true, filter: (s) => !["expected-graph.json", ".skein"].includes(path.basename(s)) });
await cp(path.join(repo, "tests/fixtures/f2_multi_python"), path.join(ws, "py"));
await cp(path.join(repo, "tests/fixtures/f13_typescript"), path.join(ws, "ts"));
await fs.copyFile(path.join(repo, "tests/fixtures/f15_ts_tripwire/tripwire.ts"), path.join(ws, "ts/src/tripwire.ts"));
await fs.mkdir(path.join(ws, "empty"));
await fs.mkdir(path.join(ws, "toy"));
await fs.writeFile(path.join(ws, "toy/shapes.skt"), "class Shape\n  def area\n    return 1\n  end\nend\n\ndef report\n  call area\nend\n");
await fs.writeFile(path.join(ws, "toy/more.skt"), "def total\n  call report\n  call mystery\nend\n\ndef helper\nend\n");
const folders = suite === "smoke" ? ["py", "ts"] : suite === "untrusted" || suite === "nogl" ? ["py"] : ["py", "ts", "empty", "toy"];
const untrusted = suite === "untrusted";
const wsFile = path.join(ws, "skein-test.code-workspace");
await fs.writeFile(wsFile, JSON.stringify({ folders: folders.map((p) => ({ path: p })), settings: { "skein.languageServer.auto": false, "workbench.startupEditor": "none", ...(untrusted ? { "skein.nodePath": "/nonexistent/evil-node" } : {}), "extensions.autoUpdate": false, "extensions.autoCheckUpdates": false, "update.mode": "none", "telemetry.telemetryLevel": "off", "typescript.tsserver.log": "off", "git.enabled": false } }, null, 2));

// Trust settings are application-scoped: they go in the isolated profile's user settings, not the workspace file.
await fs.mkdir(path.join(profile, "User"), { recursive: true });
await fs.writeFile(path.join(profile, "User", "settings.json"), JSON.stringify(untrusted ? { "security.workspace.trust.enabled": true, "security.workspace.trust.startupPrompt": "never", "security.workspace.trust.banner": "never" } : { "security.workspace.trust.enabled": false }, null, 2));
const suiteOut = path.join(here, "out", "suite.cjs");
await build({ entryPoints: [path.join(here, "suite", "index.ts")], bundle: true, platform: "node", format: "cjs", target: ["node20"], external: ["vscode"], outfile: suiteOut, logLevel: "warning" });

const devPaths = [path.join(here, "host-ext")];
if (vsix) {
  // Installing goes through the editor's CLI script (bin/<name>), which runs the CLI in Node mode and exits.
  const cli = path.join(path.dirname(bin), "bin", path.basename(bin));
  const [ib, ia] = [cli, ["--user-data-dir", profile, "--extensions-dir", extsDir, "--install-extension", path.resolve(vsix), "--force"]];
  const r = spawnSync(ib, ia, { encoding: "utf8", env: cleanEnv(), timeout: 180_000 });
  console.log(`install: ${(r.stdout + r.stderr).trim().split("\n").slice(-2).join(" | ")}`);
  if (r.status !== 0) process.exit(3);
} else devPaths.unshift(ext);

// The version comes from the editor's CLI script: the Electron binary itself treats --version as "open a window"
// (with the default, real profile), which is why an earlier Cursor run never got past this line.
function versionOf() { const cli = path.join(path.dirname(bin), "bin", path.basename(bin)); const r = spawnSync(cli, ["--version"], { encoding: "utf8", env: cleanEnv(), timeout: 30_000 }); return (r.stdout || "").split("\n")[0]; }
const out = path.join(runDir, "results.json");
const argv = ["--no-sandbox", wsFile, ...devPaths.map((p) => `--extensionDevelopmentPath=${p}`), `--extensionTestsPath=${suiteOut}`,
  "--user-data-dir", profile, "--extensions-dir", extsDir, ...(untrusted ? [] : ["--disable-workspace-trust"]), "--skip-welcome", "--skip-release-notes", "--disable-telemetry", "--new-window", "--no-sandbox", ...(args.includes("--gpu") ? [] : suite === "nogl" ? ["--disable-gpu", "--disable-software-rasterizer"] : ["--disable-gpu", "--enable-unsafe-swiftshader"])];
console.log(`${editor}: ${versionOf()} — ${suite} suite, ${vsix ? `vsix ${path.basename(vsix)}` : "development mode"}`);
const t0 = Date.now();
const [lb, la] = launch(argv);
const child = spawn(lb, la, { env: { ...cleanEnv(), SKEIN_TEST_WS: ws, SKEIN_TEST_OUT: out, SKEIN_TEST_SUITE: suite, SKEIN_TEST_FOLDERS: folders.join(","), ...(opt("only") ? { SKEIN_TEST_ONLY: opt("only") } : {}) }, stdio: ["ignore", "pipe", "pipe"] });
const logLines = [];
const onData = (d) => { for (const l of String(d).split("\n")) { if (!l.trim()) continue; logLines.push(l); if (/^(PASS|FAIL)|^  command |^  Error|editor tests failed/.test(l)) console.log(l); } };
child.stdout.on("data", onData); child.stderr.on("data", onData);
const timer = setTimeout(() => { console.log("timeout: killing the editor"); child.kill("SIGKILL"); }, 20 * 60_000);
const code = await new Promise((r) => child.on("exit", (c) => r(c)));
clearTimeout(timer);
console.log(`editor exited with ${code} after ${Math.round((Date.now() - t0) / 1000)} s`);
await fs.writeFile(path.join(runDir, "editor.log"), logLines.join("\n"));
let summary = null;
if (existsSync(out)) {
  summary = JSON.parse(readFileSync(out, "utf8"));
  const pid = summary.metrics.enginePidAtEnd;
  if (pid) { await new Promise((r) => setTimeout(r, 1500)); let alive = true; try { process.kill(pid, 0); } catch { alive = false; } summary.metrics.engineKilledOnExit = !alive; console.log(`engine process ${pid} after the editor exited: ${alive ? "STILL RUNNING" : "gone"}`); }
  const keepFile = path.join(scratch, `results-${editor}-${suite}${vsix ? "-vsix" : ""}.json`);
  await fs.writeFile(keepFile, JSON.stringify(summary, null, 2));
  const pass = summary.results.filter((r) => r.ok).length;
  console.log(`${pass}/${summary.results.length} passed; results in ${keepFile}`);
} else console.log(`no results file; editor log in ${path.join(runDir, "editor.log")}`);
await new Promise((r) => setTimeout(r, 2000)); // let helper processes release the profile
if (!keep) await fs.rm(runDir, { recursive: true, force: true });
process.exit(summary && summary.results.every((r) => r.ok) && code === 0 ? 0 : 1);
