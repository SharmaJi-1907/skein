# AGENTS.md — Rules for AI agents working on Skein

> Reconstructed 2026-11-27 after data loss; the original was not recoverable.

**Read this file completely before writing any code. These rules override your defaults.**

This project is built with AI assistance. These rules exist because AI agents reliably drift toward common patterns that are wrong for this specific project. If a rule below contradicts what you would normally do, the rule wins.

---

## 1. What Skein is

Skein reads a workspace of source code (a folder, or a zip) and shows how that code is connected: what calls what, what depends on what, and what breaks if something changes. It runs entirely on the user's own machine. It is reached three ways: a CLI, an MCP server for coding agents, and a VS Code extension.

It is **not** a bug finder, a linter, a code quality tool, a refactoring tool, or an AI assistant.

Read `skein-v2-plan.md`, `skein-problem-statement.md` and `skein-solution-design.md` before your first change. `OPERATION_MANUAL.md` explains how to build and test.

---

## 2. Hard rules — never break these

These are not preferences. Breaking one means the change is rejected.

### 2.1 No AI inside Skein
Skein contains **zero** AI in its execution path. It never calls an LLM, holds no API keys, loads no local models, uses no embeddings, and never consumes a model through MCP or anything else.

Every edge in Skein's graph comes from actually parsing the code, or from a language server reporting a resolved reference. If a link cannot be determined, it is marked **unknown** — it is never guessed.

*Skein detects AI usage in the code it analyses. That is a parsing result, not Skein using AI.*

*Skein **exposes** an MCP server (D19). Agents call Skein to get parsed facts. That is allowed and required. Skein calling a model is forbidden.*

If you cannot solve a problem without AI, stop and report it. Do not add AI.

### 2.2 Nothing leaves the machine
No uploads, no telemetry, no analytics, no crash reporting, no runtime network calls, no runtime downloads (including grammars). The viewer server binds `127.0.0.1` only. A test blocks every socket API during a full index; it must keep passing.

### 2.3 Never guess an edge
- An unresolvable reference becomes an `unknown` edge with `raw_target` and a human-readable `reason`. It is never dropped and never pointed at a plausible target.
- An identifier match (bridge) is never `certain`. The database rejects it.
- Fixture F3 is the tripwire. If a change makes it produce a `certain` call edge, stop.

### 2.4 One graph
Every level is a filter over one SQLite store. Never build a level as a separate data structure (D1).

### 2.5 Adapters report one file
An adapter in `src/adapters/<lang>/` reads one file and reports nodes, imports, references and exports. It imports only from `src/domain/` and its own helpers. It never reads another file, touches the store, or resolves names (D17). A test enforces this.

### 2.6 Never write into the analysed project
The only file Skein may write inside a workspace is `.skein/index.db`.

### 2.7 MCP catalog cap
The MCP server has at most twelve tools. A new capability extends or replaces an existing tool.

---

## 3. Decisions

- **Never reverse a locked decision** in `decisions.md`. If you believe one is wrong, stop and raise it with the human.
- If a task needs a decision that is listed as open, stop and ask.

---

## 4. Scope

- Build only what the current task and phase ask for. Check `skein-v2-plan.md` §9 for the phase.
- If a feature is not in `docs/features.md` or the plan, propose it; do not build it.
- Do not add dependencies without a reason recorded in `docs/stack.md` §8.

---

## 5. Tests

- Every bug fix starts with the smallest fixture that reproduces it.
- **Never edit or regenerate a golden expected graph to make a failing test pass.** Decide whether the code or the expectation is wrong, and say which.
- Before regenerating goldens, copy them aside and review the diff line by line.
- An edge case is handled when behaviour matches `files (7)/verification.md`, not when the code merely does not crash.

---

## 6. Environment

- Use Node.js 22.5 or newer. On the author's machine: `export PATH=$HOME/.nvm/versions/node/v22.23.2/bin:$PATH`.
- Do not run git commands unless the human asks.
