# Adding a language to the generic tier

Decision D23. The generic tier is **one adapter** (`src/adapters/generic/index.ts`) and **one resolver**
(`src/resolve/generic.ts`) driven by a **spec per language** (`src/adapters/generic/languages/<lang>.ts`).
Adding a language changes nothing else except:

1. the spec file (roughly 100–200 lines),
2. **one line** in `src/adapters/generic/languages/index.ts` (`GENERIC_LANGUAGES`),
3. its fixture, tripwire and tests,
4. only if its import strategy is not implemented yet: that strategy in `src/resolve/generic-imports.ts`.

All 14 languages in the table below are implemented; with Python and C (hand-written tiers) Skein parses 16. For
those 14 the grammars are vendored (`grammars/`, `grammars/manifest.json`) and the extensions mapped in
`src/domain/classify.ts`. A language that is **not** in the table also needs: its grammar package as an exact-version
devDependency in `package.json` and a row in `scripts/copy-grammars.mjs` (then `npm run build` regenerates the manifest
and `THIRD_PARTY_NOTICES.md`), its id in `LANGUAGES` (`src/domain/kinds.ts`), and its extensions in
`src/domain/classify.ts` (and in `CODE_LANGUAGES` in `src/application/index.ts`, so a project using it before the spec exists is told "no adapter yet").

| Language (id in `Language`) | Grammar name for `spec.grammar` | Extensions | Import strategy |
|---|---|---|---|
| javascript | `javascript` | .js .mjs .cjs .jsx | relative-path (done) |
| typescript | `typescript`, `tsx` for .tsx | .ts .mts .cts .tsx | relative-path (done) |
| cpp | `cpp` | .cc .cpp .cxx .hpp .hh .hxx .ino .cu (.h stays C) | include |
| java | `java` | .java | package-directory |
| kotlin | `kotlin` | .kt .kts | package-directory |
| scala | `scala` | .scala .sc | package-directory |
| c_sharp | `c_sharp` | .cs | package-directory |
| go | `go` | .go | directory-package |
| rust | `rust` | .rs | module-path |
| ruby | `ruby` | .rb | done: src/resolve/dynamic/ruby.ts (require_relative, load path, constants) |
| php | `php` | .php | done: src/resolve/dynamic/php.ts (namespaces, use, composer PSR-4/PSR-0, require) |
| lua | `lua` | .lua | done: src/resolve/dynamic/lua.ts (require, dofile, module tables, globals) |
| zig | `zig` | .zig | module-path |
| shell | `bash` | .sh .bash .zsh, extension-less files with a shell `#!` | done: src/resolve/dynamic/shell.ts (source, scripts run by path) |

A language with an extension but no spec keeps today's behaviour: file node only, listed under "no adapter yet".

---

## 1. Read the grammar

```bash
node scripts/dump-tree.mjs java Sample.java      # prints node types, field names and line numbers
echo 'fn main() { a::b(); }' | node scripts/dump-tree.mjs rust -
```

Write a small sample covering every construct in §2 and keep the dump open while writing the spec. Every string in
the spec is a node type or a field name from this dump.

## 2. The spec (`LanguageSpec`, `src/adapters/generic/spec.ts`)

Copy `languages/javascript.ts` as a model. Fields, in the order the adapter uses them:

### Definitions → nodes

| Field | What to put | Example (Java) |
|---|---|---|
| `language`, `grammar`, `grammarByExtension` | ids from the table above | `"java"`, `"java"` |
| `family` | languages whose files import each other and share definitions; include itself | `["java", "kotlin"]` |
| `classes` | node type → `{ classKind, name?, body?, heritage? }`. Class-like things: class, interface, enum, struct, trait, record, object. `body` defaults to the field `body`; members are walked with the class as owner. `heritage(n, h)` returns `{ node, relation: "extends" \| "implements" }[]` — each becomes an `inherit` reference and `meta.bases` / `meta.implements`. | `class_declaration: { classKind: "class", heritage }`, `interface_declaration: { classKind: "interface" }` |
| `functions` | node type → `{ name?, body?, returns?, memberOnly?, owner?, modifiers? }`. Inside a class body they become `method` nodes, elsewhere `function`. A missing body makes `meta.abstract`. `memberOnly` for node types that are only units inside a class body. `owner(n)` returns a class name for methods declared outside the class (Go receivers, Rust `impl` items, C++ `A::f`). | `method_declaration: {}`, `constructor_declaration: {}` |
| `functionValues` | anonymous function node types (lambdas, closures). Bound to a name at module level they become function units; elsewhere their calls belong to the enclosing unit. | `["lambda_expression"]` |
| `lexicalThis` | function-value types that keep the enclosing `this` (JS arrows). All other function-likes rebind it: `this.x()` inside them is reported as dynamic. | `["lambda_expression"]` |
| `declarations` | node type → `{ name, type?, value?, isConst?, field?, localOnly? }`. Module level: `global` nodes (meta.type from the declared type or a `new T()` initialiser). In a class body with `field: true`: `meta.fieldTypes` on the class. In a function: locals. `localOnly` for loop variables and catch parameters. | `field_declaration: { name: "declarator", type: "type", field: true }` |
| `objectLiteral` | optional: object literal shape (JS only so far) | — |
| `parameters(fn, h)` | names and declared types of a function's parameters: `{ name, type, node, field? }[]`. `field: true` for parameter properties (TS `private dep: Dep`, Kotlin `val x: X`). | read `formal_parameters` |
| `patterns` | destructuring: node types that are a bound name, and fields that never bind (keys, defaults, types) | `{ names: ["identifier"], skipFields: [] }` |
| `assignments` | node type → `{ left, right? }`. Drives reassignment detection (a reassigned function is never a fixed target), `write_global`, and `this.x = new T()` field types. | `assignment_expression: { left: "left", right: "right" }` |
| `typeName(typeNode)` | one plain class name for a declared type, or null (unions, function types). Strip generics: `List<User>` → `List`. Arrays → a builtin name. | `type_identifier` → text, `generic_type` → its name |
| `blocks`, `skip` | block node types (block-scoped declarations); node types never walked (comments, string literals, type-only syntax) | `["block"]`, `["line_comment", "block_comment"]` |

### References

| Field | What to put |
|---|---|
| `calls` | node type → `CallRule`. Either `{ callee, args }` when the callee is one expression field (JS, C#, Go, Rust, C++), or the **split form** `{ receiver, method, args }` when the grammar stores receiver and method name separately (Java `method_invocation` {object, name}, Ruby `call` {receiver, method}, PHP `member_call_expression` {object, name}). `construct: true` for `new Foo()` / `object_creation_expression` (target is the class, form "construct"). |
| `identifiers` | plain-name node types in expressions (add `type_identifier` if constructors/heritage use it) |
| `members` | member access / scoped path: node type → `{ object, property }` fields. `a.b`, `a->b`, `a::b` all become dotted targets `a.b`. |
| `transparent` | wrappers looked through: parenthesised, non-null, `await`-like single-child nodes |
| `receivers` | `this`/`self`/`super`, keyed by node type (`this: "self"`) or identifier text (Python/Ruby `self: "self"`) |
| `stringValue(n)` | literal text of a string node, **null when it has interpolation** (bridge detection must never see runtime-built strings) |
| `conditionals` | if/try/switch/loops/`#ifdef`: imports inside are `probable` (D15) |
| `decorators` | `{ types, of(def), read(deco) }`: Java/Kotlin annotations live in `modifiers`, C# attributes in `attribute_list`, TS decorators are children/preceding siblings. `read` returns `{ callee, args }`. Every annotation becomes a `decorate` reference with `literalArgs` (route detection is built on these). |
| `methodReferences` | node type → `{ object, name }` for `this::run`, `Foo::bar`: reported as value references |
| `jsx` | JSX/TSX only |
| `hooks` | node type → function, run before every other rule for that type. **Imports and exports are always hooks**: call `h.addImport({ module, names, aliases, style, node })` and `h.exportName(exported, local)`. Return `"handled"`, `"continue"`, or `{ visit: [children], exported? }`. Also used for package/namespace declarations whose body should be walked as module level. |
| `exportsMode` | `"explicit"` (only `h.exportName` names: JS/TS, Rust `pub`, Go capitalised names via a hook) or `"all-top-level"` (Java, C#, Kotlin, Ruby, PHP, Lua) |

### Resolution

| Field | What to put |
|---|---|
| `builtins` | runtime globals and builtin functions: calls on them are skipped and counted (`builtinCallsSkipped`) — e.g. Java `System`, `Math`; Lua `print`, `pairs`. Imported stdlib modules (Go `fmt`) are not builtins: they go to the stdlib wall |
| `builtinTypes` | declared types that are builtins: calls through them are skipped (`String`, `List`, `Map`, `int`) |
| `resolve.strategy` | one of the strategies below |
| `resolve.stdlibModules`, `resolve.stdlibWall` | imports of these modules go to a synthetic wall `{ key: "java-stdlib", name: "Java standard library" }` |
| `resolve.uniqueNameFallback` | `"always"` for languages where unimported names are global across files (C-like, Ruby, PHP functions, Lua globals), `"scripts-only"` (JS), `"never"` (Java/Kotlin/C#/Rust/Go, where every cross-file name is qualified or imported) |
| `resolve.extensions`, `indexFiles`, `configFiles` | used by the strategy |

### What the adapter derives for you (do not re-implement)

Scopes and `localHead` (a call whose first segment is a parameter or local), shadowing, reassigned names,
`receiver`, `dynamic` (computed callees, call results, subscripts), `literalArgs`, callbacks passed by name
(`form: "value"`), declared types of parameters / locals / fields, constructor-initialised types, nested units,
`module_code`, exports bookkeeping, syntax-error failures, freeing the tree.

### Meta written on nodes (documented shape; the resolver reads these)

| Node kind | meta |
|---|---|
| function / method | `params: string[]`, `types: { name → declared type }` (parameters and locals, only when one type is stated), `returns`, `async`, `static`, `abstract`, `decorators: string[]`, `conditional`, `exportedAs: string[]`, `reassigned` |
| class | `classKind`, `bases: string[]`, `implements: string[]`, `fieldTypes: { field → declared type }`, `decorators`, `exportedAs` |
| global | `type`, `const`, `reassigned`, `exportedAs`, `literal` (the string, when the value is one string literal and the name is never reassigned) |
| module_code | `statements`, `types` |

References carry `form` (`"value"` callback / method reference, `"construct"`, `"jsx"`), copied to the edge as `meta.form`;
decorator edges carry `meta.decorator: true`.

### Level 3: control flow inside a unit (`spec.body`)

Declare `body` and the language gets Level 3 (docs/level3.md). Only control flow is new; variables come from the spec's
existing `declarations`, `assignments`, `parameters` and `patterns`.

| `body` field | What to put |
|---|---|
| `blockScoped` | true when locals live in `{ }` blocks (JS let/const, C, Java, Go, Rust, Kotlin...); false for function scope (Ruby, PHP) |
| `flow` | node type → `FlowRule` (src/adapters/generic/body.ts): `branch` {form, condition, arms(n) → [{label, body, binds?}], fallthrough?, exhaustive?}, `loop` {form, body, header?, else?}, `try` {body, handlers(n), finally?}, `exit` {form: return/throw/break/continue/yield/goto}, `wrap` (labelled/using/synchronized), `block`, `ignore`; or a function of the node that picks one (shell commands, Kotlin `break`) |
| `blocks`, `opaque`, `skip` | extra statement-list types, extra nested-definition types, unscanned types |
| `declares`, `assigns` | extra binders the spec's rules do not cover: loop variables (`for x in xs`), Go `x++` |
| `assignDeclares`, `closureWrites`, `limitations` | Ruby/PHP assignment creates a local; Ruby blocks write outer locals; sentences always reported |

Helpers: `ifRule(cond, then, alt)`, `chainedIf({...})` (sibling `elif`/`else` clauses), `caseLabel`, `stmtsAfter`, `elseBody`.
Add a function `f` with the usual shape to `tests/fixtures/f60_level3/` and its expected chart to
`tests/workflows/level3.test.ts` (written by reading the source).

### Arguments for bridge detection (`spec.arguments`, opt-in)

Declare `arguments` and every call and decorator/annotation reference of the language carries `RawReference.args`
(`RawArg[]`, `src/adapters/contract.ts`, the same type the Python adapter fills), plus `recvInit` and constants. The
bridge engine (`src/bridges/`) prefers `args` over reading the source line. Resolvers ignore all of it.

| `ArgumentsSpec` field | What to put | Examples |
|---|---|---|
| `items` | node types that wrap one argument: `{ key?, value }`. A present key = keyword argument (`RawArg.key`). | Java `element_value_pair: { key: "key", value: "value" }`; PHP `argument: { key: "name", value: last child }`; Ruby `pair` in an argument list; Go `keyed_element`; Kotlin `value_argument`; C# `argument` (`name:`) and `attribute_argument` (`Name =`) |
| `keyText` | text of a key node, if the default (string value, else text without leading `:$@`, trailing `:=`) is wrong | Go `literal_element` keys |
| `spread` | splat / spread argument types (kept as `{}` so positions stay right) | JS `spread_element`, Go `variadic_argument`, Ruby `splat_argument` |
| `lists`, `listItems` | array literal types → `list` when every item is a string literal; `listItems` names the field holding items | JS `array`, Java `element_value_array_initializer`, Go `composite_literal` + `body` |
| `maps` | map literal types besides `spec.objectLiteral` → `entries` (one level). Object/hash keys are entries, **never** keywords | PHP `array_creation_expression`, Lua `table_constructor` |
| `dynString` | true for a string with interpolation → `dyn` | JS `template_string`, Ruby `"#{x}"`, PHP `"$x"`, Rust `format!` |
| `concat` | concatenation tokens: literal+literal → one `str`; with a non-literal side → `dyn` | `+`, PHP `.`, Lua `..`, Zig `++` |
| `formatCallees` | callees whose call formats a string → `dyn` | `String.format`, `fmt.Sprintf`, `sprintf`, `string.format` |
| `implicitFields` | true when a bare name in a method can be a field (implicit `this`) | Java, Kotlin, C#, C++ |

What each argument becomes (`RawArg`): `str` (string literal, adjacent/concatenated literals joined), `dyn` (runtime
string, source text ≤120 chars), `name` (plain or dotted name, `this.x` as `this.x`) with `constStr`/`constLine` when
the name is a constant of this file (a never-reassigned binding to one string literal, or a class field with one literal
value), `list`, `entries`, `call` (`{ callee, args }`, one level), `fn` (a function value written in place), or `{}`.
An empty argument list gives no `args` at all (so `@Post()` keeps the engine's controller-path rule).
Hook-reported calls pass their argument nodes with `h.addReference({ ..., args })`.

`RawReference.recvInit` (all generic languages, no opt-in needed): when the call's receiver is a variable bound once in
this file to a call or construction, or a field (`this.x`, `@x`, `$this->x`, a bare field name with `implicitFields`)
assigned or declared with one, that initialiser's callee as written: `axios.create`, `http.Client` (Go `&http.Client{}`),
`HttpClient`, `Faraday.new`, `reqwest.Client.new`, `\Client` (PHP, namespace-qualified). Same file, no flow analysis;
a name or field assigned two different ways gets none. `spec.initCallee` covers initialisers the call rules cannot see.

`RawReference.valueOfVariable` (with `form: "value"`): a module-level variable passed as an argument
(`app.use("/api", usersRouter)`, `publish(TOPIC, ...)`). It is still walked as a global read; resolvers link it only when
it resolves to a function/method/class and never report it as unknown. Bridge code that wants only functions passed by
name should skip references with `valueOfVariable`.

## 3. Import strategies (`src/resolve/generic-imports.ts`)

```ts
interface ImportStrategy {
  id: ImportStrategyId;
  resolve(fromPath: string, imp: RawImport, env: StrategyEnv): ModuleTarget;
}
type ModuleTarget =
  | { kind: "file"; relPath }                      // one project file
  | { kind: "package"; dir; files: string[] }      // several files (Go package, Java `a.b.*`): names are looked up in each; one hit = resolved
  | { kind: "wall"; nodeId; confidence; reason }   // env.externalWall(from, pkg, as) or env.stdlibWall()
  | { kind: "unresolved"; reason }                 // a sentence
```

`env` gives `ctx.filePaths` / `ctx.folderPaths` (sets, O(1)), `readJson(relPath)` (comments allowed, cached),
`cache` (per-run memo; build source-root or module maps here once, never per import), `stdlibWall()`, `externalWall()`.
A strategy never emits edges and never decides confidence: the resolver does (imports to files are `certain`, or
`probable` when conditional/dynamic; unresolved imports are `unknown`).

| Strategy | Status | To implement |
|---|---|---|
| `relative-path` | done | JS/TS: relative paths, `.js`→`.ts`, extensions, index files, package.json main, tsconfig/jsconfig `paths` + `baseUrl` (with `extends`), workspace packages by name, `node:` builtins, nearest `node_modules` wall (certain when declared in package.json) |
| `package-directory` | done (Java, Kotlin, Scala, C#) | `src/resolve/strategies/package-directory.ts`. Resolves by the package each file *declares* (spec `filePackage` → meta.namespace), not by folders: `a.b.C` → the one file defining it; `a.b.*` → every file of package a.b; `a.b.C.m` (static import) → C's file; stdlib roots (`resolve.stdlibModules`) → stdlib wall; else external wall. Its scope extension adds implicit `this`, same-package (probable), wildcard (probable), static imports and fully qualified names |
| `directory-package` | done (Go) | `src/resolve/strategies/go-packages.ts`. Every go.mod / go.work is read once. An import path is a project directory only when a go.mod proves it: the importing file's own module, a module `use`d in the same go.work, or a `replace` of the importing module pointing at it; a nested module required only by version is a probable external wall. `package` target = the directory's non-`_test.go` files. First segment without a dot → stdlib wall; `"C"` → cgo wall; modules in `require` (of the importing module or of its go.work workspace) → certain walls. Its scope extension (`goScope`) does package scope, receivers, embedding, interfaces, initialiser typing and build constraints (see §Go, Rust, Zig below) |
| `module-path` | done (Rust, Zig); Ruby/PHP/Lua use their own strategies (`src/resolve/dynamic/`) | `src/resolve/strategies/rust-modules.ts`. Rust: Cargo.toml packages and targets are crate roots; `mod x;` (`x.rs`, `x/mod.rs`, `#[path]`) builds the module tree; `use` paths are followed segment by segment (`crate::`, `self::`, `super::`, `pub use` chains, globs); a dependency is a project crate only with `path =` (directly or via `[workspace.dependencies]`), otherwise an external wall; std/core/alloc → stdlib wall. Zig: `@import("x.zig")` relative to the importing file, `"std"`/`"builtin"` → stdlib wall, a name listed in the nearest `build.zig.zon` `.dependencies` → certain wall, any other name → probable wall. Scope extension `rustScope` (Rust) dispatches Zig to `zig-scope.ts` |
| `include` | done (C++) | `src/resolve/strategies/include.ts`, header lookup shared with `src/resolve/c.ts` (`findHeader`). Its scope extension does C++ name lookup: enclosing class (implicit `this`), enclosing namespaces, `using namespace`, then definitions project-wide in C and C++ files. `.h` files are C unless their own text shows C++ (`headerLanguage` in `src/domain/classify.ts`) |

Every strategy id in `STRATEGIES` is implemented (`notImplemented(...)` is kept only as a placeholder for a future id).
A language whose imports fit none of them gets its own import strategy and reference resolver keyed by language in
`DYNAMIC_LANGUAGES` (`src/resolve/dynamic/index.ts`), as Ruby, PHP, Lua and shell do. The `ImportStrategy` interface is fixed.

### Go, Rust, Zig: what the scope extensions decide

- **Go** (`go-packages.ts`): all files of a directory with the same `package` clause share one scope (a `_test.go` file
  also sees the package's other test files). Methods belong to their receiver type wherever declared; a call on the
  receiver variable (always `meta.params[0]`) inside a method of the same type that defines the method is `certain`.
  Probable: declared types, embedding (promoted methods), interfaces (the edge points at the interface's method),
  dot imports, locals typed from `new(T)` or from the declared result of a resolved callee (spec `meta.initCalls` /
  `meta.results`), and anything to or from a file under a build constraint (`//go:build`, `_linux.go`, …). A `_test.go`
  file is *not* conditional: only `go test` compiles it, but nothing in it is an alternative to another file, and when
  it is compiled every call in it is compiled; its units carry `meta.testOnly`.
- **Rust** (`rust-modules.ts`): items, child modules, explicit `use` (a `use` is not in scope for its own path),
  extern crates, globs (probable), prelude. `self.m()` is certain in an inherent impl of the same file; trait default
  methods, trait-impl methods, impls in other files, `dyn Trait` / `impl Trait` (edge to the trait's declaration),
  declared types and `let x = Type::new(…)` / `…?` (typed from the callee's declared return, `meta.initCalls` /
  `meta.returnsOk`) are probable; `#[cfg]` code and modules are probable. Calls inside macro arguments are not visible.
- **Zig** (`zig-scope.ts`): `self: *Self` with `const Self = @This()` (class `meta.selfAliases`) inside the container's
  own method is the receiver rule (certain for the first parameter); other typed members and `var x = T.init(…)`
  (typed from the callee's declared return type) are probable, with Zig wording (static dispatch; a shadowing
  declaration or a comptime-chosen type could make it wrong). Captures (`|x|`) are locals.

A file importing itself (Rust `use super::*` in an inline test module) gets no import edge.

### Ruby, PHP, Lua, shell: dynamic languages (`src/resolve/dynamic/`)

These four share the `module-path` strategy id with Rust and Zig, so their lookup is keyed by **language**:
`DYNAMIC_LANGUAGES` (`src/resolve/dynamic/index.ts`) gives each one an import strategy and a reference resolver, which the
generic resolver uses before anything else (`generic.ts` still emits every edge, walls once per unit, builtins counted).
Every resolved import is remembered per file (`recording`, `importsOf`) so the reference stage knows what a file
requires or sources. Manifests that no adapter parses (Gemfile, *.gemspec) are read with `readProjectText` (own-code
files only, never inside a wall). Fixtures: f40/f41 (Ruby), f42/f43 (PHP), f44/f45 (Lua), f46/f47 (shell), f48 (details
of all four); tests in `tests/workflows/generic-langC.test.ts`.

- **Ruby** (`ruby.ts`): `require_relative` → certain; `require`/`load`/`autoload` through $LOAD_PATH (gemspec
  `require_paths`, the project `lib/`, the nearest `test/`/`spec/`) → probable; stdlib and gems are walls (a gem named in a
  Gemfile/gemspec says so in the reason). Constants are looked up lexically (enclosing modules, then the top; `::Foo` is
  the top only). A constant is certain only when defined once, in this file or a `require_relative`'d one; found
  elsewhere (Rails/Zeitwerk autoload) it is probable. Methods: own class (certain when the class is defined once and the
  call is explicit), then `include`/`prepend` mixins for instance calls, `extend` modules for class calls, superclasses
  (probable), a base outside the project (wall). A bare name with no arguments or parentheses (`implicit`) is never
  certain. Reopened classes never give certain members. `send`, `public_send`, `define_method`, `instance_eval`, `eval`,
  `method_missing` → unknown. Sinatra `helpers do def x … end end` defines top-level methods.
- **PHP** (`php.ts`): the adapter applies each file's `namespace`/`use` lines (`spec.nameOf`): classes arrive as
  `\Fully\Qualified`, unqualified functions as the namespace-relative candidate (global fallback at resolve time). A
  file with several named namespaces qualifies its top-level names (`Billing\Invoice`). Lookup by the namespaces files
  declare, then composer PSR-4/PSR-0. `$this->m()` / `self::` / `Foo::m()` on the class body → certain; `static::`
  (late static binding), `parent::`, traits, base classes, declared types (`self` = the enclosing class) → probable;
  functions: same file, required file or `use function` → certain, a `function_exists`-guarded or composer "files"
  definition → probable; `$f()`, `$o->$m()`, `new $cls`, `call_user_func`, `__call` → unknown.
- **Lua** (`lua.ts`): `require "a.b"` → the one project file `…/a/b.lua` or `…/a/b/init.lua` (several → unknown, the
  reason names them); a call through a require binding to the module's returned table → certain (probable when that
  file overwrites the field or reassigns the table before returning it); `M.f()` on a `local` table of the same file →
  certain unless the file also assigns `M.f` another value; nested `local function`s → certain; `self:m()` in a `:`
  method and `setmetatable(..., {__index = Base})` → probable; a global defined in exactly one other file → probable;
  `local api = vim.api` (a standard-library or host table alias) → the stdlib/host wall; `loadstring`/`load`/`dofile` →
  unknown. Multi-assignment (`a, b = b, a`) marks both names reassigned.
- **Shell** (`shell.ts`): extension-less files are shell when their `#!` names a shell. `source x` with a literal path →
  probable import (working directory); a variable path → unknown. A function of the same file → certain, unless it is
  defined twice (probable) or called from top-level code before its definition (unknown); from a sourced file →
  probable; a name defined once elsewhere in the project (the plugin pattern: the file is sourced by its definer) →
  probable, several → unknown; anything else is an external command (skipped, counted). `./x.sh`, `bash x.sh`,
  `python y.py` → probable call of that file's module code; `trap fn` → value reference; `eval`, `$CMD` → unknown.

Opt-in spec fields added for these (absent = previous behaviour): `scopeGate`, `selfFields`, `fieldKey`, `valueTypes`,
`globalDefinitions`, `nameOf`; DeclarationRule `onlyIf` and FieldRef name/value/type; FunctionRule `emptyBodyOk`,
`modifiers().local`; CallRule `block`, `calleeChild`, `constructMethod`; assignments FieldRef and `multi`;
SpecHelpers `owner`, `isLocal`, `addReference` (kinds call, inherit, decorate, write_global), `markEntryPoint`,
`defineFunction(…, owner)`; RawReference `implicit`.

Known limits: constants read as values (PHP `define()`, Ruby `FOO`) are not references in the generic tier; PHP
walls are labelled by namespace (`Illuminate\Support`), not by composer package (that map lives in
`vendor/composer/installed.json`, inside the wall); code in a Ruby class-body block (RSpec `it`, Rails
`routes.draw`) is resolved as class-level code, so most of it ends unknown.

### Scope extensions (opt-in, per strategy)

`src/resolve/strategies/index.ts` maps a strategy to a `ScopeExtension` that the generic resolver asks first
(`resolve`, `typedMember`, `resolveClass`, `adjust`); `null` falls back to the default rules. Used by C++ (`include`),
Java, Kotlin, Scala and C# (`package-directory`), Go (`directory-package`), Rust and Zig (`module-path`). Overload sets (FunctionRule `signature` → meta.overloads) and preprocessor-conditional
code are lowered from certain to probable in `adjust`.

Further opt-in spec fields added for C++/Java (absent = previous behaviour): `namespaces`, `filePackage`, `preprocessor`,
`transparentFields`, `scopedNames`, `markClosures`, `prepareText`, `functionValueBody` (Kotlin lambdas: statements are direct children), FunctionRule `meta` / `signature` / `also`, ClassRule
`meta`, DeclarationRule `alsoLocal`, FieldRef for `members` and CallRule `args` / `block`. See `spec.ts` for each.

### Dispatch edges (D25, `src/resolve/dispatch.ts`)

After resolution, one pass over the whole graph adds `calls` edges from a base method to each method that overrides it
(`meta.dispatch = "override"`, always `probable`, never into or out of a wall). Nothing is written per language; a new
language gets them when its spec reports:

- heritage (`classes[..].heritage`), so the class has `inherits` edges to project classes, and `classKind`
  (`interface`, `trait`, `class`, ...) so the reason says "implements" or "extends";
- methods as children of their class (or, when declared outside the class body, with the class's qualified name as owner);
- `meta.static` on static methods and `meta.macro` on macros (they never dispatch); constructors are recognised by name
  (`constructor`, `__init__`, `initialize`, `__construct`, `init`, `new`) or by matching the class name;
- for languages where only virtual methods dispatch (today C++ and C#), `meta.virtual` / `meta.override` /
  `meta.abstract`; to opt in, add the language to `needsVirtual` in `dispatch.ts`;
- `meta.overloads` for overload sets (the edge reason then says the signatures were not matched).

Rust trait methods dispatch only from `impl Trait for T` (`meta.traitImpl`); Go uses method-set matching against project
interfaces. Tests: `tests/workflows/dispatch.test.ts`.

## 4. Confidence rules (fixed product rules — the resolver applies them; your spec only reports syntax)

- `certain` only when syntax alone determines the target: a bare-name call to a same-file definition not shadowed by
  a parameter/local; a name bound by an explicit import resolving to one project file that defines/exports it
  (named re-exports are followed); `this.m()` where the class body defines `m`.
- `probable`, always with a reason: through a declared type (annotation or `new T()`), "an override may run instead";
  a method found only in a base class; `super.m()`; star re-exports; a name defined but not seen exported; a unique
  project definition for an otherwise unknown bare name (per `uniqueNameFallback`); conditional or dynamic imports.
- `unknown` with raw text and reason: untyped receivers, computed callees, several candidates, reassigned names,
  unresolvable imports.
- External packages are walls; one edge per unit to a wall, never per call, never unknown. Builtins skipped and counted.
- **Never emit certain from a name match alone.** When unsure, report the reference as `dynamic` or `localHead`
  rather than inventing a target.

## 5. Checklist

1. Spec file `src/adapters/generic/languages/<lang>.ts`; one line in `languages/index.ts`.
2. Strategy, if missing (§3).
3. Fixture `tests/fixtures/f<N>_<lang>/`: classes + inheritance, free functions, methods, a typed receiver, a
   same-file call, cross-file calls through each import form, a re-export if the language has them, an external
   package (wall), stdlib calls (skipped), annotations/decorators with string arguments, a callback passed by name.
   **Before generating the golden, write down the edges you expect by reading the source**, then compare.
4. Tripwire `tests/fixtures/f<N>_<lang>_tripwire/`: untyped receivers, computed members, a parameter shadowing a
   module-level function, a reassigned function, dynamic/reflective calls (`Method.invoke`, `send`, `call_user_func`,
   `getattr`-likes), a call on a call result. The test passes only if no call edge is `certain` except ones you list
   explicitly as syntax-determined.
5. Tests in a new `tests/workflows/<lang>.test.ts`, modelled on `tests/workflows/generic.test.ts`: golden, a
   hand-written list of the important edges with confidences, tripwire, a cross-file impact query with the dependent
   set written by hand, adapter-level checks of `literalArgs` on annotations. Declare `spec.arguments` and add a case to
   `tests/workflows/generic-args.test.ts` (keywords, a dyn string, a list, a receiver built in the file).
6. Add the fixture names to the generic-fixture loop in `tests/invariants/data-honesty.test.ts` and one to the
   no-network test.
7. Goldens: `SKEIN_WRITE_EXPECTED=1 npx vitest run tests/workflows/<lang>.test.ts`, run twice, review every line.
   Existing goldens (F1, F2, F9, F11, F12, F13) must stay byte-identical.
8. Real code: index a real project of that language into a scratch index (`SKEIN_INDEX_DIR` or `indexFile`), sample
   15 edges across the three confidences, verify each against the source, fix, repeat until a fresh sample is clean.
9. `npm run typecheck` and `npm test` green.
