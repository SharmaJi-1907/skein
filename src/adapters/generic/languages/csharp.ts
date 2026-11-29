import type { SyntaxNode } from "../../grammar.js";
import { ifRule, stmtsAfter, caseLabel } from "../body.js";
import type { Declared, Heritage, HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * C# for the generic tier. Grammar: tree-sitter-c-sharp. Resolved by the package-directory strategy: a file's
 * namespaces (block `namespace A.B { }` or file-scoped `namespace A.B;`) are meta.namespace of its top-level types.
 *  - `using A.B;` → star import of namespace A.B; `using static A.B.C;` → star import of class C's members;
 *    `using X = A.B.C;` → named import with alias X.
 *  - `partial` classes get meta.partial: a member defined in another part is found (probable).
 *  - attributes (`[HttpGet("{id}")]`, `[Route("api/[controller]")]`) are decorate references with literal arguments.
 *  - `static void Main` and top-level statements are entry points.
 */

export const CSHARP_BUILTINS: ReadonlySet<string> = new Set(("Console Math MathF String Convert Guid DateTime DateTimeOffset TimeSpan Task ValueTask Enumerable List Dictionary HashSet " +
  "Environment Path File Directory Exception ArgumentException ArgumentNullException InvalidOperationException NotImplementedException NotSupportedException " +
  "Object Int32 Int64 Double Boolean Char Byte Decimal nameof typeof sizeof Activator Thread Debug Trace StringBuilder Array Tuple ValueTuple Encoding " +
  "GC Random Interlocked Monitor Lazy Nullable BitConverter Buffer Uri Regex CancellationToken Stopwatch").split(" "));
const BUILTIN_TYPES = new Set(("string int long short byte sbyte uint ulong ushort bool double float decimal object char void dynamic var String Int32 Int64 Boolean Double Object " +
  "List IList IEnumerable ICollection IReadOnlyList IReadOnlyCollection Dictionary IDictionary HashSet ISet Task ValueTask Action Func StringBuilder Exception Array Span Memory " +
  "Guid DateTime TimeSpan CancellationToken Stream Uri Lazy Nullable").split(" "));

const kid = (n: SyntaxNode, t: string) => n.namedChildren.find((c) => c.type === t) ?? null;

export function csTypeName(n: SyntaxNode | null): string | null {
  if (!n) return null;
  switch (n.type) {
    case "identifier": return n.text;
    case "qualified_name": return n.text.replace(/\s+/g, "").replace(/<.*$/, "");
    case "generic_name": return kid(n, "identifier")?.text ?? null;
    case "nullable_type": return csTypeName(n.childForFieldName("type") ?? n.namedChildren[0] ?? null);
    case "predefined_type": return n.text;
    case "array_type": return "Array";
    case "implicit_type": return null;
    default: return null;
  }
}

function heritage(n: SyntaxNode): Heritage[] {
  const out: Heritage[] = [];
  const bl = kid(n, "base_list");
  let first = true;
  for (const b of bl?.namedChildren ?? []) {
    const node = b.type === "generic_name" ? kid(b, "identifier") : b.type === "identifier" || b.type === "qualified_name" ? b : null;
    // C# does not mark which base is the class: an `I`-prefixed name followed by a capital is an interface by convention only
    if (node) out.push({ node, relation: first && !/^I[A-Z]/.test(node.text.split(".").pop()!) && n.type !== "interface_declaration" ? "extends" : "implements" });
    first = false;
  }
  return out;
}

const hasModifier = (n: SyntaxNode, m: string) => n.namedChildren.some((c) => c.type === "modifier" && c.text === m);

function parameters(fn: SyntaxNode): Declared[] {
  const ps = fn.childForFieldName("parameters");
  if (!ps) return [];
  if (ps.type === "implicit_parameter" || ps.type === "identifier") return [{ name: ps.text, type: null, node: ps }];
  const out: Declared[] = [];
  for (const p of ps.namedChildren) {
    if (p.type === "implicit_parameter") { out.push({ name: p.text, type: null, node: p }); continue; }
    if (p.type !== "parameter") continue;
    const nm = p.childForFieldName("name");
    if (nm) out.push({ name: nm.text, type: csTypeName(p.childForFieldName("type")), node: nm });
  }
  return out;
}

function signature(n: SyntaxNode): string | null {
  const ps = n.childForFieldName("parameters");
  return ps ? ps.namedChildren.filter((p) => p.type === "parameter").map((p) => p.childForFieldName("type")?.text.replace(/\s+/g, "") ?? "?").join(",") : null;
}

function methodMeta(n: SyntaxNode): Record<string, unknown> | null {
  const meta: Record<string, unknown> = {};
  if (n.childForFieldName("name")?.text === "Main" && hasModifier(n, "static")) meta.entryPoint = "main";
  if (hasModifier(n, "override")) meta.override = true;
  if (hasModifier(n, "virtual")) meta.virtual = true;
  return Object.keys(meta).length ? meta : null;
}

function csString(n: SyntaxNode): string | null {
  if (n.type === "argument" || n.type === "attribute_argument") { const v = n.namedChildren[n.namedChildren.length - 1]; return v ? csString(v) : null; }
  if (n.type === "string_literal") {
    let out = "";
    for (const c of n.namedChildren) { if (c.type === "string_literal_content") out += c.text; else if (c.type === "escape_sequence") out += c.text; else return null; }
    return out;
  }
  if (n.type === "verbatim_string_literal") return n.text.replace(/^@"|"$/g, "").replace(/""/g, '"');
  if (n.type === "raw_string_literal") return n.namedChildren.find((c) => c.type === "raw_string_content")?.text ?? null;
  return null;
}

export const GLOBAL_USING = "global using: applies to every file of the project";

function usingHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const alias = n.childForFieldName("name");
  const target = n.namedChildren.find((c) => c.id !== alias?.id && (c.type === "qualified_name" || c.type === "identifier" || c.type === "generic_name"));
  if (!target) return "handled";
  const module = target.text.replace(/\s+/g, "");
  // `global using X;` applies to every file of the project (src/resolve/strategies/package-directory.ts reads this reason)
  if (n.children.some((c) => c?.type === "global")) { h.addImport({ module, names: ["*"], style: "star", node: n, reason: GLOBAL_USING }); return "handled"; }
  if (alias) { const last = module.split(".").pop()!; h.addImport({ module, names: [last], aliases: { [alias.text]: last }, style: "from", node: n }); }
  else h.addImport({ module, names: ["*"], style: "star", node: n, reason: n.children.some((c) => c?.type === "static") ? null : undefined });
  return "handled";
}

function fileNamespace(root: SyntaxNode): string | null {
  const f = kid(root, "file_scoped_namespace_declaration");
  return f?.childForFieldName("name")?.text.replace(/\s+/g, "") ?? null;
}

export const csharp: LanguageSpec = {
  language: "c_sharp",
  grammar: "c_sharp",
  family: ["c_sharp"],

  classes: {
    class_declaration: { classKind: "class", heritage, meta: (n) => (hasModifier(n, "partial") ? { partial: true } : null) },
    struct_declaration: { classKind: "struct", heritage, meta: (n) => (hasModifier(n, "partial") ? { partial: true } : null) },
    interface_declaration: { classKind: "interface", heritage, meta: (n) => (hasModifier(n, "partial") ? { partial: true } : null) },
    record_declaration: { classKind: "record", heritage },
    enum_declaration: { classKind: "enum" },
  },
  functions: {
    method_declaration: { returns: "returns", meta: methodMeta, signature, modifiers: (n) => ({ static: hasModifier(n, "static"), abstract: hasModifier(n, "abstract"), async: hasModifier(n, "async") }) },
    constructor_declaration: { signature, also: (n) => n.namedChildren.filter((c) => c.type === "constructor_initializer") },
    local_function_statement: { signature },
  },
  functionValues: ["lambda_expression", "anonymous_method_expression"],
  lexicalThis: ["lambda_expression", "anonymous_method_expression"],
  declarations: {
    variable_declarator: { name: "name", value: (n) => { const nm = n.childForFieldName("name")?.id; return n.namedChildren.find((c) => c.id !== nm && c.type !== "bracketed_argument_list") ?? null; }, type: (n) => n.parent?.childForFieldName("type") ?? null, field: true, alsoLocal: true },
    foreach_statement: { name: "left", type: "type", localOnly: true },
    catch_declaration: { name: "name", localOnly: true },
  },
  parameters,
  patterns: { names: ["identifier"], skipFields: ["type"] },
  assignments: { assignment_expression: { left: "left", right: "right" } },
  typeName: (n) => csTypeName(n),
  blocks: ["block", "switch_body"],
  skip: ["comment", "integer_literal", "real_literal", "boolean_literal", "null_literal", "character_literal", "type_argument_list", "type_parameter_list", "predefined_type", "property_declaration", "file_scoped_namespace_declaration"],

  calls: {
    invocation_expression: { callee: "function", args: "arguments" },
    object_creation_expression: { callee: "type", args: "arguments", construct: true, block: "initializer" },
  },
  identifiers: ["identifier"],
  members: {
    member_access_expression: { object: "expression", property: "name" },
    qualified_name: { object: "qualifier", property: "name" },
  },
  transparent: ["parenthesized_expression", "argument"],
  transparentFields: { generic_name: (n) => kid(n, "identifier") },
  receivers: { this: "self", base: "super", this_expression: "self", base_expression: "super" },
  // Level 3 (docs/level3.md): control flow inside a unit
  body: {
    blockScoped: true,
    flow: {
      if_statement: ifRule("condition", "consequence", "alternative"),
      for_statement: { kind: "loop", form: "for", body: "body" },
      foreach_statement: { kind: "loop", form: "foreach", body: "body" },
      while_statement: { kind: "loop", form: "while", body: "body" },
      do_statement: { kind: "loop", form: "do-while", body: "body", postTest: true },
      // C# forbids falling through a non-empty section, but `break` leaves the switch: modelled like C
      switch_statement: { kind: "branch", form: "switch", condition: "value", fallthrough: true, arms: (n) => (n.childForFieldName("body")?.namedChildren ?? []).filter((c) => c.type === "switch_section").map((c) => {
        const lab = c.namedChildren.find((x) => /pattern|case_switch_label|when_clause/.test(x.type)) ?? null;
        return { label: caseLabel(lab, !lab), body: stmtsAfter(c, (x) => /pattern|switch_label|when_clause/.test(x.type)) };
      }) },
      try_statement: { kind: "try", body: "body", finally: (n) => n.namedChildren.find((c) => c.type === "finally_clause")?.namedChildren.find((c) => c.type === "block") ?? null,
        handlers: (n) => n.namedChildren.filter((c) => c.type === "catch_clause").map((c) => ({ label: "catch", body: c.childForFieldName("body"), binds: c.namedChildren.find((x) => x.type === "catch_declaration")?.childForFieldName("name") ?? null })) },
      using_statement: { kind: "wrap", body: "body", header: (n) => n.namedChildren.find((c) => c.id !== n.childForFieldName("body")?.id) ?? null },
      lock_statement: { kind: "wrap", body: "body", header: (n) => n.namedChildren.find((c) => c.id !== n.childForFieldName("body")?.id) ?? null },
      return_statement: { kind: "exit", form: "return" },
      throw_statement: { kind: "exit", form: "throw" },
      break_statement: { kind: "exit", form: "break" },
      continue_statement: { kind: "exit", form: "continue" },
      goto_statement: { kind: "exit", form: "goto" },
      yield_statement: { kind: "exit", form: "yield" },
      labeled_statement: { kind: "wrap", body: (n) => n.namedChildren[n.namedChildCount - 1] ?? null },
      comment: { kind: "ignore" }, empty_statement: { kind: "ignore" },
    },
    declares: { foreach_statement: (n) => { const l = n.childForFieldName("left"); return l ? { names: l.type === "identifier" ? [l] : l.descendantsOfType("identifier"), form: "for", value: n.childForFieldName("right") } : null; } },
  },
  stringValue: (n) => csString(n),
  arguments: {
    items: {
      argument: { key: "name", value: (n) => n.namedChildren[n.namedChildren.length - 1] ?? null },
      attribute_argument: { key: "name", value: (n) => n.namedChildren[n.namedChildren.length - 1] ?? null },
    },
    concat: ["+"], implicitFields: true,
    dynString: (n) => n.type === "interpolated_string_expression",
    formatCallees: /(^|\.)Format$/,
  },
  conditionals: [],
  decorators: {
    types: ["attribute"],
    of: (def) => def.namedChildren.filter((c) => c.type === "attribute_list").flatMap((l) => l.namedChildren.filter((a) => a.type === "attribute")),
    read: (deco) => { const nm = deco.childForFieldName("name"); return nm ? { callee: nm, args: kid(deco, "attribute_argument_list") } : null; },
  },
  hooks: {
    using_directive: usingHook,
    global_statement: (_n, h) => { h.markEntryPoint("top-level statements"); return "continue"; },
  },
  exportsMode: "all-top-level",
  namespaces: { namespace_declaration: { name: (n) => n.childForFieldName("name")?.text.replace(/\s+/g, "") ?? null, body: "body" } },
  filePackage: (root) => fileNamespace(root),

  builtins: CSHARP_BUILTINS,
  builtinTypes: BUILTIN_TYPES,
  resolve: {
    strategy: "package-directory",
    stdlibModules: new Set(["System"]),
    stdlibWall: { key: "dotnet-stdlib", name: ".NET base class library" },
    uniqueNameFallback: "never",
  },
};
