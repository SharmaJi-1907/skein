# Level 3 contract (decided by the coordinator, 2026-11-29; D11 Level 3 is flat; D1 one graph)

## What Level 3 is
The inside of ONE unit (function, method, or a file's module code): its parameters, locals, statements in order,
branches, loops, exits (return/throw/break/continue/yield), and which steps read/write which locals and call what.
Drawn flat, as a flowchart.

## Storage (one graph, computed on demand)
- Level-3 nodes and edges live in the same SQLite store, as children of the unit (parent_id = unit id).
- They are NOT produced during indexing (that would multiply the index size). They are produced the first time a
  client asks for Level 3 of a unit, by re-parsing that one file with the same adapter, then cached in the store.
- Cache key: the unit id + the file's content hash. When the file changes (re-index clears the file's contents), the
  cached Level-3 rows go with it. A store method `ensureLevel3(unitId)` does: if cached and hash matches -> return;
  else ask the adapter, insert in one transaction.
- Adapters stay one-file (D17): new optional adapter method
  `parseUnit(relPath, text, startLine, endLine, qualifiedName): UnitBody | null`.

## New node kinds (schema CHECK + domain/kinds.ts; bump SCHEMA_VERSION)
- `parameter`  name; meta.type? meta.default? meta.position
- `local`      name; meta.type? meta.form ("var"|"let"|"const"|"assign"|"for"|"catch"|"with"|...); meta.line of first binding
- `statement`  one straight-line statement; name = short label (first 60 chars of the source line, trimmed); meta.text
- `branch`     if/elif/else-if/switch/match/case/ternary-as-statement/try; name = condition text (<=60); meta.form
- `loop`       for/while/do/foreach/loop; name = header text (<=60); meta.form
- `exit`       return/throw/raise/break/continue/yield/goto; name = text (<=60); meta.form
Ids are deterministic: hash(unit id, kind, startLine, startColumn).
Every Level-3 node has an anchor (path, startLine, endLine) inside the unit's range.

## New edge kinds
- `flows_to`   control flow between Level-3 nodes in syntactic order. meta.label: "next" | "then" | "else" | "case <x>" |
               "body" | "back" | "exit" | "catch" | "finally". confidence certain, authority static-syntax.
               The unit itself is the entry: edge unit -> first step (label "start").
- `reads_local` / `writes_local`  from a statement/branch/loop/exit to a local or parameter it reads/writes.
               certain, static-syntax. Only names that resolve to a local/parameter of THIS unit by the language's
               scoping (reuse the adapters' scope tracking). Never guess.
- Calls inside a step are NOT new edges: the existing `calls` edges of the unit are attributed to steps by line;
  get_view level 3 returns, per step, `calls: [{edgeId, rawTarget, targetId|null, confidence}]`.
These kinds are excluded from impact/depends_on/trace and from Files/Symbols slices (Level 1/2 never show them).

## Recursion
The unit gets `meta.recursive = "direct" | "indirect"` in the Level-3 response: direct if it has a calls edge to itself;
indirect if it is on a cycle of certain/probable calls edges (strongly connected component over calls, computed on demand).

## API
get_view { level: 3, focusNodeId: <function|method|module_code id> } (MCP tool get_view; viewer API `view?level=3&focus=`)
-> { level: 3, focus: Node(with meta.recursive?), nodes: Node[], edges: Edge[],
     steps: { [nodeId]: { calls: [...] } }, coverage: { status, limitations } }
- coverage.status "partial" with a limitation sentence when the language has no parseUnit yet (then nodes = parameters
  from meta.params only), or when the unit had syntax errors.
- Caps: at most 2,000 Level-3 nodes per unit; beyond that, truncate with a limitation.

## Viewer
Level 3 is entered by double-click / Enter on a function, method or module code (Level 2 or Symbols), or "Inside" button
in the node panel. Breadcrumb: project > file > unit. Esc/Backspace goes back. Flat (no 3D toggle at Level 3).
Layout: a top-down flowchart (layered), parameters on the left rail, locals on the right rail with read/write ticks,
branches as diamonds with labelled arms, loops with a back-edge, exits as terminal pills; each step shows its calls as
chips (colour/line style by confidence, click = go to target). Unknown callees always visible.

---

## Implementation (shipped 2026-11-29)

### Response shape (`get_view { level: 3, focusNodeId }`, viewer `GET /api/view?level=3&focus=<id>`, `level3Slice` in src/application/query.ts)

```ts
{
  level: 3,
  focus: GraphNode,                     // the unit; meta.recursive = "direct" | "indirect" when it is on a calls cycle
  nodes: GraphNode[],                   // kinds parameter | local | statement | branch | loop | exit, parentId = unit id,
                                        // ordered by line then column. meta: parameter {position, type?, default?, col};
                                        // local {form, type?, line, col}; steps {form, text (≤400 chars), col, endCol}
  edges: GraphEdge[],                   // flows_to (meta.label: start|next|then|else|case <x>|default|body|back|exit|catch|finally),
                                        // reads_local, writes_local. All certain, static-syntax. The entry edge's source is the unit.
  steps: { [stepNodeId]: { calls: { edgeId, rawTarget, targetId | null, confidence }[] } },
  coverage: { status: "complete" | "partial", limitations: string[] }
}
```
Errors: no focus / not a function, method or module code → tool error (MCP) or 400/404 (viewer API).

### Pieces
- Adapter contract: `Adapter.parseUnit?(relPath, text, startLine, endLine, qualifiedName): UnitBody | null` and `UnitBody`
  (src/adapters/contract.ts). One file in, nothing resolved (D17).
- Engine: `src/adapters/generic/body.ts` — `buildUnitBody(fn, body, BodySpec)`: steps, control flow, variables. Used by the
  generic tier (from `LanguageSpec.body` plus the spec's own declarations/assignments/parameters/patterns) and by the
  Python (`src/adapters/python/body.ts`) and C (`src/adapters/c/body.ts`) adapters through their own tables.
- Store: `GraphStore.ensureLevel3(unit, compute)` (cache in the meta table, key `level3:<unit id>` → file content hash;
  rows replaced in one transaction), `GraphStore.level3Rows(unitId)`. Rows carry the file path, so a re-index of a
  changed file clears them with its contents; the per-run resolver edge wipe keeps Level-3 edges (they are syntax).
- Excluded from Levels 1/2: `countNodes`/`countEdges`, `findNodes` (unless a Level-3 kind is asked for), `searchNodes`
  (find_symbol), `children`, `nodesInFile`, `nodeDetail` links, impact/trace (dependency kinds only), Files/Symbols/Level-2
  slices. Constants `LEVEL3_NODE_KINDS(_SQL)`, `LEVEL3_EDGE_KINDS(_SQL)` in src/domain/kinds.ts.

### Rules applied
- Steps are the children of statement lists; `if`/`switch`/`match`/`case`/`when`/`try` are branches, loops are loops,
  return/throw/raise/break/continue/yield/goto are exits. Nested functions, lambdas and classes are one statement.
- Flow: an arm's last steps flow to the next statement with the arm's label; loops get `body` and `back` edges and an
  `exit` edge; `break` leaves the innermost loop or switch, `continue` goes `back` to the innermost loop; switch arms
  without break fall through (C, C++, Java, JS, PHP, C#: `next`); a branch with no else/default gets an `else` exit;
  `finally` follows the try body and handlers. Code after return is kept, without incoming flow.
- Variables: parameters; locals by the language's scope rules: block scope (JS let/const, C, C++, Java, C#, Go, Rust,
  Kotlin, Scala, Zig, Lua `local`), function scope (Python, Ruby, PHP), Python `global`/`nonlocal`, comprehension scopes,
  shadowing (a new binding is a new local node). Inside a nested function/lambda its own parameters and bindings shadow
  the unit's; reads of the unit's locals there are captures and count for the enclosing step (Ruby blocks also write them).
- Calls: the unit's `calls` edges by line; several steps on one line → the step whose text names the callee, else the
  enclosing (widest) one with a coverage sentence.

### Known limits
- Shell: no variables tracked (stated in coverage). Rust `match` / `if let` patterns and Ruby block parameters are not listed as locals.
- JS `var` is treated as block-scoped. `goto` targets are not followed (coverage says so).
- C/C++ function-like macros have no inside (parameters only, with a sentence).
- Module code lists no locals (module variables are Level-2 globals).
