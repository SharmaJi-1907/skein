import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { runSetup, runUninstall } from "../../src/application/setup.js";

/** Setup is a reviewed, reversible transaction (D21): uninstall removes only what setup added, and backups keep the state before Skein. */
const saved: Record<string, string | undefined> = {};
const KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "CODEX_HOME", "APPDATA"];
let home = "";
beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  home = await fs.mkdtemp(path.join(os.tmpdir(), "skein-sec-home-"));
  for (const k of KEYS) delete process.env[k];
  process.env.HOME = home; process.env.USERPROFILE = home;
  expect(os.homedir()).toBe(home); // never touch the real agent configs
});
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
const quiet = () => {};

describe("security: setup and uninstall", () => {
  it("never deletes a user's own skein skill folder or files it did not write", async () => {
    const dir = path.join(home, ".claude", "skills", "skein");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "SKILL.md"), "---\nname: skein\n---\nmy own notes\n");
    await fs.writeFile(path.join(dir, "mine.txt"), "user file");
    await fs.writeFile(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }));
    expect(await runSetup({ client: "claude_code", dryRun: false, yes: true, json: true }, quiet)).toBe(0);
    // the user's SKILL.md was replaced, but kept as a backup
    expect(await fs.readFile(path.join(dir, "SKILL.md.skein.backup"), "utf8")).toContain("my own notes");
    expect(await runUninstall({ client: "claude_code", yes: true, json: true }, quiet)).toBe(0);
    expect(await fs.readFile(path.join(dir, "mine.txt"), "utf8")).toBe("user file");
    expect(await fs.readFile(path.join(dir, "SKILL.md.skein.backup"), "utf8")).toContain("my own notes");
    await expect(fs.stat(path.join(dir, "SKILL.md"))).rejects.toThrow(); // Skein's own file is gone
  });

  it("a fresh install is removed completely, and a folder Skein never wrote is left alone", async () => {
    await fs.writeFile(path.join(home, ".claude.json"), "{}");
    await runSetup({ client: "claude_code", dryRun: false, yes: true, json: true }, quiet);
    const dir = path.join(home, ".claude", "skills", "skein");
    expect((await fs.stat(path.join(dir, "SKILL.md"))).isFile()).toBe(true);
    await runUninstall({ client: "claude_code", yes: true, json: true }, quiet);
    await expect(fs.stat(dir)).rejects.toThrow();
    // a foreign folder of the same name
    await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, "SKILL.md"), "someone else's skill");
    await runUninstall({ client: "claude_code", yes: true, json: true }, quiet);
    expect(await fs.readFile(path.join(dir, "SKILL.md"), "utf8")).toBe("someone else's skill");
  });

  it("the first config backup (before Skein) survives setup and uninstall, and permissions are kept", async () => {
    const cfg = path.join(home, ".claude.json");
    await fs.writeFile(cfg, JSON.stringify({ oauthAccount: { token: "t" }, mcpServers: { other: { command: "x" } } }), { mode: 0o600 });
    const original = await fs.readFile(cfg, "utf8");
    await runSetup({ client: "claude_code", dryRun: false, yes: true, json: true }, quiet);
    await runSetup({ client: "claude_code", dryRun: false, yes: true, json: true }, quiet); // idempotent
    await runUninstall({ client: "claude_code", yes: true, json: true }, quiet);
    expect(await fs.readFile(`${cfg}.skein.backup`, "utf8")).toBe(original);
    expect(JSON.parse(await fs.readFile(cfg, "utf8"))).toEqual(JSON.parse(original));
    if (process.platform !== "win32") {
      expect((await fs.stat(cfg)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(`${cfg}.skein.backup`)).mode & 0o777).toBe(0o600);
    }
  });

  it("codex: uninstall also removes [mcp_servers.skein.*] sub-tables", async () => {
    await fs.mkdir(path.join(home, ".codex"), { recursive: true });
    const cfg = path.join(home, ".codex", "config.toml");
    await fs.writeFile(cfg, 'model = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n');
    await runSetup({ client: "codex", dryRun: false, yes: true, json: true }, quiet);
    await fs.appendFile(cfg, '\n[mcp_servers.skein.env]\nX = "1"\n');
    await runUninstall({ client: "codex", yes: true, json: true }, quiet);
    const after = await fs.readFile(cfg, "utf8");
    expect(after).not.toMatch(/mcp_servers\.skein/);
    expect(after).toMatch(/\[mcp_servers\.other\]\ncommand = "x"/);
  });
});
