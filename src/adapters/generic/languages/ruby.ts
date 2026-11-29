import type { SyntaxNode } from "../../grammar.js";
import { ifRule } from "../body.js";
import type { Declared, Heritage, HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * Ruby for the generic tier. Grammar: tree-sitter-ruby.
 *
 * What the syntax states and this spec reports:
 *  - classes and modules (namespaces nest: `module A; class B` → A.B), `class A::B`, superclass (`extends`),
 *    `include` / `extend` / `prepend` of constants in the body (`implements`: mixins), reopened classes (one node per file),
 *    `def x` (instance method), `def self.x` and `class << self` (meta.static), blocks / procs / lambdas (part of their unit).
 *  - requires: `require_relative "x"` (relative path), `require "x"` and `load "x"` (load path: style "dynamic", resolved
 *    later only when a project file provably provides it), `autoload :C, "x"`.
 *  - calls: `recv.m(...)` (split callee), `Foo.new` (construct), `super` / `super(...)`, and bare names: a lone
 *    `foo` that is not a known local is reported as an `implicit` call (the resolver never makes it certain).
 *  - `@x` is read as `self.x`, so `@svc = Svc.new` types the field.
 *  - `if __FILE__ == $0` marks the file's module code as an entry point.
 * Name resolution (constants, self-calls, mixins, reopening) is in src/resolve/dynamic/ruby.ts.
 */

export const RUBY_BUILTINS: ReadonlySet<string> = new Set((
  // Kernel / Module methods called without a receiver
  "puts print p pp printf sprintf format putc gets require require_relative load raise fail loop lambda proc catch throw " +
  "attr attr_reader attr_writer attr_accessor include extend prepend private public protected private_constant public_constant module_function " +
  "private_class_method public_class_method alias_method remove_method undef_method using refine " +
  "block_given? binding caller caller_locations exit exit! abort at_exit sleep rand srand Integer Float String Array Hash Rational Complex " +
  "freeze frozen? dup clone tap then yield_self itself is_a? kind_of? instance_of? respond_to? nil? equal? eql? hash object_id class " +
  "instance_variable_set instance_variable_defined? instance_variables frozen inspect to_s to_str to_a to_h to_i to_f to_sym " +
  "warn system spawn fork trap open select format_message __method__ __dir__ __callee__ lazy autoload? new allocate superclass ancestors " +
  "instance_methods method_defined? const_defined? name raise_error then pp_object chomp chop gsub sub " +
  // core constants (classes and modules of the language itself)
  "Object BasicObject Module Class Kernel Comparable Enumerable Enumerator String Symbol Integer Float Numeric Rational Complex Array Hash Range " +
  "NilClass TrueClass FalseClass Proc Method UnboundMethod Struct Time Random IO File Dir FileTest ObjectSpace GC Signal Process Thread Mutex Queue " +
  "ConditionVariable Fiber Exception StandardError RuntimeError ArgumentError TypeError NameError NoMethodError KeyError IndexError StopIteration " +
  "RangeError FloatDomainError ZeroDivisionError IOError EOFError SystemExit Interrupt SignalException ScriptError LoadError NotImplementedError " +
  "SecurityError SystemCallError Errno FrozenError LocalJumpError FiberError ThreadError RegexpError EncodingError Encoding Regexp MatchData " +
  "Math Marshal Warning Data Ractor ENV ARGV ARGF STDIN STDOUT STDERR DATA RUBY_VERSION RUBY_PLATFORM TOPLEVEL_BINDING __FILE__ __LINE__ __ENCODING__"
).split(" "));

/** Methods that dispatch by a name or code chosen at runtime: never linked, always unknown with a reason. */
export const RUBY_DYNAMIC_DISPATCH: ReadonlySet<string> = new Set(["send", "__send__", "public_send", "method", "instance_method", "define_method",
  "define_singleton_method", "method_missing", "instance_variable_get", "const_get", "const_set", "eval", "instance_eval", "class_eval", "module_eval",
  "instance_exec", "class_exec", "module_exec", "public_method", "singleton_method", "remove_const"]);

export function rubyStringValue(n: SyntaxNode): string | null {
  if (n.type === "simple_symbol") return n.text.slice(1);
  if (n.type === "hash_key_symbol") return n.text;
  if (n.type !== "string" && n.type !== "delimited_symbol" && n.type !== "bare_string" && n.type !== "bare_symbol") return null;
  let out = "";
  for (const c of n.namedChildren) {
    if (c.type === "string_content") out += c.text;
    else if (c.type === "escape_sequence") out += unescapeRuby(c.text);
    else return null; // interpolation: built at runtime
  }
  return out;
}
function unescapeRuby(s: string): string { const m: Record<string, string> = { "\\n": "\n", "\\t": "\t", "\\r": "\r", "\\'": "'", '\\"': '"', "\\\\": "\\", "\\/": "/" }; return m[s] ?? s.slice(1); }

/** `A::B::C` as a dotted name, or null when a part is computed (`::Foo` at the root is just Foo). */
function constPath(n: SyntaxNode): string | null {
  if (n.type === "constant" || n.type === "identifier") return n.text;
  if (n.type === "scope_resolution") {
    const nm = n.childForFieldName("name"); const sc = n.childForFieldName("scope");
    if (!nm) return null;
    if (!sc) return nm.text;
    const left = constPath(sc);
    return left ? `${left}.${nm.text}` : null;
  }
  return null;
}

function absConstPath(n: SyntaxNode): string | null {
  const nm = n.childForFieldName("name"); const sc = n.childForFieldName("scope");
  if (!nm) return null;
  if (!sc) return `::${nm.text}`;
  const left = sc.type === "scope_resolution" ? absConstPath(sc) : sc.type === "constant" ? sc.text : null;
  return left ? `${left}.${nm.text}` : null;
}

function rubyParameters(fn: SyntaxNode, h: SpecHelpers): Declared[] {
  const ps = h.field(fn, "parameters");
  if (!ps) return [];
  const out: Declared[] = [];
  const add = (x: SyntaxNode | null) => { if (x && x.type === "identifier") out.push({ name: x.text, type: null, node: x }); };
  const visit = (c: SyntaxNode) => {
    if (c.type === "identifier") add(c);
    else if (c.type === "destructured_parameter") for (const d of c.namedChildren) visit(d);
    else add(c.childForFieldName("name"));
  };
  for (const c of ps.namedChildren) visit(c);
  // block-local variables: |a; b|
  return out;
}

/** Superclass and the constants mixed in with include / extend / prepend directly in the class body. */
function rubyHeritage(n: SyntaxNode): Heritage[] {
  const out: Heritage[] = [];
  const sup = n.childForFieldName("superclass");
  const base = sup?.namedChildren[0];
  if (base) out.push({ node: base, relation: "extends" });
  const body = n.childForFieldName("body");
  for (const c of body?.namedChildren ?? []) {
    if (c.type !== "call" || c.childForFieldName("receiver")) continue;
    const m = c.childForFieldName("method")?.text;
    if (m !== "include" && m !== "extend" && m !== "prepend") continue;
    for (const a of c.childForFieldName("arguments")?.namedChildren ?? []) if (a.type === "constant" || a.type === "scope_resolution") out.push({ node: a, relation: "implements" });
  }
  return out;
}

function inSingletonClass(n: SyntaxNode): boolean {
  for (let p = n.parent; p; p = p.parent) {
    if (p.type === "singleton_class") return true;
    if (p.type === "class" || p.type === "module" || p.type === "method" || p.type === "singleton_method") return false;
  }
  return false;
}

const SKIP_BARE = new Set(["it", "_1", "_2", "_3", "_4", "_5", "_6", "_7", "_8", "_9", "__method__", "__dir__", "binding", "block_given?"]);

/** `require`, `require_relative`, `load`, `autoload`, mixins, `super(...)`, and implicit calls through a bare receiver. */
function callHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const recv = h.field(n, "receiver");
  const mNode = h.field(n, "method");
  const args = h.field(n, "arguments");
  const block = h.field(n, "block");
  if (!mNode) return "continue";
  if (mNode.type === "super") {
    reportSuper(n, h, args);
    if (args) h.walk(args);
    if (block) h.walk(block);
    return "handled";
  }
  if (!recv) {
    const m = mNode.text;
    const first = args?.namedChildren[0] ?? null;
    if (m === "require" || m === "require_relative" || m === "load") {
      const mod = first ? rubyStringValue(first) : null;
      if (mod === null) { h.addImport({ module: "?", names: null, style: "dynamic", node: n, reason: `${m} with a module name computed at runtime` }); return args ? { visit: [args] } : "handled"; }
      if (m === "require_relative") h.addImport({ module: mod, names: null, style: "import", node: n, relativeLevel: 1 });
      else h.addImport({ module: mod, names: null, style: "dynamic", node: n, reason: m === "load" ? `load "${mod}" searches $LOAD_PATH and the working directory when it runs` : `require "${mod}" is found through $LOAD_PATH, which is set at runtime` });
      return "handled";
    }
    if (m === "autoload" && args && args.namedChildren.length === 2) {
      const mod = rubyStringValue(args.namedChildren[1]!);
      if (mod !== null) h.addImport({ module: mod, names: null, style: "dynamic", node: n, reason: `autoload "${mod}" is loaded through $LOAD_PATH when the constant is first used` });
      return "handled";
    }
    if ((m === "include" || m === "extend" || m === "prepend") && h.owner !== "<module>" && args?.namedChildren.every((a) => a.type === "constant" || a.type === "scope_resolution")) {
      // reported as inherit references by the class heritage rule; `extend` is also recorded (its methods become class methods)
      if (m === "extend") h.addReference({ target: "extend", node: n, literalArgs: args.namedChildren.map((a) => constPath(a) ?? a.text) });
      return "handled";
    }
    if (m === "helpers" && block && h.owner === "<module>") {
      // Sinatra `helpers do def x ... end end`: the defs become methods callable from every route block
      h.addReference({ target: "helpers", node: n });
      const body = block.childForFieldName("body");
      for (const st of body?.namedChildren ?? []) {
        const nm = st.type === "method" ? st.childForFieldName("name")?.text : null;
        if (nm) h.defineFunction(nm, st); else h.walk(st);
      }
      if (args) h.walk(args);
      return "handled";
    }
  } else if (recv.type === "identifier" && !h.isLocal(recv.text) && !SKIP_BARE.has(recv.text)) {
    // `items.each` where `items` is not a local: `items` is itself a method call on self
    h.addReference({ target: recv.text, node: recv, implicit: true });
  }
  return "continue";
}

function reportSuper(n: SyntaxNode, h: SpecHelpers, _args: SyntaxNode | null): void {
  const owner = h.owner;
  const method = owner === "<module>" ? null : owner.split(".").pop()!;
  if (!method) { h.addReference({ target: "super", node: n, dynamic: true }); return; }
  h.addReference({ target: `super.${method}`, node: n, receiver: "super" });
}

/** A lone identifier that is not a local: Ruby parses it as a method call on self. */
function identifierHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const name = n.text;
  if (h.isLocal(name) || SKIP_BARE.has(name)) return "continue";
  const p = n.parent;
  if (p && (p.type === "alias" || p.type === "undef" || p.type === "keyword_parameter" || p.type === "optional_parameter")) return "continue";
  h.addReference({ target: name, node: n, implicit: true });
  return "handled";
}

/** `Point = Struct.new(...)`, `VERSION = "1"`: a constant whose value is decided at runtime. Recorded so it is never mistaken for a gem. */
function assignmentHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const left = h.field(n, "left");
  if (left?.type === "constant") {
    const owner = h.owner;
    h.exportName(owner === "<module>" ? left.text : `${owner}.${left.text}`, null);
  }
  return "continue";
}

function ifHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const c = h.field(n, "condition");
  if (c && h.owner === "<module>" && /^__FILE__\s*==\s*(\$0|\$PROGRAM_NAME)$|^(\$0|\$PROGRAM_NAME)\s*==\s*__FILE__$/.test(c.text.trim())) h.markEntryPoint("ruby __FILE__ == $0 guard");
  return "continue";
}

const LOCAL_LEFT = new Set(["identifier", "left_assignment_list", "destructured_left_assignment", "rest_assignment"]);

export const ruby: LanguageSpec = {
  language: "ruby",
  grammar: "ruby",
  family: ["ruby"],

  classes: {
    class: { classKind: "class", name: (n) => { const nm = n.childForFieldName("name"); return nm ? constPath(nm) : null; }, heritage: rubyHeritage },
    module: { classKind: "module", name: (n) => { const nm = n.childForFieldName("name"); return nm ? constPath(nm) : null; }, heritage: rubyHeritage },
  },
  functions: {
    method: { emptyBodyOk: true, modifiers: (n) => ({ static: inSingletonClass(n) }) },
    singleton_method: { emptyBodyOk: true, modifiers: (n) => ({ static: n.childForFieldName("object")?.type === "self" }) },
  },
  functionValues: ["block", "do_block", "lambda"],
  declarations: {
    assignment: { name: "left", value: "right", localOnly: true, onlyIf: (n) => LOCAL_LEFT.has(n.childForFieldName("left")?.type ?? "") },
    operator_assignment: { name: "left", value: "right", localOnly: true, onlyIf: (n) => n.childForFieldName("left")?.type === "identifier" },
    for: { name: "pattern", localOnly: true },
    exception_variable: { name: (n) => n.namedChildren[0] ?? null, localOnly: true },
  },
  objectLiteral: { types: ["hash"], pair: "pair", key: "key", value: "value" },
  parameters: rubyParameters,
  patterns: { names: ["identifier"], skipFields: ["receiver", "method", "arguments", "object", "index"] },
  assignments: {
    assignment: { left: "left", right: "right" },
    operator_assignment: { left: "left", right: "right" },
  },
  typeName: () => null,
  blocks: ["begin", "block_body", "body_statement"],
  skip: ["comment", "integer", "float", "simple_symbol", "hash_key_symbol", "true", "false", "nil", "regex", "heredoc_body", "character", "alias", "undef", "uninterpreted", "self", "global_variable", "class_variable", "string_content", "escape_sequence"],

  calls: {
    call: { receiver: "receiver", method: "method", args: "arguments", block: "block", constructMethod: "new" },
  },
  identifiers: ["identifier", "constant", "scope_resolution"],
  // `A::B` → "A.B"; `::Foo` (top-level constant) → "::Foo"; a computed scope (`obj::X`) keeps its text and resolves as unknown
  nameOf: (n) => (n.type === "scope_resolution" ? absConstPath(n) : null),
  members: { scope_resolution: { object: "scope", property: "name" } },
  transparent: ["parenthesized_statements", "block_argument"],
  receivers: { self: "self" },
  selfFields: { instance_variable: (n) => n.text.slice(1) || null },
  valueTypes: ["constant", "scope_resolution"],
  stringValue: (n) => rubyStringValue(n),
  // Level 3 (docs/level3.md): control flow inside a unit; locals are method-scoped (blocks do not open a new scope here)
  body: {
    blockScoped: false,
    assignDeclares: true,
    closureWrites: true,
    // `obj.size` calls method `size`: never a read of a local named size
    nonVariableFields: { call: ["method"] },
    blocks: ["then", "do", "else", "ensure"],
    flow: {
      if: ifRule("condition", "consequence", "alternative"),
      unless: ifRule("condition", "consequence", "alternative", "unless"),
      elsif: ifRule("condition", "consequence", "alternative", "else-if"),
      if_modifier: ifRule("condition", "body", null),
      unless_modifier: ifRule("condition", "body", null, "unless"),
      while: { kind: "loop", form: "while", body: "body" },
      until: { kind: "loop", form: "until", body: "body" },
      while_modifier: { kind: "loop", form: "while", body: "body" },
      until_modifier: { kind: "loop", form: "until", body: "body" },
      for: { kind: "loop", form: "for", body: "body" },
      case: { kind: "branch", form: "case", condition: "value", arms: (n) => n.namedChildren.filter((c) => c.type === "when" || c.type === "else" || c.type === "in_clause").map((c) => (c.type === "else"
        ? { label: "else", body: c.namedChildren.filter((x) => !/comment/.test(x.type)) }
        : { label: `case ${c.namedChildren.filter((x) => x.type === "pattern" || x.type !== "then").map((x) => x.text).join(", ").split("\n")[0]!.slice(0, 40)}`, body: c.childForFieldName("body") })) },
      begin: { kind: "try", body: (n) => n.namedChildren.filter((c) => c.type !== "rescue" && c.type !== "else" && c.type !== "ensure" && !/comment/.test(c.type)), finally: (n) => n.namedChildren.find((c) => c.type === "ensure") ?? null,
        handlers: (n) => n.namedChildren.filter((c) => c.type === "rescue").map((c) => ({ label: "catch", body: c.childForFieldName("body"), binds: c.childForFieldName("variable")?.namedChildren[0] ?? null })) },
      return: { kind: "exit", form: "return" },
      break: { kind: "exit", form: "break" },
      next: { kind: "exit", form: "continue" },
      redo: { kind: "exit", form: "continue" },
      retry: { kind: "exit", form: "continue" },
      yield: { kind: "exit", form: "yield" },
      comment: { kind: "ignore" },
    },
    declares: { for: (n) => { const p = n.childForFieldName("pattern"); return p ? { names: p.type === "identifier" ? [p] : p.descendantsOfType("identifier"), form: "for", value: n.childForFieldName("value") } : null; } },
  },
  // bridge detection (RawReference.args): `key: value` pairs in an argument list are keywords; `{...}` hashes are entries
  arguments: { items: { pair: { key: "key", value: "value" } }, spread: ["splat_argument", "hash_splat_argument", "block_argument"], lists: ["array"], concat: ["+"],
    dynString: (n) => /^(string|symbol|delimited_symbol|subshell)$/.test(n.type) && n.namedChildren.some((c) => c.type === "interpolation"), formatCallees: /(^|\.)(format|sprintf)$/ },
  conditionals: ["if", "unless", "if_modifier", "unless_modifier", "while", "until", "while_modifier", "until_modifier", "for", "case", "case_match", "when", "in_clause", "else", "elsif", "begin", "rescue", "ensure", "rescue_modifier", "conditional"],
  hooks: {
    call: callHook,
    super: (n, h) => { reportSuper(n, h, null); return "handled"; },
    identifier: identifierHook,
    assignment: assignmentHook,
    if: ifHook,
  },
  exportsMode: "all-top-level",

  builtins: RUBY_BUILTINS,
  builtinTypes: new Set(),
  resolve: {
    strategy: "module-path",
    extensions: [".rb"],
    stdlibWall: { key: "ruby-stdlib", name: "Ruby standard library" },
    uniqueNameFallback: "always",
  },
};
