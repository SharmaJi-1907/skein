# Skein

**See how your code is connected.**

Skein reads a workspace of source code and builds one graph of how it fits together: folders, files, classes, functions, and the edges between them. On top of that graph sits the question the tool exists for: *if I change this, what breaks?*

It runs on your machine. Nothing is uploaded. It contains no AI. Every edge is marked `certain`, `probable` or `unknown`, and those never look the same.

## Four front doors

| Door | For | How |
|---|---|---|
| **MCP server** | Coding agents (Claude Code, Cursor, VS Code, Codex, …) | `skein setup --yes` registers it and installs a skill that tells the agent to call `impact_of` before editing |
| **CLI** | You, in a terminal | `skein index .` then `skein impact <function>` |
| **Viewer** | Looking at the graph | `skein view .` opens a local page on 127.0.0.1 |
| **VS Code extension** | You, in the editor (also Cursor, Antigravity) | install `extension/skein-vscode.vsix`: dependent counts above functions, an impact tree, the graph beside your code, no setup |

## Install

Requires Node.js 22.5+ (it uses the built-in SQLite module). Nothing else: no Python, no compiler, no database.

```bash
npm install -g skein-code       # or: npm install -g ./skein-code-0.1.0.tgz
skein index path/to/project     # writes path/to/project/.skein/index.db (set SKEIN_INDEX_DIR to keep it elsewhere)
skein explain path/to/project   # the project in plain words: parts, libraries, how it starts, what to read first
skein explain some_name path/to/project   # one file, class, function or library in plain words
skein impact some_function path/to/project
skein find some_name path/to/project      # node ids, when a name matches several symbols
skein facts path/to/project
skein view path/to/project      # the 3D viewer on 127.0.0.1
skein setup                     # shows what it would register in your coding agents; --yes applies it
skein impact --help             # every command explains itself
```

The folder defaults to the current one. A `.zip` works wherever a folder does.

## Quick start (development checkout)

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

## Understand code you did not write

`skein explain` is for a codebase you inherited or that an AI wrote for you. It says what the project is, how it starts, what its main parts are and how they rely on each other, which libraries it uses and for what, and which files to read first. `skein explain <name>` does the same for one file, class, function or library. The words come from the code and the comments in it; what could not be followed is said.

## Status

As of 2026-11-29 (see `PROJECT_STATE.md` for detail):

- **Languages (16):** Python and C (hand-written), plus C++/Arduino, JavaScript, TypeScript/TSX, Java, Kotlin, Scala, C#, Go, Rust, Zig, Ruby, PHP, Lua and shell through one spec-driven generic tier. Calls through an interface or base class reach the implementations that override it (`probable`). Inside an editor, any other language is covered through its language server.
- **Cross-service links:** HTTP routes (with router and blueprint prefixes) in Python, JavaScript/TypeScript, JVM, .NET, Go, Rust, Ruby and PHP frameworks; ROS topics, services and launch files; MQTT, Kafka, AMQP, Redis, NATS and Socket.IO; configuration keys and database tables. Matched on literal identifiers, so always `probable`.
- **Viewer:** the whole project in 3D, with a shape and colour per kind of code element, impact highlight, entry-point tracing and filters; a right-click menu to pin, hide, focus or expand any node; class fields with linked types; and **Level 3**, the inside of one function drawn as a flowchart.
- **Speed:** unchanged files are never re-parsed; re-indexing an unchanged 500k-line project takes about a second.
- **VS Code extension:** no setup, CodeLens with dependent counts, impact tree, graph synced with the cursor, MCP registration for agent mode. Tested inside VS Code, Cursor and Antigravity.
- **Tests:** 449 passing (`npm test`), plus extension unit and in-editor suites, with golden graphs and a tripwire fixture per language that fails if anything is ever wrongly marked `certain`.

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
