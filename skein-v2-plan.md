# Skein v2 — Full Plan

**Status:** Proposed. Supersedes the zip-first design where the two conflict. Nothing here is implemented.
**Companion documents:** `skein-problem-statement.md` (unchanged), `skein-solution-design.md` (graph model still applies), `decisions.md` (changes listed in §12).
**Reference implementation studied:** REA ("Reverse Engineer Anything", github.com/morluto/rea, v6.5.0, MIT). Skein v2 copies REA's *shape*, not its code.

---

## 1. What changes, in one paragraph

Skein stops being "a program you feed a zip" and becomes **one local engine with three front doors**: an MCP server that any coding agent can call, a CLI, and a VS Code extension that hosts the 3D viewer. A skill file teaches agents when and how to use it. A `setup` command registers Skein in whichever agents and IDEs the user already has. The graph model, the three levels, the confidence rule, the library wall, bridge detection, no-AI, and nothing-leaves-the-machine all stay exactly as designed.

This is the shape that REA proved works at scale: one npm package, `npx <pkg> setup`, a registry of 25+ agent clients, a skill that ships with the server, a CLI that runs the same workflows, and a documented contract for every tool result.

---

## 2. Why this shape

| Problem in v1 | How v2 fixes it |
|---|---|
| Zip export is a setup step; casual use dies on setup steps | Point at the workspace folder. Inside VS Code, zero steps. |
| Python call resolution from syntax alone is weak | Inside VS Code, ask the language server (Pylance, clangd, Kotlin) through the call-hierarchy and references API. Tree-sitter stays as the fallback. |
| Snapshot only; stale the moment you edit | File watcher re-parses one file on save. Adapters already work one file at a time, so this is cheap. |
| A standalone browser tool is one more window | The viewer lives in a VS Code webview panel next to the code. Also still available in a plain browser for the CLI path. |
| Nobody else can use the graph | Coding agents call `impact_of` before they edit a function. This is the most-requested capability in the 2026 code-graph space, and it is the same query Skein was built around. |
| "Language independent" is a claim with one language behind it | Language servers give one uniform resolution API across every language that has one. The adapter contract still proves it for the static path. |

What does **not** change: Skein never calls a model. The agent is a *consumer* of Skein's facts, the way REA's agent is a consumer of Ghidra's output. REA states this the same way: the agent asks, the tool returns evidence, the agent reasons. Skein's D4 stands.

---

## 3. Lessons taken from REA

Studied from the source tree in `rea-main.zip` and the repository. These are the parts worth copying.

1. **Dependencies flow inward.** REA's `AGENTS.md`: "domain semantics and contracts, provider adapters, shared application workflows, then CLI/MCP adapters." Nothing in the domain knows about MCP. Skein's graph store and resolvers must never import from the server, CLI or extension.
2. **One package, three entry points.** `scripts/rea.mjs` dispatches to either the MCP stdio server (`src/main.ts`) or the one-shot CLI (`src/cli.ts`). Both call the same `src/application/` workflows. Skein does the same, plus a third entry: the extension.
3. **A client registry, not per-client code.** `src/application/SupportedClients.ts` is one table: display name, config file path per OS, skill directory, marker file. Setup, doctor and uninstall all read that table. Adding a client is one table row. REA's table today: Claude Code, Claude Desktop, Codex, Cursor, Gemini CLI, Windsurf, Devin, OpenCode, Antigravity, GitHub Copilot CLI, Command Code, Qwen Code, Kimi Code, VS Code, Trae, WorkBuddy, Grok Build, OMP, Pi, Hermes, Qoder, Factory Droid, ZCode, DeepSeek Harness, Grok Bot.
4. **Setup is a reviewed transaction.** `setup --dry-run --json` prints every file it would touch. Changes are additive and idempotent, a `.backup` is written first, and nothing unrelated is ever installed. Doctor checks registration without changing anything.
5. **The skill ships with the server.** Source lives in `.agents/skills/<name>/SKILL.md` plus `references/*.md`. Setup copies it into each client's skill directory. The skill tells the agent: route the target first, connect only when needed, use the connected server's actual tool list, and never claim what was not observed.
6. **Authority and certainty are separate fields.** REA's application graph gives every edge an *authority* (AST analysis, static inference, runtime capture, user assertion) **and** an *epistemic state* (observed, inferred, unknown). Skein already has confidence; it should add authority so a user can see *why* an edge is probable.
7. **Tool catalog size is a real cost.** REA has 172 tools; its full catalog is ~496 KB, which breaks some clients. Skein stays under 12 tools with compact schemas, and prefers primitives the agent composes over many narrow tools.
8. **Contracts are typed and validated on both sides.** Zod schemas in `src/contracts/`, JSON Schema advertised to MCP, validation of every input and result. Errors return a canonical `{ error }` object with a code and remediation.
9. **Evidence is the unit of output.** Every tool result carries coverage (complete, partial, unknown), limitations, and where each fact came from. Skein's impact result must say "stopped at 3 unknown edges" in the data, not only in a UI tooltip.
10. **Verification is written before code.** REA's `docs/testing.md` ranks test evidence: real public CLI/MCP workflows first, then boundary integration, then goldens. Skein's `verification.md` already does this. Keep it.

What **not** to copy: REA's size. It is 3,000 TypeScript files because it wraps 20 external engines. Skein wraps none. Target under 150 source files for the engine.

---

## 4. Architecture

```
                 ┌──────────────────────────────────────────────────────────┐
  Front doors    │  MCP stdio server   │   CLI (one-shot)   │  VS Code ext  │
                 │  src/mcp/           │   src/cli/         │  extension/   │
                 └──────────┬──────────┴─────────┬──────────┴───────┬───────┘
                            │                    │                  │
                 ┌──────────▼────────────────────▼──────────────────▼───────┐
  Application    │  src/application/   index, query, facts, export, setup   │
                 └──────────────────────────────┬───────────────────────────┘
                                                │
        ┌────────────────┬──────────────────────┼──────────────────┬────────────────┐
        ▼                ▼                      ▼                  ▼                ▼
  src/intake/      src/adapters/          src/graph/         src/resolve/      src/bridges/
  walk, classify   python/ c/ cpp/        SQLite store       static resolver   http, ros, queue,
  walls, noise     (tree-sitter wasm)     schema, queries    + LSP resolver    config, db, serial
        │                │                      │                  │                │
        └────────────────┴──────────────────────┴──────────────────┴────────────────┘
                                                │
                                      ┌─────────▼─────────┐
                                      │  src/contracts/   │   Zod schemas, error algebra
                                      │  src/domain/      │   pure: node/edge kinds, confidence,
                                      └───────────────────┘   authority, impact semantics

  viewer/   three.js app, one bundle, hosted by the extension webview OR the CLI's local page
  skills/   .agents/skills/skein/SKILL.md + references/   (source; copied into clients by setup)
```

**Rules**
- `domain/` and `contracts/` import nothing else in the repo.
- `adapters/<lang>/` imports only `domain/`. A test enforces this (same as D17).
- `graph/`, `resolve/`, `bridges/` never import from `mcp/`, `cli/` or `extension/`.
- `viewer/` talks to the engine only through the same JSON contracts the MCP tools use. The extension webview and the browser page are the same bundle.

### 4.1 Stack (replaces D16)

| Part | Choice | Why |
|---|---|---|
| Engine language | TypeScript on Node 22+ | REA proves `npx` distribution on Windows, macOS, Linux. Same language as the VS Code extension host, so one codebase. |
| Parsing | `web-tree-sitter` with vendored `.wasm` grammars | No native compile at install, runs in Node and in the webview, no network at runtime. |
| Graph store | `node:sqlite` (built into Node 22.5+) | Zero dependency. Recursive CTEs for impact. One file per workspace at `.skein/index.db`. |
| Resolution tier A | VS Code LSP APIs (`executeCallHierarchyProvider`, `executeReferenceProvider`, `executeDefinitionProvider`) | Real type inference, written by each language's own team. Only available inside the extension. |
| Resolution tier B | Own static resolver over tree-sitter output | Runs everywhere. Same rules as v1 `adapter-contract.md`. |
| MCP | `@modelcontextprotocol/sdk`, stdio transport | Same as REA. |
| Contracts | Zod → JSON Schema | Same as REA. |
| Viewer | three.js, plain ES modules, one bundle via esbuild | WebGL in webview and browser. |
| Extension | VS Code Extension API, published to Marketplace **and** Open VSX | Open VSX covers Cursor, Windsurf, VSCodium and other forks. |
| Packaging | one npm package: `bin` → dispatcher; extension `.vsix` built from the same repo | One release, three artefacts. |

Python is dropped as the implementation language. Its reasons in `stack.md` §2 were "the author knows it" and "first adapter is Python". Neither survives the move to a VS Code extension, which must be JavaScript or TypeScript, and a second runtime would double install friction.

### 4.2 Graph model additions

Everything in `graph-schema.md` stays. Add to every edge:

| Field | Values | Meaning |
|---|---|---|
| `authority` | `lsp`, `static-syntax`, `static-inference`, `identifier-match`, `user-assertion` | *How* the edge was found |
| `confidence` | `certain`, `probable`, `unknown` | (unchanged) *how sure* |
| `evidence` | file, line range, matched identifier where applicable | Where to look |

Rule, copied from REA: `identifier-match` can only ever produce `probable`. `lsp` may produce `certain`. `static-inference` may produce `certain` only for same-file, unshadowed, non-dynamic targets. Nothing produces `certain` from a guess.

### 4.3 Incremental indexing

- Index key: workspace root + content hash of each file. Unchanged files are not re-parsed.
- On save (extension) or on rerun (CLI): re-parse the changed file, delete its nodes and outgoing edges, re-insert, then re-resolve **only** files that had edges into or out of it. The graph tells you which those are.
- Bridges re-match only for identifiers that appeared or disappeared.
- Parsing runs in a worker pool, one worker per CPU, each with its own tree-sitter instance.
- Resolves open question O3 (caching): yes, by construction.

### 4.4 Viewer scaling

The viewer never draws the whole graph. Budget: about 5,000 visible nodes.

- Level 1 opens with folders collapsed to depth 2. Expand on click. A folder with more than 200 children shows a count badge and expands into pages.
- Nodes use GPU instancing; edges use one line-segments buffer per confidence class, so the three classes are three draw calls and are visually distinct by construction.
- Layout: force-directed, computed in a web worker, seeded deterministically from node ids so the same project lays out the same way every time. Level 1 layout is cached in the store.
- Level of detail: labels only within camera distance; far nodes become points.
- 3D for Levels 1 and 2, flat for Level 3, per D11. Phase order: flat first, then release the depth axis, per D18.

---

## 5. Interfaces

### 5.1 MCP tools (the whole catalog)

| Tool | Input | Returns |
|---|---|---|
| `index_workspace` | root path, optional include/exclude | index id, counts, parse failures, walls found, time taken |
| `get_project_facts` | index id | languages, manifests, environments, Docker, git, AI usage, sizes, entry points |
| `find_symbol` | index id, name or path fragment, optional kind | matching nodes with ids, kinds, anchors |
| `get_node` | node id | node, its outgoing and incoming edges with confidence and authority, source excerpt |
| `impact_of` | node id, max depth, min confidence | transitive dependents grouped by hop, the `unknown` frontier that may hide more, path confidence (weakest link) |
| `depends_on` | node id, max depth | forward trace, same shape |
| `trace_entry_point` | entry node id | ordered flow of units and files from that entry |
| `list_bridges` | index id, optional kind | every cross-boundary edge with the matched identifier and both endpoints |
| `explain_edge` | edge id | the evidence: how it was found, where, why its confidence is what it is |
| `get_view` | index id, level, focus node id | the exact node and edge slice the viewer draws, so an agent can describe what the user sees |
| `export_facts_markdown` | index id | the project panel as markdown |

Eleven tools. Every result carries `coverage`, `limitations`, and `evidence`. Errors return `{ error: { code, message, remediation } }`.

*Implementation note (2026-11-27): a twelfth tool, `merge_lsp_edges`, was added so the extension can merge tier A edges. Twelve is the cap.*

### 5.2 CLI

```
skein index <folder|zip>            build or refresh .skein/index.db
skein view [<folder>]               open the viewer in the browser on 127.0.0.1
skein impact <symbol>               print the impact set
skein facts [--markdown]            print the project panel
skein setup [--client <id>] [--dry-run] [--yes]
skein doctor [--client <id>] [--json]
skein uninstall [--client <id>]
skein mcp                           start the stdio server (what clients launch)
```

The zip input survives here, for sharing a project with someone who does not have the source checked out. It is no longer the primary path.

### 5.3 VS Code extension

- **Command: Skein: Open Graph.** Opens the webview panel with Level 1 of the current workspace. Multi-root workspaces are one graph with one root node per folder.
- **Command: Skein: Impact of symbol under cursor.** Runs `impact_of`, highlights results in the graph, and lists them in a tree view with click-to-open.
- **Editor decorations.** Optional gutter mark on functions with more than N dependents. Off by default.
- **LSP enrichment.** After static indexing, for each own-code function, call the call-hierarchy provider if one is registered for that language. Edges found this way are `authority: lsp`. If the provider returns nothing or is missing, the static edges stand.
- **Live mode.** `onDidSaveTextDocument` triggers the incremental path in §4.3. Debounced to 500 ms.
- **MCP registration.** The extension also registers Skein as an MCP server for VS Code's agent mode, so Copilot and other in-IDE agents get the same tools without a separate setup.
- The extension bundles the engine; it does not require the npm package to be installed.

### 5.4 The skill

`skills/skein/SKILL.md`, installed by setup into every client's skill directory. Structure mirrors REA's:

1. **When to use Skein.** Before editing a function the user did not write in this session: call `impact_of`. When asked how a project fits together: `index_workspace` then `get_project_facts` then `get_view` at Level 1. When asked what calls X or what X calls: `get_node`. When asked about cross-language or service links: `list_bridges`. Do **not** use Skein for single-file questions you can answer by reading the file.
2. **How to read results.** `certain` is a fact. `probable` is a matched identifier, say so. `unknown` frontier means the impact set may be larger, say so. Never present a `probable` edge as a certainty to the user.
3. **Connection and recovery.** If tools are absent: `skein doctor --json`, then `skein setup --client <id> --dry-run`, show the plan, get approval, apply, restart the client. Never repeat setup for a missing-provider problem.
4. **References.** `references/python.md`, `references/c-cpp.md`, `references/bridges.md`, `references/reading-impact.md`.

### 5.5 Supported clients at launch

Priority order, from REA's registry and current usage:

| Tier | Clients | Why this tier |
|---|---|---|
| Launch | Claude Code, Cursor, VS Code (agent mode), Codex | Covers most coding-agent users; VS Code and Cursor also get the extension |
| Second | Windsurf, Gemini CLI, Claude Desktop, OpenCode, Antigravity, GitHub Copilot CLI | One registry row each |
| Later | Everything else in REA's table | Add on request |

Also register in the MCP registry via `server.json`, and list the skill on skills.sh.

---

## 6. Resolution strategy, in detail

This is the hardest part and the reason v1 stalled in thought. Three tiers, always in this order.

**Tier A — language server (extension only).**
For each own-code function node, ask VS Code for incoming and outgoing calls. Map the returned locations back to Skein node ids by file and range. Edges: `authority: lsp`, `confidence: certain`. If the language has no provider installed, or the provider needs an environment it does not have (Pylance without the venv, clangd without `compile_commands.json`), it returns partial or empty results and tier B stands. Record which files got tier A coverage in `facts`, so the panel can say "Python: resolved by Pylance, 84% of files" honestly.

**Tier B — static resolver (everywhere).**
Exactly `adapter-contract.md` and `tasks-phase-1.md` T8 and T9, ported to TypeScript. Scope-aware name lookup within a file, import-graph lookup across files, class attribute lookup for `self.x()`, annotation-based lookup for typed parameters. Everything else is `unknown` with a `raw_target`.

**Tier C — unknown.**
Stored, never dropped, surfaced as the frontier in `impact_of`.

**Phase gate:** measure on three real projects of yours what fraction of call edges end in each tier. Publish the numbers in the README. That is the honest version of the language-independence claim.

---

## 7. Bridges, extended for your domain

`solution-design.md` §10 stands. Add the bridge kinds that your projects actually have:

| Bridge | Matched on | Typical pair |
|---|---|---|
| HTTP | method + path literal vs declared route, with prefix stitching for routers and base URLs | Kotlin app → FastAPI backend |
| ROS 1 / ROS 2 | topic, service and action name literals; launch-file node names | Python node → C++ node |
| Message queue | queue, exchange, topic string | producer → consumer |
| Serial / hardware protocol | shared command byte constants or message id enums in both a firmware `.h` and a host-side file | C firmware → Python host |
| Config and env | key name | any → any |
| Database | table or collection name | backend → migration or model |
| Shared header or proto | `.proto` message names, shared `.h` struct names | firmware ↔ host ↔ app |

All bridges are `authority: identifier-match`, `confidence: probable`, never higher. A literal built from a variable is recorded as an unresolved bridge candidate so the user knows something was there (EC-70, EC-71).

---

## 8. Reliability

- **Determinism.** Same inputs, byte-identical graph (INV-21, INV-22). Layout seeded from ids.
- **Fail closed.** A parse failure is a row in `parse_failures`, never a silent skip (INV-16). A tool result with partial coverage says so in the data.
- **The tripwire.** Fixture F3 with unresolvable Python calls must always produce `unknown` edges. If it ever produces `certain`, stop.
- **No network, no telemetry.** Enforced by a test that blocks socket creation during a full index (INV-1). The extension declares no network permission. Grammar `.wasm` files ship in the package.
- **Workspace is read-only.** Hash every file before and after an index (INV-3). The only write is `.skein/index.db`, and a setting can relocate it outside the workspace.
- **Bounded resources.** File size limit, depth limit, worker count, impact depth limit, visible node budget. Every limit is a real resource constraint and is reported when hit.
- **Setup is reversible.** Backup before write, `uninstall` removes only what setup added.
- **Test evidence ranking,** copied from REA: real CLI and MCP workflows on fixture projects first; adapter contract tests; golden expected graphs per fixture; unit tests only for semantics the workflows cannot reach. Mutation testing on the resolver once it stabilises.

---

## 9. Build order

Each phase ends with a gate. Do not start the next until the gate passes.

### Phase 0 — Spikes (about one week)

Throwaway code. Each answers one question with a number.

1. `web-tree-sitter` in Node and in a VS Code webview, Python and C grammars: parse time per 1,000 lines.
2. `node:sqlite` recursive CTE impact query on a synthetic graph of 100,000 edges: query time.
3. A 50-line extension calling `vscode.executeCallHierarchyProvider` on one real Python project and one real C project of yours: what fraction of functions return callers.
4. three.js in a webview, 5,000 instanced nodes and 15,000 edges: frame rate and memory.

**Gate:** all four numbers written down. If spike 3 is poor, tier B carries more weight but the plan does not change.

### Phase 1 — Engine, CLI, Level 1 flat (Python)

Port T1 to T12 and T16 from `tasks-phase-1.md` to TypeScript. Intake from a folder or zip, walls, noise, language detection, store, structure nodes, Python adapter (nodes, imports, definitions), import resolution, parse failures, facts, AI-usage detection, fixtures F1 to F6 with golden graphs. CLI `index`, `facts`, `view` with the flat Level 1 renderer served on 127.0.0.1.

**Gate:** PG-1 from `verification.md`, unchanged.

### Phase 2 — The core: resolution, impact, Level 2, MCP, skill, setup

Static resolver tier B. Inheritance and globals. `impact_of` and `depends_on` as recursive CTEs. Level 2 view, flat. The MCP server with all eleven tools. `SKILL.md` v1. `setup`, `doctor`, `uninstall` with the client registry for the four launch clients. `server.json` for the MCP registry. Fixtures F7, F8 and the F3 tripwire.

**Gate:** PG-2 unchanged, plus: a fresh Claude Code and a fresh Cursor install, `npx <pkg> setup`, restart, ask "what breaks if I change X" on a real project, get a correct answer with the unknown frontier stated.

### Phase 3 — VS Code extension and live mode

Webview hosting the same viewer bundle. Commands from §5.3. LSP enrichment tier A. Incremental re-index on save. Multi-root workspaces. MCP registration for VS Code agent mode. Publish to Marketplace and Open VSX. Verify in Cursor and Windsurf.

**Gate:** open a real multi-language project of yours in VS Code and Cursor, edit a function, save, see the graph update in under two seconds, run impact from the cursor, click a result, land on the right line. Panel shows the tier A coverage percentage.

### Phase 4 — 3D, collapse, scale

Release the depth axis for Levels 1 and 2. Collapse and expand, pages for large folders, level-of-detail, instancing, cached layout. Scale fixtures: 10,000 own-code files, 100,000 nodes.

**Gate:** PG-3 unchanged, plus the frame-rate and memory numbers from spike 4 hold on the real project.

### Phase 5 — Second language: C

Adapter only. Preprocessor branches as `probable` per D15. Fixture F11. clangd as tier A when `compile_commands.json` exists.

**Gate:** PG-4 unchanged. **Record lines changed outside `src/adapters/c/`.** That number goes in the README.

### Phase 6 — Bridges, entry points, flow

All bridge kinds in §7. Entry and exit discovery per D10, extended with ROS launch files, Android manifest, Dockerfile. `trace_entry_point`. `list_bridges`. Skill references for bridges. Fixtures F9, F10 and a new firmware-plus-host fixture.

**Gate:** PG-5 unchanged, plus: an impact query from a Kotlin or Python HTTP call lands on the backend route handler, marked `probable`, and the agent reports it as probable.

### Phase 7 — Level 3, C++, more clients and languages

Level 3 flat view with control flow, locals, recursion. C++ adapter. Kotlin and Java adapters for Android. Second-tier clients from §5.5. Each language ends with the same "lines changed outside the adapter" measurement.

**Gate:** PG-6 and PG-7 unchanged.

---

## 10. Repository layout

```
skein/
  package.json              bin: skein → scripts/skein.mjs ; engines: node >=22
  server.json               MCP registry manifest
  scripts/skein.mjs         dispatcher: mcp | cli
  src/
    domain/                 pure: kinds, confidence, authority, impact semantics
    contracts/              Zod schemas, error algebra, JSON Schema export
    intake/                 walk, classify, walls, noise, zip and folder readers
    adapters/
      contract.ts           the adapter interface and forbidden-import test
      python/  c/  cpp/     one folder per language, grammar .wasm vendored inside
    graph/                  SQLite schema, inserts, queries, recursive CTEs
    resolve/                static resolver (tier B); lsp bridge port (tier A, implemented in extension/)
    bridges/                http, ros, queue, serial, config, db, proto
    facts/                  project panel data, AI-usage detection, entry points
    application/            index, query, export, setup, doctor, client registry
    mcp/                    server, tool registration, result shaping
    cli/                    commands, output, local viewer server (127.0.0.1)
  viewer/                   three.js app; built once; used by cli/ and extension/
  extension/                VS Code extension: activation, commands, webview host, LSP tier A, watcher
  skills/skein/             SKILL.md + references/   (source of the installed skill)
  tests/
    fixtures/               F1…F11 + firmware-host fixture, each with expected-graph.json
    workflows/              real CLI and MCP runs against fixtures
    invariants/             INV-1 … INV-22
  docs/                     the existing design documents, updated per §12
```

---

## 11. Risks, honestly

| Risk | Likelihood | Mitigation |
|---|---|---|
| Python static resolution leaves most call edges `unknown` outside VS Code | High | Tier A inside VS Code; publish measured coverage; never hide the frontier |
| Language servers need environments that are not set up | Medium | Panel reports tier A coverage per language; tier B always runs |
| Webview memory limits on very large graphs | Medium | Node budget, paging, flat fallback; browser path via CLI as escape hatch |
| Crowded space: ten open-source code-graph MCP servers exist | Certain | Skein's angle is visual, human-first, multi-language for robotics and embedded, ROS and serial bridges, strict offline. Say so in the README and build those parts first. |
| Name collisions on npm and the marketplace | Medium | Check `skein` on npm and Marketplace before Phase 1; have a fallback name |
| MCP tool catalog bloat over time | Medium | Hard cap of 12 tools; new capability must replace or extend an existing one |
| Scope creep into REA-style breadth | Medium | `features.md` rule stands: not in the file, not built |

---

## 12. Decisions to change in `decisions.md`

| ID | Old | New |
|---|---|---|
| D2 | Snapshot from a zip | Primary input is a workspace folder, indexed incrementally. Zip remains a CLI input. |
| D3 | Local program, browser interface | Local engine with three front doors: MCP server, CLI with local browser page, VS Code extension with webview. All local, none networked. |
| D16 | Python, tree-sitter, SQLite, FastAPI, three.js | TypeScript on Node 22+, web-tree-sitter wasm, `node:sqlite`, MCP SDK, three.js. |
| D18 | three.js from phase 1, flat until phase 3 | Unchanged in substance; "phase 3" becomes phase 4 in the new order. |
| New D19 | — | MCP server and skill are first-class interfaces from phase 2. The `features.md` §G exclusion of an MCP server is withdrawn. |
| New D20 | — | Every edge carries `authority` as well as `confidence`. Identifier matching never yields `certain`. |
| New D21 | — | Supported agents live in one client registry; setup, doctor and uninstall read it; setup is a dry-run-first, backed-up, additive transaction. |
| New D22 | — | Resolution is tiered: language server, then static, then unknown. Coverage per tier is measured and shown. |
| Unchanged | D1, D4, D5, D6, D7, D8, D9, D10, D11, D12, D13, D14, D15, D17 | |

O3 (caching) is resolved: yes, by content hash, in `.skein/index.db`.

---

## 13. First five actions

1. Run the four Phase 0 spikes. Write the numbers into `docs/spikes.md`.
2. Check the name `skein` on npm, the VS Code Marketplace and Open VSX. Pick a fallback if taken.
3. Update `decisions.md` per §12 and `stack.md` per §4.1. Mark `tasks-phase-1.md` as the Phase 1 task list for the TypeScript port.
4. Create the repository skeleton from §10 with the forbidden-import test in place before any adapter code exists.
5. Start Phase 1, T1.
