import type { Language } from "../../domain/kinds.js";
import type { SyntaxNode } from "../grammar.js";
import type { ImportStyle } from "../contract.js";
import type { BodySpec } from "./body.js";

/**
 * Declarative description of one language for the generic tier (D23).
 *
 * A language is one file under `languages/` exporting a `LanguageSpec`, plus one line in `languages/index.ts`.
 * The generic adapter (`index.ts`) walks the tree-sitter tree and asks the spec what each node type means.
 * Everything here is keyed by tree-sitter node types and field names of that language's grammar; dump a sample
 * with `node scripts/dump-tree.mjs <grammar> <file>` to see them. See docs/adding-a-language.md.
 *
 * Hooks receive a `SpecHelpers` object; they never see the adapter's internals and never read other files.
 */

/** A name a declaration or parameter introduces, with the type the syntax states for it, if any. */
export interface Declared {
  name: string;
  /** Normalised declared type name ("Service", "ns.Service"), or null when the syntax states none. */
  type: string | null;
  /** True when the parameter also declares a field of the enclosing class (TS `constructor(private dep: Dep)`, Kotlin `class A(val x: X)`). */
  field?: boolean;
  /** The node naming it, for line numbers. */
  node: SyntaxNode;
}

export interface Heritage {
  /** The node naming the base: an identifier or a dotted/member/scoped name. Anything else is reported as dynamic. */
  node: SyntaxNode;
  relation: "extends" | "implements";
}

export interface ClassRule {
  /** What the class node is called in meta.classKind: "class", "interface", "enum", "struct", "trait", "object", "type", ... */
  classKind: string;
  /** Field holding the name (default "name"), or a hook. Return null for an anonymous class (it is then not a node). */
  name?: string | ((n: SyntaxNode, h: SpecHelpers) => string | null);
  /** Field holding the member list (default "body"). Members are walked with this class as owner: function rules become methods. Opt-in: a function (Zig `struct { ... }` has no body field: return the node itself). */
  body?: FieldRef;
  /** Base classes / implemented interfaces. Each becomes an `inherit` reference. */
  heritage?: (n: SyntaxNode, h: SpecHelpers) => Heritage[];
  /** Opt-in: extra meta for the class node (C# `partial`). */
  meta?: (n: SyntaxNode, h: SpecHelpers) => Record<string, unknown> | null;
}

export interface FunctionRule {
  /** Field holding the name (default "name"), or a hook. Null → anonymous: walked as part of the enclosing unit. */
  name?: string | ((n: SyntaxNode, h: SpecHelpers) => string | null);
  /** Field holding the parameter list (default "parameters"); passed to `spec.parameters`. */
  params?: string;
  /** Field holding the body (default "body"). Absent body → a signature (interface/abstract method): meta.abstract. Opt-in: a function (Zig `test "x" { }` has no body field). */
  body?: FieldRef;
  /** Field holding the declared return type. */
  returns?: string;
  /**
   * True for node types that only define a unit inside a class body (JS `method_definition`). Elsewhere (e.g. inside an
   * object literal in a function) they are walked as anonymous functions.
   */
  memberOnly?: boolean;
  /** Class this function is a method of when that is stated outside a class body: Go `func (r *T) M()`. Return the class name. */
  owner?: (n: SyntaxNode, h: SpecHelpers) => string | null;
  /** Flags read from modifiers: static, async, abstract. `local` (opt-in, Lua `local function`): meta.local, the definition is private to its file. */
  modifiers?: (n: SyntaxNode, h: SpecHelpers) => { static?: boolean; async?: boolean; abstract?: boolean; local?: boolean };
  /** Opt-in: a missing body is an empty definition, not an abstract signature (Ruby `def x; end`). */
  emptyBodyOk?: boolean;
  /** Opt-in: extra meta for the node (entryPoint, macro, receiverType of a Kotlin extension function, virtual, override). */
  meta?: (n: SyntaxNode, h: SpecHelpers) => Record<string, unknown> | null;
  /**
   * Opt-in (overloading languages): the parameter-type signature of this definition. Definitions sharing a qualified
   * name with different signatures are an overload set: the node gets meta.overloads (count). A body-less declaration
   * followed by its definition with the same signature (C++ header-style) is one node located at the definition.
   */
  signature?: (n: SyntaxNode, h: SpecHelpers) => string | null;
  /** Opt-in: further child nodes walked in the function's own scope (C++ member initialiser lists). */
  also?: (n: SyntaxNode, h: SpecHelpers) => SyntaxNode[];
}

/** Opt-in: a child found by a function instead of a field name (grammars whose declarations carry no fields, e.g. Lua). */
export type FieldRef = string | ((n: SyntaxNode) => SyntaxNode | null);

export interface DeclarationRule {
  /** Field holding the declared name or a destructuring pattern (expanded with `patterns`). */
  name: FieldRef;
  /** Field holding a declared type, normalised with `spec.typeName`. */
  type?: FieldRef;
  /** Field holding the initialiser. A function value makes a function unit; a `new Foo()` value types the name as Foo. */
  value?: FieldRef;
  /**
   * Opt-in: the node is a declaration only when this holds; otherwise it is handled as an assignment (`spec.assignments`).
   * Ruby/PHP `assignment` binds a local when the left side is a plain name, and is a field write when it is `@x` / `$this->x`.
   */
  onlyIf?: (n: SyntaxNode, h: SpecHelpers) => boolean;
  /** True when the binding cannot be reassigned (JS `const`, Kotlin `val`). Only constant bindings to functions become nested units. */
  isConst?: (n: SyntaxNode, h: SpecHelpers) => boolean;
  /** True for class-body field declarations: inside a class they record meta.fieldTypes (or a method when the value is a function). */
  field?: boolean;
  /** Always a local, never a global or unit: loop variables, catch parameters. All other children are walked normally. */
  localOnly?: boolean;
  /** Opt-in, with `field`: the same node type also declares locals inside functions (Kotlin `property_declaration`, C# `variable_declaration`). */
  alsoLocal?: boolean;
}

export interface CallRule {
  /** Field holding the callee expression (JS `call_expression.function`, C# `invocation_expression.function`). */
  callee?: string;
  /**
   * Split callee, for grammars that store the receiver and the method name in two fields instead of one expression:
   * Java `method_invocation` { object, name }, Ruby `call` { receiver, method }, PHP `member_call_expression` { object, name }.
   * The target is the receiver's dotted path plus the name; no receiver means a bare-name call.
   */
  receiver?: string;
  method?: string;
  /** Field holding the argument list. */
  args?: FieldRef;
  /** Constructor invocation (`new Foo()`, Java `object_creation_expression` with callee "type"): form "construct", target is the class. */
  construct?: boolean;
  /** Opt-in: field holding a block passed with the call (Ruby `call.block`); it is walked like an argument. */
  block?: FieldRef;
  /** Opt-in: when the callee has no field, the first named child of one of these types is the callee (PHP `object_creation_expression`). */
  calleeChild?: string[];
  /** Opt-in: a split-callee call with this method name constructs its receiver (Ruby `Foo.new`): form "construct", target is the receiver. */
  constructMethod?: string;
}

/** What a hook did with a node. */
export type HookResult =
  | "handled"                                   // fully processed by the hook; the adapter does not descend
  | "continue"                                  // process the node normally as if no hook existed
  | { visit: SyntaxNode[]; exported?: boolean | "default" }; // process only these children; `exported` marks definitions found directly in them

/** The import strategies the generic resolver knows. Implementations live in src/resolve/generic-imports.ts. */
export type ImportStrategyId =
  | "relative-path"      // JS/TS: './x', '../y', tsconfig paths/baseUrl, index files, node_modules wall
  | "package-directory"  // Java/Kotlin/Scala/C#: `import a.b.C` → a/b/C.java under a source root (extension point)
  | "directory-package"  // Go: import path → every file of one directory (extension point)
  | "module-path"        // Rust/Ruby/PHP/Lua/Zig: module path → one file (extension point)
  | "include";           // C++: #include "x.h" → header lookup shared with resolve/c.ts (extension point)

export interface ResolveSpec {
  strategy: ImportStrategyId;
  /** Extensions probed for an import without one, in order. */
  extensions?: string[];
  /** File names tried inside a directory import, without extension ("index"). */
  indexFiles?: string[];
  /** Config files consulted for path aliases (tsconfig.json, jsconfig.json). */
  configFiles?: string[];
  /** Standard-library / runtime modules: imports of these go to the stdlib wall. */
  stdlibModules?: ReadonlySet<string>;
  /** Synthetic wall for the standard library: key (e.g. "node-builtins") and display name. */
  stdlibWall?: { key: string; name: string };
  /**
   * When a bare name has no definition or import in the file, may a unique definition elsewhere in the project be used
   * (as `probable`)? "always" (C-like global namespaces), "scripts-only" (only in files with no imports: JS browser scripts), "never".
   */
  uniqueNameFallback: "always" | "scripts-only" | "never";
}

export interface LanguageSpec {
  language: Language;
  /** Grammar name passed to loadGrammar (a key of scripts/copy-grammars.mjs GRAMMARS). */
  grammar: string;
  /** Per-extension grammar override, e.g. { ".tsx": "tsx" }. */
  grammarByExtension?: Record<string, string>;
  /** Languages whose files this one imports from and shares definitions with (JS ↔ TS). Includes itself. */
  family: Language[];

  // ---- definitions ----
  classes: Record<string, ClassRule>;
  functions: Record<string, FunctionRule>;
  /** Anonymous function expressions (arrow functions, lambdas). Bound to a name by a declaration they become a unit. */
  functionValues: string[];
  /** Anonymous class expressions (`const A = class {}`). */
  classValues?: string[];
  /** Function-value types that keep the enclosing `this` (JS arrow functions). Every other function rebinds it. */
  lexicalThis?: string[];
  /** Variable / field declarations. */
  declarations: Record<string, DeclarationRule>;
  /** Object literal shape, for top-level `const api = { get() {}, post: () => {} }` (units api.get, api.post) and literal args. */
  objectLiteral?: { types: string[]; pair: string; key: string; value: string; shorthand?: string };
  /** Parameters of a function or function value: names and declared types. */
  parameters: (fn: SyntaxNode, h: SpecHelpers) => Declared[];
  /** Destructuring patterns: node types that are a bound name, and fields never holding a binding (keys, defaults, types). */
  patterns: { names: string[]; skipFields: string[] };
  /** Assignment node types: `left` is the target. Used for reassignment tracking, global writes and `this.x = new T()` field types. */
  /** `multi` (opt-in, Lua `a, b = ...`): the left side is a list; every name it binds counts as reassigned. */
  assignments: Record<string, { left: FieldRef; right?: FieldRef; multi?: boolean }>;
  /** Normalise a type node into a class name, or null when it is not one plain named type (unions, arrays, functions). */
  typeName: (typeNode: SyntaxNode, h: SpecHelpers) => string | null;
  /** Block node types: declarations inside them at module level are block-scoped locals, not globals. */
  blocks: string[];
  /** Node types never walked for references (type annotations, comments). */
  skip: string[];

  // ---- references ----
  calls: Record<string, CallRule>;
  /** Plain name node types in expressions. */
  identifiers: string[];
  /** Member access: node type → fields of the object and the member name. Also used for scoped paths (Rust a::b). */
  members: Record<string, { object: FieldRef; property: FieldRef }>;
  /** Wrappers a callee is looked through: parenthesised and non-null expressions. Field-less: first named child. */
  transparent?: string[];
  /** Receiver keywords by node type or identifier text: { this: "self", super: "super" }. */
  receivers: Record<string, "self" | "cls" | "super">;
  /** Literal text of a string node, or null when it is not a pure literal (interpolation). */
  stringValue: (n: SyntaxNode, h: SpecHelpers) => string | null;
  /** Node types whose contents run conditionally (if/try/switch/loops/preprocessor). Imports inside them are `probable`. */
  conditionals: string[];
  /** Decorator / annotation nodes attached to a definition, and how to read one. */
  decorators?: {
    of: (def: SyntaxNode, h: SpecHelpers) => SyntaxNode[];
    /** The callee (name being applied) and its argument list, if any. */
    read: (deco: SyntaxNode, h: SpecHelpers) => { callee: SyntaxNode; args: SyntaxNode | null } | null;
    /** Node types of decorators, so loose ones (on fields, parameters) are reported from the enclosing unit. */
    types: string[];
  };
  /**
   * Method references that name a function as a value: Java/Kotlin `this::run`, `Foo::bar`, C++ `&Foo::bar`.
   * Return the receiver (null for none) and the name; reported as form "value" references like a callback name.
   */
  methodReferences?: Record<string, (n: SyntaxNode, h: SpecHelpers) => { object: SyntaxNode | null; name: SyntaxNode } | null>;
  /** JSX-style component references: element node types and the field naming the tag. Capitalised names only. */
  jsx?: { elements: string[]; name: string };
  /** Node-type hooks for imports and exports: run before any other rule for that node type. */
  hooks: Record<string, (n: SyntaxNode, h: SpecHelpers) => HookResult>;
  /** "explicit": only names passed to h.exportName are exported (JS/TS). "all-top-level": every top-level definition is. */
  exportsMode: "explicit" | "all-top-level";

  // ---- opt-in capabilities (absent = JavaScript behaviour) ----
  /** Named functions do not see the locals of enclosing scopes (Ruby `def` is a scope gate); definitions stay visible. */
  scopeGate?: boolean;
  /** Node types that name a field of the current object by themselves (Ruby `@x`): return the field name; read as `self.<name>`. */
  selfFields?: Record<string, (n: SyntaxNode) => string | null>;
  /** Normalise a field name before it is recorded in meta.fieldTypes (PHP: `$repo` → `repo`). */
  fieldKey?: (name: string) => string;
  /** When set, only these (unwrapped) argument node types can be a callback passed by name (Ruby: constants only; identifiers are calls). */
  valueTypes?: string[];
  /** Function and class definitions inside blocks and conditionals at module level are still module definitions (PHP, shell: definitions are global). */
  globalDefinitions?: boolean;
  /** The name a plain name node stands for, when the file states it (PHP: qualified by the file's `namespace` and `use` lines). Null keeps the text. */
  nameOf?: (n: SyntaxNode, h: SpecHelpers) => string | null;
  /**
   * Namespace blocks (C++ `namespace a { }`, C# `namespace A { }`): their body is module-level code. Top-level definitions
   * inside get meta.namespace; with `qualify` their qualified names are also prefixed (`a.f`, `a.C.m`).
   */
  namespaces?: Record<string, { name: (n: SyntaxNode, h: SpecHelpers) => string | null; body: FieldRef; qualify?: boolean }>;
  /** The package the whole file declares (Java `package a.b;`, Kotlin, Scala, C# file-scoped namespace): meta.namespace of its top-level nodes. */
  filePackage?: (root: SyntaxNode, h: SpecHelpers) => string | null;
  /**
   * Preprocessor conditionals (C/C++ `#if`, `#ifdef`, `#else`; D15): their contents are conditional but stay in the
   * enclosing scope (a function inside `#ifdef` is still a file-level function). `guard(n)` true = an include guard, not a condition.
   */
  preprocessor?: { types: string[]; guard?: (n: SyntaxNode) => boolean };
  /** Name wrappers looked through to the field naming the thing (C++ `template_function` → `name`: `f<int>` is `f`). */
  transparentFields?: Record<string, FieldRef>;
  /** A member's property may itself be a member node (C++ `a::b::c` nests to the right): the parts are concatenated. */
  scopedNames?: boolean;
  /** References inside anonymous function values get `inClosure` (Kotlin: a lambda may have a receiver that binds bare names). */
  markClosures?: boolean;
  /** Where a function value's body is (default: the field `body`). A function returning the node itself: its statements are its children (Kotlin `lambda_literal`). */
  functionValueBody?: FieldRef;
  /**
   * Text seen by the parser, for tokens the grammar cannot know (C++ export macros: `class FOO_EXPORT Name {`).
   * Must keep every offset and line: only replace characters with spaces.
   */
  prepareText?: (text: string) => string;
  /**
   * Opt-in (bridge detection): how call and decorator arguments are read into RawReference.args (RawArg, contract.ts).
   * Absent: no `args` for this language. Every field is optional; see docs/adding-a-language.md §Arguments.
   */
  arguments?: ArgumentsSpec;
  /**
   * Opt-in, Level 3 (docs/level3.md): control flow inside a unit. Variables come from the spec's own declarations,
   * assignments, parameters and patterns; nested functions/lambdas/classes are opaque statements.
   */
  body?: {
    /** Node type → branch / loop / try / exit / block / wrap / ignore, or a function of the node choosing one (see FlowRule in body.ts). */
    flow: BodySpec["flow"];
    /** Locals live in `{ }` blocks (JS let/const, C, Java, Go, Rust...) rather than in the whole function (Python, Ruby, PHP). */
    blockScoped: boolean;
    /** Assigning a plain name makes it a local (Ruby, PHP). */
    assignDeclares?: boolean;
    /** Extra statement-list node types, opaque node types, unscanned node types, declaration readers. */
    blocks?: string[];
    opaque?: string[];
    skip?: string[];
    declares?: BodySpec["declares"];
    /** Extra assignment-like node types (Go `inc_statement`): their left side is written. */
    assigns?: BodySpec["assigns"];
    nameOf?: (n: SyntaxNode) => string | null;
    /** Assigning an outer local inside a closure assigns it (Ruby blocks). */
    closureWrites?: boolean;
    /** Sentences always reported in coverage (what this language's Level 3 does not model). */
    limitations?: string[];
    /** The label a break/continue names, or a labelled statement / loop carries (default: BodyBuilder.labelOf). */
    labelOf?: BodySpec["labelOf"];
    /** A `let` in the same block shadows the old binding (Rust). */
    letShadows?: boolean;
    /** Fields whose name is never a variable (Ruby `call` → `method`). */
    nonVariableFields?: Record<string, string[]>;
  };
  /**
   * Opt-in: the callee text of an initialiser that builds a value, for RawReference.recvInit, when the call rules cannot see it
   * (a builder chain, a macro). Return null to fall back to the call rules (`new Foo()` → "Foo", `axios.create()` → "axios.create").
   */
  initCallee?: (value: SyntaxNode, h: SpecHelpers) => string | null;

  // ---- resolution ----
  /** Runtime globals and builtin functions: calls on them are skipped and counted (builtinCallsSkipped). */
  builtins: ReadonlySet<string>;
  /** Declared types that are language builtins (string, number, Array): calls through them are skipped and counted. */
  builtinTypes: ReadonlySet<string>;
  resolve: ResolveSpec;
}

/** How a language's call / decorator arguments become RawArg (spec.arguments). */
export interface ArgumentsSpec {
  /**
   * Nodes that wrap one argument, optionally naming it: Java `element_value_pair` { key, value }, Kotlin `value_argument`,
   * C# `argument` / `attribute_argument`, PHP `argument` { name }, Ruby `pair` directly in an argument list.
   * A present `key` makes a keyword argument (RawArg.key); otherwise the argument is positional.
   */
  items?: Record<string, { key?: FieldRef; value: FieldRef }>;
  /** Text of a keyword node (default: its string value, else its text without leading `:$@` and trailing `:=`). */
  keyText?: (k: SyntaxNode, h: SpecHelpers) => string | null;
  /** Spread / splat arguments: kept as `{}` so positions stay right. */
  spread?: string[];
  /** Array / list literal node types: RawArg.list when every item is a string literal (an item wrapped once is looked through). */
  lists?: string[];
  /** Per list type, the field holding its items when they are not direct children (Go `composite_literal` → `body`). */
  listItems?: Record<string, FieldRef>;
  /** Map literal node types besides spec.objectLiteral: RawArg.entries (one level; object keys are entries, never keywords). */
  maps?: { types: string[]; pair: string; key: FieldRef; value: FieldRef }[];
  /** True for a string built at runtime by interpolation (JS template with `${}`, Ruby `"#{x}"`, PHP `"$x"`, Kotlin `"$x"`): RawArg.dyn. */
  dynString?: (n: SyntaxNode, h: SpecHelpers) => boolean;
  /** Concatenation operator tokens (`+`, PHP `.`, Lua `..`): literal + literal is one `str`; with a non-literal side, `dyn`. */
  concat?: string[];
  /** Callees whose call formats a string at runtime (`String.format`, `fmt.Sprintf`, `sprintf`, `"x".format`): RawArg.dyn. */
  formatCallees?: RegExp;
  /** A bare name inside a method may be a field of its class (implicit `this`: Java, Kotlin, C#, C++): used for recvInit and constStr. */
  implicitFields?: boolean;
}

/** Helpers handed to hooks. Pure functions over the current file plus a few emitters. */
export interface SpecHelpers {
  readonly relPath: string;
  /** True inside a conditional construct, a function body, or a block (imports here are not unconditional module imports). */
  readonly conditional: boolean;
  /** True when the node is a statement directly at module level. */
  readonly atTop: boolean;
  field(n: SyntaxNode, name: string): SyntaxNode | null;
  /** Literal value of a string node per spec.stringValue. */
  str(n: SyntaxNode | null): string | null;
  line(n: SyntaxNode): number;
  /** Names bound by a pattern (identifier, destructuring). */
  patternNames(n: SyntaxNode): SyntaxNode[];
  /** Report an import. `module` is the specifier as written. names/aliases follow RawImport (aliases: local → original). */
  addImport(imp: { module: string; names: string[] | null; aliases?: Record<string, string>; style: ImportStyle; node: SyntaxNode; reason?: string | null | undefined; relativeLevel?: number; /** opt-in: overrides the position-derived flag (Go: a whole file under a build constraint; Rust: `use` in an inline module is not conditional unless `#[cfg]`) */ conditional?: boolean | undefined }): void;
  /** Record that `exported` is importable from this file and, when known, which local name (definition or import) it is. */
  exportName(exported: string, local: string | null): void;
  /** Declare a function unit whose name comes from context (CommonJS `exports.x = function () {}`), then walk it. `owner` (opt-in): the table/class it is a member of (Lua `M.f = function`). */
  defineFunction(name: string, fn: SyntaxNode, exportedAs?: string, owner?: { name: string; static?: boolean }): void;
  /** Walk a subtree for references from the current unit (e.g. the right side of an export assignment). */
  walk(n: SyntaxNode): void;
  // ---- opt-in, for grammars whose references the declarative rules cannot express (Ruby bare names, shell commands) ----
  /** Qualified name of the enclosing unit ("<module>" at module level). */
  readonly owner: string;
  /** True when `name` is a parameter or local variable visible here. */
  isLocal(name: string): boolean;
  /** Report a reference from the enclosing unit (or from `from`). localHead is computed unless given. */
  addReference(r: { kind?: "call" | "inherit" | "decorate" | "write_global"; target: string; node: SyntaxNode; receiver?: "self" | "cls" | "super" | null; dynamic?: boolean; localHead?: boolean; literalArgs?: string[]; form?: "value" | "construct"; implicit?: boolean; from?: string; /** opt-in: the argument nodes (a list node or the arguments themselves), read into RawReference.args per spec.arguments */ args?: SyntaxNode | SyntaxNode[] | null }): void;
  /** Mark this file's module code as a program entry point (`kind` names how, e.g. "shell script"). */
  markEntryPoint(kind: string): void;
}

/** Default parameter extraction helper shared by specs: every child of the list that binds names. */
export function textOf(n: SyntaxNode | null): string { return n ? n.text : ""; }
