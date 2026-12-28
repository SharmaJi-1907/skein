# Skein — Project State

**As of:** 2026-12-28 — version 0.7.0 (engine, extension and `server.json` share one number), being tested by the owner.
**Repository:** https://github.com/SharmaJi-1907/skein
**Read with:** `../README.md` (what it is, install), `manual.md` (run, test, extend), `decisions.md` (D1–D33), `level3.md`, `adding-a-language.md`.

---

## 1. Where things stand

Skein builds one graph of a multi-language workspace and answers *what breaks if I change this*, with every edge marked `certain`, `probable` or `unknown`. It runs locally, makes no network calls and contains no AI.

| Area | State |
|---|---|
| Languages | **16 parsed**: Python, C (hand-written); C++/Arduino, JavaScript, TypeScript/TSX, Java, Kotlin, Scala, C#, Go, Rust, Zig, Ruby, PHP, Lua, shell (one spec-driven generic tier, D23). Any other language in an editor through its language server. Vue, Svelte, Swift and Dart are named as "no adapter yet". |
| Levels | Level 1 (project) and Level 2 (one file) as 3D views; **Level 3** (inside one function: parameters, locals, steps, branches, loops, exits, data reads and writes, calls per step, recursion) computed on demand and cached in the same store (D26). |
| Cross-service links | HTTP routes for about 30 server frameworks with prefix composition, ~25 HTTP clients, ROS 1/2 topics, services and actions with launch remappings (relative names and names from parameters too), launch files, manifests, containers and web pages to the files they start or load (D32), MQTT, Kafka, AMQP, Redis, NATS, Socket.IO, config and environment keys, database tables. Always `probable`; third-party hosts never match own routes (D27). |
| Dispatch | Base and interface methods link to their overrides (D25), so impact of an implementation reaches callers through the interface. |
| Front doors | CLI, MCP server (12 tools, capped results, actionable errors), simple map in two looks, Blocks and Town map (D31), libraries shown or hidden (D32), the inside of a function step by step in plain sentences (D33), 3D viewer (Files / Symbols / file / Level 3, context menu, pin, hide, focus, expand in place, class fields), VS Code extension (also Cursor and Antigravity). |
| Speed | Parse cache plus a no-change fast path: an unchanged Django (532k lines) re-index takes about 1 s; cold Django about 40 s. Results proven identical to the uncached build on 70 fixtures and 4 large corpora. |
| Safety | Security audit with 9 fixes (symlinked index paths, planted indexes, cross-site requests to the viewer, zip bombs, setup/uninstall touching only Skein's files, credentials in git remotes, runtime path search), a second audit with 10 more (D28: planted index with no root row, recursive-view hang, overlapping stored zip entries, linear-time route/topic matching and single-pass text scans against hostile input, MCP source text withheld for secret files and refused for home/credential folders, extension engine and Node paths from user settings only, Codex TOML edits that keep comments and refuse forms they cannot rewrite), no-network tests across every fixture, the MCP server, the viewer server and the extension bundle. |
| Tests | 521 engine tests in 59 files, run on every push by GitHub Actions, 22 extension unit tests, extension integration suites run in real VS Code, Cursor and Antigravity. Golden graphs and a tripwire per language. |

## 2. How it was verified

- Every language was checked on at least one real open-source project, with sampled edges read against the source (20 per language for most).
- QA passes on real projects: Flask, Django, FastAPI template, requests, pip, Pillow, cJSON, FreeRTOS, curl, ros2/demos, linorobot2, turtlebot3, spring-petclinic-reactjs, gotify, tandoor, OpenBot, Zulip (1.8M lines), Kubernetes `pkg/`, Linux drivers, VS Code sources, and per-language corpora (three.js, zod, leveldb, javapoet, kotlinx-cli, scopt, MediatR, cobra, gorilla/mux, fd, ripgrep, zig-clap, Sinatra, Lobsters, Slim, Koel, busted, telescope.nvim, bats-core, acme.sh).
- Level 3 was checked function by function against the source in 11 languages; 23 control-flow bugs were found and fixed.

## 3. Known limits (tell users)

- Dynamic-language code keeps 30–55% `unknown` edges (untyped receivers, call chains); the unknown frontier is always shown.
- C/C++ without a preprocessor loses regions of macro-heavy files; C++ `using a::b::C;` before out-of-line methods leaves `this->m()` unknown.
- Changing one file still re-resolves every link (about 18 s on Django, 40 s on 1.7M lines of C); very large trees (10M+ lines) need about 3 GB of memory.
- HTTP calls built from a configured base URL, routes defined only in OpenAPI, DRF routers and gin `Match` routes are not linked.
- Level 3: shell variables, Rust `match`/`if let` bindings, Python `match` captures and Kotlin `when (val …)` are not listed as locals; a C macro has parameters only.
- Viewer: the `end` pill has no edge.
- Not verified: real GPU frame rate, Windows and macOS, whether Antigravity's agent lists Skein through the extension.

## 4. Next steps

**Before a public release**
1. The owner tests 0.7.0 completely.
2. Publishing: npm `skein-code`, VS Code Marketplace and Open VSX, MCP registry (`io.github.SharmaJi-1907/skein`).
3. Check on Windows and macOS, and 0.7.0 in VS Code itself.
4. Development tools only, not shipped: `npm audit` still reports vitest 3 and packages under `@vscode/vsce`; vitest needs a major upgrade.

**Next features and improvements**
1. Step-by-step stories (H4).
2. Dependency-scoped re-resolution so a one-file change takes about a second at any size.
3. Vue, Svelte, Swift and Dart adapters (official grammar packages first; D23 supply-chain rule).
4. HTTP calls through configured base URLs; OpenAPI routes; DRF routers.
5. Memory bound for very large trees (stream file text to bridges and facts).

**Future updates, only after the owner has tested the current version** (`docs/features.md` I1, I2)
1. Changes from Git history.
2. Demo run: step an example input through a function or a file.

## 5. Working rules

- `export PATH=$HOME/.nvm/versions/node/v22.23.2/bin:$PATH` (Node 22.5+).
- Git: small conventional commits on `feat/` `fix/` `perf/` `test/` `docs/` `chore/` branches, merged into `main` with `--no-ff`, pushed after each merge; milestones tagged.
- Never regenerate a golden to make a test pass without a line-by-line justification; a `certain` edge in any tripwire fixture stops work.
- The MCP catalog stays at twelve tools.
- Agents working on the same tree get disjoint file ownership; QA works on isolated copies and hands back patches.
