import type { SyntaxNode } from "../../grammar.js";
import { ifRule } from "../body.js";
import type { Declared, HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * Zig for the generic tier. Grammar: tree-sitter-zig. Imports: src/resolve/strategies/rust-modules.ts (module-path,
 * Zig branch): `@import("x.zig")` is a path relative to the importing file; "std", "builtin" are the standard library;
 * any other name is a build-system module (an external wall).
 *
 *  - `const S = struct { ... }` (also enum / union / opaque) is a class named S; its `fn`s are methods `S.f`;
 *  - `const x = @import("a.zig")` binds the module; `const T = @import("a.zig").T` binds one member;
 *  - `test "name" { }` is a function unit `test "name"` (entry point "test"); `pub fn main` is entry point "main";
 *    `extern fn` declarations are body-less functions with meta.extern;
 *  - calls are reported by a hook (the grammar keeps arguments as plain children): dotted paths, literal string
 *    arguments, and function names passed by value. `@field(x, "f")()` and other builtin-computed callees are dynamic.
 */

const ZIG_BUILTIN_TYPES: ReadonlySet<string> = new Set(("i8 i16 i32 i64 i128 isize u1 u8 u16 u32 u64 u128 usize f16 f32 f64 f80 f128 bool void noreturn type anyerror " +
  "comptime_int comptime_float anyopaque anytype c_int c_uint c_long c_ulong c_char").split(" "));

/** web-tree-sitter returns a new wrapper object on every access: nodes are compared by id, never with ===. */
function same(a: SyntaxNode | null | undefined, b: SyntaxNode | null | undefined): boolean { return !!a && !!b && a.id === b.id; }

function declName(n: SyntaxNode): SyntaxNode | null { return n.namedChildren.find((c) => c.type === "identifier") ?? null; }
function declValue(n: SyntaxNode): SyntaxNode | null {
  const name = declName(n); const type = n.childForFieldName("type");
  const rest = n.namedChildren.filter((c) => !same(c, name) && !same(c, type) && !c.type.includes("comment"));
  return rest[rest.length - 1] ?? null;
}

function importOf(v: SyntaxNode | null): { path: string; member: string | null } | null {
  if (!v) return null;
  let member: string | null = null;
  if (v.type === "field_expression") { member = v.childForFieldName("member")?.text ?? null; v = v.childForFieldName("object"); }
  if (!v || v.type !== "builtin_function" || v.namedChildren[0]?.text !== "@import") return null;
  const s = v.namedChildren.find((c) => c.type === "arguments")?.namedChildren[0];
  const path = s?.type === "string" ? s.namedChildren.filter((c) => c.type === "string_content").map((c) => c.text).join("") : null;
  return path ? { path, member } : null;
}

function variableDeclaration(n: SyntaxNode, h: SpecHelpers): HookResult {
  const imp = importOf(declValue(n));
  const name = declName(n);
  if (!imp || !name) return "continue";
  if (imp.member) h.addImport({ module: imp.path, names: [imp.member], aliases: name.text !== imp.member ? { [name.text]: imp.member } : {}, style: "from", node: n });
  else h.addImport({ module: imp.path, names: null, aliases: { [name.text]: imp.path }, style: "import", node: n });
  return "handled";
}

function zigString(n: SyntaxNode): string | null {
  if (n.type !== "string") return null;
  let out = "";
  for (const c of n.namedChildren) {
    if (c.type === "string_content") out += c.text;
    else if (c.type === "escape_sequence") out += ({ "\\n": "\n", "\\t": "\t", "\\r": "\r", '\\"': '"', "\\\\": "\\" } as Record<string, string>)[c.text] ?? c.text.slice(1);
    else return null;
  }
  return out;
}

/** Dotted path of a callee (`a`, `a.b.c`), or null when computed. */
function pathOf(n: SyntaxNode | null): string | null {
  if (!n) return null;
  if (n.type === "identifier") return n.text;
  if (n.type === "field_expression") { const o = pathOf(n.childForFieldName("object")); const m = n.childForFieldName("member"); return o && m?.type === "identifier" ? `${o}.${m.text}` : null; }
  return null;
}

function callExpression(n: SyntaxNode, h: SpecHelpers): HookResult {
  const fn = h.field(n, "function");
  const args = n.namedChildren.filter((c) => !same(c, fn) && !c.type.includes("comment"));
  const p = pathOf(fn);
  const lits = args.map((a) => zigString(a)).filter((x): x is string => x !== null);
  const argNodes = args; // RawReference.args: the callee is excluded by node id
  if (p) h.addReference({ target: p, node: n, literalArgs: lits, args: argNodes });
  else { h.addReference({ target: fn ? (fn.text.length > 40 ? `<${fn.type}>` : fn.text.replace(/\s+/g, " ")) : "?", node: n, dynamic: true, literalArgs: lits, args: argNodes }); if (fn) h.walk(fn); }
  for (const a of args) {
    const ap = a.type === "identifier" || a.type === "field_expression" ? pathOf(a) : null;
    if (ap && !h.isLocal(ap.split(".")[0]!)) { h.addReference({ target: ap, node: a, form: "value", localHead: false }); continue; }
    h.walk(a);
  }
  return "handled";
}

function parameters(fn: SyntaxNode, h: SpecHelpers): Declared[] {
  const ps = fn.namedChildren.find((c) => c.type === "parameters");
  if (!ps) return [];
  const comptimeTypes = new Set<string>();
  for (const p of ps.namedChildren) if (p.type === "parameter" && h.field(p, "type")?.text === "type") { const nm = h.field(p, "name"); if (nm) comptimeTypes.add(nm.text); }
  const out: Declared[] = [];
  for (const p of ps.namedChildren) {
    if (p.type !== "parameter") continue;
    const nm = h.field(p, "name"); if (!nm) continue;
    const t = zigTypeName(h.field(p, "type"));
    out.push({ name: nm.text, type: t && !comptimeTypes.has(t) ? t : null, node: nm });
  }
  return out;
}

function zigTypeName(n: SyntaxNode | null): string | null {
  let x = n;
  // `*T`, `?T`, `!T` / `E!T` (an error union is only usable after `try` / `catch`, which yield T)
  while (x && (x.type === "pointer_type" || x.type === "nullable_type" || x.type === "error_union_type")) x = x.type === "error_union_type" ? (x.childForFieldName("ok") ?? null) : (x.namedChildren[x.namedChildren.length - 1] ?? null);
  if (!x) return null;
  if (x.type === "identifier" || x.type === "builtin_type") return x.text;
  if (x.type === "builtin_function" && x.namedChildren[0]?.text === "@This") return "@This()"; // the enclosing container
  if (x.type === "field_expression") return pathOf(x);
  return null;
}

/** `const Self = @This();` inside a container: names that mean the container itself. */
function selfAliases(n: SyntaxNode): string[] {
  const out: string[] = [];
  for (const c of n.namedChildren) {
    if (c.type !== "variable_declaration") continue;
    const v = declValue(c);
    if (v?.type === "builtin_function" && v.namedChildren[0]?.text === "@This") { const nm = declName(c); if (nm) out.push(nm.text); }
  }
  return out;
}

const container = (kind: string) => ({
  classKind: kind,
  name: (n: SyntaxNode) => (n.parent?.type === "variable_declaration" ? (declName(n.parent)?.text ?? null) : null),
  body: (n: SyntaxNode) => n,
  meta: (n: SyntaxNode) => { const a = selfAliases(n); return a.length ? { selfAliases: a } : null; },
});

/**
 * Locals bound exactly once (no type annotation, no other binding of the name in the function) to a call of a dotted
 * path (`var a = Vec.init(1, 2)`, `const s = try Server.init()`): { a: "call:Vec.init" }. The resolver types them from
 * the callee's declared return type (probable).
 */
function initCalls(fn: SyntaxNode): Record<string, string> | null {
  const count = new Map<string, number>(); const out = new Map<string, string>();
  const bump = (nm: string) => count.set(nm, (count.get(nm) ?? 0) + 1);
  for (const p of fn.namedChildren.find((c) => c.type === "parameters")?.namedChildren ?? []) { const nm = p.childForFieldName("name"); if (nm) bump(nm.text); }
  const visit = (x: SyntaxNode) => {
    if (x.type === "variable_declaration") {
      const nm = declName(x); if (nm) bump(nm.text);
      let v = declValue(x);
      while (v && (v.type === "try_expression" || v.type === "parenthesized_expression")) v = v.namedChildren[0] ?? null;
      if (nm && !x.childForFieldName("type") && v?.type === "call_expression") { const p = pathOf(v.childForFieldName("function")); if (p) out.set(nm.text, `call:${p}`); }
    } else if (x.type === "payload") { for (const c of x.namedChildren) if (c.type === "identifier") bump(c.text); }
    else if (x.type === "function_declaration" && !same(x, fn)) return;
    for (const c of x.namedChildren) visit(c);
  };
  const body = fn.childForFieldName("body") ?? fn.namedChildren.find((c) => c.type === "block"); if (body) visit(body);
  const res: Record<string, string> = {};
  for (const [k, v] of out) if (count.get(k) === 1 && !count.has(v.slice(5).split(".")[0]!)) res[k] = v;
  return Object.keys(res).length ? res : null;
}

export const zig: LanguageSpec = {
  language: "zig",
  grammar: "zig",
  family: ["zig"],

  classes: {
    struct_declaration: container("struct"),
    enum_declaration: container("enum"),
    union_declaration: container("union"),
    opaque_declaration: container("opaque"),
  },
  classValues: ["struct_declaration", "enum_declaration", "union_declaration", "opaque_declaration"],
  functions: {
    function_declaration: {
      returns: "type",
      meta: (n) => {
        const m: Record<string, unknown> = {};
        const ic = initCalls(n); if (ic) m.initCalls = ic;
        if (n.children.some((c) => c?.type === "extern")) m.extern = true;
        if (n.childForFieldName("name")?.text === "main" && n.parent?.type === "source_file" && n.children.some((c) => c?.type === "pub")) m.entryPoint = "main";
        return m;
      },
    },
    test_declaration: {
      name: (n) => { const s = n.namedChildren.find((c) => c.type === "string" || c.type === "identifier"); const t = s ? (zigString(s) ?? s.text) : ""; return `test "${t.replace(/\./g, "_")}"`; },
      body: (n) => n.namedChildren.find((c) => c.type === "block") ?? null,
      meta: (n) => { const ic = initCalls(n); return ic ? { entryPoint: "test", initCalls: ic } : { entryPoint: "test" }; },
    },
  },
  functionValues: [],
  declarations: {
    variable_declaration: { name: declName, type: "type", value: declValue, isConst: (n) => n.children.some((c) => c?.type === "const") },
    container_field: { name: "name", type: "type", field: true },
    // `for (xs) |x, i|`, `if (opt) |v|`, `catch |err|`, `switch` prongs: captures are locals
    payload: { name: (n) => n, localOnly: true },
  },
  parameters,
  patterns: { names: ["identifier"], skipFields: ["type"] },
  assignments: { assignment_expression: { left: "left", right: "right" } },
  typeName: (n) => zigTypeName(n),
  blocks: ["block"],
  skip: ["comment", "string", "integer", "float", "boolean", "builtin_type", "null", "undefined"],

  calls: { call_expression: { callee: "function" } },
  identifiers: ["identifier"],
  members: { field_expression: { object: "object", property: "member" } },
  transparent: ["try_expression", "parenthesized_expression"],
  receivers: {},
  // Level 3 (docs/level3.md): control flow inside a unit
  body: {
    blockScoped: true,
    blocks: ["block_expression"],
    flow: {
      if_statement: ifRule("condition", "body", (n) => n.namedChildren.find((c) => c.type === "else_clause")?.childForFieldName("alternative") ?? n.namedChildren.find((c) => c.type === "else_clause")?.namedChildren[0] ?? null),
      if_expression: ifRule("condition", "body", (n) => n.namedChildren.find((c) => c.type === "else_clause")?.childForFieldName("alternative") ?? n.namedChildren.find((c) => c.type === "else_clause")?.namedChildren[0] ?? null),
      for_statement: { kind: "loop", form: "for", body: "body" },
      while_statement: { kind: "loop", form: "while", body: "body" },
      switch_expression: { kind: "branch", form: "switch", exhaustive: true, condition: (n) => n.namedChildren.find((c) => c.type !== "switch_case" && !/comment/.test(c.type)) ?? null, arms: (n) => n.namedChildren.filter((c) => c.type === "switch_case").map((c) => {
        const val = c.namedChildren[c.namedChildCount - 1] ?? null;
        const pats = c.namedChildren.filter((x) => x.id !== val?.id).map((x) => x.text).join(", ");
        return { label: /^else/.test(c.text.trim()) ? "else" : `case ${pats.slice(0, 40)}`, body: val };
      }) },
      return_expression: { kind: "exit", form: "return" },
      break_expression: { kind: "exit", form: "break" },
      continue_expression: { kind: "exit", form: "continue" },
      labeled_statement: { kind: "wrap", body: (n) => n.namedChildren[n.namedChildCount - 1] ?? null },
      defer_statement: { kind: "wrap", body: (n) => null, header: (n) => n },
      comment: { kind: "ignore" },
    },
    declares: {
      for_statement: (n) => { const p = n.namedChildren.find((c) => c.type === "payload"); return p ? { names: p.descendantsOfType("identifier"), form: "for", value: null } : null; },
      // this grammar also reads `x += y;` as a variable_declaration, without `var` / `const`: that one is an assignment
      variable_declaration: (n) => { if (!n.children.some((c) => c?.type === "var" || c?.type === "const")) return null; const nm = declName(n); return nm ? { names: [nm], form: n.children.some((c) => c?.type === "const") ? "const" : "var", value: declValue(n) } : null; },
    },
    assigns: { variable_declaration: { left: (n) => (n.children.some((c) => c?.type === "var" || c?.type === "const") ? null : declName(n)) } },
  },
  stringValue: (n) => zigString(n),
  // bridge detection (RawReference.args, filled by the call_expression hook)
  arguments: { concat: ["++"], formatCallees: /(^|\.)(allocPrint|bufPrint|comptimePrint)$/ },
  conditionals: ["if_statement", "if_expression", "while_statement", "for_statement", "switch_expression", "catch_expression", "orelse_expression"],
  hooks: {
    variable_declaration: variableDeclaration,
    call_expression: callExpression,
  },
  exportsMode: "all-top-level",

  builtins: new Set(),
  builtinTypes: ZIG_BUILTIN_TYPES,
  resolve: {
    strategy: "module-path",
    stdlibModules: new Set(["std", "builtin"]),
    stdlibWall: { key: "zig-stdlib", name: "Zig standard library" },
    uniqueNameFallback: "never",
  },
};
