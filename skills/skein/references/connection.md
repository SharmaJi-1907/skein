# Connection and recovery

Skein runs as a local MCP server over stdio. The client launches it with the command that
`skein setup` registered: the Node 22+ binary and the `skein.mjs` dispatcher with `mcp`.

| Symptom | Likely cause | What to do |
|---|---|---|
| No `skein` tools in the session | Not registered, or the agent was not restarted after setup | `skein doctor --json`; if registered, restart the agent |
| `no_index` error from a tool | The workspace has not been indexed | call `index_workspace` with the absolute root |
| `not_found` error | The root does not exist, or no node or edge has that id or name | check the path; get ids from `find_symbol` |
| `ambiguous` error | A name given as `nodeId` matches several symbols | call again with one of the ids in the message |
| `index_busy` error | An `index_workspace` run on that root is still writing | wait, then call again |
| `index_workspace` timed out in the client | A very large project (a million lines takes minutes) | the run continues in the server; call another tool later (`index_busy` until it is done) |
| Tool call blocked by the client | Permission prompt declined or pending | ask the user; do not retry blindly |
| Server exits immediately | Node older than 22.5 | the launcher prints the version it found; use a Node 22+ binary |

Setup never installs or upgrades Node, npm, Python, or anything else. It writes one entry into
each client's MCP configuration (backing the file up first) and copies this skill folder.
`skein uninstall --yes` removes exactly those.
