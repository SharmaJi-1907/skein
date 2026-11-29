# Skein

**See how your code is connected.**

Skein reads a workspace of source code and builds one graph of how it fits together: folders, files, classes, functions, and the edges between them. On top of that graph sits the question the tool exists for: *if I change this, what breaks?*

It runs on your machine. Nothing is uploaded. It contains no AI. Every edge is marked `certain`, `probable` or `unknown`, and those never look the same.

## Three front doors

| Door | For | How |
|---|---|---|
| **MCP server** | Coding agents (Claude Code, Cursor, VS Code, Codex, …) | `skein setup` registers it and installs a skill that tells the agent to call `impact_of` before editing |
| **CLI** | You, in a terminal | `skein index .` then `skein impact <function>` |
| **Viewer** | Looking at the graph | `skein view .` opens a local page on 127.0.0.1 |

## Quick start (development checkout)

Requires Node.js 22.5+ (it uses the built-in SQLite module).

```bash
npm install
npm run build
node scripts/skein.mjs index path/to/project
node scripts/skein.mjs impact some_function path/to/project
node scripts/skein.mjs facts path/to/project
node scripts/skein.mjs view path/to/project
node scripts/skein.mjs setup --dry-run      # shows what would be written
node scripts/skein.mjs setup --yes          # registers the MCP server in your agents
```

## Status

As of 2026-11-28 (see `PROJECT_STATE.md` for detail):

- **Languages:** Python and C (hand-written), plus C++/Arduino, JavaScript, TypeScript/TSX, Java, Go, Rust, Zig, Ruby, PHP, Lua and shell through one spec-driven generic tier. Inside an editor, any other language is covered through its language server. Kotlin, Scala and C# are next.
- **Cross-service links:** HTTP routes (with router and blueprint prefixes), ROS topics and services, MQTT topics, across languages. Always `probable`.
- **Viewer:** the whole project in 3D, with a shape and colour per kind of code element, impact highlight, entry-point tracing and filters.
- **VS Code extension:** no setup, CodeLens with dependent counts, impact tree, graph synced with the cursor, MCP registration for agent mode. Tested in real VS Code; Cursor and Antigravity not yet verified.
- **Tests:** 189 passing, with golden graphs and a tripwire fixture per language that fails if anything is ever wrongly marked `certain`.

## Documents

- `skein-v2-plan.md` — the current plan and architecture
- `OPERATION_MANUAL.md` — how to install, run, test and extend
- `PROJECT_STATE.md` — where the project stands
- `skein-problem-statement.md`, `skein-solution-design.md` — the problem and the graph model
- `decisions.md`, `roadmap.md`, `docs/` — decisions, phases, requirements, features, stack

## Principles

**Local only.** No server, no account, no telemetry, no network calls. Works offline.
**No AI.** A parser gives the same answer every time. Skein never guesses an edge.
**Honest about uncertainty.** Most links, clearly marked. Never "all".
**No setup.** Point it at a folder.
