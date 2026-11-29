import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { runSetup, runUninstall } from "../../src/application/setup.js";

/** qafix 6: uninstall announces every file it touches, removes a config file it created, and makes no Skein-only backups. */
const saved: Record<string, string | undefined> = {};
const KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "CODEX_HOME", "APPDATA"];
let home = "";
beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  home = await fs.mkdtemp(path.join(os.tmpdir(), "skein-qafix6-home-"));
  for (const k of KEYS) delete process.env[k];
  process.env.HOME = home; process.env.USERPROFILE = home;
  expect(os.homedir()).toBe(home); // never touch the real agent configs
});
afterEach(async () => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } await fs.rm(home, { recursive: true, force: true }); });
const quiet = () => {};
const ls = async (dir: string) => (await fs.readdir(dir)).sort();
async function uninstall(client?: string) {
  const lines: string[] = [];
  await runUninstall({ client, yes: true, json: true }, (s) => lines.push(s));
  return JSON.parse(lines.join("\n")) as { files: { path: string; change: string; why: string }[] };
}

describe("qafix 6: uninstall", () => {
  it("deletes a config file setup created, and writes no backup holding only Skein's entry", async () => {
    await runSetup({ client: "claude_code", dryRun: false, yes: true, json: true }, quiet);
    const cfg = path.join(home, ".claude.json");
    expect(JSON.parse(await fs.readFile(cfg, "utf8")).mcpServers.skein).toBeTruthy();
    const r = await uninstall("claude_code");
    await expect(fs.stat(cfg)).rejects.toThrow();                                    // no `{ "mcpServers": {} }` left behind
    expect((await ls(home)).filter((f) => f.startsWith(".claude.json"))).toEqual([]); // and no .skein.backup of Skein's entry
    expect(r.files).toContainEqual(expect.objectContaining({ path: cfg, change: "deleted" }));
    expect(r.files.some((f) => f.change === "created")).toBe(false);
  });

  it("lists every file it changes or creates; a file holding the user's content keeps it and gets a listed backup", async () => {
    await runSetup({ client: "claude_code", dryRun: false, yes: true, json: true }, quiet);
    const cfg = path.join(home, ".claude.json");
    // the agent wrote its own settings into the file after setup created it
    const o = JSON.parse(await fs.readFile(cfg, "utf8")); o.theme = "dark"; await fs.writeFile(cfg, JSON.stringify(o));
    const before = await ls(home);
    const r = await uninstall("claude_code");
    expect(JSON.parse(await fs.readFile(cfg, "utf8"))).toEqual({ theme: "dark" });
    const created = (await ls(home)).filter((f) => !before.includes(f)).map((f) => path.join(home, f));
    expect(created.length).toBe(1);
    expect(created[0]).toMatch(/\.claude\.json\.skein\.backup-/);                    // dated: `.skein.backup` stays reserved
    expect(r.files.filter((f) => f.change === "created").map((f) => f.path)).toEqual(created);
    expect(r.files).toContainEqual(expect.objectContaining({ path: cfg, change: "modified" }));
    // every skill file removed is listed too
    expect(r.files.filter((f) => f.change === "deleted" && f.path.includes(path.join(".claude", "skills", "skein"))).length).toBeGreaterThan(0);
  });

  it("an existing config returns to its exact state before Skein, with no new backup; the first backup survives", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    const cfg = path.join(home, ".cursor", "mcp.json");
    const original = '{ "mcpServers": { "mine": { "command": "x" } } }\n';
    await fs.writeFile(cfg, original);
    await runSetup({ client: "cursor", dryRun: false, yes: true, json: true }, quiet);
    const r = await uninstall("cursor");
    expect(await fs.readFile(cfg, "utf8")).toBe(original);
    expect(await fs.readFile(`${cfg}.skein.backup`, "utf8")).toBe(original);
    expect(await ls(path.join(home, ".cursor"))).toEqual(["mcp.json", "mcp.json.skein.backup", "skills"]);
    expect(r.files.some((f) => f.change === "created")).toBe(false);
  });

  it("a pre-existing file that only had Skein's container afterwards keeps the user's file, without the added key", async () => {
    const cfg = path.join(home, ".claude.json");
    await fs.writeFile(cfg, "{}");
    await runSetup({ client: "claude_code", dryRun: false, yes: true, json: true }, quiet);
    await uninstall("claude_code");
    expect(await fs.readFile(cfg, "utf8")).toBe("{}");                               // the user's file is kept, never deleted
    expect((await ls(home)).filter((f) => f.startsWith(".claude.json"))).toEqual([".claude.json", ".claude.json.skein.backup"]);
  });

  it("the human-readable output names each file", async () => {
    await runSetup({ client: "claude_code", dryRun: false, yes: true, json: true }, quiet);
    const lines: string[] = [];
    await runUninstall({ client: "claude_code", yes: false, json: false }, (s) => lines.push(s));
    const text = lines.join("\n");
    expect(text).toContain("Files that would change:");
    expect(text).toMatch(/deleted\s+\S*\.claude\.json\s+\(Skein created this file/);
    expect((await fs.stat(path.join(home, ".claude.json"))).isFile()).toBe(true);     // dry run changed nothing
  });
});
