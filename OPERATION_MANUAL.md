# Skein — Operation Manual

How to install, run, test, build and maintain Skein as it exists today. For what Skein is and why, read `README.md` and `skein-v2-plan.md`. For where the project stands, read `PROJECT_STATE.md`.

---

## 1. Requirements

| Need | Version | Why |
|---|---|---|
| Node.js | 22.5 or newer | Skein uses the built-in `node:sqlite` module |
| npm | 10 or newer | installs dependencies |
| Google Chrome | any recent | only for headless viewer screenshots during development |
| VS Code | 1.95 or newer | only for the extension |

Nothing else. No Python, no compiler, no database server, no network at runtime.

### This machine

The system default Node here is 20, which is too old. Put Node 22 first on the path in every shell before working on Skein:

```bash
export PATH=$HOME/.nvm/versions/node/v22.23.2/bin:$PATH
node --version   # must print v22.x
```

If you skip this, `skein` exits with: `Skein needs Node.js 22.5 or newer`.

---

## 2. First-time setup

```bash
cd skein   # your checkout
export PATH=$HOME/.nvm/versions/node/v22.23.2/bin:$PATH
npm install
npm run build
```

`npm run build` does three things:

1. Compiles `src/` to `dist/` with TypeScript.
2. Copies the tree-sitter grammar `.wasm` files into `grammars/` so nothing is ever downloaded at runtime.
3. Bundles the viewer from `viewer/src/` into `viewer/dist/`.

Run it again after any change under `src/` or `viewer/src/`.

To use `skein` as a command from anywhere:

```bash
npm link          # makes `skein` available on PATH
```

Without `npm link`, replace `skein` below with `node scripts/skein.mjs`.

---

## 3. Everyday use: the CLI

All commands take a folder. If you leave it out, the current folder is used.

### 3.1 Index a project

```bash
skein index /path/to/project
skein index /path/to/project --reset     # discard the old index and rebuild
skein index /path/to/project.zip         # a zip works too
skein index /path/to/project --json      # machine-readable report
```

- The index is written to `/path/to/project/.skein/index.db`. That is the only file Skein ever writes in your project.
- To keep indexes out of the project, set `SKEIN_INDEX_DIR=/some/folder` before running.
- Indexing again is incremental. Unchanged files are reused, changed files are re-parsed.
- The report lists files that could not be parsed and why. Nothing is skipped silently.
- Zip input: the archive is extracted into a private temp folder (`<tmp>/skein-<uid>/zip-<hash of the zip path>`, mode 0700) for the index run and that folder is removed when the run ends, whether it succeeded or failed. The index itself is kept outside the project (`$SKEIN_INDEX_DIR`, or `~/.skein/indexes`). When a later command needs source text (a symbol's source, Level 3), the zip is extracted again into the same folder; the next index run of that zip removes it.

### 3.2 Ask what breaks

```bash
skein impact clamp /path/to/project              # who depends on clamp
skein impact MotorDriver.set_speed /path/to/project
skein impact clamp /path/to/project --depth 5
skein impact clamp /path/to/project --min certain   # hide probable results
skein deps main /path/to/project                 # what main depends on
```

How to read the output:

- Each line is one dependent, indented by how many hops away it is.
- `[certain]` means the link was located unambiguously.
- `[probable]` means the link rests on an assumption. The reason is stored with the edge.
- The **unknown frontier** lists calls Skein could not resolve near this function. They may hide more dependents. Always read it.

If a name matches several symbols, Skein uses the best match and prints the others with their ids on stderr. Pass an id (it starts with `n_`) to pick exactly. `--limit n` caps the lines printed (default 200), `--json` prints the whole result. `skein <command> --help` explains each command.

### 3.3 Look at one symbol

```bash
skein find set_speed /path/to/project
skein find driver /path/to/project --kind file
skein find robot.util.clamp /path/to/project     # module paths work too
skein show MotorDriver.set_speed /path/to/project --source
```

`find` matches by substring (exact names first, not fuzzy) and exits with code 1 when nothing matches.

`show` prints every incoming and outgoing edge with its confidence and reason.

### 3.4 Project facts

```bash
skein facts /path/to/project                # Markdown report
skein facts /path/to/project --json
skein facts /path/to/project > facts.md     # save it
```

Covers languages, manifests, declared dependencies, virtual environments, Docker, git, entry points, exit points, AI usage in the analysed code, library walls, resolution coverage, and files not fully analysed.

### 3.5 The viewer

```bash
skein view /path/to/project                 # opens the browser
skein view /path/to/project --port 8765 --no-open
```

- The server binds to `127.0.0.1` only. Stop it with Ctrl+C. If the folder has not been indexed, the page offers **Index now**.
- It opens on the whole project in 3D (**Files** scope: every file, clustered by folder). **Symbols** (key `2`) shows every class, function and method; on very large projects it falls back to files and says so.
- **Click** a node to see its links and source in the side panel (**Node** tab). **Double-click** (or Enter) a file to open its file view (Level 2); in the file view, double-click a function to run impact. **Backspace** or Esc goes back.
- **What breaks?** (key `I`) highlights every dependent, coloured by path confidence, and lists them by file in the **Impact** tab with the **unknown frontier**: code nearby with calls Skein could not resolve, shown in red, which may hide more. In a file view, dependents in other files are counted in the banner and listed in the panel. **Depends on** (`D`) is the other direction. **Inspect** (`N`) shows only the selection and its neighbours.
- **Entry points** lists entry and exit points; choosing one traces what it triggers. **Facts** shows the project facts and downloads them as Markdown.
- The toolbar switches 3D / flat (`3`), fits the view (`F`), and opens **Filters** (kinds, languages, confidence, library walls, colour by kind or language (`C`), link bundling). The **⋯** menu has the theme (system, light, dark), **Re-index workspace** and the keyboard shortcuts (`?`). Search with `/`.
- Line styles: solid green is certain, dashed amber is probable, dotted red is unknown. They never look the same.
- If the server stops or the index is deleted while the page is open, the page says so instead of showing stale data.

Deep links, useful for scripts and screenshots (combine them with `&`):

```
?scope=symbols | ?scope=symbols&folder=src/app   start in the Symbols scope (optionally one folder)
?file=robot/main.py                                open one file's view
?node=<node id>                                    select a node (opens its file view)
?impact=<node id>  ?deps=<node id>                 run impact or dependencies on load
?inspect=<node id>  ?entry=<n>                     inspect a node; trace the n-th entry point
?search=<text>                                     open search with this text
?tab=node|impact|entry|facts                       open a side-panel tab
?mode=flat|3d  ?theme=light|dark  ?colour=language
?hints=0  ?panel=0  ?filters=1  ?sheet=1           no first-run hint; panel closed; filters open; shortcuts open
```

The state-changing endpoints (`/api/reindex`, `/api/layout.save`) accept only a POST with a JSON body; a plain GET gets 405.

---

## 4. Using Skein from a coding agent (MCP)

### 4.1 Register

```bash
skein setup                        # dry run: shows every file it would change
skein setup --yes                  # applies it
skein setup --client claude_code --yes
skein doctor                       # checks registrations, changes nothing
skein uninstall --yes              # removes exactly what setup added
```

- Setup finds which supported agents are installed and plans one change per agent.
- Before writing, it saves a backup next to each config file as `<file>.skein.backup`.
- It also copies the skill folder for agents that read skills from disk.
- It never installs or upgrades anything else.
- Uninstall lists every file it modifies, creates or deletes. A config file that setup created and that holds nothing but Skein's entry afterwards is deleted. It makes a dated backup (`<file>.skein.backup-<time>`) only when the file holds something besides Skein's entry and differs from the first backup; `<file>.skein.backup` (the state before Skein) is never overwritten or removed.
- **Restart the agent afterwards.** Doctor cannot tell whether a running agent has reconnected.

Supported client ids:

| Tier | Clients |
|---|---|
| Launch | `claude_code`, `cursor`, `vscode`, `codex` |
| Second | `windsurf`, `gemini_cli`, `claude_desktop`, `opencode`, `antigravity`, `copilot_cli` |

Adding a client means adding one row to `src/application/clients.ts`.

### 4.2 The twelve tools

| Tool | Purpose |
|---|---|
| `index_workspace` | Build or refresh the index for a folder or zip |
| `get_project_facts` | The facts panel, as data or Markdown |
| `find_symbol` | Find node ids by name or path |
| `get_node` | One node, its edges, optional source |
| `impact_of` | Everything that depends on a node, with the unknown frontier |
| `depends_on` | Everything a node depends on |
| `trace_entry_point` | Walk forward from an entry point |
| `list_bridges` | HTTP, ROS and queue links across services and languages |
| `explain_edge` | Why an edge exists and why it has its confidence |
| `get_view` | The exact slice the viewer draws |
| `export_facts_markdown` | The facts panel as a Markdown document |
| `merge_lsp_edges` | Used by the VS Code extension to add language-server edges |

Twelve is the hard cap (decision D19). A new capability must extend an existing tool or replace one.

Results are sized for a model's context: lists are capped (`limit`, default 100 rows; facts 50 per category) with `totals` and a "showing N of M" limitation, and the text is compact JSON. Tools that take a `nodeId` also accept a name that matches exactly one symbol; several matches give an `ambiguous` error listing the ids. Error codes: `no_index`, `index_busy`, `not_found`, `ambiguous`, `refused`, `index_failed`, `query_failed`, each with a `remediation`. `index_workspace` sends progress notifications when the client passes a progress token. The extension passes large limits, since it needs every row.

### 4.3 The skill

`skills/skein/SKILL.md` tells an agent when to call Skein, how to read results, and how to report them. Its references cover reading impact, Python resolution limits, bridges, and connection recovery. Edit the skill source here, then run `skein setup --yes` to push it to agents again.

### 4.4 Test the server by hand

```bash
skein mcp      # speaks MCP over stdin/stdout; logs go to stderr
```

---

## 5. The editor extension (VS Code, Cursor, Antigravity)

### 5.1 Build, test, package

```bash
npm run build                                   # engine and viewer first (repo root)
cd extension
npm install                                     # extension-only dev dependency (@types/vscode 1.101)
node build.mjs                                  # dist/extension.js, engine/dist/mcp/skein.mjs (+ wasm, grammars), media/, images/
node test/engine-smoke.mjs                      # bundled engine vs engine from source, via MCP, on 7 fixtures + each editor's runtime
cd .. && npx vitest run --config extension/vitest.config.mts   # unit tests of the extension's pure modules
cd extension && node test/run-editor.mjs --editor code         # integration tests inside real VS Code (isolated profile)
node build.mjs --production && npx vsce package --no-dependencies --out skein-vscode.vsix
```

- `build.mjs` builds into `.build-stage/` and swaps only on success, so a failing engine build never leaves the extension without an engine.
- `run-editor.mjs` opens a visible window with a fresh `--user-data-dir` and `--extensions-dir` under `SKEIN_SCRATCH` (default `extension/.vscode-test`; a new folder per run, deleted afterwards unless `--keep`). Workspace: F2 copy, F13 + F15 copy, an empty folder, a toy `.skt` language. Options:
  - `--editor code|cursor|antigravity` (binaries: `/snap/code/current/usr/share/code/code`, `/usr/share/cursor/cursor`, `/usr/share/antigravity/antigravity`; `--bin` overrides)
  - `--suite full` (17 tests) · `smoke` (10, the subset run in Cursor and Antigravity) · `untrusted` (restricted mode) · `nogl` (no WebGL at all)
  - `--vsix <file>`: install the package into the isolated extensions dir through the editor's CLI script (`<app>/bin/<name> --install-extension`) and test it as users get it; without it the extension runs in development mode from `extension/`
  - `--only <regex>`, `--keep`
- Pitfalls found the hard way: the snap build of VS Code must be started through the snap's own `electron-launch` (`snap run --shell code`); the Electron binaries treat `--version` and `--install-extension` as "open a window" with the **real** default profile, so the runner calls the CLI scripts for those; a profile still held by a previous instance hands the launch over to it and exits, hence a fresh profile per run; the snap's GPU drivers do not load here, so tests use software WebGL (`--disable-gpu --enable-unsafe-swiftshader`). A laptop suspend during a run shows up as one test with an impossible duration; rerun it.
- `extension/test/host-ext` is a test-only extension (loaded beside Skein) that contributes the toy `.skt` language; the suite registers a symbol and call-hierarchy provider for it, standing in for a language server of a language Skein cannot parse.

Verification per editor (last results, 2026-11-29):

| Editor | Command | Result |
|---|---|---|
| VS Code 1.147 | `node test/run-editor.mjs --editor code` (×5 in a row) and `--suite smoke --vsix skein-vscode.vsix` | full 17/17 five runs in a row, smoke 10/10 |
| Cursor 3.22.7 (VS Code 1.128) | `node test/run-editor.mjs --editor cursor --suite smoke --vsix skein-vscode.vsix` | 10/10; MCP registered through `vscode.cursor.mcp.registerServer` |
| Antigravity 1.107 | `node test/run-editor.mjs --editor antigravity --suite smoke --vsix skein-vscode.vsix` | 10/10; `vscode.lm` MCP provider accepted (whether its agent lists it is not verified) |
| VS Code, restricted mode | `--suite untrusted` | no automatic indexing; workspace `skein.nodePath` ignored; manual index works |
| VS Code, no WebGL | `--suite nogl` | viewer sends `ready` with `error: "webgl"`; the host explains it |

Manual check in a real profile after installing (5 steps): 1) open `tests/fixtures/f2_multi_python`; the status bar shows "Skein 44". 2) Open `robot/util.py`: above `clamp`, "7 dependents · 1 unresolved call may reach it". 3) Right-click inside `clamp` → Impact of Symbol Under Cursor: the Skein view lists 7 dependents by file and the unknown frontier. 4) Skein: Open Graph, double-click a node: the source opens beside it; move the cursor: the graph selection follows. 5) Skein: Show Log: the runtime line says `editor (Node …)`; in Cursor also "registered the Skein MCP server with Cursor".

Behaviour decided on 2026-11-29:
- **CodeLens with unsaved changes**: hidden while the file is dirty (positions come from the last index and would land on the wrong lines); they come back after the save and its debounced incremental re-index (about 1 s).
- **Window reload**: the graph panel is restored (webview panel serializer, `onWebviewPanel:skein.graph`); the folder it showed is remembered in workspace state.
- **Untrusted workspace**: Skein does not index automatically and does not run the language-server pass; `skein.nodePath` and `skein.enginePath` from the workspace are ignored (restricted settings); commands still work on request, since Skein only reads files.
- **No WebGL**: the viewer shows "The graph cannot be drawn here" and sends `ready` with `{ error: "webgl", message }`; the host shows a warning saying CodeLens, the Impact view and commands still work.

### 5.2 Runtime

No setup. The engine runs with the editor's own runtime (`process.execPath` with `ELECTRON_RUN_AS_NODE=1`) when it is Node 22.5+ with `node:sqlite`. Measured on this machine: VS Code 1.147 ships Node 24.22.1, Cursor 3.22.7 (VS Code 1.128) Node 24.18.1, Antigravity 1.107 Node 22.21.1; all three run the bundled engine. Otherwise: `skein.nodePath`, then `node` on PATH, then nvm, fnm, volta, asdf, mise, n, Homebrew and system locations. If nothing qualifies, one message says what to install. The Skein output channel lists every candidate tried.

### 5.3 Settings

| Setting | Default | |
|---|---|---|
| `skein.autoIndex` | true | Index each trusted folder at startup |
| `skein.indexOnSave` | true | Debounced incremental re-index after a save |
| `skein.codeLens.enabled` / `skein.codeLens.classes` | true / false | Dependents above functions (and classes) |
| `skein.followCursor` | true | The graph follows the cursor (`reveal`) |
| `skein.languageServer.auto` | true | Language-server pass after indexing |
| `skein.languageServer.maxFiles` / `budgetSeconds` / `concurrency` | 3000 / 120 / 4 | Bounds of the automatic pass |
| `skein.nodePath` | empty | Optional runtime; ignored in untrusted workspaces |
| `skein.enginePath` | empty | Development: another engine entry |
| `skein.mcp.register` | true | VS Code agent mode provider; Cursor `vscode.cursor.mcp.registerServer` |

### 5.4 Commands and views

Open Graph, Impact of Symbol Under Cursor, Dependencies of Symbol Under Cursor (both in the editor context menu; the symbol is resolved by file + line), Re-index Workspace, Ask Language Servers for Calls and Symbols, Project Facts (Markdown), Restart Engine, Cancel Indexing, Show Log, Set Up Coding Agents (MCP). The Skein activity-bar container has the **Impact** tree (grouped by file, certain / probable icons, unknown frontier always listed) and **Entry Points and Facts**.

### 5.5 Language-server tier

After indexing (and for saved files), the extension asks the editor's language servers through `vscode.executeDocumentSymbolProvider`, `vscode.prepareCallHierarchy` and `vscode.provideOutgoingCalls` (plus incoming calls for a saved file), and sends the results to `merge_lsp_edges`:
- call edges become `certain` edges with authority `lsp`; a static unknown edge at the same call site is superseded when the call-site token matches its raw target;
- for files of languages Skein does not parse, document symbols become class/function/method nodes with `meta.source = "lsp"`; never for files Skein parsed;
- staleness: each lsp node and edge records its file's content hash; every index run calls `reconcileLsp`, which drops lsp data whose file changed and restores the static unknown edges they had superseded when the call site itself did not change.

### 5.6 Agents

VS Code: registered by the extension. Cursor: registered through Cursor's MCP extension API when the extension runs there, else `~/.cursor/mcp.json`. Antigravity: no extension API; add the entry shown by **Skein: Set Up Coding Agents** to `~/.gemini/config/mcp_config.json`. Skein never edits that file from the extension; `skein setup` refuses to touch it while it is not valid JSON and says so.

## 6. Testing

```bash
npm test                                  # full suite
npx vitest run tests/workflows/fixtures.test.ts
npx vitest run -t "tripwire"              # one test by name
npm run typecheck
```

### 6.1 What the suite covers

| Area | File |
|---|---|
| No network during analysis, with a control test | `tests/invariants/no-network.test.ts` |
| Data honesty: confidence rules, no node inside a wall, failures reported, no file modified, same graph every run | `tests/invariants/data-honesty.test.ts` |
| Adapters never import from other layers | `tests/invariants/structure.test.ts` |
| Classification, walk edge cases, zip safety | `tests/workflows/intake.test.ts` |
| Golden graphs for F1, F2, F9, F11, impact checks, F3 tripwire | `tests/workflows/fixtures.test.ts` |
| CLI and MCP end to end | `tests/workflows/cli-mcp.test.ts` |
| Front doors: names as node ids, result caps, error codes, CLI help and messages | `tests/workflows/qa2c-front-doors.test.ts` |

### 6.2 Fixtures

| Fixture | What it proves |
|---|---|
| `f1_single_python` | One Python file: classes, methods, lambdas, globals, decorators, recursion, dynamic calls |
| `f2_multi_python` | A Python package with venv, node_modules, Dockerfile, broken and binary files |
| `f3_tripwire` | Calls that cannot be resolved. Passes only if every one is unknown. |
| `f9_bridges` | HTTP, ROS and MQTT links, including C to Python, plus deliberate non-matches |
| `f11_c_project` | C headers, include guards, `#ifdef`, function pointers, a missing header |

### 6.3 Golden expected graphs

Each fixture has an `expected-graph.json` that a human reviewed.

```bash
SKEIN_WRITE_EXPECTED=1 npx vitest run tests/workflows/fixtures.test.ts
```

Rules:

- **Never regenerate a golden to make a failing test pass.** First decide whether the code or the expectation is wrong. Say which in the commit message.
- Before regenerating, copy the existing goldens aside and `diff` afterwards. Review every changed line.
- For a brand-new fixture, run the command twice.
- **The tripwire:** if F3 ever produces a `certain` edge, stop. Something has started guessing.

### 6.4 Adding a regression

1. Reproduce the bug in the smallest possible new fixture under `tests/fixtures/`.
2. Add a test that fails.
3. Fix the code.
4. Generate the golden, review it, keep the fixture forever.

---

## 7. Development scripts

These live in `scripts/` and run with `npx tsx scripts/<name>.mts`.

| Script | Use |
|---|---|
| `smoke-python.mts <file.py>` | Print what the Python adapter sees in one file |
| `smoke-index.mts <folder>` | Index a folder, print every edge, impact of `clamp`, facts |
| `smoke-bridges.mts <folder>` | Print matched bridges, entry and exit points |
| `spike-parse-speed.mts` | Parse speed per 1,000 lines |
| `spike-sqlite-impact.mts` | Impact query time on 100,000 random edges |

Viewer screenshot without a display (needs `google-chrome` on PATH):

```bash
skein view /path/to/project --port 47320 --no-open &
node scripts/viewer-shot.mjs "http://127.0.0.1:47320/?hints=0" /tmp/shot.png --theme=dark
# options: --w=1400 --h=900  --wait=<js condition>  --after=<ms>  --eval=<js>  --timeout=<ms>
```

`viewer-shot.mjs` drives headless Chrome over the DevTools protocol in real time, so the layout worker finishes before the
picture is taken, and prints the page's timing record and any console errors. Chrome's own `--screenshot
--virtual-time-budget` shortcut is not reliable here: virtual time does not run the layout worker.

---

## 8. Extending Skein

### 8.1 Add a language

> **Current recipe:** `docs/adding-a-language.md` (generic tier, decision D23). The steps below describe a hand-written adapter like Python or C, which new languages should not need.

1. Add its grammar package to `package.json` and to the list in `scripts/copy-grammars.mjs`.
2. Create `src/adapters/<lang>/index.ts` implementing `Adapter` from `src/adapters/contract.ts`. It reads one file and reports nodes, imports, references, exports and failures. It must not import from any other layer; a test enforces this.
3. Create `src/resolve/<lang>.ts` implementing `LanguageResolver`.
4. Register both: the adapter in `src/application/index.ts`, the resolver in `src/resolve/index.ts`.
5. Add a fixture with a golden graph.
6. **Measure lines changed outside the adapter and resolver.** If `graph/`, `application/` or the viewer had to change, the abstraction is wrong. Fix that first (decision D13).

### 8.2 Add a bridge kind

Edit `src/bridges/index.ts`: add the provider and consumer call patterns and the matching rule. Every bridge stays `probable` with authority `identifier-match`; the database rejects anything else. Add cases to `tests/fixtures/f9_bridges`. Update `skills/skein/references/bridges.md`.

### 8.3 Change the database schema

Edit `src/graph/schema.ts` and increase `SCHEMA_VERSION`. Old indexes are deleted and rebuilt automatically. **Never write migration code**; the index is a cache.

---

## 9. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Skein needs Node.js 22.5 or newer` | Node 20 is first on PATH | `export PATH=$HOME/.nvm/versions/node/v22.23.2/bin:$PATH` |
| `ExperimentalWarning: SQLite is an experimental feature` | Normal on Node 22 (the `skein` command hides it; scripts that import `dist/` directly still show it) | Ignore |
| `no index for ... yet` | Folder not indexed yet | `skein index <folder>` (the CLI prints the exact command) |
| `index_busy` from an MCP tool | An index run on that folder has not finished | Wait, then call again |
| `viewer is not built` | `viewer/dist` missing | `npm run build:viewer` |
| `grammar for python not found` | `grammars/` missing | `npm run build` |
| Agent shows no Skein tools | Not registered, or not restarted | `skein doctor`, then restart the agent |
| `config is not valid JSON` in doctor | That agent's config file has comments or errors | Fix the file by hand; setup will not rewrite it |
| Many unknown edges in Python | Untyped parameters and dynamic calls | Expected. Add type annotations, or run the tier A enrichment in VS Code |
| A real route or topic is not linked | Its name is built at runtime | Expected (EC-70). Only literal identifiers can be matched |
| `pkill` returns exit code 144 | It matched its own shell | Harmless |

---

## 10. Rules that do not change

- **No AI in Skein.** Skein serves facts to agents over MCP. It never calls a model itself.
- **Nothing leaves the machine.** No telemetry, no uploads, no runtime downloads.
- **Never guess an edge.** Unresolvable means `unknown`, stored with its raw text and a reason.
- **Identifier matches are never certain.**
- **Never write into the analysed project** except `.skein/index.db`.
- **Git:** not set up yet. The user will do it. Until then, no commits, no pushes.
