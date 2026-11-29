# Skein — Documents

> Reconstructed 2026-11-27 after data loss; the original was not recoverable.

**See how your code is connected.** Skein reads a workspace of source code and builds one graph of how it fits together, with an impact query on top: *if I change this, what breaks?* Local, offline, no AI, every edge marked `certain`, `probable` or `unknown`.

---

## Documents

Read in this order.

| File | What it covers |
|---|---|
| `../skein-v2-plan.md` | The current plan. Read this first; where it conflicts with older documents it wins. |
| `../OPERATION_MANUAL.md` | How to install, run, test, build and extend Skein. |
| `../PROJECT_STATE.md` | Where the project stands: built, verified, not built. |
| `problem-statement.md` | The problem, in detail. Why this needs to exist. |
| `solution-design.md` | Three levels, one graph, and how it is put together. |
| `requirements.md` | Numbered, testable requirements. |
| `features.md` | Every feature, and the phase it belongs to. |
| `roadmap.md` | The original seven phases. The plan §9 reorders them. |
| `decisions.md` | What is settled, why, and what is still open. |
| `stack.md` | Technology choices and why. |
| `tasks-phase-1.md` | Historical: the original Phase 1 task list. |
| `../files (7)/verification.md` | Invariants, edge cases, phase gates, release checks. Tests cite its IDs. |
| `AGENTS.md` | **Rules for AI agents. Read before writing any code.** |

Lost and not reconstructed: `adapter-contract.md`, `glossary.md`, `graph-schema.md`, `testing.md`. The code in `src/adapters/contract.ts`, `src/graph/schema.ts` and `tests/` is now the reference for those topics.

---

## Status

Phase 1 and the core of Phase 2 of `skein-v2-plan.md` are implemented:

- Python and C adapters
- Graph store with the impact query
- Bridge detection for HTTP, ROS and MQTT/queue topics
- Project facts
- CLI
- MCP server with twelve tools
- Skill
- Client registry with `setup`, `doctor` and `uninstall`
- Flat and 3D viewer
- VS Code extension, packaged but not yet run inside VS Code

Not yet done:

- Language-server tier A on real projects
- Config, database and serial bridges
- Level 3
- C++ and further languages
- A scale measurement on a real project
