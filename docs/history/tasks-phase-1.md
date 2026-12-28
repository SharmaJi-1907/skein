> Historical: describes the original Python/FastAPI Phase 1, replaced by the TypeScript build. See skein-v2-plan.md §9.

# Skein — Phase 1 Tasks

Phase 1 goal: **drop in a zip, see the file structure and the project facts, rendered flat.**

Each task below is sized to be finished in one session. Do them in order — each depends on the ones before it.

**Rule for agents:** do one task per session. Do not start the next one. Do not build ahead into phase 2. Every task has a "done when" — meet it exactly, no more.

---

## T1 — Project skeleton

Create the folder layout from `stack.md` §10. Add `pyproject.toml` with the allowed dependencies only. Add a `skein` command that accepts a path and prints it.

**Done when:** `pipx install -e .` works and `skein something.zip` runs without error.

---

## T2 — Intake: unzip and walk

Extract the zip to a temporary directory. Walk every file and folder. Produce a plain list of paths with sizes.

Never write inside the extracted tree. Delete the temporary directory on exit.

**Done when:** a real zip produces a correct, complete file list, and the temporary directory is cleaned up.

---

## T3 — Noise filter and library walls

Classify every path as `own_code`, `library_wall`, or `noise`.

- Noise: build output, logs, git internals, binaries, media, lock files
- Walls: `node_modules`, `site-packages`, `venv`, `.venv`, `env`, `vendor`, `third_party`, `dist-packages`
- Everything else: own code

A wall is recorded as **one node**. Nothing inside it is walked.

**Done when:** a zip containing a virtual environment produces a handful of wall nodes rather than thousands of file nodes, and the file count drops accordingly.

---

## T4 — Language detection

Determine each file's language from extension and filename. Unknown extensions are recorded as `unknown` language, not dropped.

**Done when:** a mixed project reports the right language for every file, and unknown types are listed rather than lost.

---

## T5 — Graph store

Implement `graph-schema.md` exactly. All five tables, all indexes, the `schema_version`. Provide functions to insert nodes, insert edges, and read them back.

Do not implement the impact query yet — that is phase 2.

**Done when:** the schema matches the document field for field, and a round-trip test inserts and reads back nodes and edges correctly.

---

## T6 — Structure into the graph

Turn the classified file list into `folder`, `file` and `library_wall` nodes with `contains` edges. Set `is_wall`, `is_own_code`, `language` and anchors.

**Done when:** a real project's folder tree is reproducible from the store alone.

---

## T7 — Python adapter: nodes only

First adapter. Wire up tree-sitter with the vendored Python grammar. Produce `LocalNode`s for classes, functions, methods, module-level code and globals, with correct anchors.

No edges, no references, no imports yet.

Follow `adapter-contract.md` exactly, including the forbidden-imports rule.

**Done when:** contract tests 1 and 8 pass, and a sample Python file produces the expected node list.

---

## T8 — Python adapter: imports and definitions

Add `RawImport` and `Definition` output. Handle `import x`, `from x import y`, relative imports, and aliases. Set `style` correctly.

**Done when:** contract tests 3 and 6 pass.

---

## T9 — Import resolution

Resolver stage. Turn `RawImport`s into `imports` edges between file nodes. Resolve relative imports against the project root. An import pointing into a wall becomes a `uses_library` edge to that wall.

An import that cannot be resolved becomes an `unknown` edge with `raw_target` filled in. **Never drop it.**

**Done when:** a multi-file Python project shows correct import edges, library imports point at walls, and unresolved imports are visible rather than missing.

---

## T10 — Parse failure reporting

Populate `parse_failures` for anything that could not be read. Distinguish `skipped` from `failed`.

**Done when:** a project containing a deliberately broken file reports it, with a readable reason, and analysis still completes.

---

## T11 — Project facts

Populate the `facts` table: languages and proportions, dependency manifests, virtual environments, Docker, git presence, build files, size statistics.

**Done when:** a project with a venv, a Dockerfile and a git folder reports all three correctly.

---

## T12 — AI usage detection

Detect AI usage **in the analysed code** — Ollama, OpenAI, Anthropic, Hugging Face, local model loading. Record as `ai_usage` facts.

This is a parsing result about someone else's code. It is not Skein using AI.

**Done when:** a project calling an AI service is flagged with the file and line.

---

## T13 — Local server

FastAPI bound to `127.0.0.1`. Endpoints to return the Level 1 graph and the project facts. Serve the `web/` folder. Open the browser automatically on start.

No outbound requests. No authentication.

**Done when:** `skein project.zip` analyses, opens a browser, and the endpoints return correct JSON.

---

## T14 — Flat renderer

three.js with the camera locked overhead and every node's depth fixed at zero. Force-directed layout in the browser. Nodes coloured by kind. Walls visually distinct. Click a node to select it.

Do not release the depth axis. That is phase 3.

**Done when:** a real project's structure is visible, readable and clickable.

---

## T15 — Project panel

Side panel showing everything in `facts`, plus parse failures. Export the whole panel as markdown.

**Done when:** the panel matches the store, and the exported markdown is complete and readable.

---

## T16 — Test fixtures

Build the sample projects described in `testing.md`. Write the expected graph for each. Wire them into the test suite.

Do this properly. Without it, later phases have no way to tell correct output from plausible output.

**Done when:** every fixture has a written expected graph and the suite passes against it.

---

## Phase 1 complete

Check all of these before moving to phase 2:

- [ ] A real project zip loads in seconds
- [ ] The folder structure is correct
- [ ] Library walls are in the right places and are not walked into
- [ ] Import edges are correct; unresolved ones are visible
- [ ] Parse failures are reported, never silent
- [ ] Project facts are accurate
- [ ] The flat view is readable and clickable
- [ ] The panel exports to markdown
- [ ] Fixtures exist with written expected graphs
- [ ] No network call is made anywhere
- [ ] No AI is used anywhere
- [ ] The Python adapter imports nothing from `graph/`, `resolve/` or `server/`

Phase 2 is the impact query. It is the hardest and most valuable part of the project. Do not start it until every box above is ticked.
