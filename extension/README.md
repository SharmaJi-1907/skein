# Skein: code graph and impact

Skein shows how your code is connected. It builds one graph of each workspace folder (folders, files, classes, functions, and the imports, calls and cross-service links between them) and answers *what breaks if I change this?*

Everything runs on your machine. Nothing is uploaded, nothing is downloaded at runtime, and Skein contains no AI. Every edge is marked **certain**, **probable** or **unknown**, and Skein never guesses an edge it cannot resolve: it lists it as unknown instead.

![The project as a simple 3D map](images/screenshots/guide-map.png)

## New to the code? Start here

1. Open your project. Skein reads it by itself.
2. Click **Skein** in the status bar (or run **Skein: Understand This Project**). A short tour starts.
3. Click a block to read what it does. Double-click to go inside.
4. After an AI edits your code, the status bar says how many files changed. Click it to see what is different and what it can break.

Right-click any code and choose **Explain This Code** to jump to it on the map.

## What you get

- **Dependents above every function.** A CodeLens such as `7 dependents (3 probable) · 2 unresolved calls may reach it`. Zero dependents is never shown as "safe" when unresolved calls exist nearby. While a file has unsaved changes its lenses are hidden (their positions come from the last index); they return a moment after you save.
- **Impact view** in the Skein activity-bar container: everything that depends on the function under the cursor, grouped by file, with distinct icons for certain and probable results, and the unknown frontier always listed. Click any entry to open it. Right-click in the editor for **Impact of Symbol Under Cursor** and **Dependencies of Symbol Under Cursor**; the symbol is found by file and line, not by guessing from the word.
- **The map and the full graph**, beside your code. The simple map opens first; **… → Expert view** shows every link. In the expert view, clicking a node opens the source and moving the cursor moves the selection. The graph comes back after a window reload. It needs WebGL 2; where that is unavailable the panel says so and everything else keeps working.
- **Entry Points and Facts** view: entry and exit points, languages, dependencies, environments, AI usage in the analysed code, resolution coverage. **Skein: Project Facts (Markdown)** opens the full report.
- **Cross-service links.** HTTP calls matched to the routes that serve them, ROS topics and services, MQTT and other message queues, configuration keys and database tables, across languages. They are matched on literal identifiers, so they are always *probable*, and impact follows them.
- **Any language, through your language servers.** Skein parses 16 languages itself: Python, C, C++ (and Arduino), JavaScript, TypeScript/TSX, Java, Kotlin, Scala, C#, Go, Rust, Zig, Ruby, PHP, Lua and shell. After indexing it also asks the editor's language servers, in the background and within a time budget, for the calls of every function (stored as certain edges marked *language server*) and, for languages Skein cannot parse, for classes and functions. Only what a server returns is stored; results are dropped as soon as their file changes.
- **Agents.** The same engine is an MCP server with twelve tools. The extension registers it for VS Code agent mode and, in Cursor, through Cursor's MCP extension API. **Skein: Set Up Coding Agents** shows the entry for Antigravity and other agents.

![A large project in the overview](images/screenshots/syn1000-overview.png)

## Setup

None. Skein runs its engine with the editor's own JavaScript runtime when it is new enough (VS Code, Cursor and Antigravity all are). Otherwise it looks for Node.js 22.5 or newer on PATH and in nvm, fnm, volta, asdf, mise, n and Homebrew; set `skein.nodePath` to choose one yourself.

Indexing starts by itself in a trusted workspace, shows progress in the status bar, can be cancelled (**Skein: Cancel Indexing**), and is incremental: saving a file re-indexes only what changed. The index lives in `.skein/index.db` inside each folder; that is the only file Skein writes in your project. In an untrusted workspace Skein does not index automatically.

## Settings

| Setting | Default | |
|---|---|---|
| `skein.autoIndex` | true | Index each trusted folder on startup |
| `skein.indexOnSave` | true | Re-index incrementally after a save |
| `skein.codeLens.enabled` | true | Dependents above functions and methods |
| `skein.codeLens.classes` | false | Also above classes |
| `skein.followCursor` | true | The graph follows the cursor |
| `skein.languageServer.auto` | true | Ask language servers after indexing |
| `skein.languageServer.maxFiles` / `budgetSeconds` / `concurrency` | 3000 / 120 / 4 | Bounds of the automatic pass |
| `skein.nodePath` | empty | Optional Node.js 22.5+ executable |
| `skein.mcp.register` | true | Offer the MCP server to the editor's agent |

## Privacy

No telemetry, no network access, no downloads. The extension reads source files; it never runs code from your workspace.
