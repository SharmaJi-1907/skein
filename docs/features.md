# Skein — Features

Features grouped by area, each mapped to the phase it is built in. Phases are defined in `roadmap.md`.

**Rule for agents:** if a feature is not in this file, it does not get built. If you think one is missing, propose it — do not add it.

---

## A. Intake

| ID | Feature | What it does | Phase |
|---|---|---|---|
| A1 | Zip drop | User drops a zip; analysis starts | 1 |
| A2 | Tree walk | Walks every file and folder in the archive | 1 |
| A3 | Language detection | Works out what language each file is | 1 |
| A4 | Noise filter | Discards comments, markdown, logs, build output, git internals | 1 |
| A5 | Library boundary detection | Finds `node_modules`, `site-packages`, venvs, vendored code and marks them as walls | 1 |
| A6 | Parse failure reporting | Names every file that could not be read, and why | 1 |
| A7 | Folder input | Accept a folder path instead of a zip | later |

---

## B. Project panel

| ID | Feature | What it does | Phase |
|---|---|---|---|
| B1 | Language summary | Which languages, how much of each, versions where declared | 1 |
| B2 | Dependency manifests | Finds and reads package files | 1 |
| B3 | Environment detection | Virtual environments, Docker, and what Docker declares | 1 |
| B4 | Git facts | Whether git is present and basic repository facts | 1 |
| B5 | Build config detection | Build and configuration files found | 1 |
| B6 | AI usage detection | Flags where the analysed code calls local models or cloud AI services | 1 |
| B7 | Size statistics | Files, folders, size, lines of code | 1 |
| B8 | Markdown export | Exports the whole panel as a `.md` file | 1 |
| B9 | Entry point list | Lists every entry and exit point found | 5 |

---

## C. Graph store

| ID | Feature | What it does | Phase |
|---|---|---|---|
| C1 | Single store | One connected graph holding everything | 1 |
| C2 | Node types | Folder, file, class, function, module code, global, local, loop, branch, library boundary | 1 |
| C3 | Edge types | Imports, calls, inherits, reads global, writes global, bridges to | 1 |
| C4 | Source anchoring | Every node knows its file and line range | 1 |
| C5 | Confidence values | Every edge is `certain`, `probable` or `unknown` | 1 |
| C6 | Recursion marking | Flags functions that call themselves, directly or indirectly | 6 |

---

## D. Analysis

| ID | Feature | What it does | Phase |
|---|---|---|---|
| D1 | Import resolution | Links a file to the files it imports | 1 |
| D2 | Same-file call resolution | Links calls within one file | 2 |
| D3 | Cross-file call resolution | Links calls across files | 2 |
| D4 | Inheritance resolution | Links classes to their parents | 2 |
| D5 | Global access tracking | Records which units read and write which globals | 2 |
| D6 | **Impact query** | Given a node, returns everything affected if it changes — transitive, across files and languages | 2 |
| D7 | Forward dependency trace | What a selected unit uses | 2 |
| D8 | Entry point discovery | Finds mains, `__main__` blocks, ROS launch files, npm scripts, Docker CMD, Android activities, server starts | 5 |
| D9 | Exit point discovery | Finds outbound calls, file writes, hardware writes, publishes | 5 |
| D10 | Execution flow trace | From a chosen entry point, shows the path through the code step by step | 5 |
| D11 | HTTP bridge detection | Matches URL strings against declared routes | 5 |
| D12 | ROS bridge detection | Matches publish and subscribe topic names, also relative names and names from parameters; launch files lead to what they start and load (D32) | 5 |
| D12b | Files that start or load others | Manifests, containers, web pages, Makefiles, shell and CI files lead to the files they name (D32) | done |
| D13 | Queue bridge detection | Matches producer and consumer queue names | 5 |
| D14 | Config bridge detection | Matches environment and config key names | 5 |
| D15 | Database bridge detection | Matches table and collection names | 5 |
| D16 | Callback bridge detection | Links framework-registered callbacks to their caller | later |
| D17 | Control flow extraction | Loops, branches, paths inside one unit | 6 |
| D18 | Variable and pointer tracking | Locals, pointers, data structures inside one unit | 6 |

---

## E. Views

| ID | Feature | What it does | Phase |
|---|---|---|---|
| E1 | Level 1 — project view | Folders, files, library walls, links between them | 1 |
| E2 | Level 2 — file view | One file's classes, functions, module code, globals, and links leaving the file | 2 |
| E3 | Level 3 — unit view | One class or function's internals, flat | 6 |
| E4 | Level navigation | Click a node to go deeper; go back up | 2 |
| E5 | Cross-file follow | Follow an outgoing link into the target file's view | 2 |
| E6 | Impact highlight | Run the impact query and highlight everything affected | 2 |
| E7 | Confidence rendering | Certain, probable and unknown edges look different | 2 |
| E8 | Source viewer | Shows the code behind any selected node | 2 |
| E9 | Search | Find a file, class or function by name | 2 |
| E10 | Flat renderer | Draws the graph flat — built first to verify correctness | 1 |
| E11 | 3D renderer | Draws Levels 1 and 2 in 3D | 3 |
| E12 | Collapse and expand | Fold folders and groups to control density | 3 |
| E13 | Level 3 in 3D | Optional later change | later |

---

## F. Languages

| ID | Feature | Phase |
|---|---|---|
| F1 | First language adapter | 1 |
| F2 | Second language adapter | 4 |
| F3 | Further language adapters | 7 |

The first language is Python, then C, then C++. See `decisions.md` D14.

---

## H. Understanding unfamiliar code

For someone who did not write the code (often because an AI did). Templates filled from the graph and quoted comments; no AI (D4, D29).

| ID | Feature | What it does | State |
|---|---|---|---|
| H1 | Project overview | `skein explain`: what it is, how it starts, main parts, reading order, what is unclear | built (CLI) |
| H2 | Library cards | Which library names the code uses, where, and how often | built (CLI) |
| H3 | Code cards | One file, class or function: its comment, inputs, what it uses, who uses it | built (CLI) |
| H4 | Step-by-step stories | From a route or command through the code to its result | next |
| H5 | The guide | 3D map a few blocks at a time, a plain-words card for each, tour, search; the first screen of the viewer and the editor, and `get_view` `guide` for agents (D30) | done |
| H6 | What could break | Colours everything that relies on the chosen block, on every level of the map | done |
| H7 | What changed | Files and functions that differ since the person last looked, changed inputs, uses of removed code, untouched code that is affected; also `skein changes` and the editor's status bar | done |
| H9 | Hide libraries | A button at the top left leaves only the project's own code on the map, in both looks; remembered (D32) | done |
| H10 | Inside a function | Its steps in simple sentences, with checks, loops and failures; what each step needs and what relies on it; into the functions it runs; in both looks (D33) | done |
| H8 | Two looks | The same map as 3D blocks or as a flat town map with districts and streets; a switch at the top left, remembered (D31) | done |

---

## I. Future updates

Asked for by the owner on 2026-12-26. Do not start either before the current version has been tested completely by the owner. Each needs a decision in `decisions.md` first (O4, O5), because it changes a rule.

| ID | Feature | What it does | State |
|---|---|---|---|
| I1 | Changes from Git history | "What changed" can also compare with an earlier commit, a date or a branch: who, when, their message, and what it can break. Reads only the history already on this computer; never fetches | future update |
| I2 | Demo run | The person types an example input for one function or one file, runs it, and steps forward and back: current line, values, path taken, files entered, final result against the expected one. Saved examples. Python first, then JavaScript/TypeScript; C/C++ decided later | future update |

---

## G. Deliberately excluded

Do not build these. They were considered and rejected.

| Feature | Why rejected |
|---|---|
| AI-assisted edge inference | Skein contains no AI. A guessed edge that looks certain destroys trust. |
| MCP server for coding agents | ~~Good idea, but out of scope for version 1. Revisit after D6 works.~~ Reinstated by decision D19 on 2026-11-27. It now ships from phase 2 with a hard cap of twelve tools. |
| Live file watching | Skein analyses a snapshot from a zip. The user supplies a fresh zip for fresh results. |
| Cloud or hosted analysis | Source code never leaves the user's machine. |
| Bug detection | Skein shows how code connects, not whether it is correct. |
| Code editing or refactoring | Read-only tool. |
| Git history visualisation | Different problem. Asked for again on 2026-12-26: planned as I1. |
| Team and collaboration features | Single user, local. |
