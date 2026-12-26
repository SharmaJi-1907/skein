# Skein — Requirements

Every requirement here is testable. If you cannot write a test that proves it, it is not a requirement — it is a wish.

**Priority key:** `MUST` = version 1 fails without it · `SHOULD` = version 1 is weaker without it · `MAY` = later version

---

## 1. Input

| ID | Requirement | Priority |
|---|---|---|
| IN-1 | Accept a project as a `.zip` archive | MUST |
| IN-2 | Analyse source code only — no build, no compile, no execution of the analysed code | MUST |
| IN-3 | Work with no configuration from the user beyond providing the zip | MUST |
| IN-4 | Never modify the analysed source | MUST |
| IN-5 | Report clearly when a file cannot be parsed, rather than skipping it silently | MUST |
| IN-6 | Accept a plain folder path as well as a zip | MAY |

---

## 2. Discovery

| ID | Requirement | Priority |
|---|---|---|
| DI-1 | Identify every file's language | MUST |
| DI-2 | Detect language versions where declared in the project | SHOULD |
| DI-3 | Detect dependency and package manifests | MUST |
| DI-4 | Detect virtual environments | SHOULD |
| DI-5 | Detect Docker configuration and what it declares | SHOULD |
| DI-6 | Detect git presence and basic repository facts | SHOULD |
| DI-7 | Detect build and configuration files | SHOULD |
| DI-8 | Detect AI usage in the analysed code — local models and cloud AI service calls | SHOULD |
| DI-9 | Report file count, folder count, size and lines of code | SHOULD |
| DI-10 | Identify library boundaries and mark them as not-to-be-entered | MUST |

---

## 3. Graph

| ID | Requirement | Priority |
|---|---|---|
| GR-1 | Store everything found in one connected graph, not per level | MUST |
| GR-2 | Represent folders, files, classes, functions and module-level code as nodes | MUST |
| GR-3 | Represent imports, calls, inheritance and global access as edges | MUST |
| GR-4 | Every node records its source file and line range | MUST |
| GR-5 | Every edge carries a confidence value: `certain`, `probable` or `unknown` | MUST |
| GR-6 | Represent local variables, pointers, data structures, loops and branches as nodes within a unit | MUST |
| GR-7 | Detect and mark recursion | SHOULD |
| GR-8 | Represent links that cross language boundaries as edges | SHOULD |

---

## 4. Analysis

| ID | Requirement | Priority |
|---|---|---|
| AN-1 | Resolve a function call to its definition within the same file | MUST |
| AN-2 | Resolve a function call to its definition in another file | MUST |
| AN-3 | Trace forward dependencies — what a selected unit uses | MUST |
| AN-4 | Trace backward dependencies — what uses a selected unit | MUST |
| AN-5 | Backward tracing must be transitive, not one step only | MUST |
| AN-6 | Backward tracing must cross file boundaries | MUST |
| AN-7 | Backward tracing must cross language boundaries where a bridge is known | SHOULD |
| AN-8 | Find entry points automatically, without the user declaring them | MUST |
| AN-9 | Find exit points automatically | SHOULD |
| AN-10 | Trace and display execution flow from a chosen entry point, step by step | SHOULD |
| AN-11 | Detect bridges by identifier matching — HTTP routes, ROS topics, queues, config keys, database tables | SHOULD |
| AN-12 | Never enter a library boundary during analysis | MUST |

---

## 5. Views

| ID | Requirement | Priority |
|---|---|---|
| VW-1 | Level 1 shows folders, files, library boundaries and links between them | MUST |
| VW-2 | Level 2 shows one file's classes, functions, module code, globals and their links | MUST |
| VW-3 | Level 3 shows one unit's internals — locals, pointers, data structures, loops, branches, inputs and outputs | MUST |
| VW-4 | Move between levels by selecting a node | MUST |
| VW-5 | Following an outgoing link opens the target at the appropriate level | MUST |
| VW-6 | Levels 1 and 2 render in 3D | MUST |
| VW-7 | Level 3 renders flat in version 1 | MUST |
| VW-8 | Confidence is visually distinguishable on every edge | MUST |
| VW-9 | Selecting a node and requesting impact shows the affected set, highlighted | MUST |
| VW-10 | Show the source code for any selected node | SHOULD |
| VW-11 | Level 3 may render in 3D | MAY |

---

## 6. Project panel

| ID | Requirement | Priority |
|---|---|---|
| PA-1 | A panel, separate from the graph, showing all facts from section 2 | MUST |
| PA-2 | List all detected entry and exit points | MUST |
| PA-3 | Selecting an entry point shows what it triggers and which files it touches | SHOULD |
| PA-4 | Export the entire panel as a markdown file | SHOULD |

---

## 7. Platform

| ID | Requirement | Priority |
|---|---|---|
| PL-1 | Run as a local program on the user's machine, with the interface opening in a browser | MUST |
| PL-2 | Run on Linux and Windows | MUST |
| PL-3 | Run on macOS | SHOULD |
| PL-4 | Make no network request during analysis | MUST |
| PL-5 | Send no telemetry, analytics or crash reports, ever | MUST |
| PL-6 | Contain no AI in the execution path | MUST |
| PL-7 | Function fully with no internet connection | MUST |

---

## 8. Performance

| ID | Requirement | Priority |
|---|---|---|
| PE-1 | A medium project loads in seconds, not minutes | MUST |
| PE-2 | Library internals are never parsed | MUST |
| PE-3 | The graph stays readable at real project size, not only on samples | MUST |
| PE-4 | Cache analysis results between runs of an unchanged project | MAY |

---

## 9. Explicit non-requirements

Skein does not do these. Do not build them.

- Find bugs automatically
- Judge code quality, style or performance
- Edit, refactor or generate code
- Show version control history or change over time (planned as a future update, `features.md` I1)
- Support multiple users or collaboration
- Watch the filesystem for live changes — analysis is a snapshot from a zip
