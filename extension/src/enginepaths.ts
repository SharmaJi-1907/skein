import * as path from "node:path";

/**
 * Validation of the two settings that choose what the extension executes: `skein.nodePath` (the runtime) and
 * `skein.enginePath` (the script it runs). Both are read from user (global) settings only; a workspace's
 * `.vscode/settings.json` must never pick an executable or script (it would run code when the folder opens).
 * Pure apart from the injected `stat`, so it is unit-tested without an editor.
 */

/** What `fs.statSync` (following symlinks) says about a path; null when it does not exist or cannot be read. */
export type StatFn = (p: string) => { isFile: boolean } | null;

export type Checked = { ok: true; path: string } | { ok: false; reason: string };

/** The value of a setting as `WorkspaceConfiguration.inspect` reports it. */
export interface Inspected<T> { globalValue?: T; workspaceValue?: T; workspaceFolderValue?: T }

/** The user (global) value only. Workspace and workspace-folder values are ignored; `ignored` says whether one was set. */
export function userValue(i: Inspected<string> | undefined): { value: string; ignored: boolean } {
  const value = typeof i?.globalValue === "string" ? i.globalValue.trim() : "";
  const ignored = [i?.workspaceValue, i?.workspaceFolderValue].some((v) => typeof v === "string" && v.trim() !== "");
  return { value, ignored };
}

function common(name: string, p: string, stat: StatFn, isAbsolute: (p: string) => boolean): Checked {
  if (p.startsWith("-")) return { ok: false, reason: `${name} "${p}" starts with "-" (it would be read as a Node.js option)` };
  if (/[\0\r\n]/.test(p)) return { ok: false, reason: `${name} contains a control character` };
  if (!isAbsolute(p)) return { ok: false, reason: `${name} "${p}" is not an absolute path` };
  const s = stat(p);
  if (!s) return { ok: false, reason: `${name} "${p}" does not exist` };
  if (!s.isFile) return { ok: false, reason: `${name} "${p}" is not a regular file` };
  return { ok: true, path: p };
}

/** `skein.enginePath`: an absolute path to an existing .mjs or .js file. */
export function checkEnginePath(p: string, stat: StatFn, isAbsolute: (p: string) => boolean = path.isAbsolute): Checked {
  const c = common("skein.enginePath", p, stat, isAbsolute);
  if (!c.ok) return c;
  if (!/\.(mjs|js)$/i.test(p)) return { ok: false, reason: `skein.enginePath "${p}" is not a .mjs or .js file` };
  return c;
}

/** `skein.nodePath`: an absolute path to an existing file (the Node.js executable). */
export function checkNodePath(p: string, stat: StatFn, isAbsolute: (p: string) => boolean = path.isAbsolute): Checked {
  return common("skein.nodePath", p, stat, isAbsolute);
}

/**
 * Resolve a setting to the path to use: the user value when it is valid, else the fallback (empty value or invalid
 * value). Every rejection, and every ignored workspace value, is reported through `log`.
 */
export function resolveSetting(kind: "enginePath" | "nodePath", i: Inspected<string> | undefined, fallback: string, stat: StatFn, log: (s: string) => void, isAbsolute: (p: string) => boolean = path.isAbsolute): string {
  const { value, ignored } = userValue(i);
  const what = kind === "enginePath" ? "the bundled engine" : "automatic runtime discovery";
  if (ignored) log(`skein.${kind} is set in workspace settings; ignored (it is read from user settings only, so a repository cannot choose what Skein runs)`);
  if (!value) return fallback;
  const c = kind === "enginePath" ? checkEnginePath(value, stat, isAbsolute) : checkNodePath(value, stat, isAbsolute);
  if (c.ok) return c.path;
  log(`${c.reason}; using ${what} instead`);
  return fallback;
}
