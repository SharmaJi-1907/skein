# Connection and recovery

Skein runs as a local MCP server over stdio. The client launches it with the command that
`skein setup` registered: the Node 22+ binary and the `skein.mjs` dispatcher with `mcp`.

| Symptom | Likely cause | What to do |
|---|---|---|
| No `skein` tools in the session | Not registered, or the agent was not restarted after setup | `skein doctor --json`; if registered, restart the agent |
| `no_index` error from a tool | The workspace has not been indexed | call `index_workspace` with the absolute root |
| Tool call blocked by the client | Permission prompt declined or pending | ask the user; do not retry blindly |
| Server exits immediately | Node older than 22.5 | the launcher prints the version it found; use a Node 22+ binary |

Setup never installs or upgrades Node, npm, Python, or anything else. It writes one entry into
each client's MCP configuration (backing the file up first) and copies this skill folder.
`skein uninstall --yes` removes exactly those.
