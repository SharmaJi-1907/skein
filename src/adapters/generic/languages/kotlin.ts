import type { SyntaxNode } from "../../grammar.js";

import type { Declared, Heritage, HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * Kotlin (.kt, .kts) for the generic tier. Grammar: @tree-sitter-grammars/tree-sitter-kotlin 1.1 (few field names:
 * most children are found by type). Family: Kotlin and Java. Resolved by the package-directory strategy like Java.
 *
 *  - `companion object` members are members of the enclosing class (`A.stat()`); `object X` is a class (classKind object).
 *  - extension functions `fun T.f()` are top-level functions with meta.receiverType = "T".
 *  - primary-constructor `val`/`var` parameters are fields (meta.fieldTypes).
 *  - lambdas: calls inside are marked `inClosure` (a lambda with a receiver — apply, with, run — may bind bare names to
 *    another object), and `this` inside a lambda is not the enclosing class.
 *  - `val x = Foo(...)` with a capitalised callee types x as Foo (Kotlin constructors have no `new`); typed calls are
 *    probable anyway, and an unknown class leaves them unresolved.
 *  - annotations come through as decorate references with their literal arguments (`@GetMapping("/x")`, `@GET("x")`).
 */

export const KOTLIN_BUILTINS: ReadonlySet<string> = new Set(("println print readLine listOf listOfNotNull mutableListOf arrayListOf mapOf mutableMapOf hashMapOf linkedMapOf setOf mutableSetOf hashSetOf " +
  "arrayOf intArrayOf emptyList emptyMap emptySet sequenceOf buildList buildMap buildString require requireNotNull check checkNotNull error TODO repeat run with apply also let " +
  "takeIf takeUnless lazy synchronized maxOf minOf to Pair Triple Result Regex String Int Long Double Float Boolean Char Byte Short Any Unit Nothing Array " +
  "Math System Thread StringBuilder Exception RuntimeException IllegalArgumentException IllegalStateException UnsupportedOperationException Throwable Error " +
  "Integer Character Object Runnable Iterable Comparable CharSequence Number Enum").split(" "));

const BUILTIN_TYPES = new Set(("String Int Long Double Float Boolean Char Byte Short Any Unit Nothing Array IntArray ByteArray List MutableList Map MutableMap Set MutableSet " +
  "Collection Iterable Iterator MutableIterator ListIterator HashMap ArrayList LinkedHashMap HashSet MutableCollection Comparator Sequence Pair Triple Result Regex CharSequence Number Comparable Function Lazy Throwable Exception StringBuilder Runnable Object Integer").split(" "));

const kids = (n: SyntaxNode, type: string) => n.namedChildren.filter((c) => c.type === type);
const kid = (n: SyntaxNode, type: string) => n.namedChildren.find((c) => c.type === type) ?? null;
const TYPE_NODES = new Set(["user_type", "nullable_type", "function_type", "parenthesized_type", "non_nullable_type"]);

export function kotlinTypeName(n: SyntaxNode | null): string | null {
  if (!n) return null;
  if (n.type === "nullable_type" || n.type === "parenthesized_type" || n.type === "non_nullable_type") return kotlinTypeName(n.namedChildren[0] ?? null);
  if (n.type === "user_type") { const ids = kids(n, "identifier"); return ids.length ? ids.map((i) => i.text).join(".") : null; }
  if (n.type === "identifier") return n.text;
  return null;
}

function heritage(n: SyntaxNode): Heritage[] {
  const out: Heritage[] = [];
  const ds = kid(n, "delegation_specifiers");
  for (const d of ds ? kids(ds, "delegation_specifier") : []) {
    const ci = kid(d, "constructor_invocation");
    const ut = ci ? kid(ci, "user_type") : kid(d, "user_type") ?? kid(d, "explicit_delegation")?.namedChildren.find((c) => c.type === "user_type") ?? null;
    const last = ut ? kids(ut, "identifier").pop() : null;
    if (last) out.push({ node: last, relation: ci ? "extends" : "implements" });
  }
  return out;
}

function classMeta(n: SyntaxNode): Record<string, unknown> | null {
  const meta: Record<string, unknown> = {};
  if (n.children.some((c) => c?.type === "interface")) meta.classKind = "interface";
  const mods = kid(n, "modifiers")?.text ?? "";
  if (/\benum\b/.test(mods)) meta.classKind = "enum";
  if (/\bdata\b/.test(mods)) meta.data = true;
  // primary-constructor properties: class A(private val svc: Svc)
  const pc = kid(n, "primary_constructor");
  const fields: Record<string, string> = {};
  for (const p of pc ? kids(kid(pc, "class_parameters") ?? pc, "class_parameter") : []) {
    if (!p.children.some((c) => c?.type === "val" || c?.type === "var")) continue;
    const nm = kid(p, "identifier"); const t = kotlinTypeName(p.namedChildren.find((c) => TYPE_NODES.has(c.type)) ?? null);
    if (nm && t) fields[nm.text] = t;
  }
  if (Object.keys(fields).length) meta.fieldTypes = fields;
  return Object.keys(meta).length ? meta : null;
}

function parameters(fn: SyntaxNode): Declared[] {
  const out: Declared[] = [];
  if (fn.type === "lambda_literal") {
    const lp = kid(fn, "lambda_parameters");
    if (!lp) return [{ name: "it", type: null, node: fn }];
    for (const v of lp.namedChildren) for (const id of v.type === "identifier" ? [v] : kids(v, "identifier")) out.push({ name: id.text, type: kotlinTypeName(v.namedChildren.find((c) => TYPE_NODES.has(c.type)) ?? null), node: id });
    return out;
  }
  const ps = kid(fn, "function_value_parameters");
  for (const p of ps ? kids(ps, "parameter") : []) {
    const nm = kid(p, "identifier");
    if (nm) out.push({ name: nm.text, type: kotlinTypeName(p.namedChildren.find((c) => TYPE_NODES.has(c.type)) ?? null), node: nm });
  }
  return out;
}

function signature(n: SyntaxNode): string | null {
  const ps = kid(n, "function_value_parameters");
  const recv = receiverType(n);
  return (recv ? `${recv}.` : "") + (ps ? kids(ps, "parameter").map((p) => p.namedChildren.find((c) => TYPE_NODES.has(c.type))?.text.replace(/\s+/g, "") ?? "?").join(",") : "");
}

/** `fun String.shout()`: the type before the name. */
function receiverType(n: SyntaxNode): string | null {
  const name = n.childForFieldName("name");
  for (const c of n.namedChildren) { if (c.id === name?.id || c.startIndex >= (name?.startIndex ?? 0)) break; if (TYPE_NODES.has(c.type)) return kotlinTypeName(c); }
  return null;
}

function fnMeta(n: SyntaxNode, h: SpecHelpers): Record<string, unknown> | null {
  const meta: Record<string, unknown> = {};
  const rt = receiverType(n);
  if (rt) meta.receiverType = rt;
  const mods = kid(n, "modifiers")?.text ?? "";
  if (/\boverride\b/.test(mods)) meta.override = true;
  if (n.childForFieldName("name")?.text === "main" && n.parent?.type === "source_file") meta.entryPoint = "main";
  void h;
  return Object.keys(meta).length ? meta : null;
}

/** The value of `val x: T = value` / `val x = value`: the first named child after `=`. */
function declValue(n: SyntaxNode): SyntaxNode | null {
  let afterEq = false;
  for (const c of n.children) {
    if (!c) continue;
    if (c.type === "=") { afterEq = true; continue; }
    if (afterEq && c.isNamed) return c;
  }
  return null;
}
function declName(n: SyntaxNode): SyntaxNode | null {
  const v = kid(n, "variable_declaration");
  return v ? (kid(v, "identifier") ?? null) : (kid(n, "multi_variable_declaration") ?? null);
}
function declType(n: SyntaxNode): SyntaxNode | null {
  const v = kid(n, "variable_declaration");
  const t = v?.namedChildren.find((c) => TYPE_NODES.has(c.type)) ?? null;
  if (t) return t;
  // `val repo = Repo()`: a capitalised plain callee is a constructor call
  const val = declValue(n);
  if (val?.type === "call_expression") { const f = val.namedChildren[0]; if (f?.type === "identifier" && /^[A-Z]/.test(f.text)) return f; }
  return null;
}

function kotlinString(n: SyntaxNode): string | null {
  if (n.type === "value_argument") { const v = n.namedChildren[n.namedChildren.length - 1]; return v ? kotlinString(v) : null; }
  if (n.type !== "string_literal") return null;
  if (/\$[A-Za-z_{]/.test(n.text.replace(/\\./g, ""))) return null; // "$x" / "${x}": built at runtime
  let out = "";
  for (const c of n.namedChildren) { if (c.type === "string_content") out += c.text; else if (c.type === "escape_sequence") out += c.text; else return null; }
  return out;
}

function importHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const q = kid(n, "qualified_identifier") ?? kid(n, "identifier");
  if (!q) return "handled";
  const module = q.text.replace(/\s+/g, "");
  const star = n.text.replace(/\s+/g, "").endsWith(".*");
  if (star) { h.addImport({ module, names: ["*"], style: "star", node: n }); return "handled"; }
  const alias = n.namedChildren.filter((c) => c.type === "identifier").find((c) => c.id !== q?.id) ?? null;
  const last = module.split(".").pop()!;
  h.addImport({ module, names: [last], aliases: alias ? { [alias.text]: last } : {}, style: "from", node: n });
  return "handled";
}

function packageOf(root: SyntaxNode): string | null {
  const p = kid(root, "package_header");
  const q = p ? (kid(p, "qualified_identifier") ?? kid(p, "identifier")) : null;
  return q ? q.text.replace(/\s+/g, "") : null;
}

const CALLEE = ["identifier", "navigation_expression", "call_expression", "parenthesized_expression", "this_expression", "super_expression", "callable_reference", "index_expression", "lambda_literal", "anonymous_function"];
const methodRef = (n: SyntaxNode) => {
  // `::handler`, `Foo::bar`, `this::run` (the grammar parses the last two as navigation with a `::` token)
  if (n.type === "callable_reference") { const ids = n.namedChildren; const name = ids[ids.length - 1]; if (!name || name.type !== "identifier") return null; return { object: ids.length > 1 ? ids[0]! : null, name }; }
  if (!n.children.some((c) => c?.type === "::")) return null;
  const name = n.namedChildren[n.namedChildren.length - 1];
  return name?.type === "identifier" && n.namedChildren.length === 2 ? { object: n.namedChildren[0]!, name } : null;
};

export const kotlin: LanguageSpec = {
  language: "kotlin",
  grammar: "kotlin",
  family: ["kotlin", "java"],

  classes: {
    class_declaration: { classKind: "class", heritage, body: (n) => kid(n, "class_body") ?? kid(n, "enum_class_body"), meta: classMeta },
    object_declaration: { classKind: "object", heritage, body: (n) => kid(n, "class_body") },
    object_literal: { classKind: "object", name: () => null, heritage, body: (n) => kid(n, "class_body") },
  },
  functions: {
    function_declaration: { body: (n) => kid(n, "function_body"), also: (n) => kids(n, "function_value_parameters"), meta: fnMeta, signature, modifiers: (n) => ({ abstract: /\babstract\b/.test(kid(n, "modifiers")?.text ?? "") }) },
  },
  functionValues: ["lambda_literal", "anonymous_function"],
  functionValueBody: (n) => (n.type === "lambda_literal" ? n : kid(n, "function_body")),
  markClosures: true,
  declarations: {
    property_declaration: { name: declName, type: declType, value: declValue, field: true, alsoLocal: true, // a `val` holding a lambda is a unit only at file or class level; inside a function it stays a local (its calls are the function's)
      isConst: (n) => n.children.some((c) => c?.type === "val") && (n.parent?.type === "source_file" || n.parent?.type === "class_body") },
    for_statement: { name: (n) => kid(n, "variable_declaration") ?? kid(n, "multi_variable_declaration"), localOnly: true },
  },
  parameters,
  patterns: { names: ["identifier"], skipFields: [] },
  assignments: { assignment: { left: "left", right: "right" } },
  typeName: (n) => kotlinTypeName(n),
  blocks: ["block", "control_structure_body"],
  skip: ["line_comment", "multiline_comment", "number_literal", "character_literal", "boolean_literal", "null_literal", "type_arguments", "type_parameters", "user_type", "nullable_type", "function_type", "package_header", "lambda_parameters", "type_constraints"],

  calls: {
    call_expression: { calleeChild: CALLEE, args: (n) => kid(n, "value_arguments"), block: (n) => kid(n, "annotated_lambda") },
  },
  identifiers: ["identifier"],
  members: { navigation_expression: { object: (n) => n.namedChildren[0] ?? null, property: (n) => (n.namedChildren.length > 1 ? n.namedChildren[n.namedChildren.length - 1]! : null) } },
  transparent: ["parenthesized_expression", "value_argument", "annotated_lambda"],
  receivers: { this_expression: "self", super_expression: "super" },
  // Level 3 (docs/level3.md): control flow inside a unit
  body: {
    blockScoped: true,
    blocks: ["function_body"],
    flow: {
      if_expression: { kind: "branch", form: "if", condition: "condition", arms: (n) => {
        const cond = n.childForFieldName("condition");
        const rest = n.namedChildren.filter((c) => c.id !== cond?.id && !/comment/.test(c.type));
        return [{ label: "then", body: rest[0] ?? null }, ...(rest[1] ? [{ label: "else", body: rest[1] }] : [])];
      } },
      for_statement: { kind: "loop", form: "for", body: (n) => n.namedChildren.find((c) => c.type === "block" || c.type === "control_structure_body") ?? null },
      while_statement: { kind: "loop", form: "while", body: (n) => n.namedChildren.find((c) => c.type === "block" || c.type === "control_structure_body") ?? null },
      do_while_statement: { kind: "loop", form: "do-while", body: (n) => n.namedChildren.find((c) => c.type === "block" || c.type === "control_structure_body") ?? null, postTest: true },
      when_expression: { kind: "branch", form: "when", condition: (n) => n.namedChildren.find((c) => c.type === "when_subject") ?? null, arms: (n) => n.namedChildren.filter((c) => c.type === "when_entry").map((c) => {
        const conds = [...c.childrenForFieldName("condition"), ...c.namedChildren.filter((x) => x.type === "when_condition")].filter((x): x is NonNullable<typeof x> => !!x);
        const body = c.namedChildren.filter((x) => !conds.some((y) => y.id === x.id) && !/comment/.test(x.type));
        return { label: conds.length ? `case ${conds.map((x) => x.text).join(", ").slice(0, 40)}` : "else", body };
      }) },
      try_expression: { kind: "try", body: (n) => n.namedChildren.find((c) => c.type === "block") ?? null, finally: (n) => n.namedChildren.find((c) => c.type === "finally_block")?.namedChildren.find((c) => c.type === "block") ?? null,
        handlers: (n) => n.namedChildren.filter((c) => c.type === "catch_block").map((c) => ({ label: "catch", body: c.namedChildren.find((x) => x.type === "block") ?? null, binds: c.namedChildren.find((x) => x.type === "identifier") ?? null })) },
      return_expression: { kind: "exit", form: "return" },
      throw_expression: { kind: "exit", form: "throw" },
      jump_expression: (n) => (/^return/.test(n.text) ? { kind: "exit", form: "return" } : /^throw/.test(n.text) ? { kind: "exit", form: "throw" } : /^break/.test(n.text) ? { kind: "exit", form: "break" } : /^continue/.test(n.text) ? { kind: "exit", form: "continue" } : null),
      // `break@outer` / `continue@outer`: label "break@" + the label's name
      labeled_expression: (n) => { const l = n.namedChildren.find((c) => c.type === "label")?.text ?? ""; return l === "break@" ? { kind: "exit", form: "break" } : l === "continue@" ? { kind: "exit", form: "continue" } : null; },
      // `break` / `continue` alone on a line are read as plain names by this grammar
      identifier: (n) => (n.text === "break" ? { kind: "exit", form: "break" } : n.text === "continue" ? { kind: "exit", form: "continue" } : null),
      line_comment: { kind: "ignore" }, block_comment: { kind: "ignore" },
    },
    // `outer@ for (...)` carries label "outer@"; `continue@outer` names identifier "outer"
    labelOf: (n, jump) => (jump ? (n.type === "labeled_expression" ? n.namedChildren.find((c) => c.type === "identifier")?.text ?? null : null) : (n.namedChildren.find((c) => c.type === "label")?.text.replace(/@$/, "") ?? null)),
    // `i++`, `--i`: read and written
    assigns: { unary_expression: { left: (n) => (/^(\+\+|--)|(\+\+|--)$/.test(n.text) ? n.childForFieldName("argument") : null), compound: true } },
    declares: { for_statement: (n) => { const v = n.namedChildren.find((c) => c.type === "variable_declaration"); const id = v?.namedChildren.find((c) => c.type === "identifier"); return id ? { names: [id], form: "for", value: null } : null; } },
  },
  stringValue: (n) => kotlinString(n),
  arguments: {
    items: { value_argument: { key: (n) => (n.children.some((c) => c?.type === "=") ? n.namedChildren[0] ?? null : null), value: (n) => n.namedChildren[n.namedChildren.length - 1] ?? null } },
    lists: ["collection_literal"], concat: ["+"], implicitFields: true,
    dynString: (n) => n.type === "string_literal" && kotlinString(n) === null,
    formatCallees: /(^|\.)format$/,
  },
  conditionals: [],
  decorators: {
    types: ["annotation"],
    of: (def) => kid(def, "modifiers")?.namedChildren.filter((c) => c.type === "annotation") ?? [],
    read: (deco) => {
      const ci = kid(deco, "constructor_invocation");
      const ut = ci ? kid(ci, "user_type") : kid(deco, "user_type");
      const ids = ut ? kids(ut, "identifier") : [];
      const callee = ids.length === 1 ? ids[0]! : ut;
      return callee ? { callee, args: ci ? kid(ci, "value_arguments") : null } : null;
    },
  },
  // a bare name passed as an argument is a property or local, never a function (Kotlin needs `::f`)
  valueTypes: ["callable_reference"],
  methodReferences: { callable_reference: methodRef, navigation_expression: methodRef },
  hooks: {
    import: importHook,
    package_header: () => "handled",
    // companion object members are members of the enclosing class: `A.stat()`
    companion_object: (n) => { const b = kid(n, "class_body"); return b ? { visit: [b] } : "handled"; },
  },
  exportsMode: "all-top-level",
  filePackage: (root) => packageOf(root),

  builtins: KOTLIN_BUILTINS,
  builtinTypes: BUILTIN_TYPES,
  resolve: {
    strategy: "package-directory",
    stdlibModules: new Set(["java", "javax", "jdk", "sun", "kotlin", "android", "dalvik", "scala"]),
    stdlibWall: { key: "jvm-stdlib", name: "JVM platform libraries (JDK, Kotlin, Android SDK)" },
    uniqueNameFallback: "never",
  },
};
