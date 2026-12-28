# Skein

**See how your code is connected.**

Skein reads a zip of source code and shows you how it fits together — what calls what, what depends on what, and what breaks if you change something. It runs entirely on your own machine. Your code never leaves it.

---

## The problem it solves

A single product is rarely one codebase. A robotics build might have firmware in C++, a vision pipeline in Python, a cloud backend, and an Android app — all working together. No existing tool shows that as one picture. Each one understands its own language and stops at the boundary.

The expensive moment is a bug. Finding where it lives is slow. But the harder question is: *if I change this, what else breaks?* Today that gets answered with text search, which misses indirect dependencies and never crosses a language boundary. So a fix in one place quietly breaks something in another, and the break is found later, out of context.

Skein answers that question directly.

---

## What it does

- Takes a `.zip` of source code — no build, no compile, no configuration
- Shows the project at three levels: whole project, single file, single function
- Answers *what depends on this* in both directions, transitively, across files and languages
- Finds links that no parser normally sees — HTTP routes, ROS topics, message queues
- Finds where execution starts, and traces the flow from there
- Reports the project's facts: languages, versions, environments, Docker, git, AI usage

## What it does not do

- Find bugs, judge code quality, or suggest fixes
- Edit, refactor or generate code
- Upload anything, anywhere, ever
- Use AI — every result comes from actually parsing the code

---

## Principles

**Local only.** Analysis runs on your machine. No server, no account, no telemetry, no network calls. Works offline.

**No AI.** A parser gives the same answer every time; a model does not. For a tool whose value is telling you what breaks, a confident wrong answer is worse than no answer.

**Honest about uncertainty.** Some links cannot be recovered from source alone. Skein marks every edge as `certain`, `probable` or `unknown`, and they never look the same. It aims to find *most* links, not all — and to be clear about which is which.

**No setup.** Drop in a zip. That is the whole configuration.

---

## Documents

Read in this order.

| File | What it covers |
|---|---|
| `problem-statement.md` | The problem, in detail. Why this needs to exist. |
| `solution-design.md` | The approach. Three levels, one graph, and how it is put together. |
| `requirements.md` | Numbered, testable requirements. |
| `features.md` | Every feature, and the phase it belongs to. |
| `roadmap.md` | Seven phases, in build order. |
| `decisions.md` | What is settled, why, and what is still open. |
| `glossary.md` | Shared vocabulary. Use these exact words. |
| `stack.md` | Technology choices and why. |
| `graph-schema.md` | The exact shape of the store. |
| `adapter-contract.md` | What a language adapter must and must not do. |
| `tasks-phase-1.md` | Phase 1 broken into single-session tasks. |
| `testing.md` | How to test, and the fixture projects. |
| `verification.md` | Invariants, edge cases, phase gates, release checks. |
| `AGENTS.md` | **Rules for AI agents. Read before writing any code.** |

---

## Status

Research and design phase. No implementation has begun.

The next decision to make is which language gets the first adapter — see `decisions.md`, open decision O1.

---

## A note on building this with AI assistance

This project is designed to be built with AI coding tools. `AGENTS.md` exists because agents reliably drift toward common patterns that are wrong here — adding AI because it is fashionable, uploading to a server because that is the usual shape, building features nobody asked for.

Point your coding agent at `AGENTS.md` first, every session.
