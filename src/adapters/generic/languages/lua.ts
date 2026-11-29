import type { SyntaxNode } from "../../grammar.js";
import { chainedIf } from "../body.js";
import type { Declared, HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * Lua for the generic tier. Grammar: tree-sitter-lua.
 *
 *  - `function f()` (global), `local function f()` (meta.local), `function M.f()` (meta.static, a member of table M),
 *    `function M:m()` (a method: `self` is the table it is called on), `M.f = function () end` and `f = function () end`
 *    at module level, `local f = function () end`.
 *  - `local x = require("a.b")` / `require "a.b"` (imports; `x` is bound to the module), `dofile` / `loadfile` with a
 *    literal path (imports relative to the working directory), `return M` (the module's value: export "default").
 *  - `setmetatable(Dog, {__index = Animal})`, `setmetatable(Dog, Animal)`, `local Dog = setmetatable({}, {__index = Animal})`
 *    at module level: an `inherit` reference from Dog to Animal (resolved as probable: lookups fall through __index).
 * Name lookup (module tables, require bindings, globals shared across files) is in src/resolve/dynamic/lua.ts.
 */


/** Level 3: `if` with sibling `elseif` / `else` clauses. */
const LUA_IF = chainedIf({
  cond: "condition",
  then: (n) => n.childForFieldName("consequence"),
  alts: (n) => n.childrenForFieldName("alternative").filter((c): c is NonNullable<typeof c> => !!c),
  isElse: (c) => c.type === "else_statement",
  elseBody: (c) => c.childForFieldName("body"),
});

export const LUA_BUILTINS: ReadonlySet<string> = new Set((
  "print pairs ipairs next type tostring tonumber error assert pcall xpcall select rawget rawset rawequal rawlen setmetatable getmetatable unpack " +
  "collectgarbage require module table string math os io coroutine debug utf8 package bit bit32 jit ffi _G _ENV _VERSION arg " +
  // host runtimes: their APIs are globals provided by the embedding program, not project code
  "ngx love vim redis box awesome minetest"
).split(" "));

function luaString(n: SyntaxNode): string | null {
  if (n.type !== "string") return null;
  const c = n.childForFieldName("content");
  if (!c) return "";
  return c.namedChildren.some((x) => x.type !== "escape_sequence") ? null : c.text.replace(/\\(.)/g, (_m, ch: string) => ({ n: "\n", t: "\t", r: "\r" } as Record<string, string>)[ch] ?? ch);
}

/** `a.b.c` text of a table path, or null when computed. */
function tablePath(n: SyntaxNode | null): string | null {
  if (!n) return null;
  if (n.type === "identifier") return n.text;
  if (n.type === "dot_index_expression") { const t = tablePath(n.childForFieldName("table")); const f = n.childForFieldName("field"); return t && f ? `${t}.${f.text}` : null; }
  return null;
}

function fnName(n: SyntaxNode): string | null {
  const nm = n.childForFieldName("name");
  if (!nm) return null;
  if (nm.type === "identifier") return nm.text;
  if (nm.type === "dot_index_expression") return nm.childForFieldName("field")?.text ?? null;
  if (nm.type === "method_index_expression") return nm.childForFieldName("method")?.text ?? null;
  return null;
}
function fnOwner(n: SyntaxNode): string | null {
  const nm = n.childForFieldName("name");
  if (!nm || nm.type === "identifier") return null;
  return tablePath(nm.childForFieldName("table"));
}

function luaParameters(fn: SyntaxNode, h: SpecHelpers): Declared[] {
  const ps = h.field(fn, "parameters");
  return (ps?.namedChildren ?? []).filter((c) => c.type === "identifier").map((c) => ({ name: c.text, type: null, node: c }));
}

/** `require("x")` / `require "x"`: the module name, "?" when computed, null when not a require call. */
function requireOf(n: SyntaxNode | null | undefined, h: SpecHelpers): string | null {
  if (!n || n.type !== "function_call") return null;
  const f = n.childForFieldName("name");
  if (f?.type !== "identifier" || f.text !== "require") return null;
  const a = n.childForFieldName("arguments")?.namedChildren[0];
  return (a ? h.str(a) : null) ?? "?";
}

/** The table a `setmetatable(x, mt)` makes x fall back to: `{__index = Y}` or `Y` (when Y.__index = Y). */
function metaBase(mt: SyntaxNode | undefined): SyntaxNode | null {
  if (!mt) return null;
  if (mt.type === "identifier") return mt;
  if (mt.type === "table_constructor") {
    for (const f of mt.namedChildren) if (f.type === "field" && f.childForFieldName("name")?.text === "__index") { const v = f.childForFieldName("value"); if (v && (v.type === "identifier" || v.type === "dot_index_expression")) return v; }
  }
  return null;
}
function setmetatableCall(n: SyntaxNode | null | undefined): { target: SyntaxNode; base: SyntaxNode } | null {
  if (!n || n.type !== "function_call" || n.childForFieldName("name")?.text !== "setmetatable") return null;
  const [t, mt] = n.childForFieldName("arguments")?.namedChildren ?? [];
  const base = metaBase(mt);
  return t && base ? { target: t, base } : null;
}

function singleSide(n: SyntaxNode, t: string): SyntaxNode | null {
  if (n.parent?.type === "variable_declaration") return null;
  const l = n.namedChildren.find((c) => c.type === t)?.namedChildren ?? [];
  return l.length === 1 ? l[0]! : null;
}

function declNames(n: SyntaxNode): SyntaxNode | null {
  const a = n.namedChildren.find((c) => c.type === "assignment_statement");
  return (a ?? n).namedChildren.find((c) => c.type === "variable_list") ?? null;
}
function declValue(n: SyntaxNode): SyntaxNode | null {
  const a = n.namedChildren.find((c) => c.type === "assignment_statement");
  const vals = a?.namedChildren.find((c) => c.type === "expression_list")?.namedChildren ?? [];
  return vals.length === 1 ? vals[0]! : null;
}

function localDeclHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const names = declNames(n)?.namedChildren.filter((c) => c.type === "identifier") ?? [];
  const value = declValue(n);
  if (names.length !== 1 || !value) return "continue";
  const mod = requireOf(value, h);
  if (mod !== null) {
    if (mod === "?") { h.addImport({ module: "?", names: null, style: "dynamic", node: n, reason: "require with a module name computed at runtime" }); h.walk(value); }
    else h.addImport({ module: mod, names: null, aliases: { [names[0]!.text]: mod }, style: "import", node: n });
    return "handled";
  }
  // `local api = vim.api`, `local fmt = string.format`: an alias of a standard-library or host table, not a definition
  if (h.owner === "<module>" && !h.conditional && (value.type === "dot_index_expression" || value.type === "identifier")) {
    const path = tablePath(value);
    if (path && LUA_BUILTINS.has(path.split(".")[0]!) && path !== "require") {
      h.addImport({ module: path, names: null, aliases: { [names[0]!.text]: path }, style: "import", node: n });
      return "handled";
    }
  }
  const sm = setmetatableCall(value);
  if (sm && h.owner === "<module>" && sm.target.type === "table_constructor") {
    const b = tablePath(sm.base);
    if (b) h.addReference({ kind: "inherit", target: b, node: sm.base, from: names[0]!.text, localHead: false });
  }
  return "continue";
}

function callHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const mod = requireOf(n, h);
  if (mod !== null) {
    h.addImport({ module: mod, names: null, style: mod === "?" ? "dynamic" : "import", node: n, reason: mod === "?" ? "require with a module name computed at runtime" : undefined });
    return mod === "?" ? { visit: [n.childForFieldName("arguments")!] } : "handled";
  }
  const f = n.childForFieldName("name");
  if (f?.type === "identifier" && (f.text === "dofile" || f.text === "loadfile")) {
    const a = n.childForFieldName("arguments")?.namedChildren[0];
    const p = a ? h.str(a) : null;
    if (p !== null) h.addImport({ module: p, names: null, style: "dynamic", node: n, reason: `${f.text}("${p}") is relative to the working directory, which is not known` });
  }
  const sm = setmetatableCall(n);
  if (sm && h.owner === "<module>") {
    const t = tablePath(sm.target); const b = tablePath(sm.base);
    if (t && b && t !== b) h.addReference({ kind: "inherit", target: b, node: sm.base, from: t, localHead: false });
  }
  return "continue";
}

/** Module-level `f = function () end`, `M.f = function () end`. */
function assignHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  if (n.parent?.type === "variable_declaration") return "continue";
  const vars = n.namedChildren.find((c) => c.type === "variable_list")?.namedChildren ?? [];
  const vals = n.namedChildren.find((c) => c.type === "expression_list")?.namedChildren ?? [];
  // `M.f = nil`, `M.f = other`, `a.b, c = ...`: the field no longer (only) holds the function defined for it
  vars.forEach((v, i) => {
    if (v.type !== "dot_index_expression" || vals[i]?.type === "function_definition") return;
    const path = tablePath(v); if (path) h.addReference({ kind: "write_global", target: path, node: v, localHead: false });
  });
  if (h.owner !== "<module>") return "continue";
  if (vars.length !== 1 || vals.length !== 1 || vals[0]!.type !== "function_definition") return "continue";
  const v = vars[0]!;
  if (v.type === "identifier") { h.defineFunction(v.text, vals[0]!); return "handled"; }
  if (v.type === "dot_index_expression") {
    const owner = tablePath(v.childForFieldName("table")); const field = v.childForFieldName("field");
    if (owner && field) { h.defineFunction(field.text, vals[0]!, undefined, { name: owner, static: true }); return "handled"; }
  }
  return "continue";
}

function returnHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  if (h.owner === "<module>" && n.parent?.type === "chunk") {
    const vals = n.namedChildren.find((c) => c.type === "expression_list")?.namedChildren ?? [];
    if (vals.length === 1 && vals[0]!.type === "identifier") h.exportName("default", vals[0]!.text);
  }
  return "continue";
}

export const lua: LanguageSpec = {
  language: "lua",
  grammar: "lua",
  family: ["lua"],

  classes: {},
  functions: {
    function_declaration: {
      name: (n) => fnName(n),
      owner: (n) => fnOwner(n),
      emptyBodyOk: true,
      modifiers: (n) => ({ static: n.childForFieldName("name")?.type === "dot_index_expression", local: n.children.some((c) => c?.type === "local") }),
    },
  },
  functionValues: ["function_definition"],
  declarations: {
    variable_declaration: { name: (n) => declNames(n), value: (n) => declValue(n) },
    for_numeric_clause: { name: "name", localOnly: true },
    for_generic_clause: { name: (n) => n.namedChildren.find((c) => c.type === "variable_list") ?? null, localOnly: true },
  },
  parameters: luaParameters,
  patterns: { names: ["identifier"], skipFields: ["table", "field", "method"] },
  assignments: {
    // `x = v` and `a, b = ...` outside a `local` declaration: reassignments
    assignment_statement: { left: (n) => singleSide(n, "variable_list") ?? (n.parent?.type === "variable_declaration" ? null : n.namedChildren.find((c) => c.type === "variable_list") ?? null), right: (n) => singleSide(n, "expression_list"), multi: true },
  },
  typeName: () => null,
  blocks: ["block", "do_statement"],
  skip: ["comment", "number", "nil", "true", "false", "string", "vararg_expression", "hash_bang_line"],

  calls: { function_call: { callee: "name", args: "arguments" } },
  identifiers: ["identifier"],
  members: {
    dot_index_expression: { object: "table", property: "field" },
    method_index_expression: { object: "table", property: "method" },
  },
  transparent: ["parenthesized_expression"],
  receivers: { self: "self" },
  stringValue: (n) => luaString(n),
  // Level 3 (docs/level3.md): control flow inside a unit; `local` names live in their block
  body: {
    blockScoped: true,
    flow: {
      if_statement: LUA_IF.ifRule,
      elseif_statement: LUA_IF.elifRule,
      for_statement: { kind: "loop", form: "for", body: "body" },
      while_statement: { kind: "loop", form: "while", body: "body" },
      repeat_statement: { kind: "loop", form: "repeat-until", body: "body", postTest: true },
      return_statement: { kind: "exit", form: "return" },
      break_statement: { kind: "exit", form: "break" },
      goto_statement: { kind: "exit", form: "goto" },
      label_statement: { kind: "ignore" },
      comment: { kind: "ignore" }, empty_statement: { kind: "ignore" },
    },
    declares: { for_statement: (n) => { const c = n.childForFieldName("clause"); if (!c) return null; const names = c.type === "for_numeric_clause" ? [c.childForFieldName("name")].filter((x): x is NonNullable<typeof x> => !!x) : (c.namedChildren.find((x) => x.type === "variable_list")?.namedChildren.filter((x) => x.type === "identifier") ?? []); return { names, form: "for", value: null }; } }, // the clause's expressions are read by the loop step
  },
  // bridge detection (RawReference.args): `{ k = v }` tables are entries
  arguments: { lists: ["table_constructor"], maps: [{ types: ["table_constructor"], pair: "field", key: "name", value: "value" }], concat: [".."], formatCallees: /(^|\.)format$/ },
  conditionals: ["if_statement", "elseif_statement", "else_statement", "while_statement", "repeat_statement", "for_statement"],
  hooks: {
    variable_declaration: localDeclHook,
    function_call: callHook,
    assignment_statement: assignHook,
    return_statement: returnHook,
  },
  exportsMode: "explicit",

  builtins: LUA_BUILTINS,
  builtinTypes: new Set(),
  resolve: {
    strategy: "module-path",
    extensions: [".lua"],
    stdlibWall: { key: "lua-stdlib", name: "Lua standard library and host runtime" },
    uniqueNameFallback: "always",
  },
};
