# Skein — Documents

**See how your code is connected.** Skein reads a workspace of source code and builds one graph of how it fits together, with an impact query on top: *if I change this, what breaks?* Local, offline, no AI, every edge marked `certain`, `probable` or `unknown`.

---

## Documents

Start with the manual to run Skein, and with the decisions to understand why it is the way it is.

| File | What it covers |
|---|---|
| [`history/plan-v2.md`](history/plan-v2.md) | The plan of November 2026 that shaped the engine. |
| [`manual.md`](manual.md) | How to install, run, test, build and extend Skein. |
| [`project-state.md`](project-state.md) | Where the project stands: built, verified, not built. |
| [`problem-statement.md`](problem-statement.md) | The problem, in detail. Why this needs to exist. |
| [`solution-design.md`](solution-design.md) | Three levels, one graph, and how it is put together. |
| [`requirements.md`](requirements.md) | Numbered, testable requirements. |
| [`features.md`](features.md) | Every feature, and the phase it belongs to. |
| [`roadmap.md`](roadmap.md) | The original seven phases. The plan §9 reorders them. |
| [`decisions.md`](decisions.md) | What is settled, why, and what is still open. |
| [`stack.md`](stack.md) | Technology choices and why. |
| [`history/tasks-phase-1.md`](history/tasks-phase-1.md) | Historical: the original Phase 1 task list. |
| [`verification.md`](verification.md) | Invariants, edge cases, phase gates, release checks. Tests cite its IDs. |
| [`level3.md`](level3.md) | The inside of one function: how it is read and stored. |
| [`adding-a-language.md`](adding-a-language.md) | How to teach Skein another language. |
| [`publishing.md`](publishing.md) | How a new version reaches the editors' stores. |
| [`AGENTS.md`](AGENTS.md) | **Rules for AI agents. Read before writing any code.** |

The adapter contract is `src/adapters/contract.ts`, the graph schema is `src/graph/schema.ts`.
