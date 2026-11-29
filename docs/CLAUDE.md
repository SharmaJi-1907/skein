# CLAUDE.md

> Reconstructed 2026-11-27 after data loss; the original was not recoverable.

All project rules live in **`AGENTS.md`**. Read it in full before writing any code.

Do not proceed without it. It contains hard rules that override your defaults — in particular:

- **No AI anywhere in Skein's execution path.** Skein never calls a model. It does expose an MCP server for agents (D19), capped at twelve tools.
- **Nothing leaves the machine.** No uploads, no telemetry, no network calls.
- **Never guess an edge.** Unresolvable means `unknown`. Identifier matches are never `certain`.
- **One graph, three views.** Never build a level as a separate data structure.
- **Never reverse a locked decision** in `decisions.md`. Raise it instead.
- **Never edit a golden graph to make a test pass.**
- **Build only what the current task asks for.** Check `skein-v2-plan.md` §9 for the phase.

Supporting documents: `skein-v2-plan.md`, `OPERATION_MANUAL.md`, `PROJECT_STATE.md`, `problem-statement.md`, `solution-design.md`, `requirements.md`, `features.md`, `roadmap.md`, `decisions.md`, `stack.md`.
