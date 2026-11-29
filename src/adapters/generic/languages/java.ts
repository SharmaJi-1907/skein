import type { SyntaxNode } from "../../grammar.js";
import type { Declared, Heritage, HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * Java for the generic tier. Grammar: tree-sitter-java 0.23. Family: Java and Kotlin (they call each other).
 * Every top-level node gets meta.namespace = the file's `package`; the package-directory resolver
 * (src/resolve/strategies/package-directory.ts) resolves names by the package each file declares.
 * Imports: `import a.b.C;` → { module "a.b.C", names ["C"] }; `import a.b.*;` → star of "a.b";
 * `import static a.b.C.m;` → { module "a.b.C.m", names ["m"] }; `import static a.b.C.*;` → star of "a.b.C".
 */

export const JAVA_LANG: ReadonlySet<string> = new Set(("String Math StrictMath System Integer Long Double Float Boolean Character Byte Short Object Thread Runtime " +
  "StringBuilder StringBuffer Class Enum Record Iterable Comparable Runnable CharSequence Number Void ClassLoader Process ProcessBuilder ThreadLocal " +
  "Exception RuntimeException Error Throwable IllegalArgumentException IllegalStateException NullPointerException UnsupportedOperationException " +
  "IndexOutOfBoundsException ArithmeticException ClassCastException InterruptedException CloneNotSupportedException AssertionError " +
  "Override Deprecated SuppressWarnings FunctionalInterface SafeVarargs").split(" "));

const PRIMS = ["int", "long", "short", "byte", "char", "float", "double", "boolean", "void", "var"];

export function javaTypeName(n: SyntaxNode): string | null {
  switch (n.type) {
    case "type_identifier": return n.text === "var" ? null : n.text;
    case "scoped_type_identifier": return n.text.replace(/\s+/g, "").replace(/<[^>]*>/g, "");
    case "generic_type": { const t = n.namedChildren.find((c) => c.type === "type_identifier" || c.type === "scoped_type_identifier"); return t ? javaTypeName(t) : null; }
    case "integral_type": case "floating_point_type": case "boolean_type": case "void_type": return "int";
    case "array_type": return "Array";
    default: return null;
  }
}

function modifiersOf(n: SyntaxNode): SyntaxNode | null { return n.namedChildren.find((c) => c.type === "modifiers") ?? null; }
const hasMod = (n: SyntaxNode, m: string) => !!modifiersOf(n)?.children.some((c) => c?.type === m);

function heritage(n: SyntaxNode): Heritage[] {
  const out: Heritage[] = [];
  const ref = (t: SyntaxNode) => (t.type === "generic_type" ? (t.namedChildren[0] ?? t) : t);
  const sup = n.childForFieldName("superclass");
  if (sup) for (const t of sup.namedChildren) out.push({ node: ref(t), relation: "extends" });
  for (const c of n.namedChildren) {
    if (c.type === "super_interfaces" || c.type === "extends_interfaces") {
      const list = c.namedChildren.find((x) => x.type === "type_list") ?? c;
      for (const t of list.namedChildren) out.push({ node: ref(t), relation: n.type === "interface_declaration" ? "extends" : "implements" });
    }
  }
  return out;
}

function parameters(fn: SyntaxNode): Declared[] {
  const ps = fn.childForFieldName("parameters");
  if (!ps) return [];
  if (ps.type === "identifier") return [{ name: ps.text, type: null, node: ps }];
  const out: Declared[] = [];
  for (const p of ps.namedChildren) {
    if (p.type === "identifier") { out.push({ name: p.text, type: null, node: p }); continue; }
    if (p.type !== "formal_parameter" && p.type !== "spread_parameter") continue;
    const nm = p.childForFieldName("name") ?? p.namedChildren.find((c) => c.type === "variable_declarator")?.childForFieldName("name") ?? null;
    const t = p.childForFieldName("type") ?? p.namedChildren.find((c) => /type/.test(c.type)) ?? null;
    if (nm) out.push({ name: nm.text, type: t && p.type === "formal_parameter" ? javaTypeName(t) : null, node: nm });
  }
  return out;
}

function signature(n: SyntaxNode): string | null {
  const ps = n.childForFieldName("parameters");
  if (!ps) return null;
  return ps.namedChildren.filter((p) => p.type === "formal_parameter" || p.type === "spread_parameter").map((p) => (p.childForFieldName("type") ?? p.namedChildren.find((c) => /type/.test(c.type)))?.text.replace(/\s+/g, "") ?? "?").join(",");
}

function methodMeta(n: SyntaxNode): Record<string, unknown> | null {
  const name = n.childForFieldName("name")?.text;
  if (name === "main" && hasMod(n, "static")) {
    const ps = n.childForFieldName("parameters")?.namedChildren.filter((p) => p.type === "formal_parameter" || p.type === "spread_parameter") ?? [];
    if (ps.length === 1 && /String/.test(ps[0]!.text)) return { entryPoint: "main" };
  }
  return null;
}

function javaString(n: SyntaxNode): string | null {
  if (n.type === "element_value_pair") { const v = n.childForFieldName("value"); return v ? javaString(v) : null; }
  if (n.type !== "string_literal" && n.type !== "text_block") return null;
  let out = "";
  for (const c of n.namedChildren) {
    if (c.type === "string_fragment" || c.type === "multiline_string_fragment") out += c.text;
    else if (c.type === "escape_sequence") out += c.text;
    else return null;
  }
  return out;
}

function importHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const path = n.namedChildren.find((c) => c.type === "scoped_identifier" || c.type === "identifier");
  if (!path) return "handled";
  const module = path.text.replace(/\s+/g, "");
  if (n.namedChildren.some((c) => c.type === "asterisk")) h.addImport({ module, names: ["*"], style: "star", node: n });
  else { const last = module.split(".").pop()!; h.addImport({ module, names: [last], style: "from", node: n }); }
  return "handled";
}

export function packageOf(root: SyntaxNode): string | null {
  const p = root.namedChildren.find((c) => c.type === "package_declaration");
  const id = p?.namedChildren.find((c) => c.type === "scoped_identifier" || c.type === "identifier");
  return id ? id.text.replace(/\s+/g, "") : null;
}

export const java: LanguageSpec = {
  language: "java",
  grammar: "java",
  family: ["java", "kotlin"],

  classes: {
    class_declaration: { classKind: "class", heritage },
    interface_declaration: { classKind: "interface", heritage },
    enum_declaration: { classKind: "enum", heritage },
    record_declaration: { classKind: "record", heritage },
    annotation_type_declaration: { classKind: "annotation" },
  },
  functions: {
    method_declaration: { modifiers: (n) => ({ static: hasMod(n, "static"), abstract: hasMod(n, "abstract") }), returns: "type", meta: methodMeta, signature },
    constructor_declaration: { signature },
    compact_constructor_declaration: {},
  },
  functionValues: ["lambda_expression"],
  lexicalThis: ["lambda_expression"],
  declarations: {
    variable_declarator: { name: "name", value: "value", type: (n) => n.parent?.childForFieldName("type") ?? null, field: true, alsoLocal: true },
    enhanced_for_statement: { name: "name", type: "type", localOnly: true },
    catch_formal_parameter: { name: "name", localOnly: true },
    resource: { name: "name", type: "type", value: "value" },
  },
  parameters,
  patterns: { names: ["identifier"], skipFields: ["type", "value", "dimensions"] },
  assignments: { assignment_expression: { left: "left", right: "right" } },
  typeName: (n) => javaTypeName(n),
  blocks: ["block", "switch_block", "constructor_body"],
  skip: ["line_comment", "block_comment", "string_literal", "text_block", "character_literal", "decimal_integer_literal", "hex_integer_literal", "decimal_floating_point_literal",
    "true", "false", "null_literal", "type_arguments", "type_parameters", "dimensions", "package_declaration", ...PRIMS.map((p) => `${p}_type`)],

  calls: {
    method_invocation: { receiver: "object", method: "name", args: "arguments" },
    object_creation_expression: { callee: "type", args: "arguments", construct: true, block: (n) => n.namedChildren.find((c) => c.type === "class_body") ?? null },
    explicit_constructor_invocation: { callee: "constructor", args: "arguments" },
  },
  identifiers: ["identifier", "type_identifier"],
  members: {
    field_access: { object: "object", property: "field" },
    scoped_identifier: { object: "scope", property: "name" },
  },
  transparent: ["parenthesized_expression"],
  transparentFields: { generic_type: (n) => n.namedChildren.find((c) => c.type === "type_identifier" || c.type === "scoped_type_identifier") ?? null },
  receivers: { this: "self", super: "super" },
  stringValue: (n) => javaString(n),
  // bridge detection (RawReference.args): annotation `key = value` pairs are keywords
  arguments: { items: { element_value_pair: { key: "key", value: "value" } }, lists: ["element_value_array_initializer", "array_initializer"], concat: ["+"], implicitFields: true, formatCallees: /(^|\.)(format|formatted)$/ },
  conditionals: [],
  decorators: {
    types: ["annotation", "marker_annotation"],
    of: (def) => modifiersOf(def)?.namedChildren.filter((c) => c.type === "annotation" || c.type === "marker_annotation") ?? [],
    read: (deco) => { const nm = deco.childForFieldName("name"); return nm ? { callee: nm, args: deco.childForFieldName("arguments") } : null; },
  },
  // fields and methods are separate namespaces: a bare name passed as an argument is a variable, never a method
  valueTypes: ["method_reference"],
  methodReferences: {
    method_reference: (n) => {
      const kids = n.namedChildren;
      if (kids.length < 2) return null;
      const name = kids[kids.length - 1]!;
      if (name.type !== "identifier") return null; // Foo::new
      return { object: kids[0]!, name };
    },
  },
  hooks: {
    import_declaration: importHook,
    package_declaration: () => "handled",
  },
  exportsMode: "all-top-level",
  filePackage: (root) => packageOf(root),

  builtins: JAVA_LANG,
  builtinTypes: new Set([...JAVA_LANG, ...PRIMS, "int", "Array"]),
  resolve: {
    strategy: "package-directory",
    stdlibModules: new Set(["java", "javax", "jdk", "sun", "kotlin", "android", "dalvik", "scala"]),
    stdlibWall: { key: "jvm-stdlib", name: "JVM platform libraries (JDK, Kotlin, Android SDK)" },
    uniqueNameFallback: "never",
  },
};
