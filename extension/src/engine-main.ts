// Entry of the engine bundle shipped inside the extension (built by build.mjs into engine/dist/mcp/skein.mjs).
// Same dispatcher as scripts/skein.mjs: `mcp` starts the stdio MCP server; anything else is the one-shot CLI.
// The bundle sits at engine/dist/mcp/ so the engine's grammar lookup (<here>/../../grammars) finds engine/grammars,
// and web-tree-sitter finds its runtime wasm next to the bundle. Nothing is fetched at runtime.
const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
if (major < 22 || (major === 22 && minor < 5)) {
  process.stderr.write(`Skein needs Node.js 22.5 or newer (found ${process.versions.node}). It uses the built-in SQLite module.\n`);
  process.exit(3);
}
const args = process.argv.slice(2);
if (args[0] === "mcp") {
  const { startMcpServer } = await import("../../src/mcp/server.js");
  await startMcpServer();
} else {
  const { runCli } = await import("../../src/cli/index.js");
  process.exitCode = await runCli(args);
}
export {};
