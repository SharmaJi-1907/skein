import type { SyntaxNode } from "../grammar.js";
import { chainedIf, caseLabel, type BodySpec, type FlowRule } from "../generic/body.js";

/**
 * Level 3 for Python (docs/level3.md). Python scoping: every name a function assigns is its local for the whole function
 * (unless `global` / `nonlocal`); comprehensions and lambdas have their own scope; there is no block scope.
 */

const isClause = (c: SyntaxNode) => c.type === "elif_clause" || c.type === "else_clause";
const PY_IF = chainedIf({
  cond: "condition",
  then: (n) => n.childForFieldName("consequence"),
  alts: (n) => n.namedChildren.filter(isClause),
  isElse: (c) => c.type === "else_clause",
  elseBody: (c) => c.childForFieldName("body"),
});
const elseOf = (n: SyntaxNode) => n.namedChildren.find((c) => c.type === "else_clause")?.childForFieldName("body") ?? null;

function patternNames(n: SyntaxNode): SyntaxNode[] {
  if (n.type === "identifier") return [n];
  if (/^(pattern_list|tuple_pattern|list_pattern|tuple|list|parenthesized_expression|list_splat_pattern|expression_list)$/.test(n.type)) return n.namedChildren.flatMap(patternNames);
  return []; // attribute / subscript targets are not names
}

const flow: Record<string, FlowRule> = {
  if_statement: PY_IF.ifRule,
  elif_clause: PY_IF.elifRule,
  for_statement: { kind: "loop", form: "for", body: "body", else: elseOf },
  while_statement: { kind: "loop", form: "while", body: "body", else: elseOf },
  try_statement: { kind: "try", body: "body",
    finally: (n) => n.namedChildren.find((c) => c.type === "finally_clause")?.namedChildren.find((c) => c.type === "block") ?? null,
    handlers: (n) => [
      ...n.namedChildren.filter((c) => c.type === "except_clause" || c.type === "except_group_clause").map((c) => ({ label: "catch", body: c.namedChildren.find((x) => x.type === "block") ?? null, binds: c.descendantsOfType("as_pattern")[0]?.childForFieldName("alias")?.descendantsOfType("identifier")[0] ?? null })),
      ...n.namedChildren.filter((c) => c.type === "else_clause").map((c) => ({ label: "else", body: c.childForFieldName("body") })),
    ] },
  match_statement: { kind: "branch", form: "match", condition: "subject", arms: (n) => (n.childForFieldName("body")?.namedChildren ?? []).filter((c) => c.type === "case_clause").map((c) => {
    const pats = c.namedChildren.filter((x) => x.type === "case_pattern");
    return { label: pats.length === 1 && pats[0]!.text === "_" ? "default" : caseLabel(pats[0] ?? null, false), body: c.childForFieldName("consequence") };
  }) },
  with_statement: { kind: "wrap", body: "body", header: (n) => n.namedChildren.find((c) => c.type === "with_clause") ?? null },
  return_statement: { kind: "exit", form: "return" },
  raise_statement: { kind: "exit", form: "throw" },
  break_statement: { kind: "exit", form: "break" },
  continue_statement: { kind: "exit", form: "continue" },
  comment: { kind: "ignore" },
  pass_statement: { kind: "ignore" },
};

export const PY_BODY: BodySpec = {
  flow: {
    ...flow,
    expression_statement: (n) => (n.namedChildren[0]?.type === "yield" ? { kind: "exit", form: "yield" } : null),
  },
  blocks: ["block"],
  opaque: ["function_definition", "class_definition", "decorated_definition", "lambda"],
  identifiers: ["identifier"],
  // attribute names and keyword-argument names are not variables
  members: { attribute: "object", keyword_argument: "value" },
  skip: ["comment", "type"],
  params: (fn) => {
    const ps = fn.childForFieldName("parameters"); if (!ps) return [];
    const out: { name: string; node: SyntaxNode; type?: string | null; default?: string | null }[] = [];
    for (const p of ps.namedChildren) {
      let id: SyntaxNode | null = null; let type: string | null = null; let def: string | null = null;
      if (p.type === "identifier") id = p;
      else if (p.type === "typed_parameter") { id = p.namedChildren.find((c) => c.type === "identifier" || /splat_pattern/.test(c.type)) ?? null; type = p.childForFieldName("type")?.text ?? null; }
      else if (p.type === "default_parameter" || p.type === "typed_default_parameter") { id = p.childForFieldName("name"); type = p.childForFieldName("type")?.text ?? null; def = p.childForFieldName("value")?.text ?? null; }
      else if (/splat_pattern/.test(p.type)) id = p.namedChildren[0] ?? null;
      if (id && /splat_pattern/.test(id.type)) id = id.namedChildren[0] ?? null;
      if (id && id.type === "identifier") out.push({ name: id.text, node: id, type, default: def });
    }
    return out;
  },
  declares: {
    for_statement: (n) => { const l = n.childForFieldName("left"); return l ? { names: patternNames(l), form: "for", value: n.childForFieldName("right") } : null; },
    as_pattern: (n) => { const a = n.childForFieldName("alias"); return a ? { names: a.descendantsOfType("identifier"), form: "with", value: n.namedChildren[0] ?? null } : null; },
    named_expression: (n) => { const nm = n.childForFieldName("name"); return nm ? { names: [nm], form: "assign", value: n.childForFieldName("value") } : null; },
  },
  assigns: { assignment: { left: "left" }, augmented_assignment: { left: "left", compound: true } },
  patternNames,
  blockScoped: false,
  assignDeclares: true,
  notLocal: (n) => (n.type === "global_statement" || n.type === "nonlocal_statement" ? n.namedChildren.filter((c) => c.type === "identifier").map((c) => c.text) : null),
  innerScopes: Object.fromEntries(["list_comprehension", "set_comprehension", "dictionary_comprehension", "generator_expression"].map((t) => [t, (n: SyntaxNode) => n.descendantsOfType("for_in_clause").flatMap((f) => { const l = f.childForFieldName("left"); return l ? patternNames(l) : []; })])),
};
