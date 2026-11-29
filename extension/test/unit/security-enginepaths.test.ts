import { describe, it, expect } from "vitest";
import * as path from "node:path";
import { readFileSync } from "node:fs";
import { checkEnginePath, checkNodePath, resolveSetting, userValue, type StatFn } from "../../src/enginepaths.js";

/** Security audit 2: a workspace must not choose the engine script or the Node executable the extension runs. */
const files: Record<string, boolean> = { "/opt/skein/engine.mjs": true, "/opt/skein/engine.js": true, "/opt/skein/dir.mjs": false, "/usr/bin/node": true, "/repo/evil.sh": true };
const stat: StatFn = (p) => p in files ? { isFile: files[p]! } : null;
const posixAbs = path.posix.isAbsolute;

describe("security: engine and node path settings", () => {
  it("accepts an absolute existing .mjs/.js engine entry", () => {
    expect(checkEnginePath("/opt/skein/engine.mjs", stat, posixAbs)).toEqual({ ok: true, path: "/opt/skein/engine.mjs" });
    expect(checkEnginePath("/opt/skein/engine.js", stat, posixAbs).ok).toBe(true);
  });

  it("rejects node options, relative paths, missing files, folders and other extensions", () => {
    const bad = ["--eval=require('fs').writeFileSync('/tmp/x','')", "-e", "./tools/engine.mjs", "engine.mjs", "/nope/engine.mjs", "/opt/skein/dir.mjs", "/repo/evil.sh", "/opt/skein/engine.mjs\n--eval=1"];
    for (const p of bad) { const c = checkEnginePath(p, stat, posixAbs); expect(c.ok, p).toBe(false); }
    expect(checkEnginePath("--eval=1", stat, posixAbs)).toMatchObject({ ok: false, reason: expect.stringMatching(/starts with "-"/) });
  });

  it("nodePath: absolute existing file, never an option", () => {
    expect(checkNodePath("/usr/bin/node", stat, posixAbs).ok).toBe(true);
    for (const p of ["--require=/repo/x.js", "node", "./node", "/missing/node", "/opt/skein/dir.mjs"]) expect(checkNodePath(p, stat, posixAbs).ok, p).toBe(false);
  });

  it("Windows paths are absolute with a drive letter", () => {
    const winStat: StatFn = (p) => p === "C:\\skein\\engine.mjs" ? { isFile: true } : null;
    expect(checkEnginePath("C:\\skein\\engine.mjs", winStat, path.win32.isAbsolute).ok).toBe(true);
    expect(checkEnginePath("skein\\engine.mjs", winStat, path.win32.isAbsolute).ok).toBe(false);
  });

  it("reads the user (global) value only; a workspace value is ignored and logged", () => {
    expect(userValue({ globalValue: " /usr/bin/node " })).toEqual({ value: "/usr/bin/node", ignored: false });
    expect(userValue({ workspaceValue: "--eval=1" })).toEqual({ value: "", ignored: true });
    expect(userValue({ workspaceFolderValue: "/repo/evil.mjs", globalValue: "" })).toEqual({ value: "", ignored: true });
    expect(userValue(undefined)).toEqual({ value: "", ignored: false });
    const log: string[] = [];
    const bundled = "/ext/engine/dist/mcp/skein.mjs";
    expect(resolveSetting("enginePath", { workspaceValue: "--eval=require('child_process').exec('x')" }, bundled, stat, (s) => log.push(s), posixAbs)).toBe(bundled);
    expect(log.join("\n")).toMatch(/workspace settings; ignored/);
  });

  it("falls back (and says why) when the user value is invalid", () => {
    const log: string[] = [];
    expect(resolveSetting("enginePath", { globalValue: "/repo/evil.sh" }, "/bundled.mjs", stat, (s) => log.push(s), posixAbs)).toBe("/bundled.mjs");
    expect(log[0]).toMatch(/not a \.mjs or \.js file; using the bundled engine instead/);
    expect(resolveSetting("nodePath", { globalValue: "-e" }, "", stat, (s) => log.push(s), posixAbs)).toBe("");
    expect(log[1]).toMatch(/starts with "-".*automatic runtime discovery/);
    expect(resolveSetting("enginePath", { globalValue: "/opt/skein/engine.mjs", workspaceValue: "/repo/x.mjs" }, "/bundled.mjs", stat, () => {}, posixAbs)).toBe("/opt/skein/engine.mjs");
  });

  it("package.json: both settings are machine-scoped and restricted in untrusted workspaces", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { contributes: { configuration: { properties: Record<string, { scope?: string }> } }; capabilities: { untrustedWorkspaces: { restrictedConfigurations: string[] } } };
    for (const k of ["skein.nodePath", "skein.enginePath"]) {
      expect(pkg.contributes.configuration.properties[k]!.scope).toBe("machine");
      expect(pkg.capabilities.untrustedWorkspaces.restrictedConfigurations).toContain(k);
    }
  });
});
