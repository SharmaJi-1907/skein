import * as path from "node:path";
import * as os from "node:os";

/**
 * Client registry (D21). One row per agent or IDE. Setup, doctor and uninstall read this table.
 * Adding a client is adding a row; see docs/history/plan-v2.md §5.5.
 */

export type ConfigFormat = "json-mcpServers" | "json-servers" | "toml-codex" | "json-opencode";

export interface ClientDef {
  id: string;
  displayName: string;
  /** Where the MCP registration lives. */
  configPath: (ctx: PathContext) => string;
  format: ConfigFormat;
  /** Where SKILL.md folders go for this client, if it reads skills from disk. */
  skillsDir: ((ctx: PathContext) => string) | null;
  notes: string;
  tier: "launch" | "second" | "later";
}

export interface PathContext { home: string; platform: NodeJS.Platform; env: NodeJS.ProcessEnv }

export function pathContext(): PathContext { return { home: os.homedir(), platform: process.platform, env: process.env }; }

function appData(ctx: PathContext): string {
  if (ctx.platform === "win32") return ctx.env.APPDATA ?? path.join(ctx.home, "AppData", "Roaming");
  if (ctx.platform === "darwin") return path.join(ctx.home, "Library", "Application Support");
  return ctx.env.XDG_CONFIG_HOME ?? path.join(ctx.home, ".config");
}

export const CLIENTS: ClientDef[] = [
  { id: "claude_code", displayName: "Claude Code", format: "json-mcpServers", tier: "launch",
    configPath: (c) => path.join(c.env.CLAUDE_CONFIG_DIR ?? c.home, c.env.CLAUDE_CONFIG_DIR ? ".claude.json" : ".claude.json"),
    skillsDir: (c) => path.join(c.env.CLAUDE_CONFIG_DIR ?? path.join(c.home, ".claude"), "skills"),
    notes: "User-scope MCP servers live in ~/.claude.json under mcpServers. Skills in ~/.claude/skills/<name>/SKILL.md." },
  { id: "cursor", displayName: "Cursor", format: "json-mcpServers", tier: "launch",
    configPath: (c) => path.join(c.home, ".cursor", "mcp.json"),
    skillsDir: (c) => path.join(c.home, ".cursor", "skills"),
    notes: "Global MCP config at ~/.cursor/mcp.json (`mcpServers`; project: .cursor/mcp.json). The Skein extension, when installed in Cursor, registers the server itself through Cursor's MCP extension API (vscode.cursor.mcp.registerServer), so setup is only needed without the extension." },
  { id: "vscode", displayName: "VS Code", format: "json-servers", tier: "launch",
    configPath: (c) => path.join(appData(c), "Code", "User", "mcp.json"),
    skillsDir: null,
    notes: "User-level mcp.json uses a top-level `servers` object. The Skein extension registers the server itself when installed." },
  { id: "codex", displayName: "Codex", format: "toml-codex", tier: "launch",
    configPath: (c) => path.join(c.env.CODEX_HOME ?? path.join(c.home, ".codex"), "config.toml"),
    skillsDir: (c) => path.join(c.home, ".agents", "skills"),
    notes: "TOML [mcp_servers.skein] table. Skills are discovered from ~/.agents/skills." },
  { id: "windsurf", displayName: "Windsurf", format: "json-mcpServers", tier: "second",
    configPath: (c) => path.join(c.home, ".codeium", "windsurf", "mcp_config.json"), skillsDir: null, notes: "" },
  { id: "gemini_cli", displayName: "Gemini CLI", format: "json-mcpServers", tier: "second",
    configPath: (c) => path.join(c.home, ".gemini", "settings.json"), skillsDir: null, notes: "mcpServers inside settings.json." },
  { id: "claude_desktop", displayName: "Claude Desktop", format: "json-mcpServers", tier: "second",
    configPath: (c) => c.platform === "darwin" ? path.join(c.home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : c.platform === "win32" ? path.join(c.env.APPDATA ?? path.join(c.home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json")
      : path.join(c.env.XDG_CONFIG_HOME ?? path.join(c.home, ".config"), "Claude", "claude_desktop_config.json"),
    skillsDir: null, notes: "Quit Claude Desktop fully before setup; a running app can overwrite its config." },
  { id: "opencode", displayName: "OpenCode", format: "json-opencode", tier: "second",
    configPath: (c) => path.join(c.env.XDG_CONFIG_HOME ?? path.join(c.home, ".config"), "opencode", "opencode.json"), skillsDir: null, notes: "`mcp` object with type local and a command array." },
  { id: "antigravity", displayName: "Antigravity", format: "json-mcpServers", tier: "second",
    configPath: (c) => path.join(c.home, ".gemini", "config", "mcp_config.json"), skillsDir: null,
    notes: "Antigravity reads ~/.gemini/config/mcp_config.json (`mcpServers`, shared with the Antigravity CLI; workspace: .agents/mcp_config.json). It has no extension API for MCP, so the Skein extension cannot register itself there. Edit it in Antigravity via … > MCP Servers > Manage MCP Servers > View raw config. If the file is not valid JSON, setup leaves it unchanged and says so." },
  { id: "copilot_cli", displayName: "GitHub Copilot CLI", format: "json-mcpServers", tier: "second",
    configPath: (c) => path.join(c.home, ".copilot", "mcp-config.json"), skillsDir: null, notes: "" },
];

export function clientById(id: string): ClientDef | undefined { return CLIENTS.find((c) => c.id === id); }
