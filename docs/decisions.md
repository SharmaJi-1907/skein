# Skein — Decisions

Decisions that are settled, and why. **Locked decisions are not to be reversed by an agent.** If you believe one is wrong, stop and raise it with the human.

Each entry records the reasoning, not just the outcome — so that a future reader can tell whether changed circumstances justify revisiting it.

---

## Locked

### D1 — Three levels, one graph
**Decision:** The user views the project at three depths: project, file, unit. All three are views onto a single connected graph store, not three separate analyses.

**Why:** Drawing everything at once is unreadable at real project size — this is the failure mode that kills most code visualisers. But the impact query travels across depths: selecting a function may produce an answer that is a file, or a component in another language. Separate per-level data sets cannot answer it.

**Consequence:** Never build a level as an independent data structure.

---

### D2 — Workspace folder, indexed incrementally (revised 2026-11-27)
**Decision:** The primary input is a workspace folder, indexed into `.skein/index.db` by content hash. Unchanged files are reused; changed files are cleared and re-inserted. A zip remains accepted by the CLI for sharing a project without a checkout.

**Why:** The zip step was a setup barrier, and inside an editor the folder is already open. Incremental indexing by hash gives live use in the VS Code extension without a separate watcher design: a save re-parses one file (adapters are per-file by D17) and re-resolves its neighbours.

**Superseded:** the original "snapshot from a zip, no live updates" decision. The snapshot *semantics* stay: an index is a point-in-time result and says when it was taken.

---

### D3 — One local engine, three front doors (revised 2026-11-27)
**Decision:** Skein runs as a program on the user's own machine, exposed three ways: an MCP stdio server for coding agents, a CLI, and a VS Code extension whose webview hosts the same viewer the CLI serves on 127.0.0.1. All three call one application layer.

**Why:** A hosted web app would require uploading source. This is product code — robotics firmware, vision pipelines, backends — and serious users will not upload it. A packaged desktop app makes the heavy parsing work harder to build. Running locally with a browser front end gives WebGL for 3D, one interface across Windows, Linux and macOS, and a real local process for analysis. Jupyter and Ollama use this shape.

**Consequence:** No upload, no server, no account.

---

### D4 — No AI in Skein
**Decision:** Skein contains no AI anywhere in its execution path. No LLM calls, no API keys, no local models, no Ollama, no MCP, no embeddings.

**Why:** A parser gives the same answer every time; a model does not. For a tool whose value is telling you what breaks if you change something, a confident wrong answer is worse than no answer. Every edge in the graph comes from actually reading the code. This is a quality claim, not a limitation — state it publicly.

**Cost accepted:** Links that cannot be resolved by parsing stay unresolved. Nothing guesses at them. They render as `unknown`.

**Note:** Skein *detects* AI usage in the code it analyses. That is a parsing result. It is not Skein using AI.

**Note (2026-11-27):** "no MCP" here means Skein never *consumes* a model through MCP. Skein *serves* parsed facts to agents through its own MCP server (D19). That is not AI in the execution path.

---

### D5 — Nothing leaves the machine
**Decision:** No uploads, no telemetry, no analytics, no crash reporting, no runtime network calls. Skein works fully offline.

**Why:** Same reasoning as D3. Also makes the privacy claim absolute rather than conditional.

---

### D6 — Libraries are a wall, not a skip
**Decision:** Comments, markdown, logs, build output and git internals are discarded entirely. Library folders — `node_modules`, `site-packages`, virtual environments, vendored code — are shown at Level 1 as a single boundary node, with the direction of the dependency visible. They are never entered at Level 2 or 3.

**Why:** A real project zip is mostly not the user's code. Analysing library internals would produce hundreds of thousands of irrelevant nodes and turn a ten-second load into a ten-minute one. But hiding libraries completely would lose the fact that a dependency exists at all.

**Exception:** Bridging libraries — see D7.

---

### D7 — Bridge detection by identifier matching
**Decision:** Some libraries sit in the middle of the user's code rather than at its edge. ROS joins a publisher to a subscriber; an HTTP framework joins an app to a backend route; a queue joins a producer to a consumer. Neither side references the other. For these, Skein matches on the shared identifier — the topic name, the URL path, the queue name — and draws the link across.

**Why:** This is the dependency the user most needs to see, and no existing tool shows it. It is also the same mechanism needed for cross-language links, so one solution covers both.

**Limit accepted:** This works when the identifier is a literal string in the source. It fails when the identifier is built at runtime, read from config, or passed through indirection.

---

### D8 — Most, not all
**Decision:** Skein's stated goal is to find *most* links and clearly mark the ones it is unsure about. It does not claim to find all of them.

**Why:** Some links cannot be recovered from source alone — this is a theoretical limit, not an engineering gap. If the promise is "all", then every miss is a failure. If the promise is "most, honestly marked", the same output is a success. Never write "complete" or "every link" in project material.

---

### D9 — Confidence is always visible
**Decision:** Every edge carries `certain`, `probable` or `unknown`, and these render differently.

**Why:** A user who cannot tell a guess from a fact will trust a wrong picture. That is worse than showing nothing. Small feature, decides whether the tool is trusted.

---

### D10 — Entry points are discovered, then presented
**Decision:** Skein finds entry and exit points itself — mains, `__main__` blocks, ROS launch files, npm scripts, Docker `CMD`, Android activities, server starts. It presents them in a panel where the user selects one and sees the flow from it. The user does not type launch commands.

**Why:** Requiring the user to declare entry points would break the zero-configuration rule. A project like this has many entry points, not one, so the tool must handle several rather than picking one.

---

### D11 — Level 3 is flat in version 1
**Decision:** Levels 1 and 2 render in 3D. Level 3 renders flat.

**Why:** A single unit's control flow is a flowchart, and flowcharts read better flat — in 3D, parts of the flow hide behind other parts. 3D earns its place where there is a genuine web of connections, which is Levels 1 and 2.

**Revisit:** May change in a later version.

---

### D12 — Build order is not level order
**Decision:** Build Level 1 first, then the impact query with Level 2, then 3D, then a second language, then bridges and entry points, then Level 3.

**Why:** Levels 1 and 3 are cheap and visually impressive. Level 2 is expensive and is the actual product. Building in level order risks finishing the pretty parts and running out of energy before the useful one. Flat rendering comes before 3D so the graph can be verified correct before 3D starts hiding mistakes behind nodes.

---

### D13 — Two languages before claiming language independence
**Decision:** The second language adapter is a required phase, not an optional extra.

**Why:** One language lets you fool yourself — the design can be quietly coupled to that language without you noticing. A second language, ideally with different resolution behaviour, is what proves the abstraction is real.

---

### D14 — Language order: Python, then C, then C++
**Decision:** The first adapter is Python. The second is C. The third is C++.

**Why:** Python first means dynamic resolution is hit on day one rather than discovered in month four — the design is tested at its weakest point before anything is built on top of it. C is a very different language with no classes and no module system, so it proves the abstraction genuinely generalises. C++ is the hardest mainstream language to parse and is deliberately last. The order also matches the author's actual domains: robotics, vision and AI work sits mostly in Python with C and C++ underneath.

---

### D15 — Preprocessor branches are `probable`
**Decision:** In C and C++, Skein parses **all** `#ifdef` branches and marks every node and edge inside a conditional compilation block as `probable`, never `certain`. The `conditional` flag is set on those rows.

**Why:** `#include` is a textual paste, not an import, and which `#ifdef` branch is active depends on build flags Skein does not have, because Skein never builds anything. Picking one branch would be a guess. Discarding branches would lose real code. Parsing all of them and lowering the confidence is honest and fits the existing confidence rule.

---

### D16 — Stack: TypeScript on Node 22+, web-tree-sitter, node:sqlite, MCP SDK, three.js (revised 2026-11-27)
**Decision:** The engine is TypeScript on Node 22.5+. Parsing uses `web-tree-sitter` with vendored `.wasm` grammars. The store is the built-in `node:sqlite`. MCP uses the official SDK over stdio. The viewer is three.js bundled once with esbuild and used by both the CLI server and the extension webview.

**Why:** The VS Code extension host is JavaScript, so one language covers engine, server, CLI and extension. REA (github.com/morluto/rea) proves `npx`-distributed Node MCP servers work on Windows, macOS and Linux. WebAssembly grammars need no native compile at install. `node:sqlite` removes the last native dependency. Recursive CTEs still answer the impact query.

**Superseded:** Python as the implementation language. Its reasons were "the author knows it" and "the first adapter is Python"; neither survives the move into the editor, and a second runtime would double install friction. `stack.md` has been rewritten to match.

---

### D17 — Adapters report one file, resolvers link files
**Decision:** An adapter parses a single file and reports what it sees. It never links files together, never touches the store, and never reads another file. Cross-file resolution is a separate stage. See `adapter-contract.md`.

**Why:** This split is the entire basis of the language independence claim. If the first adapter is allowed to reach outside it, the first adapter becomes the project, and adding C in phase 4 means a rewrite. A test enforces the import boundary automatically.

---

### D18 — three.js from phase 1, flat until phase 3
**Decision:** The renderer is three.js from the start. Phase 1 locks the camera overhead and fixes every node's depth to zero. Phase 3 releases the depth axis.

**Why:** Avoids writing the renderer twice. Picking, highlighting and interaction are built once, and phase 3 becomes a camera and layout change rather than a rewrite. Flat first still gives the correctness check that 3D would hide.

---

### D19 — MCP server and skill are first-class interfaces (added 2026-11-27)
**Decision:** The MCP server ships from phase 2 with at most twelve tools, and a `SKILL.md` that teaches agents when to call `impact_of` is installed by `skein setup`. The earlier `features.md` §G exclusion of an MCP server is withdrawn.

**Why:** Coding agents are the users who most need "what breaks if I change this" before an edit, and they are the only users who will call it every time. REA's catalog of 172 tools weighs ~496 KB and breaks some clients; the cap keeps Skein's catalog small. Skein still contains no AI (D4): the agent is a consumer of parsed facts.

---

### D20 — Every edge carries authority as well as confidence (added 2026-11-27)
**Decision:** Edges record `authority` (structure, static-syntax, static-inference, lsp, identifier-match, user-assertion) next to `confidence`. Identifier matching can never yield `certain`; the schema enforces it.

**Why:** Two edges can both be `probable` for very different reasons. The user, and the agent, need to see *how* an edge was found to judge it. Copied from REA's separation of authority and epistemic state.

---

### D21 — Clients live in one registry; setup is a reviewed transaction (added 2026-11-27)
**Decision:** Supported agents and IDEs are rows in `src/application/clients.ts`. `setup`, `doctor` and `uninstall` read that table. Setup is dry-run by default, prints every file it would touch, backs up before writing, is additive and idempotent, and never installs anything else.

**Why:** Adding a client must cost one row, not one code path. Users must be able to see what will change before it changes.

---

### D22 — Resolution is tiered and coverage is measured (added 2026-11-27)
**Decision:** Inside the VS Code extension, language servers resolve references first (`authority: lsp`). Everywhere, Skein's static resolver runs (`static-syntax`, `static-inference`). What remains is `unknown`. The share of each is recorded as a `coverage` fact and shown in the panel and README.

**Why:** Tree-sitter sees syntax only. Language servers see types. Claiming language independence honestly means measuring how much each tier resolves on real projects rather than asserting it.

---

### D23 — Every language gets a tier; a generic syntax tier covers the long tail (added 2026-11-28)
**Decision:** Language support is no longer one hand-written adapter and resolver per language in a fixed order. There are four tiers, and every file in a workspace falls into one:

| Tier | What it is | Languages |
|---|---|---|
| Deep | Hand-written adapter and resolver | Python, C |
| Generic | One shared adapter and one shared resolver, driven by a small declarative spec per language (tree-sitter node types, import style, scoping) | JavaScript, TypeScript, C++, Java, Kotlin, Go, Rust, C# and the others listed in `docs/stack.md` |
| Language server | Inside an editor, symbols and call edges reported by the language server already installed for that language (`authority: lsp`) | Any language the editor supports |
| Structure | File node, size, facts | Everything else |

The generic resolver follows the same honesty rules as the deep ones. A same-file or explicitly imported definition may be `certain`. A link that rests on a declared type or on a name being unique in the project is `probable` with its reason. Anything else is `unknown`. Each generic language ships a tripwire fixture, like F3, that must stay all-unknown.

**Why:** The author's projects are several languages at once (firmware, vision, backend, Android, web), and Skein now lives in editors where the user may open any language. One adapter per language in sequence could never catch up. Tree-sitter grammars exist for all of these, and most of what differs between languages at the level Skein needs (definitions, calls, imports, inheritance) can be described as data.

**Supersedes:** D14 (fixed order Python, C, C++). D13 still holds and is now tested harder: adding a generic language must change nothing outside its spec file, its fixture and one registry line. D17 still holds: the generic adapter reads one file.

---

### D24 — The viewer opens on the whole project in 3D (added 2026-11-28)
**Decision:** The viewer's default is a 3D overview of every own-code file, clustered by folder, with a project-wide symbols scope and Level 2 for one file. Layout runs off the main thread. The collapsed-folder view remains only as the fallback above a measured node budget.

**Why:** A view that shows ten folder dots does not answer "what shape is this project". D18's reason for flat-first (check correctness before 3D hides mistakes) is met by the golden graphs, which now do that job.

**Supersedes:** the "flat until phase 3" half of D18. Flat stays as a toggle.

---

### D25 — Dynamic dispatch is an edge from the declared method to each override (added 2026-11-29)
**Decision:** When a class or struct provably implements an interface, trait or base class from syntax (an `extends`/`implements`/`impl Trait for`/base-list clause that resolves to a project node), and it defines a method with the same name as a method declared on that base, the resolver emits a `calls` edge from the base method to the overriding method, with `meta.dispatch = "override"`, confidence `probable`, authority `static-inference`, and a reason that names the base and says a call through it may run this implementation. Go interfaces, which are satisfied implicitly, get the edge only when every method of the interface is defined on the type (method-set match, also `probable`). No edge is emitted on a name match alone, and none for bases outside the project.

**Why:** Callers usually reach an implementation through its interface or base type (`IOrderService.Find`, `Repository.save`, a trait object). Without this edge, "what breaks if I change `OrderService.Find`" answers "nothing", which is the most dangerous wrong answer Skein can give. The edge models what dynamic dispatch can do; `probable` says it is not proof that this implementation runs. Reusing `calls` keeps impact, the viewer and the twelve MCP tools unchanged; `meta.dispatch` lets anyone tell these edges apart.

---

### D26 — Level 3 is computed on demand and cached in the same store (added 2026-11-29)
**Decision:** The inside of a unit (parameters, locals, statements, branches, loops, exits, `flows_to`, `reads_local`, `writes_local`) is not produced during indexing. It is produced the first time a client opens that unit, by re-parsing that one file with the same adapter (`parseUnit`), and stored in the same SQLite store as children of the unit, keyed by the file's content hash. Changing the file clears it. Level-3 kinds never appear in Levels 1 and 2, impact, find or counts. Contract: `docs/level3.md`.

**Why:** Statement-level nodes for a whole project would multiply index size and time for data that is read one function at a time. Storing the result in the same store keeps D1 (one graph, levels are filters); computing it lazily keeps indexing as fast as before.

---

### D27 — An HTTP call to a third-party host never matches the project's own routes (added 2026-11-29)
**Decision:** Absolute URLs keep their host. A call may be matched to a project route only when its URL is relative, its host is local or a single label (`localhost`, loopback, `*.local`, `*.internal`, a compose service name), or the host appears as a literal in the project's configuration (env, compose, Kubernetes, settings modules, config defaults). Any other host becomes the exit point "outbound HTTP to <host>". A templated host keeps path-only matching.

**Why:** Real projects call public APIs whose paths look like their own (`https://slack.com/api/...` matched a project's `/api/<slug>`). A false cross-service link is worse than a missing one (D8, D9).

### D28 — Hostile repositories and prompt-injected agents are in the threat model (added 2026-11-29)
**Decision:** (1) An index that does not name the folder it was built for is foreign and rebuilt or refused. (2) A database with triggers, views, virtual tables, or Skein table names used for anything but a plain table is discarded before anything is read from it. (3) Every pattern matcher and text scan that runs over repository text is linear or bounded; no backtracking regex is built from repository strings. (4) Source text is never returned for secret-looking files (`.env`, keys, credentials) or unrecognised files, and is capped at 5,000 lines / 200 KB. MCP `index_workspace` refuses the home folder, the filesystem root and credential folders (`~/.ssh`, `~/.aws`, `~/.gnupg`, ...); the CLI is not restricted. (5) Settings that choose an executable or script are read from user settings only. (6) Setup refuses a config form it cannot rewrite exactly rather than append a duplicate.

**Why:** A second security audit (2026-11-29) showed that a cloned repository could falsify impact results, hang or exhaust memory with a few hundred bytes, or run code through the editor extension, and that an agent could read private keys through `get_node`. The user trusts Skein's answer before editing; it must hold on code the user did not write.

---

## Open

Not yet decided. Do not assume an answer.

| # | Question | Notes |
|---|---|---|
| O1 | Whether Level 3 moves to 3D later | Deferred until Level 3 exists. |
| O2 | Maximum project size supported before readability breaks | Needs measurement, not guessing. |
| ~~O3~~ | ~~Whether analysis results are cached between runs~~ | Resolved by D2 (2026-11-27): yes, by content hash in `.skein/index.db`. |
| O4 | How "What changed" reads Git history (I1) | Git internals are discarded today (D7 noise rule, `requirements.md` §9). Must stay offline: no fetch. Text of secret files must not be shown from old commits either. |
| O5 | Whether Skein may run the analysed code (I2, demo run) | Breaks R2 and IN-2 (source only, no execution). Needs at least: only on a click by the person, never through MCP, a warning first, a time limit, a separate process. That lowers the risk of side effects; it does not remove it. |

### D29 — Explanations are templates and quotes, never generated (added 2026-12-25)
**Decision:** `skein explain` describes a project, a library or one piece of code in plain words for someone who did not write it. Every sentence is a fixed template filled from the graph and the facts, or a comment quoted from the code. Comments are the first paragraph of a docstring or of the comment block directly above a definition, stored as `meta.doc`; never taken from credential files, control characters removed. Library usage is recorded per file and library name from the names an import binds.
**Why:** People now own code that an AI wrote and nobody read. The graph already holds the answer to "how does this fit together", but as nodes and edges. D4 (no AI) stands: an agent that wants richer prose can write it from Skein's data.
**Limits stated to the user:** what the code does, not why; comments may be out of date; links that could not be followed are counted.
**Also changed:** every HTTP route is an entry point (before, only routes nothing in the project called), and forward results are listed in the order of the calls.

### D30 — The first screen is for people who did not write the code (added 2026-12-25)
**Decision:** the viewer and the editor panel open on the guide: a map of at most about 16 blocks per level (project, part, file, class, function), each with a plain-words card, a tour, "What could break?" and "What changed". The full graph (D24) becomes the Expert view, started only on request. Meanings of names, folders and libraries come from fixed tables in `src/application/words.ts`; a sentence made from a name is always introduced as a guess (D4, D9, D29).
**Changes since you last looked:** the index keeps one 32-bit number per line of each file as the point of comparison, never text; files that hold secrets are compared as a whole. Only the person moves that point (a button, or `skein changes --reviewed`). The MCP field for it is marked as not for agents.
**Changed in 0.4.1:** the point of comparison also keeps who used each function, class and shared value (names and places, at most 40 each), so that users of removed code are known and not guessed. It survives a rebuilt index. "I have looked at this" sends the version of the list on screen; when more code changed since, the point does not move and the new list is shown. Literals from files that hold secrets are never stored and those files are not cached.
**Interface:** `get_view` gains `guide` and `personReviewed`; the catalogue stays at twelve tools (D19).
**Limits stated to the user:** links that could not be followed are missing from the map; "nothing relies on this" is never called safe.

### D31 — The simple map has two looks and the person chooses (added 2026-12-26)
**Decision:** besides the 3D blocks the guide can be drawn as a town map: fixed angle without perspective, flat colours, districts for the place itself, for who uses it, for what it uses and for code made by others, and links as streets on the ground. Both looks show the same map, words, selection and questions from the engine; only the drawing and the order in the panel differ. Blocks stays the default. The switch is at the top left. The browser keeps the choice itself; the extension keeps it for all panels and accepts only the two known names from the webview.
**Why:** the owner found the first look generic but likes it too. Without perspective equal parts look equal and height can mean "more code"; streets that keep to the lanes do not cover names.
**Rules of the town map:** green is the project's code, blue-grey is code made by others; strong colours appear only as an answer (blue: it uses, plum: uses it, red: could break, striped amber: changed). What steps back goes pale, never see-through, so names stay readable. A broken street means "probably" (D9). Streets never cross a plot (`viewer/src/town-plan.js`, tested).
**Fonts:** Overpass and Atkinson Hyperlegible Next, both OFL 1.1, are shipped in `viewer/dist/fonts` (about 72 KB) and never downloaded.
**Limit stated to the user:** streets share lanes, so with nothing chosen you see that parts are connected; choose a part to see exactly which.

### D32 — Built folders are recognised by what is in them, and files that start other files are links (added 2026-12-28)
**Decision:** a folder that a build tool wrote is left out by the marker the tool leaves inside it (`.colcon_install_layout`, `CMakeCache.txt` without a `CMakeLists.txt`, `CACHEDIR.TAG`, and so on), not only by its name; the list of known output folders covers more stacks. `COLCON_IGNORE` alone is not proof, because people put it in packages of their own. A file under a folder that becomes left out is not reported as removed code.
**Links without an import:** launch files, manifests, container files, web pages, Makefiles, shell and CI files lead to the project files they name (`bridges_to`, bridge `launch`). Only an exact file, or a ROS package with an executable name, counts; when several files fit, the link is `unknown` and names them. They are matched by name, so they are never `certain` (D20).
**ROS names:** a relative and an absolute topic name are matched, with the note that this holds unless a program is started in a namespace. A name taken from a parameter uses the default declared in the same file, only when there is exactly one.
**Libraries on the map:** one button for both looks hides them; shown by default. A hidden library can still be found and explained.
**Why:** the owner opened a ROS workspace and found their code buried under a second copy of it, with no links between the programs. Skein stays general: robotics is the owner's main use, not its limit.
**Limit stated to the user:** a library whose source was copied into the project's own folders under an ordinary name looks like own code.

### D33 — The inside of a function is told in sentences, as steps (added 2026-12-28)
**Decision:** opening a function on the simple map shows what happens inside it, step by step, with a switch to what is around it (the map until now). Each step is a sentence made by a template from its syntax, with its line of code under it and the author's comment when there is one. Choosing a step marks where its values come from and every later step that relies on it. The data is Level 3 (D26); nothing new is stored. The same view serves both looks (D31).
**Rules:** no AI (D4, D29). A step that fits no template says "Does this" and shows the code. A condition is worded by what the language does: an empty list counts as "no" in Python, not in JavaScript. A value that is changed in place (`t.x = 1`, `out.push(v)`) counts as set by that step. Other functions that mention a value kept on the object are found by its name, so they are marked "probably" (D20).
**Known calls:** a short list of calls that mean the same in every project gets its own sentence, robots (ROS) first. Add one only when its name and shape leave no doubt.
**Why:** the owner found the upper levels clear and asked to go deeper. The flowchart of Level 3 needs somebody who reads code; this does not.
**Not this:** no code is run. Stepping an example input through the code stays a later update (I2, O5).
