# Skein — Project State

**As of:** 2026-11-28, 23:00 — end of phase 1 of the v3 push.
**Next:** phase 2 on 2026-11-29. Start with §6 below.
**Read with:** `OPERATION_MANUAL.md` (how to run everything), `skein-v2-plan.md` (architecture), `decisions.md` (D1–D24), `docs/adding-a-language.md` (the language recipe).

---

## 0. Where things stand in one paragraph

Skein now parses **13 languages** (Python, C, C++/Arduino, JavaScript, TypeScript/TSX, Java, Go, Rust, Zig, Ruby, PHP, Lua, shell), links calls across C and C++ and across services over HTTP, ROS and MQTT, and shows the result in a redesigned 3D viewer and a VS Code extension that starts with no setup. Full suite: **189 tests in 14 files, all passing**; typecheck clean; extension unit tests 13/13; bundled-engine smoke test passes under the VS Code, Cursor and Antigravity runtimes. Every language was checked on at least one real open-source project. Kotlin, Scala and C# are not built yet. The extension has run in real VS Code (16/16 integration tests) but not yet inside Cursor or Antigravity.

Backups were kept as tarballs outside the repository until git was set up on 2026-11-29.

---

## 1. What landed today (2026-11-28)

| Area | State | Proof |
|---|---|---|
| **Language tiers (D23)** | One generic adapter + resolver driven by a spec per language. Deep tier: Python, C. Generic tier: JS, TS/TSX, C++ (incl. `.ino`), Java, Go, Rust, Zig, Ruby, PHP, Lua, shell. `.h` is C unless its own text shows C++-only syntax. Extension-less scripts classified by shebang. | Golden + hand-written edge list + impact test + tripwire fixture per language (f12–f47). Real projects: three.js, zod, leveldb, javapoet, cobra, fd, zig-clap, sinatra, Slim, busted, bats-core. |
| **Grammars** | 17 wasm grammars vendored from official packages only, with `grammars/manifest.json` (version, licence, sha256) and `THIRD_PARTY_NOTICES.md`. Loaded lazily, hash-checked, never downloaded. All grammar packages are devDependencies. | `generic.test.ts` |
| **QA on real Python/C projects** | 12 fixes: impact query rewritten as a breadth-first walk (it could fill the disk on Flask), wrong `certain` Python edges removed, `import typing` no longer resolves to a sibling, `extern "C"` headers no longer dropped, HTTP cross-product bridges removed, incremental re-index equals a fresh index, unreadable files no longer abort, vendored folders walled, 2–4× faster indexing, CLI hardening. Schema version 5. | `qa-regressions.test.ts` (13 tests); measured on Flask, Django (558k lines, 26 s), FastAPI template, djangoproject.com, requests, pip, Pillow, cJSON, FreeRTOS, curl, ros2/demos |
| **Bridges (cross-service links)** | Framework catalogue as data (`src/bridges/catalog.ts`). Python functions passed as values are edges (Django views, `view_func`, callbacks). Routes attributed to their handler. Prefix composition for FastAPI, Flask blueprints, Express `app.use`, NestJS `@Controller`, Django `include`. Generic `get`/`publish` only count when the library is proven. Runtime-built identifiers listed as `dynamic_identifiers` facts. | `bridges.test.ts`, fixtures f50–f52; FastAPI full-stack template: 23/23 routes, 0 false bridges |
| **Viewer (D24)** | Opens on the whole project in 3D: floor grid, fog, folder shadows, library walls on a ring. A shape and colour per kind (file card, class dodecahedron, function sphere, method capsule, global diamond, module disc, endpoint cone, unresolved ring). Files and Symbols scopes, Level 2, inspect mode, impact with the unknown frontier, entry-point tracing, filters, colour by language, one token-based design system, dark/light/VS Code themes, keyboard shortcuts. Layout in a worker; tested to 20k symbols. | `viewer-slices.test.ts`; screenshots in the scratchpad `viewer/v2/after/` (lost on reboot) and `images/screenshots/` |
| **VS Code extension** | Uses the editor's own Node runtime (no setup), engine bundled into one file (4.2 MB vsix, 43 files, was 7.7 MB / 2,600 files), crash recovery, multi-root, CodeLens with dependent counts, impact tree view, cursor ↔ graph sync, click-through to source, language-server tier for any language (symbols + call edges, `authority: lsp`, refreshed when files change), MCP registration for VS Code agent mode and Cursor. New icon set in `images/`. | 16/16 integration tests in real VS Code 1.147; packaged vsix 10/10 in an isolated profile; `lsp-merge.test.ts` (6); extension unit tests (13) |
| **Small fixes by the coordinator** | "no adapter yet" list covers every programming language; a busy viewer port now gives one plain sentence instead of a stack trace. | full suite |

MCP catalog: still exactly **12 tools** (new capabilities went in as optional parameters).

---

## 2. Install and try it (for the owner)

```bash
export PATH=$HOME/.nvm/versions/node/v22.23.2/bin:$PATH
cd ~/Downloads/skein
npm run build
node scripts/skein.mjs index <your project>
node scripts/skein.mjs view <your project>          # 3D viewer in the browser
node scripts/skein.mjs impact <function> <your project>
```

Editor (not yet installed into your real profiles; your choice):

```bash
code        --install-extension ~/Downloads/skein/extension/skein-vscode.vsix
cursor      --install-extension ~/Downloads/skein/extension/skein-vscode.vsix   # not yet tested inside Cursor
antigravity --install-extension ~/Downloads/skein/extension/skein-vscode.vsix   # not yet tested inside Antigravity
```

Antigravity's `~/.gemini/config/mcp_config.json` on this machine is invalid JSON. Skein will not touch it; fix it by hand if you want Skein registered there.

---

## 3. Measured numbers (selected)

| Workspace | Size | Index (cold) | Notes |
|---|---|---|---|
| Django | 558k lines Python | 26 s | 32% certain / 18% probable / 50% unknown |
| FreeRTOS | 418k lines C | 5.7 s | |
| curl | 526k lines C | 6.2 s | |
| three.js | 188k lines JS | 8.4 s | |
| leveldb | 28.6k lines C++ | 4.1 s | |
| Synthetic viewer test | 20k symbols / 55k edges | — | overview slice 0.26 s, first frame < 1 s (software rendering) |

Impact queries: milliseconds on most projects, 250–430 ms on Django.

---

## 4. Known limits users should be told

- Untyped receivers (most Python/JS/Ruby/Lua locals and parameters) stay `unknown`; 30–55% unknown is normal for dynamic-language code. The unknown frontier is always shown.
- C/C++ without a preprocessor: macro-heavy files lose regions (FreeRTOS 364/885 files report syntax errors, recovered partially).
- Re-indexing re-parses every file (a no-change run costs 70–90% of a cold run).
- Router prefixes from config values cannot be composed; such routes are marked prefix-unknown and never matched.
- tree-sitter-typescript 0.23.2 fails on TS variance annotations and a property named `abstract?:` (Skein's own `spec.ts:61` hits this; the rest of the file is kept).

---

## 5. Not verified

- The extension inside **Cursor** (launch produced no result within 4 minutes; cause unknown) and **Antigravity** (not attempted). Manual 5-step check in `OPERATION_MANUAL.md` §5.
- Real GPU frame rate of the viewer (all screenshots used software rendering).
- Windows and macOS (runtime paths unit-tested only).
- Untrusted-workspace mode in the editor.
- Ruby/PHP/Lua/shell real-project edge review was partial (5–10 edges per language read against source, not 20).

---

## 6. Phase 2 plan (2026-11-29), in order

Give the owner a firm time estimate before starting. All subagents on Opus.

1. **Git.** Ask the owner to set it up (or do it with their go-ahead) before anything else.
2. **Kotlin, Scala, C#** — the plan is written in detail in the C++/Java agent's notes (below). Then the Kotlin + Java Android fixture (f27) and a JVM tripwire (f28).
3. **Generic adapter `args` / `recvInit`** (positions, keywords, dynamic flags, receiver constructors) — replaces the bridge engine's stopgap of reading arguments from the source line for non-Python languages.
4. **Bridges for the other frameworks**: Spring MVC/WebFlux, JAX-RS, Ktor, ASP.NET Core, Go net/http/gin/echo/chi/fiber, Rails, Sinatra, Laravel, Slim, axum/actix/rocket, Next.js file routes, curl in shell; Kafka, AMQP, Redis, NATS, ZeroMQ, Pub/Sub, SNS/SQS, Socket.IO; ROS launch files and remappings; config/env keys; database tables; serial constants; entry/exit expansion (CLI, tests, schedulers, Android manifest, Procfile, systemd, GitHub Actions, file/subprocess/hardware writes). `facts/index.ts` should list `main` methods and Arduino `setup`/`loop`.
5. **Extension**: Cursor and Antigravity smoke runs; the intermittent full-suite failure after the commands test; viewer `ready` message when WebGL fails (`viewer/src/main.js`); webview panel serializer; icon at 16 px; untrusted-workspace test.
6. **Viewer**: link bundling or hover-only links above ~10k symbols; folder label overlap; re-check on a large multi-language project; optional folder hulls.
7. **Per-language leftovers**: Go return-type typing and go.work `require`; Rust `Type::new()` typing, `use super::*` self-import, enum-variant wording; Zig `@This()` receivers and wording; Ruby include/extend, `::Foo`, Gemfile walls; PHP multi-namespace collisions, `define()`; Lua multi-assignment; shell redefinition order; C++ `T x;` and `make_shared<T>` construction edges.
8. **Second QA pass on everything together**: real multi-language repositories (robotics with firmware + ROS + web, a Spring + React app, a Go + TS app, a Django + Vue app); 20 sampled edges per language read against source; scale run on one 1M-line workspace; re-index fast path (skip unchanged files' parse).
9. **Safety audit**: no network (extend the socket-blocking test to every fixture and the extension engine bundle), nothing written outside `.skein/`, webview CSP and message validation, zip intake, setup/uninstall reversibility, licence notices, supply chain of grammar packages.
10. **Docs**: README status, OPERATION_MANUAL (viewer §3.5/§7 deep links and scripts, §8.1 → `docs/adding-a-language.md`), decisions (record the language list actually shipped), `roadmap.md` (stale), then publish steps (npm `skein-code`, Marketplace, Open VSX, MCP registry).

---

## 7. Working rules carried forward

- Node 22 first on the path: `export PATH=$HOME/.nvm/versions/node/v22.23.2/bin:$PATH`.
- Never regenerate a golden to make a test pass without reviewing the diff line by line.
- If any tripwire fixture (f3, f14, f15, f21, f23, f31, f33, f35, f41, f43, f45, f47) produces a `certain` edge, stop and find out why.
- MCP catalog stays at twelve tools or fewer.
- Agents sharing the tree get disjoint file ownership; QA works on an isolated copy and hands back patches.
- Do not install anything into the owner's real editor profiles without asking.
