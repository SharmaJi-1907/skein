import type { SyntaxNode } from "../grammar.js";
import { ifRule, stmtsAfter, caseLabel, type BodySpec } from "../generic/body.js";

/** Level 3 for C (docs/level3.md): block-scoped locals, switch fall-through, goto drawn as an exit. */

function declName(d: SyntaxNode | null): SyntaxNode | null {
  let cur = d;
  while (cur && cur.type !== "identifier") {
    if (cur.type === "function_declarator" && cur.childForFieldName("declarator")?.type !== "parenthesized_declarator") return null; // a prototype, not a variable
    cur = cur.childForFieldName("declarator") ?? cur.namedChildren.find((c) => /declarator|identifier/.test(c.type)) ?? null;
  }
  return cur;
}

export const C_BODY: BodySpec = {
  flow: {
    if_statement: ifRule("condition", "consequence", "alternative"),
    for_statement: { kind: "loop", form: "for", body: "body" },
    while_statement: { kind: "loop", form: "while", body: "body" },
    do_statement: { kind: "loop", form: "do-while", body: "body", postTest: true },
    switch_statement: { kind: "branch", form: "switch", condition: "condition", fallthrough: true, arms: (n) => (n.childForFieldName("body")?.namedChildren ?? []).filter((c) => c.type === "case_statement").map((c) => {
      const v = c.childForFieldName("value");
      return { label: caseLabel(v, !v), body: stmtsAfter(c, (x) => x.id === v?.id) };
    }) },
    return_statement: { kind: "exit", form: "return" },
    break_statement: { kind: "exit", form: "break" },
    continue_statement: { kind: "exit", form: "continue" },
    goto_statement: { kind: "exit", form: "goto" },
    labeled_statement: { kind: "wrap", body: (n) => n.namedChildren[n.namedChildCount - 1] ?? null },
    comment: { kind: "ignore" },
  },
  blocks: ["compound_statement"],
  opaque: [],
  identifiers: ["identifier"],
  members: { field_expression: "argument" },
  skip: ["comment", "string_literal", "char_literal", "primitive_type", "type_identifier", "sized_type_specifier", "struct_specifier", "type_descriptor"],
  params: (fn) => {
    const fd = fn.childForFieldName("declarator");
    let cur: SyntaxNode | null = fd; while (cur && cur.type !== "function_declarator") cur = cur.childForFieldName("declarator");
    const ps = cur?.childForFieldName("parameters"); if (!ps) return [];
    return ps.namedChildren.filter((p) => p.type === "parameter_declaration").map((p) => ({ id: declName(p.childForFieldName("declarator")), type: p.childForFieldName("type")?.text ?? null }))
      .filter((x): x is { id: SyntaxNode; type: string | null } => !!x.id).map((x) => ({ name: x.id.text, node: x.id, type: x.type }));
  },
  declares: {
    declaration: (n) => {
      const type = n.childForFieldName("type")?.text ?? null;
      const ds = n.childrenForFieldName("declarator").filter((d): d is SyntaxNode => !!d);
      const names = ds.map((d) => declName(d.type === "init_declarator" ? d.childForFieldName("declarator") : d)).filter((x): x is SyntaxNode => !!x);
      if (!names.length) return null;
      const init = ds.find((d) => d.type === "init_declarator")?.childForFieldName("value") ?? null;
      return { names, form: "var", type, value: init };
    },
  },
  assigns: { assignment_expression: { left: "left" }, update_expression: { left: "argument", compound: true } },
  patternNames: (n) => (n.type === "identifier" ? [n] : []),
  blockScoped: true,
};
