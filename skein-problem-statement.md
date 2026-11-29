# Skein — Problem Statement

**Status:** Research phase. Problem definition only. No solution or architecture is proposed in this document.

**One line:** A working engineer cannot see how their own multi-language project fits together, so tracing a bug and finding everything a fix will break is slow, manual, and unreliable.

---

## 1. Context

The person facing this problem is a computer science engineer who builds complete products rather than working inside a single codebase in a single language. A typical project of theirs spans several of the following domains at once:

- Robotics
- Electronics and embedded systems
- Networking
- Artificial intelligence and machine learning
- Computer vision
- Web applications (usually built to display or control the product above)
- Cloud computing
- Android applications

This is the important detail: these are not separate projects. They are **layers of one product**. A single robotics build may have firmware in C or C++, a vision pipeline in Python, a cloud backend in Go or Node, and an Android app in Kotlin — all of which must work together.

---

## 2. The core problem

**The structure of a project is invisible.**

Code is stored as flat text spread across many files, folders, modules, and languages. The relationships between those files — what calls what, what depends on what, what breaks what — are real and they matter, but they are never shown. They exist only in the developer's head, and they have to be rebuilt manually every single time.

---

## 3. Problem breakdown

### 3.1 Understanding is manual and slow
- To learn how a project works, files must be opened one at a time and read in full.
- Relationships are reconstructed by hand: reading a call, searching for its definition, jumping there, and repeating.
- The full mental map must be held in working memory, because nothing on screen holds it.
- For a project of realistic size this is slow. For a large one it is not achievable at all.

### 3.2 Bug tracing is a search problem, not a reasoning problem
- When a bug appears, the first question is *where does this actually live*.
- Answering that means following execution paths backwards through files by hand.
- Time is spent searching for the relevant code rather than thinking about the fix.

### 3.3 Impact of a change is unknown — the most expensive issue
- Once a bug is located, the second question is: **if I change this, what else breaks?**
- Answering it requires knowing every piece of code that depends on the piece being changed.
- Today that is done with text search, which is unreliable — it misses indirect dependencies and produces false matches.
- The consequence is that a fix in one place silently breaks something in another place, and the break is discovered later, out of context.
- This is the single most costly part of the problem.

### 3.4 Existing tools stop at the language boundary
- IDEs and analysis tools understand one language at a time.
- A dependency that crosses a language boundary — Android app calling a cloud API, cloud service calling a Python vision service, backend talking to firmware — is invisible to every one of them.
- Since this developer's projects are multi-language by nature, the boundary is exactly where the problem is worst, and exactly where no tool helps.

### 3.5 Knowledge decays between projects
- Work rotates across many domains. A project is set down for weeks or months while another is worked on.
- On return, the mental map is gone and must be rebuilt from scratch.
- The cost of understanding a project is therefore paid repeatedly, not once.

### 3.6 Setup cost blocks casual use
- Tools that need a full build, a running environment, or per-project configuration are not used, because the point is to understand the code quickly.
- Any tool requiring significant setup will be abandoned before it delivers value.

---

## 4. Requirements

### 4.1 Primary requirement
Given a project, show its structure and dependencies visually, so that any piece of code can be selected and its full relationship chain seen immediately — **both what it depends on and what depends on it**.

### 4.2 Functional requirements

| # | Requirement |
|---|---|
| R1 | Accept a project as a `.zip` archive of source code |
| R2 | Work on source code alone — no build, no execution, no runtime environment |
| R3 | Identify code units: modules, files, classes, functions |
| R4 | Identify relationships: calls, imports, inheritance, data dependencies |
| R5 | Trace dependencies **forward** — what a given unit uses |
| R6 | Trace dependencies **backward** — what uses a given unit (impact analysis) |
| R7 | Render structure as a navigable 3D graph |
| R8 | Show control flow within a function: branches, loops, execution paths |
| R9 | Show inputs and outputs of each unit |
| R10 | Connect dependencies that cross language boundaries within one project |

### 4.3 Independence requirements

| # | Requirement | Note |
|---|---|---|
| I1 | **Language independent** — must handle the languages used across all listed domains | The hardest of the three |
| I2 | **Framework independent** — must not assume a specific framework | Framework-specific handling may prove unavoidable |
| I3 | **OS independent** — must run on Windows, macOS, and Linux | The most achievable of the three |

### 4.4 Non-functional requirements
- Zero or near-zero per-project configuration.
- Fast enough that it is quicker than reading files by hand — otherwise it will not be used.
- Must remain readable at real project size, not only on small examples.

---

## 5. Constraints and known difficulties

These are recorded as part of the problem, not solved here.

- **Dynamic languages resolve at runtime.** In Python, JavaScript, and similar languages, the target of a call often cannot be determined from source alone. Any dependency graph for such code is an approximation, and this is a theoretical limit, not an engineering gap.
- **Frameworks connect code invisibly.** Dependency injection, annotations, configuration files, and convention-based wiring create real dependencies that never appear as a direct call in source. This directly conflicts with requirement I2.
- **Cross-language links have no standard form.** An HTTP call, a message queue, or a serial protocol connects two components but leaves no traceable symbol reference between them.
- **Scale destroys readability.** A medium project contains thousands of functions. A graph that renders all of them at once is less useful than a text listing. Visual density is a first-class problem, not a polish item.
- **Whole-codebase view and single-function control flow are different levels of detail.** They cannot occupy the same view at the same time.

---

## 6. Definition of success

The problem is solved when the developer can:

1. Open an unfamiliar or forgotten project and understand its shape in minutes rather than hours.
2. Select any function and see, without manual searching, every piece of code that depends on it.
3. Make a change with confidence about what else is affected, including across language boundaries.
4. Do all of the above from a zip file, with no build step and no configuration.

---

## 7. Out of scope

The following are explicitly not part of the problem being solved:

- Finding bugs automatically or performing correctness analysis.
- Editing, refactoring, or generating code.
- Measuring code quality, style, or performance.
- Version control history and change-over-time visualisation.
- Team collaboration features.

The tool answers *how is this connected*. It does not answer *is this good* or *how do I fix it*.
