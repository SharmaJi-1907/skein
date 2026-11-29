# Skein — Roadmap

Seven phases. Build in this order, not in level order.

**Why not level order:** Levels 1 and 3 are cheap and visually impressive. Level 2 is expensive and is the actual product. Building in level order risks finishing the pretty parts and running out of energy before the useful one.

**Rule for agents:** check which phase a task belongs to before starting. If it belongs to a later phase, say so rather than building ahead.

---

## Phase 1 — See the project

**Goal:** drop in a zip and see the file structure and the project facts.

Build: A1–A6, B1–B8, C1–C5, D1, E1, E10, F1

- Intake, tree walk, language detection, noise filter, library wall detection
- The project panel, with markdown export
- Graph store with node types, edge types, anchoring and confidence
- Import resolution
- Level 1 view, rendered **flat**
- First language adapter: **Python**

**Flat, not 3D, deliberately.** The graph must be verified correct before 3D starts hiding mistakes behind nodes.

**Done when:** a real project zip loads in seconds, the file structure is correct, library walls are in the right places, and the panel facts are accurate.

---

## Phase 2 — The core

**Goal:** select a function and see what breaks if you change it.

Build: D2–D7, E2, E4–E9

- Same-file and cross-file call resolution
- Inheritance and global access tracking
- **Impact query** — transitive backward tracing
- Forward tracing
- Level 2 view, level navigation, cross-file follow
- Impact highlight, confidence rendering, source viewer, search

**This is the hardest phase and the most valuable.** Everything before it is setup and everything after it is expansion. If the project stops here, it is still useful.

**Done when:** selecting a function returns a correct, complete set of everything that depends on it, and unresolvable calls are honestly marked `unknown`.

---

## Phase 3 — Make it 3D

**Goal:** the view the project was conceived around.

Build: E11, E12

- 3D renderer for Levels 1 and 2
- Collapse and expand to control density

**Only now**, because the graph is known correct. 3D on a wrong graph is a wrong picture that looks convincing.

**Done when:** a real project is navigable in 3D and stays readable at real size.

---

## Phase 4 — Second language

**Goal:** prove the design is actually language-independent.

Build: F2

- Second language adapter: **C**

C is the choice: no classes, no module system, a preprocessor instead of imports. As different from Python as a mainstream language gets, which is exactly why it proves the abstraction.

**Measure how much code the adapter took.** That number is the honest claim to language independence. If everything above the adapter also had to change, the abstraction was wrong and this is the moment to fix it — not later, with six languages in.

**Done when:** a two-language project analyses correctly and the second adapter required no changes outside the adapter layer.

---

## Phase 5 — Bridges and flow

**Goal:** see the links no other tool can see.

Build: B9, D8–D15

- Entry and exit point discovery, presented in the panel
- Execution flow tracing from a chosen entry point
- HTTP, ROS, queue, config and database bridge detection

**This is the differentiator.** It needs two languages present to be meaningful, which is why it comes after phase 4.

**Done when:** an Android-to-backend call or a ROS publish-subscribe pair appears as a `probable` edge in the graph, and impact queries travel across it.

---

## Phase 6 — Inside a unit

**Goal:** see how one function actually works.

Build: C6, D17, D18, E3

- Control flow extraction — loops, branches, paths
- Variable, pointer and data structure tracking
- Recursion marking
- Level 3 view, rendered **flat**

Last, because it is the cheapest of the three levels and contributes least to the bug problem — even though it is the most enjoyable to build.

**Done when:** selecting a function shows its internal flow correctly, including nested loops and recursion.

---

## Phase 7 — Scale out

**Goal:** cover the domains the tool was built for.

Build: F3

- **C++** first, then further languages, one at a time

By now each new language should cost only an adapter. If it costs more, stop and fix the abstraction before continuing.

---

## Later, or never

Deferred. Do not build without an explicit decision.

- Folder input instead of zip (A7)
- Callback bridge detection (D16)
- Level 3 in 3D (E13)
- Analysis caching between runs (PE-4)
- MCP server for coding agents — revisit only after phase 2 works

---

## What "done" means

The project succeeds when its author can:

1. Open a forgotten project and understand its shape in minutes, not hours
2. Select any function and see everything that depends on it, without searching by hand
3. Make a change knowing what else is affected, including across language boundaries
4. Do all of it from a zip, with no build step and no configuration

Phase 2 delivers most of point 2 and 3. Phase 5 completes them.
