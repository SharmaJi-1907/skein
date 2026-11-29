import * as vscode from "vscode";
import * as os from "node:os";
import * as path from "node:path";
import { readFileSync, existsSync } from "node:fs";
import type { Engine } from "./engine.js";

/**
 * Agent integration. Each editor discovers MCP servers differently (checked against their docs, Nov 2026):
 * - VS Code (1.101+): `vscode.lm.registerMcpServerDefinitionProvider` + `contributes.mcpServerDefinitionProviders`.
 * - Cursor: its own extension API `vscode.cursor.mcp.registerServer({ name, server: { command, args, env } })`
 *   (cursor.com/docs/context/mcp-extension-api); the VS Code provider API is not documented there, so it is not relied on.
 * - Antigravity: no extension API; it reads `~/.gemini/config/mcp_config.json` (`mcpServers`), edited through
 *   "… > MCP Servers > Manage MCP Servers > View raw config". Skein never edits that file from the extension: it shows the
 *   entry to add, and says clearly when the existing file is not valid JSON.
 */

type Editor = "vscode" | "cursor" | "antigravity" | "other";
export function whichEditor(): Editor {
  const n = `${vscode.env.appName} ${vscode.env.uriScheme}`.toLowerCase();
  if (n.includes("cursor")) return "cursor";
  if (n.includes("antigravity")) return "antigravity";
  if (n.includes("visual studio code") || vscode.env.uriScheme.startsWith("vscode")) return "vscode";
  return "other";
}

interface CursorMcpApi { registerServer(c: { name: string; server: { command: string; args: string[]; env: Record<string, string> } }): void; unregisterServer(name: string): void }

export function registerMcp(ctx: vscode.ExtensionContext, engine: Engine, log: (s: string) => void): string {
  if (!vscode.workspace.getConfiguration("skein").get<boolean>("mcp.register", true)) return "disabled by skein.mcp.register";
  const editor = whichEditor();
  const cursorApi = (vscode as unknown as { cursor?: { mcp?: CursorMcpApi } }).cursor?.mcp;
  if (cursorApi?.registerServer) {
    void engine.commandLine().then((cl) => {
      try { cursorApi.registerServer({ name: "skein", server: { command: cl.command, args: cl.args, env: cl.env } }); log("registered the Skein MCP server with Cursor (vscode.cursor.mcp.registerServer)"); }
      catch (e) { log(`Cursor MCP registration failed: ${(e as Error).message}`); }
    }).catch((e: Error) => log(`MCP registration skipped: ${e.message}`));
    ctx.subscriptions.push({ dispose: () => { try { cursorApi.unregisterServer("skein"); } catch { /* gone */ } } });
    return "cursor api";
  }
  const lm = (vscode as unknown as { lm?: { registerMcpServerDefinitionProvider?: (id: string, p: unknown) => vscode.Disposable } }).lm;
  const Def = (vscode as unknown as { McpStdioServerDefinition?: new (label: string, command: string, args?: string[], env?: Record<string, string>, version?: string) => unknown }).McpStdioServerDefinition;
  if (lm?.registerMcpServerDefinitionProvider && Def) {
    const changed = new vscode.EventEmitter<void>();
    ctx.subscriptions.push(changed, lm.registerMcpServerDefinitionProvider("skein", {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions: async () => {
        try { const cl = await engine.commandLine(); return [new Def("Skein", cl.command, cl.args, cl.env, ctx.extension.packageJSON.version as string)]; }
        catch (e) { log(`MCP definition unavailable: ${(e as Error).message}`); return []; }
      },
    }));
    return "vscode.lm provider";
  }
  return editor === "antigravity" ? "antigravity: no extension API (use Skein: Set Up Agents)" : "no MCP registration API in this editor";
}

export function antigravityConfigPath(): string { return path.join(os.homedir(), ".gemini", "config", "mcp_config.json"); }

/** Reads (never writes) Antigravity's MCP config and describes its state. */
export function antigravityStatus(file = antigravityConfigPath()): { state: "missing" | "invalid" | "registered" | "absent"; detail: string } {
  if (!existsSync(file)) return { state: "missing", detail: `${file} does not exist yet` };
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (e) { return { state: "invalid", detail: `could not read ${file}: ${(e as Error).message}` }; }
  try {
    const j = JSON.parse(text) as { mcpServers?: Record<string, unknown> };
    return j.mcpServers && "skein" in j.mcpServers ? { state: "registered", detail: `${file} has a "skein" entry` } : { state: "absent", detail: `${file} has no "skein" entry` };
  } catch (e) {
    return { state: "invalid", detail: `${file} is not valid JSON (${(e as Error).message}). Antigravity cannot load any MCP server from it until it is fixed. Skein did not change it.` };
  }
}

export async function setupAgentsCommand(engine: Engine): Promise<void> {
  const cl = await engine.commandLine();
  const entry = { command: cl.command, args: cl.args, env: cl.env };
  const snippet = JSON.stringify({ mcpServers: { skein: entry } }, null, 2);
  const editor = whichEditor();
  const ag = antigravityStatus();
  const lines = [
    `# Skein for coding agents`,
    ``,
    `This editor: **${vscode.env.appName}**.`,
    ``,
    `- **VS Code agent mode**: registered automatically by this extension (setting \`skein.mcp.register\`).`,
    `- **Cursor**: registered automatically through Cursor's extension API when this extension runs in Cursor. Alternatively add the entry below to \`~/.cursor/mcp.json\`.`,
    `- **Antigravity**: has no extension API for MCP. Open the agent panel menu (…) → MCP Servers → Manage MCP Servers → View raw config, and add the \`skein\` entry below to \`${antigravityConfigPath()}\`.`,
    `  - Current state: ${ag.detail}`,
    `- **Other agents** (Claude Code, Codex, Gemini CLI, …): add the entry below to the agent's MCP configuration, or, if the Skein command-line tool is installed (npm package \`skein-code\`), run \`skein setup\` in a terminal: it shows a dry run first, backs up every file it changes, and also installs the Skein skill for agents that read skills.`,
    ``,
    `The command below uses this extension's bundled engine; its path changes when the extension updates, so run this command again after an update.`,
    ``,
    "```json",
    snippet,
    "```",
  ];
  const doc = await vscode.workspace.openTextDocument({ language: "markdown", content: lines.join("\n") });
  await vscode.window.showTextDocument(doc, { preview: true });
  // Not awaited: the command finishes when the entry is shown; the button stays available.
  void vscode.window.showInformationMessage(editor === "antigravity" && ag.state === "invalid" ? `Skein: Antigravity's MCP config is not valid JSON; Skein did not change it. Fix it, then add the "skein" entry.` : "Skein: the MCP entry for agents is shown in the editor.", "Copy JSON entry").then((pick) => { if (pick) void vscode.env.clipboard.writeText(JSON.stringify({ skein: entry }, null, 2)); });
}
