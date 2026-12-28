# Skein — Verification and Validation

The single reference for testing Skein: invariants that must never break, edge cases with their correct behaviour, phase gates, and release validation.

**Companion:** `testing.md` describes *how* to test and lists the fixture projects. This document lists *what* must be tested.

**Rule for agents:** an edge case is not "handled" because the code does not crash. It is handled when the behaviour matches the Expected column below. Silent skipping is a failure, not a pass.

---

## 1. Test ID scheme

| Prefix | Meaning |
|---|---|
| `INV-` | Invariant. Must hold on every build. A failure blocks the change. |
| `EC-` | Edge case. Unusual input with a defined correct behaviour. |
| `PG-` | Phase gate. Checked once, before moving to the next phase. |
| `RV-` | Release validation. Checked before publishing a version. |

---

## 2. Invariants

These run on every change. **There is no case where breaking one is correct.** A failure is a rejected change, never a "known issue".

### 2.1 Privacy and safety

| ID | Invariant | How it is checked |
|---|---|---|
| INV-1 | No network connection is opened during a full analysis | Socket creation is blocked during the test; analysis must still complete |
| INV-2 | No AI, ML or LLM package appears anywhere in the source or dependency tree | Import scan plus dependency tree scan |
| INV-3 | No file in the analysed project is modified | Hash every file before and after; compare |
| INV-4 | The server binds `127.0.0.1` only, never `0.0.0.0` | Inspect the bound socket |
| INV-5 | No telemetry, analytics or crash reporting exists | Source scan for known endpoints and packages |
| INV-6 | Skein works with the network interface down | Full analysis with networking disabled |

### 2.2 Archive safety

| ID | Invariant | How it is checked |
|---|---|---|
| INV-7 | A zip entry cannot write outside the extraction directory | Zip containing `../../evil.txt` — extraction must refuse that entry and record it |
| INV-8 | A symlink in a zip cannot escape the extraction directory | Zip with a symlink to `/etc` — must not be followed |
| INV-9 | An absolute path in a zip entry is rejected | Zip with entry `/tmp/evil.txt` |
| INV-10 | A decompression bomb cannot exhaust the disk | Expansion ratio and total size limits enforced; exceeded means abort with a clear message |
| INV-11 | The extraction directory is removed on exit, including after a crash | Check the temporary path after a forced failure |

### 2.3 Data honesty

| ID | Invariant | How it is checked |
|---|---|---|
| INV-12 | Every edge has a confidence of `certain`, `probable` or `unknown` | Schema constraint plus full-table scan |
| INV-13 | Every `unknown` edge has null `target_id` and a non-empty `raw_target` | Full-table scan |
| INV-14 | Every `certain` and `probable` edge has a non-null `target_id` | Full-table scan |
| INV-15 | Every non-folder node has a file path and a line range | Full-table scan |
| INV-16 | No file that failed to parse is absent from `parse_failures` | Compare walked file list against nodes plus failures |
| INV-17 | Every `reason` on a non-`certain` edge is human-readable, not a code | Manual review of distinct values; no bare identifiers |
| INV-18 | No node exists from inside a library wall | Query nodes whose path is under a wall path |

### 2.4 Structure

| ID | Invariant | How it is checked |
|---|---|---|
| INV-19 | No adapter imports from `graph/`, `resolve/`, `bridges/` or `server/` | Import graph walk per adapter |
| INV-20 | Analysis succeeds on a bare zip with no settings supplied | Run with an empty config |
| INV-21 | Parsing the same file twice gives byte-identical results | Repeat and compare |
| INV-22 | Two runs on the same zip produce the same graph | Compare sorted node and edge sets |

---

## 3. Edge cases

Every row needs a test. Expected behaviour is binding.

### 3.1 Archive and intake

| ID | Case | Expected |
|---|---|---|
| EC-1 | Empty zip | Completes. Empty graph. Panel says the project has no files. Not an error. |
| EC-2 | Zip containing only folders | Completes. Folder nodes only. |
| EC-3 | Corrupt or truncated zip | Clear error before analysis begins. No partial graph. |
| EC-4 | Password-protected zip | Clear message saying encrypted archives are unsupported. Not a crash. |
| EC-5 | Nested zip inside the project | Inner zip is treated as a binary file, not extracted. Recorded as `skipped`. |
| EC-6 | Duplicate entries with the same path | First kept, duplicate recorded in `parse_failures`. |
| EC-7 | Path length over 260 characters | Handled on Windows. Not silently dropped. |
| EC-8 | Non-UTF-8 filenames | Decoded with replacement, file still analysed, name shown as decoded. |
| EC-9 | `File.py` and `file.py` in one archive | Both kept on Linux. On Windows the collision is recorded, not silently merged. |
| EC-10 | Folder nesting 50 levels deep | Completes without recursion failure. |
| EC-11 | Single source file of 100MB | Either analysed or recorded as `skipped` with a size reason. Never a silent hang. |
| EC-12 | Zip with a Windows-style separator in entry names | Normalised. Paths correct on all platforms. |

### 3.2 File content

| ID | Case | Expected |
|---|---|---|
| EC-13 | Empty file | `file` node with a zero line range. No failure row. |
| EC-14 | File containing only comments | `file` node, no child nodes. Not a parse failure. |
| EC-15 | Binary file with a `.py` extension | Recorded as `skipped`, reason "not text". |
| EC-16 | UTF-8 BOM at file start | Stripped. Line numbers still correct. |
| EC-17 | UTF-16 or Latin-1 encoded source | Decoded if possible; otherwise `skipped` with an encoding reason. |
| EC-18 | Mixed CRLF and LF line endings | Line numbers correct regardless. |
| EC-19 | Null bytes inside a text file | Recorded as `skipped`, not passed to the parser. |
| EC-20 | Non-ASCII identifiers (e.g. `def función`) | Parsed. Name stored and displayed correctly. |
| EC-21 | File with no trailing newline | Last line's range is correct. |
| EC-22 | 10,000-line single function | Parsed. Anchor spans the whole range. |
| EC-23 | 50 levels of nested blocks | Parsed without recursion failure. |

### 3.3 Python resolution

| ID | Case | Expected |
|---|---|---|
| EC-24 | Syntax error in the file | Partial result from the valid portion. Row in `parse_failures`, severity `failed`. |
| EC-25 | Python 2 syntax (`print x`) | Recorded as `failed` with a version reason. Analysis continues. |
| EC-26 | Circular imports between two files | Both `imports` edges present. No infinite loop. |
| EC-27 | `from x import *` | `imports` edge `certain`. Individual name references remain `unknown`. |
| EC-28 | Import inside `try`/`except ImportError` | `imports` edge with confidence `probable`, reason naming the conditional import. |
| EC-29 | `importlib.import_module(name)` with a variable | Recorded as `unknown` with `raw_target`. Never guessed. |
| EC-30 | `getattr(obj, "method")()` | `calls` edge `unknown`. Reason names dynamic attribute access. |
| EC-31 | Method called on an unannotated parameter | `calls` edge `unknown`. **This is the correct answer, not a bug.** |
| EC-32 | Method called on an annotated parameter | `calls` edge `certain` where the annotation resolves. |
| EC-33 | Same function name defined in three files | Each reference resolves by scope, or is `unknown`. Never resolved to an arbitrary one. |
| EC-34 | Name shadowed by a local variable | Reference resolves to the local, not the module-level definition. |
| EC-35 | Relative import above the project root (`from .... import x`) | `unknown` edge with a reason. Not a crash. |
| EC-36 | Namespace package with no `__init__.py` | Import still resolves. |
| EC-37 | `__init__.py` re-exporting from a submodule | Import chain followed to the real definition, or `probable` if not fully traceable. |
| EC-38 | Decorated function | Node is the function. Decorator recorded as a `calls` edge. |
| EC-39 | Nested function or closure | Node with the outer function as parent. |
| EC-40 | Lambda assigned to a name | Node of kind `function` with the assigned name. |
| EC-41 | `classmethod`, `staticmethod`, `property` | All produce `method` nodes. |
| EC-42 | Metaclass or monkey patching | Not resolved. Anything affected is `unknown` with a reason. |
| EC-43 | Direct recursion | Self-loop edge. Recursion flag set. |
| EC-44 | Mutual recursion between two functions | Cycle present. Both flagged. |

### 3.4 C and C++ *(phases 4 and 7)*

| ID | Case | Expected |
|---|---|---|
| EC-45 | Two `#ifdef` branches defining the same function | Both parsed. All nodes and edges inside marked `conditional`, confidence `probable`. |
| EC-46 | `#include "local.h"` | `imports` edge to the project file, `certain`. |
| EC-47 | `#include <stdio.h>` | `uses_library` edge to a wall. |
| EC-48 | Circular includes with guards | Both edges present. No loop. |
| EC-49 | Macro that expands to a function definition | Best effort. Result marked `probable` with a reason naming the macro. |
| EC-50 | Function declared in a header, defined in a `.c` | One function node. Declaration links to the definition. |
| EC-51 | Call through a function pointer | `unknown` edge. Reason names the indirection. |
| EC-52 | C++ overloaded functions | Separate nodes with distinct qualified names. |
| EC-53 | C++ template function | Node present. Instantiation-specific calls are `probable`. |
| EC-54 | C++ virtual method call | `probable` to the declared type; `unknown` if the type is not visible. |
| EC-55 | `extern "C"` block | Parsed normally. |
| EC-56 | Header included by 200 files | One node for the header. 200 edges. No duplicated function nodes. |

### 3.5 Graph and impact query

| ID | Case | Expected |
|---|---|---|
| EC-57 | Impact of a node nothing depends on | Empty result. Not an error. |
| EC-58 | Impact of a node inside a call cycle | Terminates. Each node reported once. |
| EC-59 | Impact across a chain of 20 hops | Depth limit reached; result marked incomplete and says so. |
| EC-60 | Chain where one middle edge is `probable` | Whole path reported `probable`. Never `certain`. |
| EC-61 | Chain where one middle edge is `unknown` | Path stops there. Result states that unresolved edges may hide further impact. |
| EC-62 | Function called from 500 places | All 500 returned. Interface remains usable. |
| EC-63 | `contains` edges present between the two nodes | Excluded from impact. Nesting is not a dependency. |
| EC-64 | Impact requested on a library wall | Refused with an explanation. Walls have no internals. |
| EC-65 | Two identical edges between the same pair | Stored once, or de-duplicated in results. |

### 3.6 Bridges *(phase 5)*

| ID | Case | Expected |
|---|---|---|
| EC-66 | Route `/api/frames` declared once, called once | `bridges_to` edge, `probable`, identifier recorded. |
| EC-67 | Same route declared in two places | Both edges created, `probable`. Neither is chosen over the other. |
| EC-68 | Route with a parameter `/api/user/{id}` called as `/api/user/7` | Matched by pattern. `probable`. |
| EC-69 | Trailing slash mismatch | Matched. Normalisation applied. |
| EC-70 | URL built from a variable | No bridge. Recorded as a `unknown` candidate so the user knows something was there. |
| EC-71 | URL from an environment variable or config file | No bridge. Same as above. |
| EC-72 | ROS topic published but never subscribed | Node created, no bridge edge. Listed as an exit point. |
| EC-73 | ROS topic name from a constant in the same file | Constant resolved, bridge created `probable`. |
| EC-74 | Route declared but never called | No bridge. Listed as an entry point. |
| EC-75 | Identifier differing only by case | Not matched. Case is significant. |

### 3.7 Walls and noise

| ID | Case | Expected |
|---|---|---|
| EC-76 | `venv/` containing 5,000 files | One wall node. Zero nodes from inside. |
| EC-77 | A folder literally named `vendor` that is the user's own code | Treated as a wall. **Known limitation** — record it in the panel so the user can see the decision. |
| EC-78 | `node_modules` nested three levels deep | Detected as a wall at each location. |
| EC-79 | Project that *is* a library, with its own `src` | Own code analysed normally. Its dependencies are walls. |
| EC-80 | `.git` directory present | Discarded as noise. Git facts still reported. |

### 3.8 Performance

| ID | Case | Expected |
|---|---|---|
| EC-81 | 10,000 own-code source files | Completes. Time recorded and compared against the previous phase. |
| EC-82 | 100,000 nodes in the graph | Impact query still returns quickly. `idx_edges_target` present. |
| EC-83 | Project that is 95% library files | Load time close to that of the own-code portion alone. |
| EC-84 | Analysis run twice in a row | Second run no slower than the first. |

### 3.9 Interface

| ID | Case | Expected |
|---|---|---|
| EC-85 | Graph with one node | Renders, centred. No layout failure. |
| EC-86 | Graph with no edges | Renders as scattered nodes. |
| EC-87 | Node name of 200 characters | Truncated on screen, full name on hover. |
| EC-88 | Non-ASCII node names | Rendered correctly. |
| EC-89 | Two nodes at identical layout positions | Separated by the layout. Both selectable. |
| EC-90 | Panel export on a project with zero facts | Valid markdown produced, stating nothing was found. |

---

## 4. Phase gates

Checked once, before moving on. A phase is not finished until every box is ticked.

### PG-1 — end of phase 1
- [ ] All invariants pass
- [ ] EC-1 to EC-23, EC-76 to EC-80 pass
- [ ] Fixtures F1 to F6 pass with written expected graphs
- [ ] A real project zip loads in seconds
- [ ] Folder structure reproducible from the store alone
- [ ] Import edges correct; unresolved ones visible
- [ ] Parse failures reported, never silent
- [ ] Panel exports valid markdown
- [ ] Python adapter passes all nine contract tests

### PG-2 — end of phase 2
- [ ] EC-24 to EC-44, EC-57 to EC-65 pass
- [ ] Fixtures F7 and F8 pass
- [ ] Impact query returns a correct, complete dependent set on a hand-verified case
- [ ] No `certain` edge exists anywhere the target was not actually resolved
- [ ] Fixture F3 still produces `unknown` edges — **if it does not, something has started guessing**

### PG-3 — end of phase 3
- [ ] EC-85 to EC-89 pass
- [ ] Confidence is distinguishable at a glance in 3D
- [ ] A real project remains readable in 3D
- [ ] Graph identical to the phase 2 flat graph — 3D changed presentation only

### PG-4 — end of phase 4
- [ ] EC-45 to EC-51, EC-56 pass
- [ ] Fixture F11 passes
- [ ] **Lines changed outside `core/adapters/c/` recorded.** Anything in `resolve/`, `graph/` or the views means the abstraction is wrong — stop and fix before C++
- [ ] All Python tests still pass unchanged

### PG-5 — end of phase 5
- [ ] EC-66 to EC-75 pass
- [ ] Fixtures F9 and F10 pass
- [ ] An impact query travels across a bridge
- [ ] No bridge is ever `certain`

### PG-6 — end of phase 6
- [ ] EC-22, EC-23, EC-38 to EC-44 pass at unit level
- [ ] Nested loops and recursion render correctly
- [ ] Level 3 remains flat

### PG-7 — end of phase 7
- [ ] EC-52 to EC-55 pass
- [ ] C++ adapter required no changes outside its own folder
- [ ] Python and C tests still pass unchanged

---

## 5. Version validation

Run before publishing any version.

| ID | Check |
|---|---|
| RV-1 | Every invariant passes |
| RV-2 | Every edge case for shipped phases passes |
| RV-3 | Every fixture passes with its written expected graph |
| RV-4 | Clean install on Linux and Windows from the published package |
| RV-5 | First run on a fresh machine works with no configuration |
| RV-6 | Full analysis completes with networking disabled |
| RV-7 | Vendored grammars compile at install; nothing is downloaded |
| RV-8 | `schema_version` incremented if the schema changed, and an old database is discarded and rebuilt rather than migrated |
| RV-9 | Timing on the real-project fixture compared against the previous version; a sharp increase is investigated before release |
| RV-10 | Every documented feature exists; every existing feature is documented |
| RV-11 | Accepted limits in `decisions.md` D8 still stated accurately in user-facing text — no claim of finding *all* links |
| RV-12 | Confidence rendering verified by eye on a real project |

### Schema changes

The store is a cache, not a source of truth. When the schema changes, increment `schema_version`, discard existing databases and reanalyse. **Do not write migration code.**

### Adapter versions

Each adapter records the grammar version it was built against. When a grammar is updated, rerun that adapter's nine contract tests and every fixture in its language before accepting the change.

---

## 6. Regression policy

1. A bug found in real use becomes the smallest possible fixture that reproduces it.
2. The fixture is added, and it fails.
3. Only then is the bug fixed.
4. The fixture stays in the suite permanently.

**Never edit an expected graph to make a failing test pass.** If a test fails, either the code is wrong or the expectation was wrong. Decide which, deliberately, and say which in the commit message.

---

## 7. The tripwire

Fixture F3 exists to prove Skein does not guess. It contains Python calls that genuinely cannot be resolved, and it passes only when those calls are reported `unknown`.

If a change ever makes F3 produce `certain` edges, **stop and investigate before doing anything else**. It means something in the pipeline has started inventing targets, and every guarantee in this document depends on that not happening.
