import type { SyntaxNode } from "../../grammar.js";
import { ifRule, stmtsAfter, caseLabel, type FlowRule } from "../body.js";
import type { Declared, Heritage, HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * Go for the generic tier. Grammar: tree-sitter-go.
 *
 * What the syntax gives the resolver (src/resolve/strategies/go-packages.ts does the package-level resolution):
 *  - types (`type_spec`) are classes with meta.classKind struct / interface / type; struct embedding and interface
 *    embedding are `extends` heritage (promoted methods are resolved as `probable` through them);
 *  - methods (`func (s *Server) Run()`) are methods of their receiver type, wherever they are declared; the receiver is
 *    always the first entry of meta.params ("_" when unnamed) with its declared type in meta.types;
 *  - imports keep the path as written; the local name is the alias, or decided by the resolver (the real package name
 *    of a project package);
 *  - the package name (filePackage → meta.namespace of top-level nodes) and the file's build constraint (`//go:build`,
 *    `// +build`, `_test.go`, `_linux.go`, …) as meta.buildConstraint on every definition and as conditional imports;
 *  - package-level `var f = func…` is a global (any file of the package may reassign it), never a fixed function.
 *  - entry points: `func main` in package main, `func init`, and Test/Benchmark/Fuzz/Example functions in _test.go.
 */

export const GO_BUILTINS: ReadonlySet<string> = new Set((
  "append cap clear close complex copy delete imag len make max min new panic print println real recover " +
  "bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any comparable " +
  "iota nil true false"
).split(" "));

const GO_BUILTIN_TYPES: ReadonlySet<string> = new Set((
  "bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any comparable"
).split(" "));

const GOOS = new Set("aix android darwin dragonfly freebsd hurd illumos ios js linux nacl netbsd openbsd plan9 solaris wasip1 windows zos".split(" "));
const GOARCH = new Set("386 amd64 amd64p32 arm armbe arm64 arm64be loong64 mips mipsle mips64 mips64le mips64p32 mips64p32le ppc ppc64 ppc64le riscv riscv64 s390 s390x sparc sparc64 wasm".split(" "));

/** GOOS/GOARCH file-name suffixes and `_test.go`: why the file is compiled only sometimes, or null. */
export function goSuffixCondition(relPath: string): string | null {
  const reasons: string[] = [];
  const segs = relPath.slice(relPath.lastIndexOf("/") + 1).replace(/\.go$/, "").split("_");
  let test = false;
  if (segs.length > 1 && segs[segs.length - 1] === "test") { test = true; segs.pop(); }
  if (segs.length > 1) {
    const last = segs[segs.length - 1]!; const prev = segs.length > 2 ? segs[segs.length - 2]! : "";
    if (GOARCH.has(last) && GOOS.has(prev)) reasons.push(`file name suffix _${prev}_${last}`);
    else if (GOOS.has(last) || GOARCH.has(last)) reasons.push(`file name suffix _${last}`);
  }
  void test; // a _test.go file is not conditional compilation: see goFileCondition
  return reasons.length ? reasons.join(" and ") : null;
}

/**
 * Why this file is compiled only sometimes, or null: build constraint comments before the package clause, GOOS/GOARCH
 * suffixes. A `_test.go` file is deliberately not conditional: it is never an alternative to another file (no
 * definition in it can stand in for one elsewhere), only `go test` compiles it, and when it is compiled every call in it is
 * compiled unconditionally. Its definitions are visible only to the package's other test files, which the resolver
 * enforces; its units carry meta.testOnly and test functions meta.entryPoint "test".
 */
export function goFileCondition(root: SyntaxNode, relPath: string): string | null {
  const reasons: string[] = [];
  for (const c of root.namedChildren) {
    if (c.type === "package_clause") break;
    if (c.type !== "comment") continue;
    const m = /^\/\/go:build\s+(.+)$/.exec(c.text.trim()) ?? /^\/\/\s*\+build\s+(.+)$/.exec(c.text.trim());
    if (m) { reasons.push(`build constraint '${m[1]!.trim()}'`); break; }
  }
  const suffix = goSuffixCondition(relPath);
  if (suffix) reasons.push(suffix);
  return reasons.length ? reasons.join(" and ") : null;
}

function packageName(root: SyntaxNode): string | null {
  const pc = root.namedChildren.find((c) => c.type === "package_clause");
  return pc?.namedChildren.find((c) => c.type === "package_identifier")?.text ?? null;
}

/** A type as one plain name: `T`, `*T`, `pkg.T`, `T[int]` → T. Anything else (slices, maps, funcs, channels): null. */
export function goTypeName(nIn: SyntaxNode | null): string | null {
  let n = nIn;
  while (n && (n.type === "pointer_type" || n.type === "parenthesized_type")) n = n.namedChildren[0] ?? null;
  if (!n) return null;
  if (n.type === "type_identifier") return n.text;
  if (n.type === "qualified_type") { const p = n.childForFieldName("package"); const nm = n.childForFieldName("name"); return p && nm ? `${p.text}.${nm.text}` : null; }
  if (n.type === "generic_type") return goTypeName(n.childForFieldName("type"));
  return null;
}

/** Name of the receiver's type: `func (s *Server[T]) Run()` → Server. */
function receiverType(n: SyntaxNode): string | null {
  const recv = n.childForFieldName("receiver");
  const p = recv?.namedChildren.find((c) => c.type === "parameter_declaration");
  const t = goTypeName(p?.childForFieldName("type") ?? null);
  return t && !t.includes(".") ? t : null;
}

/** Type parameter names in scope of a function: its own `[T any]` and those bound by a generic receiver `(l *List[T])`. */
function typeParams(fn: SyntaxNode): Set<string> {
  const out = new Set<string>();
  const tp = fn.childForFieldName("type_parameters");
  if (tp) for (const d of tp.namedChildren) for (const nm of d.childrenForFieldName("name")) if (nm) out.add(nm.text);
  const recv = fn.childForFieldName("receiver");
  if (recv) {
    const visit = (x: SyntaxNode) => { if (x.type === "type_arguments") { for (const a of x.descendantsOfType("type_identifier")) if (a) out.add(a.text); return; } for (const c of x.namedChildren) visit(c); };
    visit(recv);
  }
  return out;
}

function parameters(fn: SyntaxNode, h: SpecHelpers): Declared[] {
  const out: Declared[] = [];
  const generic = typeParams(fn);
  const typeOf = (t: SyntaxNode | null): string | null => { const nm = goTypeName(t); return nm && !generic.has(nm) ? nm : null; };
  const recv = h.field(fn, "receiver");
  if (recv) {
    const p = recv.namedChildren.find((c) => c.type === "parameter_declaration");
    const nm = p ? h.field(p, "name") : null;
    out.push({ name: nm ? nm.text : "_", type: p ? typeOf(h.field(p, "type")) : null, node: nm ?? recv });
  }
  const ps = h.field(fn, "parameters");
  if (!ps) return out;
  for (const c of ps.namedChildren) {
    if (c.type !== "parameter_declaration" && c.type !== "variadic_parameter_declaration") continue;
    const t = c.type === "variadic_parameter_declaration" ? null : typeOf(h.field(c, "type"));
    for (const nm of c.childrenForFieldName("name")) if (nm) out.push({ name: nm.text, type: t, node: nm });
  }
  return out;
}

/** Embedded struct fields and embedded interfaces: `extends` (promotion). */
function heritage(n: SyntaxNode): Heritage[] {
  const t = n.childForFieldName("type");
  const out: Heritage[] = [];
  const named = (x: SyntaxNode | null): SyntaxNode | null => {
    while (x && (x.type === "pointer_type" || x.type === "generic_type")) x = x.type === "generic_type" ? x.childForFieldName("type") : (x.namedChildren[0] ?? null);
    return x && (x.type === "type_identifier" || x.type === "qualified_type") ? x : null;
  };
  if (t?.type === "struct_type") {
    for (const list of t.namedChildren) for (const fd of list.namedChildren) {
      if (fd.type !== "field_declaration" || fd.childForFieldName("name")) continue;
      const b = named(fd.childForFieldName("type")); if (b) out.push({ node: b, relation: "extends" });
    }
  } else if (t?.type === "interface_type") {
    for (const te of t.namedChildren) if (te.type === "type_elem" && te.namedChildCount === 1) { const b = named(te.namedChildren[0]!); if (b) out.push({ node: b, relation: "extends" }); }
  }
  return out;
}

function goString(n: SyntaxNode): string | null {
  if (n.type === "raw_string_literal") return n.namedChildren.map((c) => c.text).join("");
  if (n.type !== "interpreted_string_literal") return null;
  let out = "";
  for (const c of n.namedChildren) {
    if (c.type === "interpreted_string_literal_content") out += c.text;
    else if (c.type === "escape_sequence") out += ({ "\\n": "\n", "\\t": "\t", "\\r": "\r", '\\"': '"', "\\\\": "\\" } as Record<string, string>)[c.text] ?? c.text.slice(1);
    else return null;
  }
  return out;
}

/** `import "a/b"`, `import x "a/b"`, `import . "a/b"`, `import _ "a/b"`, grouped. The local name of an unaliased import is decided by the resolver. */
function importDeclaration(n: SyntaxNode, h: SpecHelpers): HookResult {
  const specs = n.namedChildren.flatMap((c) => (c.type === "import_spec_list" ? c.namedChildren : [c])).filter((c) => c.type === "import_spec");
  const cond = goFileCondition(n.tree.rootNode, h.relPath);
  const reason = cond ? `the file is conditionally compiled (${cond})` : undefined;
  const conditional = cond ? true : undefined;
  for (const s of specs) {
    const path = h.str(h.field(s, "path"));
    if (path === null) continue;
    const name = h.field(s, "name");
    if (name?.type === "dot") h.addImport({ module: path, names: ["*"], style: "star", node: s, reason, conditional });
    else if (name?.type === "blank_identifier") h.addImport({ module: path, names: null, style: "import", node: s, reason: reason ?? "imported for its side effects only (import _)", conditional });
    else h.addImport({ module: path, names: null, aliases: name ? { [name.text]: path } : {}, style: "import", node: s, reason, conditional });
  }
  return "handled";
}

/** `s.handle` passed as a callback where `s` is a local or the receiver: a method value. The adapter skips locals, so report it here. */
function methodValues(n: SyntaxNode, h: SpecHelpers): HookResult {
  const args = h.field(n, "arguments");
  if (!args) return "continue";
  const fn = h.field(n, "function");
  if (fn?.type === "identifier" && (fn.text === "new" || fn.text === "make") && !h.isLocal(fn.text)) {
    // builtins whose first argument is a type, not a callback: report the (builtin) call, walk the other arguments
    h.addReference({ target: fn.text, node: n, localHead: false });
    for (const a of args.namedChildren.slice(1)) h.walk(a);
    return "handled";
  }
  for (const a of args.namedChildren) {
    if (a.type !== "selector_expression") continue;
    const op = h.field(a, "operand"); const f = h.field(a, "field");
    if (op?.type === "identifier" && f && h.isLocal(op.text)) h.addReference({ target: `${op.text}.${f.text}`, node: a, form: "value", localHead: true });
    // a method of a field of a local or the receiver (`s.auth.RequireClient`): resolved like the call `s.auth.RequireClient()`
    // through the field's declared type; a value that resolves to no function or method is never an edge
    if (op?.type === "selector_expression" && f) {
      const root = h.field(op, "operand"); const mid = h.field(op, "field");
      if (root?.type === "identifier" && mid && h.isLocal(root.text)) h.addReference({ target: `${root.text}.${mid.text}.${f.text}`, node: a, form: "value", localHead: true });
    }
  }
  return "continue";
}

/** meta.buildConstraint (and conditional) on every definition of a constrained file. */
function constraintMeta(n: SyntaxNode, h: SpecHelpers): Record<string, unknown> {
  const cond = goFileCondition(n.tree.rootNode, h.relPath);
  return cond ? { buildConstraint: cond, conditional: true } : {};
}

function functionMeta(n: SyntaxNode, h: SpecHelpers): Record<string, unknown> {
  const meta = constraintMeta(n, h);
  const name = h.field(n, "name")?.text;
  if (h.relPath.endsWith("_test.go")) meta.testOnly = true;
  if (n.type === "function_declaration" && name && !h.field(n, "type_parameters")) {
    if (name === "main" && packageName(n.tree.rootNode) === "main") meta.entryPoint = "main";
    else if (name === "init") meta.entryPoint = "init";
    else if (h.relPath.endsWith("_test.go") && /^(Test|Benchmark|Fuzz|Example)([A-Z_0-9]|$)/.test(name)) meta.entryPoint = "test";
  }
  const results = resultTypes(h.field(n, "result"));
  if (results.some((r) => r !== null)) meta.results = results;
  const body = h.field(n, "body");
  if (body) { const ic = initCalls(n, body, h); if (ic) meta.initCalls = ic; }
  return meta;
}

/** Declared result types, in order (`(T, error)` → ["T", "error"]); null for unnamed shapes. */
function resultTypes(r: SyntaxNode | null): (string | null)[] {
  if (!r) return [];
  if (r.type !== "parameter_list") return [goTypeName(r)];
  const out: (string | null)[] = [];
  for (const p of r.namedChildren) {
    if (p.type !== "parameter_declaration") continue;
    const t = goTypeName(p.childForFieldName("type"));
    const names = p.childrenForFieldName("name").filter(Boolean);
    for (let i = 0; i < Math.max(1, names.length); i++) out.push(t);
  }
  return out;
}

/** Dotted path of a callee, or null when it is computed. */
function calleePath(n: SyntaxNode | null): string | null {
  if (!n) return null;
  if (n.type === "identifier") return n.text;
  if (n.type === "selector_expression") { const o = calleePath(n.childForFieldName("operand")); const f = n.childForFieldName("field"); return o && f ? `${o}.${f.text}` : null; }
  return null;
}

/**
 * Locals bound exactly once, by `:=` or `var`, to one call result whose callee is not itself local: `srv, err := server.New()`
 * → { srv: "call:server.New#0" }; `b := new(T)` → { b: "new:T" }. The resolver types them from the callee's declared result
 * (probable). A name declared or assigned more than once anywhere in the function (shadowing, closures) is left out.
 */
function initCalls(fn: SyntaxNode, body: SyntaxNode, h: SpecHelpers): Record<string, string> | null {
  const declared = new Map<string, number>(); const assigned = new Set<string>(); const out = new Map<string, string>();
  const bump = (nm: string) => declared.set(nm, (declared.get(nm) ?? 0) + 1);
  for (const p of parameters(fn, h)) bump(p.name);
  const idents = (x: SyntaxNode | null): string[] => (x ? (x.type === "identifier" ? [x.text] : x.namedChildren.filter((c) => c.type === "identifier").map((c) => c.text)) : []);
  const record = (names: string[], value: SyntaxNode | null) => {
    if (!value || value.type !== "expression_list" || value.namedChildCount !== 1) return;
    const v = value.namedChildren[0]!;
    if (v.type !== "call_expression") return;
    const callee = v.childForFieldName("function");
    const args = v.childForFieldName("arguments")?.namedChildren ?? [];
    if (callee?.type === "identifier" && callee.text === "new" && names.length === 1 && args.length === 1 && /^[\w.]+$/.test(args[0]!.text)) { out.set(names[0]!, `new:${args[0]!.text}`); return; }
    const p = calleePath(callee);
    if (p) names.forEach((nm, i) => { if (nm !== "_") out.set(nm, `call:${p}#${i}`); });
  };
  const visit = (x: SyntaxNode) => {
    switch (x.type) {
      case "short_var_declaration": { const names = idents(x.childForFieldName("left")); names.forEach(bump); record(names, x.childForFieldName("right")); break; }
      case "var_spec": { const names = x.childrenForFieldName("name").filter(Boolean).map((c) => c!.text); names.forEach(bump); if (!x.childForFieldName("type")) record(names, x.childForFieldName("value")); break; }
      case "range_clause": case "receive_statement": idents(x.childForFieldName("left")).forEach(bump); break;
      case "type_switch_statement": idents(x.childForFieldName("alias")).forEach(bump); break;
      case "func_literal": for (const p of parameters(x, h)) bump(p.name); break;
      case "assignment_statement": idents(x.childForFieldName("left")).forEach((nm) => assigned.add(nm)); break;
      case "inc_statement": case "dec_statement": idents(x).forEach((nm) => assigned.add(nm)); break;
    }
    for (const c of x.namedChildren) visit(c);
  };
  visit(body);
  const res: Record<string, string> = {};
  for (const [nm, v] of out) {
    if (declared.get(nm) !== 1 || assigned.has(nm)) continue;
    const head = v.startsWith("call:") ? v.slice(5).split(".")[0]! : null;
    if (head && declared.has(head)) continue; // a method on a local: its type would have to be known first
    res[nm] = v;
  }
  return Object.keys(res).length ? res : null;
}

/** The single expression of an expression_list; a `func` literal stays wrapped so a package-level `var f = func…` is a variable, not a unit. */
function singleValue(n: SyntaxNode, field: string, keepFuncLiteral: boolean): SyntaxNode | null {
  const v = n.childForFieldName(field);
  if (!v || v.type !== "expression_list" || v.namedChildCount !== 1) return v;
  const only = v.namedChildren[0]!;
  return keepFuncLiteral && only.type === "func_literal" ? v : only;
}

export const go: LanguageSpec = {
  language: "go",
  grammar: "go",
  family: ["go"],

  classes: {
    type_spec: {
      classKind: "type",
      body: "type",
      heritage,
      meta: (n, h) => { const t = n.childForFieldName("type")?.type; return { ...constraintMeta(n, h), classKind: t === "struct_type" ? "struct" : t === "interface_type" ? "interface" : "type" }; },
    },
  },
  functions: {
    function_declaration: { returns: "result", meta: functionMeta },
    method_declaration: { returns: "result", owner: (n) => receiverType(n), meta: functionMeta },
    method_elem: { memberOnly: true, returns: "result" },
  },
  functionValues: ["func_literal"],
  declarations: {
    short_var_declaration: { name: "left", value: (n) => singleValue(n, "right", false) },
    var_spec: { name: (n) => n, type: "type", value: (n) => singleValue(n, "value", true) },
    const_spec: { name: (n) => n, type: "type", value: (n) => singleValue(n, "value", true), isConst: () => true },
    range_clause: { name: "left", localOnly: true },
    receive_statement: { name: "left", localOnly: true },
    type_switch_statement: { name: "alias", localOnly: true },
    field_declaration: { name: (n) => n, type: "type", field: true },
  },
  parameters,
  patterns: { names: ["identifier", "field_identifier"], skipFields: ["type", "value", "tag"] },
  assignments: { assignment_statement: { left: "left", right: "right" } },
  typeName: (n) => goTypeName(n),
  blocks: ["block"],
  skip: ["comment", "interpreted_string_literal", "raw_string_literal", "rune_literal", "int_literal", "float_literal", "imaginary_literal", "true", "false", "nil", "iota", "package_clause", "type_parameter_list"],

  calls: {
    call_expression: { callee: "function", args: "arguments" },
    composite_literal: { callee: "type", args: "body", construct: true },
  },
  identifiers: ["identifier", "type_identifier", "package_identifier"],
  members: {
    selector_expression: { object: "operand", property: "field" },
    qualified_type: { object: "package", property: "name" },
  },
  transparent: ["parenthesized_expression", "unary_expression"],
  receivers: {},
  stringValue: (n) => goString(n),
  // Level 3 (docs/level3.md): control flow inside a unit
  body: {
    blockScoped: true,
    blocks: ["statement_list"],
    flow: {
      if_statement: { ...ifRule("condition", "consequence", "alternative"), init: "initializer" } as FlowRule,
      for_statement: { kind: "loop", form: "for", body: "body" },
      expression_switch_statement: { kind: "branch", form: "switch", condition: "value", breakable: true, init: "initializer", arms: (n) => n.namedChildren.filter((c) => c.type === "expression_case" || c.type === "default_case").map((c) => ({ label: caseLabel(c.childForFieldName("value"), c.type === "default_case"), body: stmtsAfter(c, (x) => x.id === c.childForFieldName("value")?.id) })) },
      type_switch_statement: { kind: "branch", form: "type-switch", breakable: true, init: "initializer", arms: (n) => n.namedChildren.filter((c) => c.type === "type_case" || c.type === "default_case").map((c) => ({ label: caseLabel(c.childForFieldName("type"), c.type === "default_case"), body: stmtsAfter(c, (x) => x.id === c.childForFieldName("type")?.id) })) },
      select_statement: { kind: "branch", form: "select", breakable: true, exhaustive: true, arms: (n) => n.namedChildren.filter((c) => c.type === "communication_case" || c.type === "default_case").map((c) => ({ label: caseLabel(c.childForFieldName("communication"), c.type === "default_case"), body: stmtsAfter(c, (x) => x.id === c.childForFieldName("communication")?.id) })) },
      return_statement: { kind: "exit", form: "return" },
      break_statement: { kind: "exit", form: "break" },
      continue_statement: { kind: "exit", form: "continue" },
      goto_statement: { kind: "exit", form: "goto" },
      // `fallthrough` goes into the next case's statements
      fallthrough_statement: { kind: "exit", form: "fallthrough" },
      labeled_statement: { kind: "wrap", body: (n) => n.namedChildren[n.namedChildCount - 1] ?? null },
      comment: { kind: "ignore" }, empty_statement: { kind: "ignore" },
    },
    assigns: { inc_statement: { left: (n) => n.namedChildren[0] ?? null, compound: true }, dec_statement: { left: (n) => n.namedChildren[0] ?? null, compound: true } },
    declares: { for_statement: (n) => { const rc = n.namedChildren.find((c) => c.type === "range_clause"); const left = rc?.childForFieldName("left"); if (!rc || !left || !/:=/.test(rc.text)) return null; return { names: left.namedChildren.filter((c) => c.type === "identifier" && c.text !== "_"), form: "for", value: rc.childForFieldName("right") }; } },
  },
  // bridge detection (RawReference.args): composite-literal `Key: value` elements are keywords
  arguments: {
    items: { keyed_element: { key: "key", value: "value" }, literal_element: { value: (n) => n.namedChildren[0] ?? null } },
    keyText: (k, h) => { const x = k.type === "literal_element" ? (k.namedChildren[0] ?? k) : k; return h.str(x) ?? x.text; },
    spread: ["variadic_argument"], lists: ["composite_literal"], listItems: { composite_literal: "body" }, concat: ["+"], formatCallees: /(^|\.)(Sprintf|Sprint|Sprintln|Errorf)$/,
  },
  conditionals: ["if_statement", "expression_switch_statement", "type_switch_statement", "select_statement", "for_statement", "expression_case", "default_case", "type_case", "communication_case"],
  hooks: {
    import_declaration: importDeclaration,
    // `[]T{...}`, `map[K]V{...}`: not a construction of a named type; only the elements are walked
    composite_literal: (n, h) => { const t = h.field(n, "type"); if (t && (t.type === "type_identifier" || t.type === "qualified_type")) return "continue"; const b = h.field(n, "body"); return b ? { visit: [b] } : "handled"; },
    call_expression: methodValues,
  },
  exportsMode: "all-top-level",
  filePackage: (root) => packageName(root),

  builtins: GO_BUILTINS,
  builtinTypes: GO_BUILTIN_TYPES,
  resolve: {
    strategy: "directory-package",
    stdlibWall: { key: "go-stdlib", name: "Go standard library" },
    uniqueNameFallback: "never",
  },
};
