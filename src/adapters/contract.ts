import type { Language, NodeKind } from "../domain/kinds.js";

/**
 * Adapter contract (D17, docs/adapter-contract.md).
 * An adapter parses ONE file and reports what it sees. It never reads another file,
 * never touches the store, and never resolves names. A test enforces its imports.
 */

export interface LocalNode {
  kind: Exclude<NodeKind, "folder" | "file" | "library_wall">;
  name: string;
  /** Dotted path inside the file, e.g. "Robot.move". Module-level code is "<module>". */
  qualifiedName: string;
  startLine: number;
  endLine: number;
  parentQualifiedName: string | null;
  meta?: Record<string, unknown>;
}

export type ImportStyle = "import" | "from" | "star" | "include_local" | "include_system" | "dynamic";

export interface RawImport {
  /** Module as written: "os.path", ".sibling", "stdio.h". Relative dots are stripped into relativeLevel. */
  module: string;
  /** Names imported from the module; null means the module itself; ["*"] for star. */
  names: string[] | null;
  /** Local alias → original, for `import numpy as np` or `from x import y as z`. */
  aliases: Record<string, string>;
  relativeLevel: number;
  style: ImportStyle;
  line: number;
  /** Inside try/except ImportError, #ifdef, or an if block. EC-28, D15. */
  conditional: boolean;
  reason: string | null;
}

export type ReferenceKind = "call" | "inherit" | "read_global" | "write_global" | "decorate";

export interface RawReference {
  kind: ReferenceKind;
  /** Qualified name of the enclosing unit, or "<module>". */
  fromQualifiedName: string;
  /** The target as written: "helper", "self.move", "os.path.join", "Base". */
  target: string;
  line: number;
  /** Hints the resolver may use. */
  receiver: "self" | "cls" | "super" | null;
  /** True when the target is not a plain dotted name (getattr, subscript, call result). Resolver must mark unknown. */
  dynamic: boolean;
  /** True when the first segment of the target is a local variable or parameter of the enclosing unit (EC-31, EC-34). */
  localHead: boolean;
  /** String literals passed directly as arguments (positional and keyword), in order. Bridge detection matches on these (D7). */
  literalArgs?: string[];
  conditional: boolean;
  /**
   * Syntactic form of the reference, when it is not a plain call (absent = a direct call or a decorator).
   * - "value": the function is named as a value, not called here: a callback argument (`app.get("/x", handler)`,
   *   `items.map(format)`), a method reference (Java `this::run`), a Go function value. A real dependency: changing
   *   the function changes what this registration does. Resolved by the same rules as a call.
   * - "construct": `new Foo()` / constructor invocation; the target is the class.
   * - "jsx": `<Foo />` in JSX/TSX, where Foo is a capitalised component name. Resolved like a bare-name call.
   * The resolver copies it into the edge meta as `form`.
   */
  form?: "value" | "construct" | "jsx";
  /**
   * Opt-in (Ruby): a bare name with no receiver, arguments or parentheses. The parser reads it as a method call because
   * no local of that name was seen, but a local created another way (eval, binding) would make it a variable read.
   * The resolver never makes such a reference `certain`.
   */
  implicit?: boolean;
  /** Opt-in (Kotlin, spec.markClosures): the reference is inside an anonymous function value nested in its unit. */
  inClosure?: boolean;
  /**
   * Opt-in (bridge detection, src/bridges): the arguments of a call or decorator in source order, with their position and
   * shape, so a catalogue can say "the topic is argument 1" or "the prefix is keyword `url_prefix`". Resolvers ignore it.
   */
  args?: RawArg[];
  /**
   * Opt-in (bridge detection): when the target's head is a variable bound in this file to the result of one call
   * (`client = mqtt.Client()`, `const api = axios.create()`, `self.session = requests.Session()`), that call's callee as
   * written ("mqtt.Client"). Lets a generic `publish`/`get` be tied to the library that made its receiver. Resolvers ignore it.
   */
  recvInit?: string;
  /**
   * Opt-in, with form "value": the name passed is a variable of this file (`app.use("/api", usersRouter)`), so it usually
   * holds data (a router, a config object, a topic). Resolvers link it only when it resolves to a function, method or
   * class, and never report it as unknown.
   */
  valueOfVariable?: true;
}

/**
 * One argument of a call or decorator (RawReference.args). Positional arguments have no `key`. At most one of the value
 * fields is set; an argument of any other shape is `{}` (or `{ key }`), kept so positions stay right.
 */
export interface RawArg {
  /** Keyword argument name (`url_prefix=`), named argument, or object-literal key for members of `entries`. */
  key?: string;
  /** A string literal (no interpolation). */
  str?: string;
  /** A plain or dotted name passed as the argument (`views.detail`, `router`, `TOPIC`). */
  name?: string;
  /** With `name`: the literal string the name is bound to in this file (a constant assigned exactly once), and where. */
  constStr?: string;
  constLine?: number;
  /** A string built at runtime (f-string, template with substitutions, concatenation or formatting with a variable): the source text, truncated to 120 characters. */
  dyn?: string;
  /** A list/array/tuple whose items are all string literals (`methods=["GET", "POST"]`). */
  list?: string[];
  /** An object / dict / map literal: its members as keyed args (one level). */
  entries?: RawArg[];
  /** A call passed as the argument (`include("blog.urls")`, `Views.as_view()`): its callee as written and its arguments (one level). */
  call?: { callee: string; args: RawArg[] };
  /** A function value written in place (lambda, arrow function, closure). */
  fn?: true;
}

export interface LocalFailure {
  severity: "skipped" | "failed";
  reason: string;
  line: number | null;
}

export interface AdapterResult {
  language: Language;
  nodes: LocalNode[];
  imports: RawImport[];
  references: RawReference[];
  /** Names this file defines at module level, usable by other files: functions, classes, globals, re-exported imports. */
  exports: string[];
  failures: LocalFailure[];
  lineCount: number;
  /** Header comment of the file, as written (src/adapters/docs.ts). */
  fileDoc?: string;
}

export interface Adapter {
  readonly language: Language;
  /** Load grammar. Idempotent. */
  init(): Promise<void>;
  parse(relPath: string, text: string): AdapterResult;
  /**
   * Opt-in, Level 3 (docs/level3.md): the inside of the unit spanning startLine..endLine (a function, a method, or
   * "<module>" for module code) — parameters, locals, steps in order and how control flows between them, and which
   * steps read or write which local. One file in, nothing resolved (D17). Null when the unit cannot be found.
   */
  parseUnit?(relPath: string, text: string, startLine: number, endLine: number, qualifiedName: string): UnitBody | null;
}

/** Level 3 of one unit. `vars` and `steps` are referred to by index. Lines are 1-based, columns 0-based. */
export interface UnitBody {
  vars: { kind: "parameter" | "local"; name: string; line: number; col: number; endLine: number; meta: Record<string, unknown> }[];
  steps: { kind: "statement" | "branch" | "loop" | "exit"; label: string; line: number; col: number; endLine: number; endCol: number; meta: Record<string, unknown> }[];
  /** Control flow in syntactic order. `from` -1 is the unit itself (the entry; label "start"). */
  flows: { from: number; to: number; label: string }[];
  /** [step index, var index] pairs. */
  reads: [number, number][];
  writes: [number, number][];
  /** Sentences for coverage: syntax errors in the unit, constructs not modelled. */
  limitations: string[];
}

export function emptyResult(language: Language, lineCount: number): AdapterResult {
  return { language, nodes: [], imports: [], references: [], exports: [], failures: [], lineCount };
}
