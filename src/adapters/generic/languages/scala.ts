import type { SyntaxNode } from "../../grammar.js";
import { ifRule, caseLabel } from "../body.js";
import type { Declared, Heritage, HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * Scala (.scala, .sc) for the generic tier. Grammar: tree-sitter-scala. Family: Scala and Java. Resolved by the
 * package-directory strategy (packages declared by `package a.b`).
 *  - a companion `object A` and `class A` in one file are one node A (its methods are A.x, as `A.x()` calls them).
 *  - class parameters are fields of the class (meta.fieldTypes).
 *  - `import a.b._` / `a.b.*` → star; `import a.b.{C, D => E}` → one named import per selector.
 *  - annotations (`@deprecated("x")`, `@Path("/x")`) are decorate references with their literal arguments.
 * Limit: a parameterless method called without parentheses (`obj.size`) is not seen as a call.
 */

export const SCALA_BUILTINS: ReadonlySet<string> = new Set(("println print printf require assert assume Some None Option List Seq Vector Map Set Array Nil Right Left Either " +
  "Future Try Success Failure StringBuilder Math System Thread String Int Long Double Boolean Char Unit Any AnyRef Nothing Predef implicitly identity classOf " +
  "Iterator Range BigInt BigDecimal Ordering Tuple2 Exception RuntimeException IllegalArgumentException IllegalStateException sys").split(" "));
const BUILTIN_TYPES = new Set(("String Int Long Double Float Boolean Char Byte Short Unit Any AnyRef Nothing Option Some List Seq Vector Map Set Array Future Try Either " +
  "Iterable Iterator StringBuilder Throwable Exception Function1 Function0").split(" "));

const kid = (n: SyntaxNode, t: string) => n.namedChildren.find((c) => c.type === t) ?? null;

export function scalaTypeName(n: SyntaxNode | null): string | null {
  if (!n) return null;
  switch (n.type) {
    case "type_identifier": case "identifier": return n.text;
    case "stable_type_identifier": return n.text.replace(/\s+/g, "");
    case "generic_type": return scalaTypeName(n.childForFieldName("type"));
    default: return null;
  }
}

function heritage(n: SyntaxNode): Heritage[] {
  const ext = n.childForFieldName("extend");
  if (!ext) return [];
  const out: Heritage[] = [];
  for (const t of ext.childrenForFieldName("type")) {
    if (!t) continue;
    const node = t.type === "generic_type" ? t.childForFieldName("type") : t;
    if (node) out.push({ node, relation: out.length === 0 ? "extends" : "implements" });
  }
  return out;
}

function classMeta(n: SyntaxNode): Record<string, unknown> | null {
  const meta: Record<string, unknown> = {};
  const fields: Record<string, string> = {};
  for (const ps of n.childrenForFieldName("class_parameters")) for (const p of ps?.namedChildren ?? []) {
    if (p.type !== "class_parameter") continue;
    const nm = p.childForFieldName("name"); const t = scalaTypeName(p.childForFieldName("type"));
    if (nm && t) fields[nm.text] = t;
  }
  if (Object.keys(fields).length) meta.fieldTypes = fields;
  if (n.type === "object_definition" && heritage(n).some((h) => h.node.text === "App")) meta.entryPoint = "scala App";
  if (n.type === "trait_definition") meta.classKind = "trait";
  if (n.type === "object_definition") meta.classKind = "object";
  return Object.keys(meta).length ? meta : null;
}

function parameters(fn: SyntaxNode): Declared[] {
  const out: Declared[] = [];
  for (const ps of fn.childrenForFieldName("parameters")) {
    if (!ps) continue;
    if (ps.type === "identifier") { out.push({ name: ps.text, type: null, node: ps }); continue; }
    for (const p of ps.namedChildren) {
      if (p.type === "identifier") { out.push({ name: p.text, type: null, node: p }); continue; }
      if (p.type !== "parameter" && p.type !== "binding") continue;
      const nm = p.childForFieldName("name");
      if (nm) out.push({ name: nm.text, type: scalaTypeName(p.childForFieldName("type")), node: nm });
    }
  }
  return out;
}

function signature(n: SyntaxNode): string | null {
  return n.childrenForFieldName("parameters").map((ps) => (ps?.namedChildren ?? []).filter((p) => p.type === "parameter").map((p) => p.childForFieldName("type")?.text.replace(/\s+/g, "") ?? "?").join(",")).join(")(");
}

function fnMeta(n: SyntaxNode): Record<string, unknown> | null {
  if (n.childForFieldName("name")?.text === "main" && n.parent?.parent?.type === "object_definition") return { entryPoint: "main" };
  return null;
}

function scalaString(n: SyntaxNode): string | null {
  if (n.type !== "string") return null;
  const t = n.text;
  if (t.startsWith('"""')) return t.slice(3, -3);
  return t.length >= 2 ? t.slice(1, -1) : null;
}

function importHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const path = n.childrenForFieldName("path").filter((x): x is SyntaxNode => !!x && x.isNamed).map((x) => x.text).join(".");
  if (!path) return "handled";
  if (kid(n, "namespace_wildcard")) { h.addImport({ module: path, names: ["*"], style: "star", node: n }); return "handled"; }
  const sel = kid(n, "namespace_selectors");
  if (sel) {
    for (const s of sel.namedChildren) {
      if (s.type === "identifier") h.addImport({ module: `${path}.${s.text}`, names: [s.text], style: "from", node: n });
      else if (s.type === "arrow_renamed_identifier" || s.type === "as_renamed_identifier") {
        const nm = s.childForFieldName("name"); const al = s.childForFieldName("alias");
        if (nm && al && al.text !== "_") h.addImport({ module: `${path}.${nm.text}`, names: [nm.text], aliases: { [al.text]: nm.text }, style: "from", node: n });
      } else if (s.type === "namespace_wildcard") h.addImport({ module: path, names: ["*"], style: "star", node: n });
    }
    return "handled";
  }
  const last = path.split(".").pop()!;
  h.addImport({ module: path, names: [last], style: "from", node: n });
  return "handled";
}

function packageOf(root: SyntaxNode): string | null {
  const parts: string[] = [];
  for (const p of root.namedChildren) if (p.type === "package_clause") { const nm = p.childForFieldName("name"); if (nm) parts.push(nm.text.replace(/\s+/g, "")); }
  return parts.length ? parts.join(".") : null;
}

export const scala: LanguageSpec = {
  language: "scala",
  grammar: "scala",
  family: ["scala", "java"],

  classes: {
    class_definition: { classKind: "class", heritage, meta: classMeta },
    object_definition: { classKind: "object", heritage, meta: classMeta },
    trait_definition: { classKind: "trait", heritage, meta: classMeta },
    enum_definition: { classKind: "enum", heritage },
  },
  functions: {
    function_definition: { returns: "return_type", meta: fnMeta, signature },
    function_declaration: { returns: "return_type", signature },
  },
  functionValues: ["lambda_expression"],
  lexicalThis: ["lambda_expression"],
  functionValueBody: (n) => { const ps = n.childForFieldName("parameters"); const rest = n.namedChildren.filter((c) => c.id !== ps?.id); return rest[rest.length - 1] ?? null; },
  declarations: {
    val_definition: { name: "pattern", type: "type", value: "value", field: true, alsoLocal: true, isConst: () => true },
    var_definition: { name: "pattern", type: "type", value: "value", field: true, alsoLocal: true },
  },
  parameters,
  patterns: { names: ["identifier"], skipFields: ["type"] },
  assignments: { assignment_expression: { left: "left", right: "right" } },
  typeName: (n) => scalaTypeName(n),
  blocks: ["block", "template_body", "case_block"],
  skip: ["comment", "block_comment", "integer_literal", "floating_point_literal", "boolean_literal", "null_literal", "character_literal", "type_arguments", "type_parameters", "package_clause"],

  calls: {
    call_expression: { callee: "function", args: "arguments" },
    instance_expression: { calleeChild: ["type_identifier", "stable_type_identifier", "generic_type"], args: "arguments", construct: true },
  },
  identifiers: ["identifier", "type_identifier"],
  members: { field_expression: { object: "value", property: "field" }, stable_type_identifier: { object: (n) => n.namedChildren[0] ?? null, property: (n) => n.namedChildren[n.namedChildren.length - 1] ?? null } },
  transparent: ["parenthesized_expression"],
  transparentFields: { generic_type: "type", generic_function: "function" },
  receivers: { this: "self", super: "super" },
  // Level 3 (docs/level3.md): control flow inside a unit
  body: {
    blockScoped: true,
    flow: {
      if_expression: ifRule("condition", "consequence", "alternative"),
      for_expression: { kind: "loop", form: "for", body: "body" },
      while_expression: { kind: "loop", form: "while", body: "body" },
      do_while_expression: { kind: "loop", form: "do-while", body: "body", postTest: true },
      match_expression: { kind: "branch", form: "match", condition: "value", arms: (n) => (n.childForFieldName("body")?.namedChildren ?? []).filter((c) => c.type === "case_clause").map((c) => {
        const p = c.childForFieldName("pattern");
        return { label: p?.type === "wildcard" ? "default" : caseLabel(p, false), body: c.childForFieldName("body") };
      }) },
      try_expression: { kind: "try", body: "body", finally: (n) => n.namedChildren.find((c) => c.type === "finally_clause")?.namedChildren[0] ?? null,
        handlers: (n) => n.namedChildren.filter((c) => c.type === "catch_clause").flatMap((c) => c.descendantsOfType("case_clause").map((cc) => ({ label: "catch", body: cc.childForFieldName("body"), binds: cc.childForFieldName("pattern")?.namedChildren.find((x) => x.type === "identifier") ?? null }))) },
      return_expression: { kind: "exit", form: "return" },
      throw_expression: { kind: "exit", form: "throw" },
      comment: { kind: "ignore" }, block_comment: { kind: "ignore" },
    },
    // `x += 1` is an infix call of `+=` in this grammar
    assigns: { infix_expression: { left: (n) => (/^[-+*\/%|&^]=$|^(<<|>>|\+\+)=$/.test(n.childForFieldName("operator")?.text ?? "") ? n.childForFieldName("left") : null), compound: true } },
    declares: { for_expression: (n) => { const body = n.childForFieldName("body"); const names = n.descendantsOfType("enumerator").filter((x) => !body || x.startIndex < body.startIndex).flatMap((x) => { const p = x.namedChildren[0]; return p?.type === "identifier" ? [p] : []; }); return names.length ? { names, form: "for", value: null } : null; } },
  },
  stringValue: (n) => scalaString(n),
  arguments: {
    items: { assignment_expression: { key: "left", value: "right" } },
    concat: ["+"], implicitFields: true,
    dynString: (n) => n.type === "interpolated_string_expression",
    formatCallees: /(^|\.)format$/,
  },
  conditionals: [],
  decorators: {
    types: ["annotation"],
    of: (def) => def.namedChildren.filter((c) => c.type === "annotation"),
    read: (deco) => { const nm = deco.childForFieldName("name"); return nm ? { callee: nm.type === "generic_type" ? (nm.childForFieldName("type") ?? nm) : nm, args: deco.childForFieldName("arguments") } : null; },
  },
  hooks: {
    import_declaration: importHook,
    package_clause: (n) => { const b = n.childForFieldName("body"); return b ? { visit: [b] } : "handled"; },
  },
  exportsMode: "all-top-level",
  filePackage: (root) => packageOf(root),

  builtins: SCALA_BUILTINS,
  builtinTypes: BUILTIN_TYPES,
  resolve: {
    strategy: "package-directory",
    stdlibModules: new Set(["java", "javax", "jdk", "sun", "scala", "kotlin", "android"]),
    stdlibWall: { key: "jvm-stdlib", name: "JVM platform libraries (JDK, Kotlin, Android SDK)" },
    uniqueNameFallback: "never",
  },
};
