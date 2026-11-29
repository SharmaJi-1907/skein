import type { SyntaxNode } from "../../grammar.js";
import type { LanguageSpec, SpecHelpers } from "../spec.js";
import { javascript, jsHeritage, jsParameters } from "./javascript.js";

/**
 * TypeScript and TSX for the generic tier. Grammars: tree-sitter-typescript 0.23 (`typescript` for .ts/.mts/.cts,
 * `tsx` for .tsx). Everything JavaScript does, plus interfaces, enums, type aliases, abstract members, declared types
 * of parameters / locals / fields (the basis of `probable` typed-receiver edges) and parameter properties.
 */

/** Wrappers whose methods are those of their type argument. */
const TRANSPARENT_GENERICS = new Set(["Readonly", "Partial", "Required", "NonNullable"]);

/** A type annotation as one class name: `Foo`, `ns.Foo`, `Foo<T>` → Foo, `Foo | null` → Foo, `Foo[]` → Array. Anything else: null. */
export function tsTypeName(nIn: SyntaxNode, h?: SpecHelpers): string | null {
  let n: SyntaxNode | null = nIn;
  if (n.type === "type_annotation" || n.type === "opting_type_annotation") n = n.namedChildren[0] ?? null;
  if (!n) return null;
  switch (n.type) {
    case "type_identifier": case "nested_type_identifier": case "predefined_type": return n.text;
    case "generic_type": {
      const name = n.childForFieldName("name")?.text ?? null;
      if (name && TRANSPARENT_GENERICS.has(name)) { const arg = n.childForFieldName("type_arguments")?.namedChildren[0]; return arg ? tsTypeName(arg, h) : null; }
      return name;
    }
    case "array_type": case "tuple_type": return "Array";
    case "function_type": return "Function";
    case "parenthesized_type": return n.namedChildren[0] ? tsTypeName(n.namedChildren[0], h) : null;
    case "readonly_type": return n.namedChildren[0] ? tsTypeName(n.namedChildren[0], h) : null;
    case "union_type": {
      const flat: SyntaxNode[] = [];
      const collect = (u: SyntaxNode) => { for (const c of u.namedChildren) if (c.type === "union_type") collect(c); else flat.push(c); };
      collect(n);
      const real = flat.filter((c) => !/^(null|undefined)$/.test(c.text));
      return real.length === 1 ? tsTypeName(real[0]!, h) : null;
    }
    default: return null;
  }
}

const memberMods = (n: SyntaxNode) => ({
  static: n.children.some((c) => c?.type === "static"),
  async: n.children.some((c) => c?.type === "async"),
  abstract: n.children.some((c) => c?.type === "abstract") || n.type === "abstract_method_signature",
});

export const typescript: LanguageSpec = {
  ...javascript,
  language: "typescript",
  grammar: "typescript",
  grammarByExtension: { ".tsx": "tsx" },

  classes: {
    ...javascript.classes,
    abstract_class_declaration: { classKind: "class", heritage: jsHeritage },
    interface_declaration: { classKind: "interface", heritage: jsHeritage },
    enum_declaration: { classKind: "enum" },
    type_alias_declaration: { classKind: "type", body: "__none__" },
  },
  functions: {
    function_declaration: { returns: "return_type", modifiers: (n) => ({ async: n.children.some((c) => c?.type === "async") }) },
    generator_function_declaration: { returns: "return_type" },
    method_definition: { memberOnly: true, returns: "return_type", modifiers: memberMods },
    method_signature: { memberOnly: true, returns: "return_type", modifiers: memberMods },
    abstract_method_signature: { memberOnly: true, returns: "return_type", modifiers: memberMods },
  },
  declarations: {
    ...javascript.declarations,
    variable_declarator: { ...javascript.declarations.variable_declarator!, type: "type" },
    public_field_definition: { name: "name", type: "type", value: "value", field: true },
  },
  parameters: jsParameters(tsTypeName),
  typeName: tsTypeName,
  // overload signatures and `declare` blocks have no bodies; type-only syntax never holds a call
  skip: [...javascript.skip, "type_annotation", "type_arguments", "type_parameters", "function_signature", "ambient_declaration", "index_signature", "property_signature", "type_predicate_annotation", "asserts_annotation"],
  identifiers: [...javascript.identifiers, "type_identifier"],
  members: { ...javascript.members, nested_type_identifier: { object: "module", property: "name" } },
  transparent: [...(javascript.transparent ?? []), "non_null_expression", "satisfies_expression"],
  hooks: {
    ...javascript.hooks,
    // `namespace NS { ... }`: its members are walked as module-level code (a limit: they are not qualified as NS.x)
    internal_module: (n) => { const b = n.childForFieldName("body"); return b ? { visit: [b] } : "handled"; },
    module: (n) => { const b = n.childForFieldName("body"); return b ? { visit: [b] } : "handled"; },
  },

  resolve: { ...javascript.resolve, extensions: [".ts", ".tsx", ".d.ts", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"], configFiles: ["tsconfig.json", "jsconfig.json"] },
  builtinTypes: new Set(("string number boolean bigint symbol object void never Array ReadonlyArray Map ReadonlyMap Set ReadonlySet WeakMap WeakSet Promise PromiseLike " +
    "Record Pick Omit Exclude Extract ReturnType Parameters InstanceType Awaited Date RegExp Error Function String Number Boolean Object Symbol BigInt " +
    "Uint8Array Int8Array Uint16Array Int16Array Uint32Array Int32Array Float32Array Float64Array ArrayBuffer DataView Buffer Iterable Iterator AsyncIterable AsyncIterator " +
    "Generator AsyncGenerator URL URLSearchParams Headers Request Response AbortController AbortSignal TextEncoder TextDecoder JSON Math Console").split(" ")),
};
