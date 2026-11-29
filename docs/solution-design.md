# Skein — Solution Design

**Status:** Research phase. Design only. No implementation.
**Companion document:** `skein-problem-statement.md`

---

## 1. The approach in short

Skein takes a zip of source code, reads it without building or running it, and turns it into a single connected graph of everything in the project and how it links together. The user never sees the whole graph at once. They see it at one of three depths, and they can move between depths freely.

On top of that graph sits one query that matters more than any view: *if I change this, what breaks?* That query is the reason the tool exists.

---

## 2. Core principle — one graph, three views

This is the most important design decision in the document.

The three levels are **not** three separate analyses. They are three views onto **one graph**. Everything found in the project — folders, files, classes, functions, variables, loops, links — goes into a single store. Level 1, Level 2 and Level 3 are filters over that store.

**Why this matters:** the impact query travels across levels. Selecting a function at Level 2 may produce an answer that is a file at Level 1 and a component in another language entirely. If the three levels were built as separate data sets, that query could not be answered. Building them separately would be a rewrite later.

---

## 3. Processing pipeline

| Stage | Job | Language-specific? |
|---|---|---|
| Intake | Unzip, walk the tree, classify files, detect languages | No |
| Adapters | Parse each file into a syntax tree | **Yes** — one per language |
| Graph builder | Turn syntax trees into nodes and edges in the store | No |
| Resolver | Link names to definitions, build the call graph | Partly |
| Bridge detector | Find links that cross language or framework boundaries | Partly |
| Views | Filter the graph for Level 1, 2 or 3 | No |
| Renderer | Draw it on screen | No |

Only the adapter stage grows when a new language is added. Everything else is written once. This is what "language independent" actually means in practice.

---

## 4. Level 1 — whole project view

**Scope:** the project as a whole. Nothing inside a file.

**Nodes shown**
- Folders
- Files
- Library boundaries (see §8)
- External services and endpoints

**Edges shown**
- File imports file
- File depends on library
- File links to file in another language (bridge — see §9)

**Interaction**
- Click a folder to expand or collapse it
- Click a file to drop into Level 2 for that file
- Select any node and run the impact query

**Render:** 3D.

---

## 5. Level 2 — single file view

**Scope:** one file's contents, and that file's links outward.

**Nodes shown**
- Classes in this file
- Functions and methods in this file
- Module-level code (code that runs on import)
- Global variables declared in this file

**Edges shown**
- Function calls function, within this file
- Function calls function in another file — drawn as a link leaving the view
- Class inherits from class
- Function reads or writes a global
- Loops that run at module level rather than inside a function

**Interaction**
- Click a function or class to drop into Level 3
- Follow an outgoing link to open the target file at Level 2
- Select any node and run the impact query

**Render:** 3D.

**Note:** this is the hardest level to build and the most valuable. See §12.

---

## 6. Level 3 — single unit view

**Scope:** the inside of one class or one function. Nothing outside it.

**Shown**
- Local variables
- Pointers and references
- Data structures used
- Loops, including nested loops
- Conditions and branches
- Recursion, marked explicitly
- Parameters in and return values out
- Execution path through the unit

**Render:** **flat, not 3D**, in version 1. A single unit's flow is a flowchart, and flowcharts read better flat — in 3D, parts of the flow hide behind other parts. This may be revisited in a later version.

---

## 7. Project information panel

Separate from the graph. Opened by a button. Contains facts about the project, not a picture of it.

- Languages present, and version where detectable
- Package and dependency files found
- Virtual environment present or not
- Docker present, and what it defines
- Git present, and basic repository facts
- Build and configuration files found
- AI integrations detected — local models such as Ollama, or cloud AI service calls
- File and folder counts, size, lines of code
- List of detected entry and exit points

**Export:** the entire panel can be exported as a markdown file, so the project summary can be kept, shared or committed.

---

## 8. Entry and exit points

Skein finds these itself. The user is not asked to type configuration.

**How they are found**
- `main` functions
- Python `if __name__ == "__main__"` blocks
- ROS launch files and node definitions
- `package.json` scripts
- Dockerfile `CMD` and `ENTRYPOINT`
- Android manifest activities and services
- Server start and route registration calls
- Test runner entry points

**How they are presented**
A panel lists every entry point found. The user clicks one and Skein shows the execution flow from that point — which code it triggers, in what order, and which files it passes through, step by step.

A project may have many entry points. Skein does not pick one. It shows them all and lets the user explore each separately.

**Exit points** are handled the same way: outbound network calls, file writes, hardware writes, message publishes.

---

## 9. Library boundary rule

Libraries are a **wall you can see but not walk through**.

| Content | Treatment |
|---|---|
| Comments, markdown, logs, build output, git internals | Discarded entirely |
| `node_modules`, `site-packages`, virtual environments, vendored libraries | Shown at Level 1 only, as a single boundary node |
| The user's own source | Fully analysed at all three levels |

At Level 1 the user sees that their code connects to a library and in which direction. At Level 2 and Level 3 the library is never entered.

**Why:** a real project zip is mostly not the user's code. Analysing library internals would produce hundreds of thousands of irrelevant nodes and turn a ten-second load into a ten-minute one.

**The exception — bridging libraries.** Some libraries do not sit at the edge of the project, they sit in the *middle* of it, joining two parts of the user's own code. Examples:

- ROS — node A publishes to a topic, node B subscribes; neither calls the other
- HTTP frameworks — the app calls a URL, the backend defines that route
- Message queues — producer and consumer never reference each other
- Callback registration — the user's function is called by the framework, not by user code

For these, treating the library as a closed box would hide a real dependency between two pieces of the user's own code. These cases need deliberate handling, described next.

---

## 10. Bridge detection

This is the part of Skein that no existing tool does, and the hardest part to build.

A bridge is a real dependency that leaves no direct symbol reference in the source. The Android app calls a cloud API; in the source that is only a text string containing a URL. Nothing in the syntax connects it to the backend.

**Method:** match by identifier rather than by reference.

| Bridge type | Matched on |
|---|---|
| HTTP | URL path string against declared route |
| ROS | Topic or service name string |
| Message queue | Queue or exchange name string |
| Environment / config | Key name |
| Database | Table or collection name |
| Callback | Registration signature |

**Honest limit:** this works when the identifier is a literal string in the source. It fails when the identifier is built at runtime from variables, read from a config file, or passed through indirection. Those links cannot be recovered from source alone. Skein finds most bridges, not all.

---

## 11. Confidence marking

Some edges are certain. Some are guesses. **They must never look the same on screen.**

| Level | Meaning | Example |
|---|---|---|
| **Certain** | The link is directly resolvable in source | A static function call in a typed language |
| **Probable** | Matched by identifier, not by reference | A URL string matching a declared route |
| **Possible** | Inferred, target may be wrong | A dynamic dispatch call in Python |

Each is rendered differently. A user who cannot tell a guess from a fact will trust a wrong picture, which is worse than showing nothing. This is a small feature that decides whether the tool is trusted.

---

## 12. Build order

Build in this order, not in level order. Level order would mean building the easy, impressive parts first and running out of energy before the useful part.

| Phase | What is built | Why here |
|---|---|---|
| **1** | Intake, one language adapter, graph store, Level 1, project panel, **flat render** | Cheapest path to something usable. Flat first so the graph can be checked for correctness before 3D hides mistakes. |
| **2** | Resolver, Level 2, **impact query** | The core product. Hardest single step. |
| **3** | 3D render for Levels 1 and 2 | Only after the graph is known correct. |
| **4** | Second language adapter | Two languages is what proves the design is actually language-independent. One language lets you fool yourself. |
| **5** | Bridge detection, entry point discovery, execution flow | The differentiator. Needs two languages present to be meaningful. |
| **6** | Level 3 | Cheapest of the three levels and least critical to the bug problem, so it comes last. |
| **7** | Further languages | By now each new language should cost only an adapter. |

---

## 13. Accepted limits

Stated up front so they are expected behaviour, not failures.

- Dynamic languages cannot be fully resolved from source. Some call edges will be marked *possible* rather than certain.
- Bridges built from runtime values or external config cannot be found.
- Framework wiring done by convention rather than by code may be missed.
- Skein reads a snapshot. It does not watch the code live. Fresh analysis requires a fresh zip. This is deliberate.
- Skein shows how code is connected. It does not judge whether the code is good, find bugs automatically, or suggest fixes.

**Promise:** Skein finds most links and clearly marks the ones it is unsure about. It does not promise to find all of them.

---

## 14. Open decisions

Not yet settled. To be decided before implementation begins.

1. Which language is built first: Python, then C, then C++ (decision D14)
2. Whether Level 3 moves to 3D in a later version
3. Where the analysis runs — locally on the user's machine, or on a server
4. How large a project must be supported before readability breaks down
5. Whether analysis results are cached between runs of the same project
