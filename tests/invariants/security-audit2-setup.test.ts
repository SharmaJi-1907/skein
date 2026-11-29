import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { runSetup, runDoctor, runUninstall, locateCodexSkein } from "../../src/application/setup.js";

/**
 * Security audit 2: setup, doctor and uninstall on configs written by hand. Codex TOML: every spelling of the skein
 * table is found, forms setup cannot edit are refused (file unchanged), comments around the table survive. JSON: extra
 * fields of an existing entry survive, a non-object server list is refused, an empty file is an empty config.
 * Every test runs against a fake HOME in a temp folder.
 */
const saved: Record<string, string | undefined> = {};
const KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "CODEX_HOME", "APPDATA"];
let home = "";
beforeEach(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  home = await fs.mkdtemp(path.join(os.tmpdir(), "skein-audit2-home-"));
  for (const k of KEYS) delete process.env[k];
  process.env.HOME = home; process.env.USERPROFILE = home;
  expect(os.homedir()).toBe(home); // never touch the real agent configs
});
afterEach(async () => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } await fs.rm(home, { recursive: true, force: true }); });

const codexCfg = () => path.join(home, ".codex", "config.toml");
async function writeCodex(text: string) { await fs.mkdir(path.dirname(codexCfg()), { recursive: true }); await fs.writeFile(codexCfg(), text); }
async function setup(client: string) {
  const lines: string[] = [];
  const code = await runSetup({ client, dryRun: false, yes: true, json: true }, (s) => lines.push(s));
  return { code, plan: (JSON.parse(lines[0]!) as { plan: { action: string; detail: string }[] }).plan[0]! };
}
async function doctor(client: string) {
  const lines: string[] = [];
  await runDoctor({ client, json: true }, (s) => lines.push(s));
  return (JSON.parse(lines.join("\n")) as { clients: { registered: boolean; detail: string }[] }).clients[0]!;
}
const headers = (t: string) => t.split("\n").filter((l) => /^\s*\[/.test(l));

describe("codex TOML: the skein table in any spelling is updated in place", () => {
  for (const header of ["[mcp_servers.skein] # added by hand", '[mcp_servers."skein"]', "[mcp_servers.'skein']", "[ mcp_servers . skein ]"]) {
    it(`finds ${header}`, async () => {
      await writeCodex(`model = "o3"\n\n${header}\ncommand = "node"\nargs = ["/opt/skein/scripts/skein.mjs","mcp"]\n`);
      expect((await setup("codex")).plan.action).toBe("update");
      const after = await fs.readFile(codexCfg(), "utf8");
      expect(headers(after)).toEqual([header]);                  // no second table: the file stays valid TOML
      expect(after).not.toContain("/opt/skein");                // the launch command was refreshed
      expect(after).toContain(process.execPath);
      expect(locateCodexSkein(after).kind).toBe("table");
      expect((await doctor("codex")).registered).toBe(true);
      expect((await setup("codex")).plan.action).toBe("unchanged"); // idempotent
      await runUninstall({ client: "codex", yes: true, json: true }, () => {});
      const gone = await fs.readFile(codexCfg(), "utf8");
      expect(locateCodexSkein(gone).kind).toBe("none");
      expect(gone).toContain('model = "o3"');
    });
  }

  for (const [name, text] of [
    ["an inline table under [mcp_servers]", 'model = "o3"\n\n[mcp_servers]\nskein = { command = "node", args = ["/opt/skein.mjs","mcp"] }\n'],
    ["dotted keys under [mcp_servers]", 'model = "o3"\n\n[mcp_servers]\nskein.command = "node"\nskein.args = ["/opt/skein.mjs","mcp"]\n'],
    ["root dotted keys", 'model = "o3"\nmcp_servers.skein.command = "node"\n'],
    ["a root inline mcp_servers table", 'model = "o3"\nmcp_servers = { skein = { command = "node" } }\n'],
    ["an array of tables", '[[mcp_servers.skein]]\ncommand = "node"\n'],
  ] as const) {
    it(`refuses ${name}, leaving the file unchanged`, async () => {
      await writeCodex(text);
      const r = await setup("codex");
      expect(r.plan.action).toBe("error");
      expect(r.plan.detail).toMatch(/left it unchanged/);
      expect(r.plan.detail).toMatch(/\[mcp_servers\.skein\] table/);
      expect(await fs.readFile(codexCfg(), "utf8")).toBe(text);
      await expect(fs.stat(`${codexCfg()}.skein.backup`)).rejects.toThrow(); // nothing written, nothing backed up
      const d = await doctor("codex");
      expect(d.registered).toBe(true);
      expect(d.detail).toMatch(/cannot update that form/);
      await runUninstall({ client: "codex", yes: true, json: true }, () => {});
      expect(await fs.readFile(codexCfg(), "utf8")).toBe(text);
    });
  }

  it("a commented-out header is not a registration", async () => {
    await writeCodex('model = "o3"\n# [mcp_servers.skein]\n');
    expect((await doctor("codex")).registered).toBe(false);
    expect((await setup("codex")).plan.action).toBe("update");
    expect(locateCodexSkein(await fs.readFile(codexCfg(), "utf8")).kind).toBe("table");
  });
});

describe("codex TOML: comments and other keys next to the skein table survive", () => {
  const original = [
    'model = "o3"', "",
    "[mcp_servers.skein]", 'command = "node"', 'args = [', '  "/old/skein.mjs",', '  "mcp",', "]", "startup_timeout_sec = 30", "",
    "# Disabled for now, re-enable after the token rotation:", "# [mcp_servers.github]", '# command = "github-mcp"', "",
    "[mcp_servers.skein.env]", 'X = "1"', "# trailing note", "",
    "[profiles.prod]", 'model = "o3-pro"', "",
  ].join("\n");

  it("setup replaces only command and args", async () => {
    await writeCodex(original);
    await setup("codex");
    const after = await fs.readFile(codexCfg(), "utf8");
    expect(after).toContain("# Disabled for now, re-enable after the token rotation:\n# [mcp_servers.github]\n# command = \"github-mcp\"\n");
    expect(after).toContain("startup_timeout_sec = 30");
    expect(after).toContain("[mcp_servers.skein.env]\nX = \"1\"\n# trailing note");
    expect(after).not.toContain("/old/skein.mjs");
    expect(after).toContain("[profiles.prod]\nmodel = \"o3-pro\"");
    expect(headers(after)).toEqual(headers(original));
  });

  it("uninstall removes the tables and keeps the comments", async () => {
    await writeCodex(original);
    await runUninstall({ client: "codex", yes: true, json: true }, () => {});
    const after = await fs.readFile(codexCfg(), "utf8");
    expect(after).not.toMatch(/mcp_servers\.skein|startup_timeout_sec|X = "1"/);
    expect(after).toContain("# Disabled for now, re-enable after the token rotation:\n# [mcp_servers.github]\n# command = \"github-mcp\"\n");
    expect(after).toContain("# trailing note");
    expect(after).toContain("[profiles.prod]\nmodel = \"o3-pro\"");
  });

  it("setup then uninstall gives back the original bytes", async () => {
    const before = 'model = "o3"\n\n# my servers\n[mcp_servers.other]\ncommand = "x"\n# end\n';
    await writeCodex(before);
    await setup("codex");
    await runUninstall({ client: "codex", yes: true, json: true }, () => {});
    expect(await fs.readFile(codexCfg(), "utf8")).toBe(before);
  });
});

describe("JSON configs", () => {
  const claude = () => path.join(home, ".claude.json");

  it("an existing skein entry keeps its extra fields; only command and args change", async () => {
    await fs.writeFile(claude(), JSON.stringify({ mcpServers: { skein: { command: "old", args: ["x"], env: { A: "1" }, disabled: true, timeout: 5 } } }));
    await setup("claude_code");
    const e = JSON.parse(await fs.readFile(claude(), "utf8")).mcpServers.skein;
    expect(e).toEqual({ command: process.execPath, args: [expect.stringMatching(/skein\.mjs$/), "mcp"], env: { A: "1" }, disabled: true, timeout: 5 });
    expect((await setup("claude_code")).plan.action).toBe("unchanged");
  });

  it("VS Code and OpenCode entries keep extra fields too", async () => {
    const vs = path.join(home, ".config", "Code", "User", "mcp.json");
    await fs.mkdir(path.dirname(vs), { recursive: true });
    await fs.writeFile(vs, JSON.stringify({ servers: { skein: { type: "stdio", command: "old", args: [], env: { B: "2" } } } }));
    await setup("vscode");
    expect(JSON.parse(await fs.readFile(vs, "utf8")).servers.skein).toMatchObject({ type: "stdio", command: process.execPath, env: { B: "2" } });
    const oc = path.join(home, ".config", "opencode", "opencode.json");
    await fs.mkdir(path.dirname(oc), { recursive: true });
    await fs.writeFile(oc, JSON.stringify({ mcp: { skein: { type: "local", command: ["old"], enabled: false, environment: { C: "3" } } } }));
    await setup("opencode");
    expect(JSON.parse(await fs.readFile(oc, "utf8")).mcp.skein).toEqual({ type: "local", command: [process.execPath, expect.stringMatching(/skein\.mjs$/), "mcp"], enabled: false, environment: { C: "3" } });
  });

  for (const [name, value] of [["an array", []], ["a string", "x"], ["a number", 1]] as const) {
    it(`refuses an mcpServers that is ${name}, leaving the file unchanged`, async () => {
      const text = JSON.stringify({ mcpServers: value, other: 1 });
      await fs.writeFile(claude(), text);
      const r = await setup("claude_code");
      expect(r.plan.action).toBe("error");
      expect(r.plan.detail).toMatch(/"mcpServers" is .*not an object of servers; Skein left it unchanged/);
      expect(await fs.readFile(claude(), "utf8")).toBe(text);
    });
  }

  for (const empty of ["", "  \n"]) {
    it(`doctor treats an empty config (${JSON.stringify(empty)}) as {} like setup does`, async () => {
      await fs.writeFile(claude(), empty);
      const d = await doctor("claude_code");
      expect(d.registered).toBe(false);
      expect(d.detail).toBe("no skein entry; run skein setup");
      expect((await setup("claude_code")).plan.action).toBe("update");
      expect((await doctor("claude_code")).registered).toBe(true);
    });
  }

  it("doctor still reports invalid JSON", async () => {
    await fs.writeFile(claude(), "{ nope");
    expect((await doctor("claude_code")).detail).toBe("config is not valid JSON");
  });
});
