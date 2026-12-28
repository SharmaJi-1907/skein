import type { SyntaxNode } from "../../grammar.js";
import { tidyDefines } from "../../../domain/defines.js";
import { ifRule, stmtsAfter, caseLabel } from "../body.js";
import type { Declared, Heritage, HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * C++ (and Arduino .ino, CUDA .cu) for the generic tier. Grammar: tree-sitter-cpp 0.23.
 *
 * Shape of what is reported (the include resolver in src/resolve/strategies/include.ts reads it):
 *  - namespaces qualify names: `namespace a { void f(); class C { void m(); }; }` → `a.f`, `a.C`, `a.C.m`.
 *  - out-of-line definitions `void a::C::m() {}` are methods `a.C.m` (owner from the qualified declarator).
 *  - member declarations in a class body (`void m();`) are method nodes without a body (meta.abstract); a definition
 *    with the same signature later in the same file replaces it. Overloads get meta.overloads.
 *  - file-level prototypes (`void f(int);`, also inside `extern "C" { }`) are not nodes: their (qualified) names are
 *    exports, which is what the resolver reads as "declared here" (as the C adapter does).
 *  - function-like macros are function nodes with meta.macro; preprocessor branches are conditional (D15).
 *  - `using namespace X;` is reported as a star import of X.
 */

const PREPROC = ["preproc_if", "preproc_ifdef", "preproc_else", "preproc_elif", "preproc_elifdef"];

export const CPP_BUILTINS: ReadonlySet<string> = new Set((
  // C library functions commonly called unqualified from C++, and Arduino core API (implicitly included in .ino sketches)
  "printf fprintf sprintf snprintf puts putchar scanf malloc calloc realloc free exit abort atoi atof strtol strtod memcpy memmove memset memcmp " +
  "strcpy strncpy strcat strcmp strncmp strlen strchr strstr abs fabs sqrt pow sin cos tan atan2 floor ceil round fmod exp log assert " +
  "int long short char float double bool unsigned signed sizeof alignof decltype typeid static_cast dynamic_cast reinterpret_cast const_cast offsetof va_start va_end va_arg " +
  "pinMode digitalWrite digitalRead analogRead analogWrite analogReference delay delayMicroseconds millis micros attachInterrupt detachInterrupt " +
  "interrupts noInterrupts tone noTone shiftIn shiftOut pulseIn map constrain min max random randomSeed bitRead bitWrite bitSet bitClear " +
  "Serial Serial1 Serial2 Serial3 Wire SPI EEPROM F PROGMEM yield"
).split(" "));

const PRIMITIVES = new Set("void bool char wchar_t char8_t char16_t char32_t short int long float double signed unsigned size_t ssize_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t intptr_t uintptr_t ptrdiff_t byte boolean word String".split(" "));
const SMART_POINTERS = new Set(["shared_ptr", "unique_ptr", "weak_ptr", "std.shared_ptr", "std.unique_ptr", "std.weak_ptr"]);

// ---------- declarators ----------

/** The function_declarator under a (pointer/reference-wrapped) declarator, or null (a variable, a function pointer). */
export function functionDeclarator(d: SyntaxNode | null): SyntaxNode | null {
  let cur = d;
  while (cur && (cur.type === "pointer_declarator" || cur.type === "reference_declarator" || cur.type === "attributed_declarator")) cur = cur.childForFieldName("declarator") ?? cur.namedChildren.find((c) => /declarator/.test(c.type)) ?? null;
  if (cur?.type !== "function_declarator") return null;
  const inner = cur.childForFieldName("declarator");
  return inner && inner.type !== "parenthesized_declarator" ? cur : null; // `void (*fp)(int)` is a variable
}

/** Scope parts and the last name of a declarator name: `a::C::m` → { scope: ["a","C"], name: "m" }. */
function splitQualified(n: SyntaxNode): { scope: string[]; name: string } | null {
  const scope: string[] = [];
  let cur: SyntaxNode | null = n;
  while (cur && cur.type === "qualified_identifier") {
    const s = cur.childForFieldName("scope");
    if (s) { const sn = s.type === "template_type" ? s.childForFieldName("name") : s; if (!sn) return null; scope.push(sn.text); }
    cur = cur.childForFieldName("name");
  }
  if (!cur) return null;
  if (cur.type === "template_function") cur = cur.childForFieldName("name");
  if (!cur) return null;
  if (cur.type === "operator_name" || cur.type === "destructor_name") return { scope, name: cur.text.replace(/\s+/g, "") };
  if (/identifier$/.test(cur.type)) return { scope, name: cur.text };
  return null;
}

function declaratorName(fd: SyntaxNode | null): { scope: string[]; name: string } | null {
  const d = fd?.childForFieldName("declarator");
  return d ? splitQualified(d) : null;
}

const fdOf = (n: SyntaxNode): SyntaxNode | null => (n.type === "function_declarator" ? n : functionDeclarator(n.childForFieldName("declarator")));

function paramList(n: SyntaxNode): SyntaxNode | null {
  if (n.type === "lambda_expression") return n.childForFieldName("declarator")?.childForFieldName("parameters") ?? null;
  if (n.type === "preproc_function_def") return n.childForFieldName("parameters");
  return fdOf(n)?.childForFieldName("parameters") ?? null;
}

function innermostName(d: SyntaxNode | null): SyntaxNode | null {
  let cur = d;
  while (cur) {
    if (cur.type === "identifier" || cur.type === "field_identifier") return cur;
    cur = cur.childForFieldName("declarator") ?? cur.namedChildren.find((c) => /declarator|identifier/.test(c.type)) ?? null;
  }
  return null;
}

/** Parameter types joined, names and defaults removed: the overload signature. */
function signature(n: SyntaxNode): string | null {
  const fd = fdOf(n);
  const ps = fd?.childForFieldName("parameters");
  if (!fd || !ps) return null;
  const parts: string[] = [];
  for (const p of ps.namedChildren) {
    if (p.type === "comment") continue;
    const t = p.childForFieldName("type")?.text ?? p.text;
    const d = p.childForFieldName("declarator");
    const shape = d ? d.text.replace(/\[[^\]]*\]/g, "[]").replace(/[A-Za-z_]\w*/g, "").replace(/=.*$/, "") : "";
    parts.push(`${t}${shape}`.replace(/\s+/g, ""));
  }
  const quals = fd.namedChildren.filter((c) => c.type === "type_qualifier").map((c) => c.text).join(" ");
  const sig = parts.join(",") + (quals ? ` ${quals}` : "");
  return sig === "void" ? "" : sig;
}

// ---------- types ----------

export function cppTypeName(nIn: SyntaxNode): string | null {
  let n: SyntaxNode | null = nIn;
  if (n.type === "type_descriptor") n = n.childForFieldName("type");
  if (!n) return null;
  switch (n.type) {
    case "primitive_type": case "sized_type_specifier": return "int";
    case "type_identifier": return n.text;
    case "struct_specifier": case "class_specifier": case "union_specifier": case "enum_specifier": { const nm = n.childForFieldName("name"); return nm ? cppTypeName(nm) : null; }
    case "template_type": {
      const name = n.childForFieldName("name")?.text ?? null;
      if (name && SMART_POINTERS.has(name)) { const a = n.childForFieldName("arguments")?.namedChildren[0]; return a ? cppTypeName(a) : null; }
      return name;
    }
    case "qualified_identifier": {
      const parts: string[] = [];
      let cur: SyntaxNode | null = n;
      while (cur && cur.type === "qualified_identifier") {
        const s = cur.childForFieldName("scope"); if (s) parts.push(s.type === "template_type" ? (s.childForFieldName("name")?.text ?? "?") : s.text);
        cur = cur.childForFieldName("name");
      }
      if (!cur) return null;
      if (cur.type === "template_type") {
        const last = cur.childForFieldName("name")?.text ?? "?";
        const full = [...parts, last].join(".");
        if (SMART_POINTERS.has(full)) { const a = cur.childForFieldName("arguments")?.namedChildren[0]; return a ? cppTypeName(a) : null; }
        return full;
      }
      return [...parts, cur.text].join(".");
    }
    default: return null; // auto, decltype, function types
  }
}

// ---------- parameters ----------

function parameters(fn: SyntaxNode): Declared[] {
  const ps = paramList(fn);
  if (!ps) return [];
  const out: Declared[] = [];
  for (const p of ps.namedChildren) {
    if (p.type === "identifier") { out.push({ name: p.text, type: null, node: p }); continue; } // macro parameters
    if (!/parameter_declaration$/.test(p.type)) continue;
    const nm = innermostName(p.childForFieldName("declarator"));
    if (!nm) continue;
    const t = p.childForFieldName("type");
    out.push({ name: nm.text, type: t ? cppTypeName(t) : null, node: nm });
  }
  return out;
}

// ---------- classes ----------

function className(n: SyntaxNode): string | null {
  if (!n.childForFieldName("body")) return null; // forward declaration / elaborated type: not a definition
  const nm = n.childForFieldName("name");
  if (nm) { const q = nm.type === "qualified_identifier" ? splitQualified(nm) : null; return q ? [...q.scope, q.name].join(".") : nm.type === "template_type" ? (nm.childForFieldName("name")?.text ?? null) : nm.text; }
  // typedef struct { ... } Name;
  if (n.parent?.type === "type_definition") { const d = innermostName(n.parent.childForFieldName("declarator")); return d?.text ?? null; }
  return null;
}

function heritage(n: SyntaxNode): Heritage[] {
  const out: Heritage[] = [];
  for (const c of n.namedChildren) {
    if (c.type !== "base_class_clause") continue;
    for (const b of c.namedChildren) if (b.type === "type_identifier" || b.type === "qualified_identifier" || b.type === "template_type") out.push({ node: b, relation: "extends" });
  }
  return out;
}

// ---------- functions ----------

function fnName(n: SyntaxNode): string | null { return declaratorName(fdOf(n))?.name ?? null; }

/** `void a::C::m() {}` → "a.C"; unqualified → null. */
function fnOwner(n: SyntaxNode): string | null {
  const q = declaratorName(fdOf(n));
  return q && q.scope.length ? q.scope.join(".") : null;
}

function specifiers(n: SyntaxNode): SyntaxNode[] {
  // for a member declarator, the specifiers live on the enclosing field_declaration / declaration
  const holder = n.type === "function_declarator" ? (n.parent?.type === "field_declaration" || n.parent?.type === "declaration" ? n.parent : n.parent?.parent ?? n) : n;
  return holder.namedChildren;
}

function fnModifiers(n: SyntaxNode): { static?: boolean; abstract?: boolean } {
  const sp = specifiers(n);
  const holder = n.type === "function_declarator" ? n.parent : n;
  return {
    static: sp.some((c) => c.type === "storage_class_specifier" && c.text === "static"),
    abstract: !!holder && /=\s*0\s*;?\s*$/.test(holder.text), // pure virtual
  };
}

function atFileScope(n: SyntaxNode): boolean {
  for (let p = n.parent; p; p = p.parent) {
    if (p.type === "translation_unit") return true;
    if (p.type === "linkage_specification" || p.type === "declaration_list" || PREPROC.includes(p.type) || p.type === "template_declaration") continue;
    return false;
  }
  return false;
}

function fnMeta(n: SyntaxNode, h: SpecHelpers): Record<string, unknown> | null {
  const meta: Record<string, unknown> = {};
  const sp = specifiers(n);
  if (sp.some((c) => c.type === "virtual" || (c.type === "storage_class_specifier" && c.text === "virtual")) || /^\s*virtual\b/.test((n.type === "function_declarator" ? n.parent : n)?.text ?? "")) meta.virtual = true;
  const fd = fdOf(n);
  if (fd?.namedChildren.some((c) => c.type === "virtual_specifier" && c.text === "override")) meta.override = true;
  if (fd?.parent?.type !== "function_declarator" && fnOwner(n)) meta.outOfLine = true;
  const name = fnName(n);
  if (n.type === "function_definition" && atFileScope(n) && !fnOwner(n) && n.parent?.type !== "declaration_list") {
    if (name === "main") meta.entryPoint = "main";
    if (/\.ino$/i.test(h.relPath) && (name === "setup" || name === "loop")) meta.entryPoint = `arduino ${name}`;
  }
  return Object.keys(meta).length ? meta : null;
}

// ---------- hooks ----------

function includeHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const p = n.childForFieldName("path");
  if (!p) return "handled";
  const sys = p.type === "system_lib_string";
  const module = sys ? p.text.replace(/^<|>$/g, "") : (h.str(p) ?? p.text.replace(/^"|"$/g, ""));
  if (p.type !== "string_literal" && !sys) return "handled"; // #include MACRO
  h.addImport({ module, names: null, style: sys ? "include_system" : "include_local", node: n, reason: h.conditional && !h.atTop ? "include inside a preprocessor conditional; which branch is compiled depends on build flags" : undefined });
  return "handled";
}

/** File-level prototype → export its (namespace-qualified) name. In a class body → a member declaration (method node). */
function declarationHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const fd = functionDeclarator(n.childForFieldName("declarator"));
  if (!fd) return "continue";
  if (n.parent?.type === "field_declaration_list") return { visit: [fd] };
  if (h.owner === "<module>" && isVexingObject(n, fd)) { // `Encoder enc(PIN_A, PIN_B);` is an object: a global, constructed here
    h.addReference({ target: cppTypeName(n.childForFieldName("type")!)!, node: n, form: "construct" });
    return "continue";
  }
  if (h.owner === "<module>") {
    const q = declaratorName(fd);
    if (q) {
      const ns: string[] = [];
      for (let p = n.parent; p; p = p.parent) if (p.type === "namespace_definition") { const nm = p.childForFieldName("name"); if (nm) ns.unshift(nm.text.replace(/::/g, ".")); }
      h.exportName([...ns, ...q.scope, q.name].join("."), null);
    }
  }
  return "handled"; // a local prototype inside a function body declares nothing callable here
}

/**
 * C++'s most vexing parse: `Encoder enc(PIN_A, PIN_B);` at file scope, every argument a bare name (Arduino globals built
 * from macros), reads as a prototype of a function taking types PIN_A and PIN_B. When the same file uses the name as an
 * object (`enc.read()`, `enc->read()`), the prototype reading is impossible (a function has no members), so it is the
 * declaration of a global of the declared class type, constructed with those arguments.
 */
function isVexingObject(n: SyntaxNode, fd: SyntaxNode): boolean {
  const id = fd.childForFieldName("declarator");
  const params = fd.childForFieldName("parameters");
  const t = n.childForFieldName("type");
  if (id?.type !== "identifier" || !params || !t || !(t.type === "type_identifier" || t.type === "qualified_identifier" || t.type === "template_type")) return false;
  const name = cppTypeName(t); if (!name || PRIMITIVES.has(name)) return false;
  const ps = params.namedChildren.filter((c) => c.type !== "comment");
  if (!ps.length || !ps.every((p) => p.type === "parameter_declaration" && !p.childForFieldName("declarator"))) return false;
  return objectNames(n.tree.rootNode).has(id.text);
}

const OBJECT_NAMES = new WeakMap<object, Set<string>>();
/** Names used as the object of a member access (`x.m`, `x->m`) anywhere in the file. */
function objectNames(root: SyntaxNode): Set<string> {
  const key = root.tree as object;
  let set = OBJECT_NAMES.get(key);
  if (set) return set;
  set = new Set();
  for (const fe of root.descendantsOfType("field_expression")) { const a = fe.childForFieldName("argument"); if (a?.type === "identifier") set.add(a.text); }
  OBJECT_NAMES.set(key, set);
  return set;
}

function fieldDeclarationHook(n: SyntaxNode): HookResult {
  const fd = functionDeclarator(n.childForFieldName("declarator"));
  return fd ? { visit: [fd] } : "continue";
}

/** `using namespace X;` → star import of X. `using X::y;` is left alone (its target is resolved through X when called). */
function usingHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  if (!n.children.some((c) => c?.type === "namespace")) return "handled";
  const target = n.namedChildren.find((c) => c.type === "identifier" || c.type === "qualified_identifier" || c.type === "namespace_identifier");
  if (target) h.addImport({ module: target.text.replace(/::/g, ".").replace(/^\./, ""), names: ["*"], style: "star", node: n, reason: h.conditional && !h.atTop ? "using-directive inside a block or conditional" : "using namespace: names of the namespace are visible here without qualification" });
  return "handled";
}

/** `Motor m(3);` / `Motor m{3};` declares and constructs: a constructor reference to the declared class. */
function initDeclaratorHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const v = n.childForFieldName("value");
  const t = n.parent?.childForFieldName("type");
  if (v && t && (v.type === "argument_list" || v.type === "initializer_list") && (t.type === "type_identifier" || t.type === "qualified_identifier" || t.type === "template_type")) {
    const name = cppTypeName(t);
    if (name && !PRIMITIVES.has(name)) h.addReference({ target: name, node: n, form: "construct" });
  }
  return "continue";
}

function isIncludeGuard(n: SyntaxNode): boolean {
  if (n.type !== "preproc_ifdef" || n.parent?.type !== "translation_unit") return false;
  if (n.children[0]?.type !== "#ifndef") return false;
  const name = n.childForFieldName("name")?.text;
  const first = n.namedChildren.find((c) => c.type !== "identifier" && c.type !== "comment");
  return !!name && first?.type === "preproc_def" && first.childForFieldName("name")?.text === name;
}

function cppString(n: SyntaxNode): string | null {
  if (n.type === "string_literal") {
    let out = "";
    for (const c of n.namedChildren) { if (c.type === "string_content") out += c.text; else if (c.type === "escape_sequence") out += c.text; else return null; }
    return out;
  }
  if (n.type === "raw_string_literal") return n.namedChildren.find((c) => c.type === "raw_string_content")?.text ?? null;
  if (n.type === "concatenated_string") {
    let out = "";
    for (const c of n.namedChildren) { const s = cppString(c); if (s === null) return null; out += s; }
    return out;
  }
  return null;
}

/**
 * Export / visibility macros the grammar reads as names (`class LEVELDB_EXPORT Status {`, `FOO_API void f();`) are
 * blanked before parsing, keeping offsets. Only all-caps tokens in a class head before the real name, and all-caps
 * tokens ending in _EXPORT/_API/_DLL/_PUBLIC/_DECL at the start of a declaration.
 */
function maskExportMacros(text: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, " ");
  return text
    .replace(/\b(class|struct)(\s+)([A-Z][A-Z0-9_]{2,})(?=\s+[A-Za-z_]\w*\s*(final\b|[:{]))/g, (_m, k: string, sp: string, mac: string) => k + sp + blank(mac))
    .replace(/^([ \t]*)([A-Z][A-Z0-9_]*_(EXPORT|API|DLL|PUBLIC|DECL))\b(?=[ \t]+[A-Za-z_])/gm, (_m, ind: string, mac: string) => ind + blank(mac));
}

export const cpp: LanguageSpec = {
  language: "cpp",
  grammar: "cpp",
  family: ["cpp", "c"],

  classes: {
    class_specifier: { classKind: "class", name: className, heritage },
    struct_specifier: { classKind: "struct", name: className, heritage },
    union_specifier: { classKind: "union", name: className },
    enum_specifier: { classKind: "enum", name: className },
  },
  functions: {
    function_definition: { name: fnName, owner: fnOwner, returns: "type", modifiers: fnModifiers, meta: fnMeta, signature, also: (n) => n.namedChildren.filter((c) => c.type === "field_initializer_list") },
    // a member declared (not defined) in a class body: reached through the field_declaration / declaration hooks
    function_declarator: { memberOnly: true, name: fnName, body: "__none__", modifiers: fnModifiers, meta: fnMeta, signature },
    preproc_function_def: { name: "name", body: "value", meta: () => ({ macro: true }) },
  },
  functionValues: ["lambda_expression"],
  lexicalThis: ["lambda_expression"],
  declarations: {
    init_declarator: { name: "declarator", value: "value", type: (n) => (n.parent?.type === "declaration" || n.parent?.type === "field_declaration" ? n.parent.childForFieldName("type") : null) },
    declaration: { name: (n) => n, type: "type", onlyIf: (n) => !n.namedChildren.some((c) => c.type === "init_declarator") },
    field_declaration: { name: (n) => n, type: "type", value: "default_value", field: true },
    for_range_loop: { name: "declarator", type: "type", localOnly: true },
  },
  parameters,
  patterns: { names: ["identifier", "field_identifier"], skipFields: ["type", "value", "default_value", "size", "parameters", "arguments", "body", "right"] },
  assignments: { assignment_expression: { left: "left", right: "right" }, update_expression: { left: "argument" } },
  typeName: (n) => cppTypeName(n),
  blocks: ["compound_statement"],
  skip: ["comment", "string_literal", "raw_string_literal", "concatenated_string", "char_literal", "number_literal", "true", "false", "null", "nullptr",
    "primitive_type", "sized_type_specifier", "type_descriptor", "template_argument_list", "template_parameter_list", "access_specifier", "static_assert_declaration",
    "preproc_def", "preproc_call", "preproc_error", "preproc_pragma", "friend_declaration", "alias_declaration", "type_definition", "attribute_declaration", "concept_definition"],

  calls: {
    call_expression: { callee: "function", args: "arguments" },
    new_expression: { callee: "type", args: "arguments", construct: true },
  },
  identifiers: ["identifier", "type_identifier", "namespace_identifier"],
  members: {
    field_expression: { object: "argument", property: "field" },
    qualified_identifier: { object: "scope", property: "name" },
  },
  transparent: ["parenthesized_expression", "qualified_identifier"],
  transparentFields: { template_function: "name", template_method: "name", template_type: "name" },
  scopedNames: true,
  receivers: { this: "self" },
  stringValue: (n) => cppString(n),
  // Level 3 (docs/level3.md): control flow inside a unit
  body: {
    blockScoped: true,
    flow: {
      if_statement: ifRule("condition", "consequence", "alternative"),
      for_statement: { kind: "loop", form: "for", body: "body" },
      for_range_loop: { kind: "loop", form: "for-range", body: "body" },
      while_statement: { kind: "loop", form: "while", body: "body" },
      do_statement: { kind: "loop", form: "do-while", body: "body", postTest: true },
      switch_statement: { kind: "branch", form: "switch", condition: "condition", fallthrough: true, arms: (n) => (n.childForFieldName("body")?.namedChildren ?? []).filter((c) => c.type === "case_statement").map((c) => {
        const v = c.childForFieldName("value");
        return { label: caseLabel(v, !v), body: stmtsAfter(c, (x) => x.id === v?.id) };
      }) },
      try_statement: { kind: "try", body: "body", handlers: (n) => n.namedChildren.filter((c) => c.type === "catch_clause").map((c) => ({ label: "catch", body: c.childForFieldName("body"), binds: c.childForFieldName("parameters")?.descendantsOfType("identifier").slice(-1)[0] ?? null })) },
      return_statement: { kind: "exit", form: "return" },
      throw_statement: { kind: "exit", form: "throw" },
      break_statement: { kind: "exit", form: "break" },
      continue_statement: { kind: "exit", form: "continue" },
      goto_statement: { kind: "exit", form: "goto" },
      co_return_statement: { kind: "exit", form: "return" },
      labeled_statement: { kind: "wrap", body: (n) => n.namedChildren[n.namedChildCount - 1] ?? null },
      comment: { kind: "ignore" },
    },
    declares: { for_range_loop: (n) => { const d = n.childForFieldName("declarator"); return d ? { names: d.type === "identifier" ? [d] : d.descendantsOfType("identifier").slice(0, 1), form: "for", value: n.childForFieldName("right") } : null; } },
  },
  // bridge detection (RawReference.args)
  // `PREFIX "cmd_vel"`: adjacent literals joined with a macro the build may define: built at build time, never a literal
  arguments: { lists: ["initializer_list"], concat: ["+"], implicitFields: true, formatCallees: /(^|\.)(format|sprintf|snprintf)$/,
    dynString: (n) => n.type === "concatenated_string" && cppString(n) === null },
  conditionals: [],
  preprocessor: { types: PREPROC, guard: isIncludeGuard },
  methodReferences: {
    // `&handler`, `&Node::callback`: a function named as a value
    pointer_expression: (n) => {
      if (n.children[0]?.type !== "&") return null;
      const a = n.childForFieldName("argument");
      if (!a) return null;
      if (a.type === "identifier") return { object: null, name: a };
      if (a.type === "qualified_identifier") { const s = a.childForFieldName("scope"); const nm = a.childForFieldName("name"); return s && nm && nm.type === "identifier" ? { object: s, name: nm } : null; }
      return null;
    },
  },
  hooks: {
    preproc_include: includeHook,
    declaration: declarationHook,
    field_declaration: fieldDeclarationHook,
    using_declaration: usingHook,
    init_declarator: initDeclaratorHook,
    // template parameters and requires clauses hold no calls of this unit
    template_declaration: (n) => ({ visit: n.namedChildren.filter((c) => c.type !== "template_parameter_list" && c.type !== "requires_clause") }),
  },
  exportsMode: "all-top-level",
  prepareText: (text) => maskExportMacros(tidyDefines(text)),
  namespaces: {
    namespace_definition: { name: (n) => n.childForFieldName("name")?.text.replace(/::/g, ".") ?? null, body: "body", qualify: true },
    linkage_specification: { name: () => null, body: "body" },
  },

  builtins: CPP_BUILTINS,
  builtinTypes: PRIMITIVES,
  resolve: {
    strategy: "include",
    stdlibWall: { key: "cpp-stdlib", name: "C++ standard library and system headers" },
    uniqueNameFallback: "always",
  },
};
