import * as path from "node:path";

/**
 * Finding a JavaScript runtime that can run the engine (Node.js >= 22.5, for the built-in `node:sqlite`).
 * Pure apart from the injected `probe` and `listDir`, so it is unit-tested without an editor.
 *
 * Order: the editor's own runtime (process.execPath with ELECTRON_RUN_AS_NODE=1), the `skein.nodePath` setting, every
 * `node` on PATH, then the usual version-manager folders (nvm, fnm, volta, asdf, mise, n, Homebrew, system installs).
 */

export const MIN_NODE: readonly [number, number] = [22, 5];

export type RuntimeSource = "editor" | "setting" | "PATH" | "nvm" | "fnm" | "volta" | "asdf" | "mise" | "n" | "homebrew" | "system";

export interface RuntimeCandidate {
  path: string;
  source: RuntimeSource;
  /** Extra environment for the child (the editor runtime needs ELECTRON_RUN_AS_NODE). */
  env?: Record<string, string>;
}

export interface ProbeResult { version: string; sqlite: boolean }

export interface RuntimeEnv {
  platform: NodeJS.Platform;
  home: string;
  env: Record<string, string | undefined>;
  /** The editor's executable (process.execPath of the extension host). */
  execPath: string;
  /** The `skein.nodePath` setting; empty when unset. */
  configured: string;
}

export interface FoundRuntime { candidate: RuntimeCandidate; version: string }
export interface RuntimeSearch { found: FoundRuntime | null; tried: { candidate: RuntimeCandidate; result: string }[] }

export function parseVersion(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function isSupportedVersion(v: string): boolean {
  const p = parseVersion(v); if (!p) return false;
  return p[0] > MIN_NODE[0] || (p[0] === MIN_NODE[0] && p[1] >= MIN_NODE[1]);
}

function compareVersionDesc(a: string, b: string): number {
  const pa = parseVersion(a) ?? [0, 0, 0], pb = parseVersion(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pb[i]! - pa[i]!;
  return 0;
}

/** Every place a suitable runtime might be, in preference order. `listDir` returns entry names or [] when absent. */
export function candidates(e: RuntimeEnv, listDir: (dir: string) => string[]): RuntimeCandidate[] {
  const win = e.platform === "win32";
  const p = win ? path.win32 : path.posix;
  const exe = win ? "node.exe" : "node";
  const out: RuntimeCandidate[] = [];
  const add = (c: RuntimeCandidate) => { if (c.path && !out.some((o) => o.path === c.path && o.source === c.source)) out.push(c); };

  add({ path: e.execPath, source: "editor", env: { ELECTRON_RUN_AS_NODE: "1" } });
  if (e.configured && e.configured !== "node" && p.isAbsolute(e.configured)) add({ path: e.configured, source: "setting" });

  const pathVar = e.env.PATH ?? e.env.Path ?? "";
  // Only absolute PATH entries: a relative one (".", "node_modules/.bin") resolves against the editor's working
  // directory, which can be the opened (possibly untrusted) workspace, and would run a `node` file planted there.
  for (const dir of pathVar.split(win ? ";" : ":").filter((d) => d && p.isAbsolute(d))) add({ path: p.join(dir, exe), source: "PATH" });
  if (e.configured === "node") { /* the old default: already covered by PATH */ }

  const versioned = (base: string, sub: (v: string) => string, source: RuntimeSource) => {
    for (const v of listDir(base).filter((n) => parseVersion(n.replace(/^node-/, "")) !== null).sort((a, b) => compareVersionDesc(a.replace(/^node-/, ""), b.replace(/^node-/, ""))))
      add({ path: sub(v), source });
  };
  const h = e.home;
  if (win) {
    const appData = e.env.APPDATA ?? p.join(h, "AppData", "Roaming");
    const local = e.env.LOCALAPPDATA ?? p.join(h, "AppData", "Local");
    const nvmHome = e.env.NVM_HOME ?? p.join(appData, "nvm");
    versioned(nvmHome, (v) => p.join(nvmHome, v, exe), "nvm");
    const fnm = e.env.FNM_DIR ?? p.join(appData, "fnm");
    versioned(p.join(fnm, "node-versions"), (v) => p.join(fnm, "node-versions", v, "installation", exe), "fnm");
    const volta = e.env.VOLTA_HOME ?? p.join(local, "Volta");
    versioned(p.join(volta, "tools", "image", "node"), (v) => p.join(volta, "tools", "image", "node", v, exe), "volta");
    for (const pf of [e.env.ProgramFiles, e.env["ProgramFiles(x86)"]].filter(Boolean) as string[]) add({ path: p.join(pf, "nodejs", exe), source: "system" });
    return out;
  }
  const nvmDir = e.env.NVM_DIR ?? p.join(h, ".nvm");
  versioned(p.join(nvmDir, "versions", "node"), (v) => p.join(nvmDir, "versions", "node", v, "bin", exe), "nvm");
  for (const fnm of [e.env.FNM_DIR, p.join(h, ".local", "share", "fnm"), p.join(h, ".fnm"), p.join(h, "Library", "Application Support", "fnm")].filter(Boolean) as string[])
    versioned(p.join(fnm, "node-versions"), (v) => p.join(fnm, "node-versions", v, "installation", "bin", exe), "fnm");
  const volta = e.env.VOLTA_HOME ?? p.join(h, ".volta");
  versioned(p.join(volta, "tools", "image", "node"), (v) => p.join(volta, "tools", "image", "node", v, "bin", exe), "volta");
  const asdf = e.env.ASDF_DATA_DIR ?? p.join(h, ".asdf");
  versioned(p.join(asdf, "installs", "nodejs"), (v) => p.join(asdf, "installs", "nodejs", v, "bin", exe), "asdf");
  const mise = e.env.MISE_DATA_DIR ?? p.join(h, ".local", "share", "mise");
  versioned(p.join(mise, "installs", "node"), (v) => p.join(mise, "installs", "node", v, "bin", exe), "mise");
  const nPrefix = e.env.N_PREFIX ?? "/usr/local";
  versioned(p.join(nPrefix, "n", "versions", "node"), (v) => p.join(nPrefix, "n", "versions", "node", v, "bin", exe), "n");
  for (const b of ["/opt/homebrew/bin", "/opt/homebrew/opt/node@24/bin", "/opt/homebrew/opt/node@22/bin", "/usr/local/opt/node@24/bin", "/usr/local/opt/node@22/bin", "/home/linuxbrew/.linuxbrew/bin"]) add({ path: p.join(b, exe), source: "homebrew" });
  for (const b of ["/usr/local/bin", "/usr/bin", "/snap/bin"]) add({ path: p.join(b, exe), source: "system" });
  return out;
}

/**
 * Try candidates in order; the first whose probe reports a supported version with a working `node:sqlite` wins.
 * `exists` lets the caller skip paths that are not on disk without spawning anything.
 */
export async function findRuntime(e: RuntimeEnv, io: { listDir: (dir: string) => string[]; exists: (p: string) => boolean; probe: (c: RuntimeCandidate) => Promise<ProbeResult> }): Promise<RuntimeSearch> {
  const tried: RuntimeSearch["tried"] = [];
  const seenReal = new Set<string>();
  for (const c of candidates(e, io.listDir)) {
    if (!io.exists(c.path)) continue;
    const key = c.source === "editor" ? "editor:" + c.path : c.path;
    if (seenReal.has(key)) continue; seenReal.add(key);
    let r: ProbeResult;
    try { r = await io.probe(c); }
    catch (err) { tried.push({ candidate: c, result: `could not run: ${(err as Error).message.split("\n")[0]}` }); continue; }
    if (!isSupportedVersion(r.version)) { tried.push({ candidate: c, result: `Node ${r.version} is older than ${MIN_NODE.join(".")}` }); continue; }
    if (!r.sqlite) { tried.push({ candidate: c, result: `Node ${r.version} has no node:sqlite module` }); continue; }
    tried.push({ candidate: c, result: `ok: Node ${r.version}` });
    return { found: { candidate: c, version: r.version }, tried };
  }
  return { found: null, tried };
}

/** The script a probe runs: prints `<version> <sqlite|nosqlite>`. */
export const PROBE_SCRIPT = "let s='nosqlite';try{require('node:sqlite');s='sqlite'}catch{};process.stdout.write(process.versions.node+' '+s)";

export function parseProbe(stdout: string): ProbeResult {
  const [version = "", sq = ""] = stdout.trim().split(/\s+/);
  if (!parseVersion(version)) throw new Error(`unexpected probe output: ${stdout.slice(0, 80)}`);
  return { version, sqlite: sq === "sqlite" };
}

/** One sentence for the user when nothing suitable was found, with what to do next. */
export function noRuntimeMessage(search: RuntimeSearch): string {
  const best = search.tried.map((t) => `${t.candidate.source} (${t.candidate.path}): ${t.result}`).slice(0, 4).join("; ");
  return `Skein needs Node.js ${MIN_NODE.join(".")} or newer to run its engine, and none was found${best ? ` (checked ${best})` : ""}. Install Node.js 22 LTS or newer from nodejs.org or your version manager, or set "skein.nodePath" to its node executable, then run "Skein: Restart Engine".`;
}
