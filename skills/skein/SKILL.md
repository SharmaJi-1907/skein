---
name: skein
description: Use Skein to see how a codebase is connected before changing it. Index a workspace, find a symbol, and ask what breaks if it changes (impact_of). Also for "how does this project fit together", "what calls X", "what does X depend on", project facts, and cross-language links. Local only, no AI, every edge marked certain, probable or unknown.
metadata:
  version: "1"
---

# Skein

Skein builds one graph of a project: folders, files, classes, functions, globals, and the edges
between them (imports, calls, inheritance, global reads and writes, cross-boundary bridges).
It is a parser, not a model. It never guesses an edge. Every edge carries a confidence:

- `certain`: the target was located unambiguously.
- `probable`: the link rests on an assumption that usually holds (a conditional import, an
  annotated parameter, a re-export, an identifier match). Say "probably" to the user.
- `unknown`: the target could not be determined from source. The edge is kept with the raw
  target text and a reason. Unknown edges can hide further impact. Always report them.

## When to use Skein

- Before editing a function, method or class that you did not write in this session:
  `find_symbol` then `impact_of`. Tell the user what depends on it and whether the unknown
  frontier is empty.
- "How does this project fit together?": `index_workspace`, `get_project_facts`, then
  `get_view` at level 1. Describe the folders, the walls (libraries), and the strongest links.
- "What calls X?" or "what does X use?": `get_node`, or `impact_of` / `depends_on` for the
  transitive answer.
- "Where does this start?": `get_project_facts` lists entry points; `trace_entry_point` walks
  from one of them.
- Cross-service or cross-language questions: `list_bridges`. It returns HTTP, ROS and queue links
  matched on literal identifiers; see `references/bridges.md` for the rules and the limits.

Do not use Skein for a question you can answer by reading one file. Do not use it on a folder
the user did not ask you to analyse.

## How to call it

1. `index_workspace { root: "<absolute path>" }` once per workspace, and again after you edit
   files. It is incremental; unchanged files are reused. Read `coverage.limitations` and
   `failures`: a file that could not be parsed is reported, never silently skipped. A very
   large project takes minutes; if your client gives up waiting, the run still finishes, and
   other tools answer `index_busy` until it has.
2. `find_symbol { root, query }` to get node ids. The query is a name, `Class.method`, a module
   path (`pkg.module.func`) or a file path, matched by substring (exact names first), not fuzzy.
3. `impact_of { root, nodeId }`. `nodeId` is an id from step 2, or a name that matches exactly
   one symbol; several matches come back as an `ambiguous` error listing the ids, and Skein
   never picks one for you. Read in this order: `coverage.limitations`, `frontier`, `byFile`,
   then `hops`. `pathConfidence` on a hop is the weakest edge on the way there. Lists are
   capped at `limit` (default 100, nearest first); `totals` always has the full counts and
   `truncated` says whether anything was left out.
4. `get_node { root, nodeId, includeSource: true }` when you need the code and its edges.
5. `explain_edge { root, edgeId }` when the user asks why Skein believes a link exists.
6. After you edit code: `index_workspace` again, then `get_view { root, guide: { ask: "changes" } }`. It lists
   changed functions, changed inputs, uses of removed code and untouched code that is affected. Check each
   `warning` and tell the user in simple words. Never send `personReviewed`: only the person clears that list.
7. To explain code to someone who did not write it: `get_view { root, guide: { ask: "card", ref } }` with
   `f:<path>`, `n:<node id>` or `lib:<name>`. `from: "name"` means the sentence is a guess from a name: say so.
   `ask: "inside"` with `n:<node id>` gives the steps of one function in order, what each needs and what relies on it.

Every result carries `coverage { status, limitations }`. Errors carry `error { code, message,
remediation }`: `no_index` (call `index_workspace`), `index_busy` (an index run is still
writing; wait and retry), `not_found` and `ambiguous` (use `find_symbol` or one of the listed
ids), `refused` (impact of a library wall). `get_project_facts` is capped per category
(default 50 rows, `counts` has the totals); ask for one `category` when you need a full list.

## How to report results

- Lead with the count and the frontier: "12 dependents across 4 files; 2 unresolved calls near
  this function may hide more."
- Separate certain from probable. Never present a probable hop as a fact.
- When `frontier` is non-empty, name the unresolved call sites (path:line and the raw target).
- When `depthLimitReached` is true, say the walk was cut off. When `truncated` is true, give
  the total from `totals` and say you listed the nearest ones.
- Library walls (`library_wall` nodes) have no internals. Impact stops at a wall by design.

## If the tools are missing

Skein's tools come from a local MCP server. If they are absent, do not install anything.
Run `skein doctor --json` to see registrations, then `skein setup --dry-run` to review the
plan, and only with the user's approval `skein setup --yes`. Restart the agent afterwards.
Doctor cannot prove the running agent has connected; a restart is required.

The CLI is an equivalent fallback: `skein index <folder>`, `skein impact <name>`,
`skein show <name> --source`, `skein facts --markdown`. For a user who wants to understand code they did not write,
`skein explain <folder>` and `skein explain <name> <folder>` print it in plain words, `skein changes <folder>` lists what
changed since they last looked, and `skein view <folder>` opens the simple map.

See `references/reading-impact.md` for worked examples, `references/python.md` for what the
Python resolver can and cannot see, and `references/bridges.md` for cross-boundary links.
