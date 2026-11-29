#!/usr/bin/env node
// Dispatcher: `skein mcp` starts the MCP stdio server; anything else is the one-shot CLI.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
const here = dirname(fileURLToPath(import.meta.url));
const major = Number(process.versions.node.split(".")[0]);
const minor = Number(process.versions.node.split(".")[1]);
if (major < 22 || (major === 22 && minor < 5)) {
  console.error(`Skein needs Node.js 22.5 or newer (found ${process.versions.node}). It uses the built-in SQLite module. Install Node 22 LTS or newer (with nvm: nvm install 22 && nvm use 22) and run skein again.`);
  process.exit(1);
}
// node:sqlite prints "ExperimentalWarning: SQLite is an experimental feature" on Node 22 and 23. It is expected (the
// manual says so) and says nothing to a Skein user, so that one warning is dropped; every other warning still prints.
const nodeWarnings = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name === "ExperimentalWarning" && /SQLite/i.test(w.message)) return;
  for (const l of nodeWarnings) l.call(process, w);
});
// `skein impact x | head` closes the pipe early; that is the reader's choice, not an error worth a stack trace.
process.stdout.on("error", (e) => { if (e.code === "EPIPE") process.exit(0); throw e; });
const args = process.argv.slice(2);
if (args[0] === "mcp") {
  const { startMcpServer } = await import(join(here, "..", "dist", "mcp", "server.js"));
  await startMcpServer();
} else {
  const { runCli } = await import(join(here, "..", "dist", "cli", "index.js"));
  const code = await runCli(args);
  process.exitCode = code;
}
