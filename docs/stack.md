# Skein — Technology Stack

> Revised 2026-11-27 to match decisions.md D16. The earlier Python stack is superseded.

Settled. Do not substitute a component because a different one is faster, newer or more familiar. If you believe a choice is wrong, raise it — see `AGENTS.md`.

---

## 1. Summary

| Part | Choice |
|---|---|
| Skein core language | TypeScript on Node.js 22.5+ |
| Parsing | tree-sitter, via `web-tree-sitter` (WebAssembly) |
| Grammars | `.wasm` files vendored into `grammars/` at build time — never downloaded at runtime |
| Graph store | SQLite via the built-in `node:sqlite` module |
| Local viewer server | `node:http`, bound to `127.0.0.1` only |
| Agent interface | MCP over stdio, via `@modelcontextprotocol/sdk` |
| Contracts | Zod schemas, advertised to MCP clients as JSON Schema |
| Front end | Plain HTML and ES modules — no framework |
| Rendering | three.js, bundled once with esbuild |
| Layout | Force-directed, computed in the browser, seeded from node ids |
| Editor integration | VS Code extension; the webview hosts the same viewer bundle |
| Packaging | `npm install -g skein-code` or `npx skein-code`, run as `skein <command>`; extension as a `.vsix` |
| Tests | vitest |

---

## 2. Why TypeScript on Node

- The VS Code extension host runs JavaScript. One language covers the engine, the MCP server, the CLI and the extension.
- REA (github.com/morluto/rea) proves an `npx`-distributed Node MCP server installs cleanly on Windows, macOS and Linux.
- Node 22.5+ ships SQLite, so the engine has no native dependency at all.
- One runtime to install instead of two.

**The known cost:** JavaScript is slower than Rust or Go for walking large syntax trees. Measured: about 17 ms per 1,000 lines of Python on this machine. Accepted for version 1.

**The exit ramp:** adapters and resolvers sit behind the contract in `src/adapters/contract.ts` and `src/resolve/types.ts`. If parsing speed becomes a measured problem, that layer can be replaced (for example with a native binary) without touching the store, the server, the CLI, the viewer or the extension. **Do not pre-optimise for this. Do not build abstractions for a rewrite that has not been decided.**

---

## 3. Why tree-sitter via WebAssembly

- One uniform API across every language, so adapters have a common shape.
- Error-tolerant — it produces a usable tree from code that does not compile. Essential, because Skein never builds anything.
- Grammars exist for Python, C, C++ and every language on the roadmap.
- The WebAssembly build needs no compiler at install time and runs both in Node and in a webview.

**Rule:** grammars are copied into `grammars/` by `scripts/copy-grammars.mjs` during the build and shipped in the package. Skein never downloads a grammar at runtime. This is required by the no-network rule.

**What tree-sitter does not give you:** it is syntax only. It has no idea what a name refers to. Everything about resolution is Skein's own work (the resolver, tier B) or the language server's (tier A, inside the editor, D22).

---

## 4. Why SQLite for the graph store

- Built into Node 22.5+ as `node:sqlite`. No dependency, no server, no setup.
- Recursive CTEs answer the impact query directly — transitive backward tracing is a `WITH RECURSIVE` query, not hand-written traversal code.
- The analysis result is a file (`.skein/index.db`), so incremental re-indexing by content hash comes for free (D2).
- Survives projects too large to hold comfortably in memory.

**Rule:** there is exactly one store. Do not add an in-memory graph library alongside it. Do not build a second structure for a particular level. See `decisions.md` D1.

**Rule:** the store is a cache. On schema change, increase `SCHEMA_VERSION`; old databases are discarded and rebuilt. Never write migration code.

---

## 5. Why a local server, MCP, and an extension

The engine runs on the user's machine and is reached three ways (D3):

- **CLI viewer:** `node:http` serves the viewer and a small JSON API on `127.0.0.1`.
- **MCP:** `skein mcp` speaks MCP over stdio so coding agents can call the same queries (D19). At most twelve tools.
- **VS Code extension:** launches `skein mcp` as a child process and hosts the viewer in a webview, talking to it by `postMessage`.

**Rules:**
- The server binds to `127.0.0.1` only. Never `0.0.0.0`.
- No authentication, no accounts, no sessions — it is a local single-user tool.
- Nothing makes outbound requests, ever. A test blocks every socket API during a full index.
- Skein never calls a model. Agents call Skein; Skein does not call agents (D4).

---

## 6. Front end

Plain HTML and ES modules. No React, no Vue.

**Why:** the interface is one canvas, one panel and a search box. A framework would add more complexity than it removes.

esbuild is used for exactly one job: bundling `viewer/src/main.js` with three.js into `viewer/dist/app.js`, so the same file can be loaded by the CLI's page and by the extension webview under a strict Content Security Policy.

---

## 7. Why three.js from the start

- WebGL rendering for both flat and 3D views (D18). Flat locks the camera overhead and fixes depth to zero; 3D releases the depth axis.
- Instanced meshes for nodes and one line buffer per confidence class keep draw calls low and keep `certain`, `probable` and `unknown` visually distinct by construction (D9).

---

## 8. Dependencies

### Runtime

| Package | Why |
|---|---|
| `@modelcontextprotocol/sdk` | MCP server over stdio |
| `web-tree-sitter` | Parser runtime |
| `tree-sitter-python`, `tree-sitter-c` | Grammar sources; only their `.wasm` files are used |
| `zod` | Input and output contracts |
| `fflate` | Zip extraction with Skein's own path-safety checks |

### Development only

| Package | Why |
|---|---|
| `typescript`, `tsx` | Compile and run TypeScript |
| `vitest` | Tests |
| `esbuild` | Viewer and extension bundles |
| `three` | Bundled into the viewer |
| `@types/node`, `@types/vscode` | Types |
| `@vscode/vsce` | Packages the extension |

Adding a runtime dependency needs a reason written in this table. No AI, ML or telemetry package may ever appear here (INV-2, INV-5).

---

## 9. Languages

| Language | Adapter | Phase (history/plan-v2.md §9) |
|---|---|---|
| Python | `src/adapters/python/` | 1 (built) |
| C | `src/adapters/c/` | 5 (built) |
| C++ | — | 7 |
| Kotlin, Java | — | 7 |

---

## 10. Folder layout

```
skein/
  package.json              bin: skein → scripts/skein.mjs ; engines: node >=22.5
  server.json               MCP registry manifest
  scripts/skein.mjs         dispatcher: mcp | cli
  src/
    domain/                 pure: kinds, confidence, authority, ids, classification
    contracts/              Zod schemas, error shape
    intake/                 walk, classify, walls, noise, zip and folder readers
    adapters/
      contract.ts           the adapter interface
      grammar.ts            tree-sitter bootstrap
      python/  c/           one folder per language
    graph/                  SQLite schema, store, structure builder, impact query
    resolve/                static resolvers (tier B)
    bridges/                http, ros, queue matching
    facts/                  project panel data, AI-usage detection, entry points
    application/            index, query, setup, doctor, client registry
    mcp/                    server and tool registration
    cli/                    commands and the local viewer server
  viewer/                   three.js app; built once; used by cli/ and extension/
  extension/                VS Code extension: commands, webview host, tier A, watcher
  skills/skein/             SKILL.md + references/
  grammars/                 vendored .wasm grammars (build output)
  tests/
    fixtures/               F1, F2, F3, F9, F11, each with expected-graph.json
    workflows/              CLI, MCP, intake, fixture runs
    invariants/             no network, data honesty, structure
  docs/                     design documents
```
