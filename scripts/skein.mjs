#!/usr/bin/env node
// Dispatcher: `skein mcp` starts the MCP stdio server; anything else is the one-shot CLI.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
const here = dirname(fileURLToPath(import.meta.url));
const major = Number(process.versions.node.split(".")[0]);
const minor = Number(process.versions.node.split(".")[1]);
if (major < 22 || (major === 22 && minor < 5)) {
  console.error(`Skein needs Node.js 22.5 or newer (found ${process.versions.node}). It uses the built-in SQLite module.`);
  process.exit(1);
}
const args = process.argv.slice(2);
if (args[0] === "mcp") {
  const { startMcpServer } = await import(join(here, "..", "dist", "mcp", "server.js"));
  await startMcpServer();
} else {
  const { runCli } = await import(join(here, "..", "dist", "cli", "index.js"));
  const code = await runCli(args);
  process.exitCode = code;
}
