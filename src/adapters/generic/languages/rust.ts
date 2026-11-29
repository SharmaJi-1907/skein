import type { SyntaxNode } from "../../grammar.js";
import { ifRule } from "../body.js";
import type { Declared, HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * Rust for the generic tier. Grammar: tree-sitter-rust. Resolution: src/resolve/strategies/rust-modules.ts.
 *
 * What the syntax gives the resolver:
 *  - classes: struct / enum / union / trait, `impl` blocks (named after their type, so methods are `Type.method`;
 *    `impl Trait for Type` adds an `implements` reference), inline `mod name { }` (classKind "module");
 *  - `mod name;` is an import ("mod name", with `#[path]` as "mod name #[path=…]"); every leaf of a `use` tree is an
 *    import of its full path ("crate::a::B", glob: style star); `extern crate x as y` too;
 *  - macros: `macro_rules! m` is a function unit named "m!"; `m!(…)` is a call to "m!" (path macros "a.b!");
 *    calls written inside macro arguments are token trees, not syntax, and are not visible;
 *  - attributes are `decorate` references from the item they annotate, with their string literals (`#[get("/x")]`);
 *    `#[cfg(…)]` items are meta.conditional; `fn main`, `#[test]`, `#[tokio::main]`, `#[bench]` are meta.entryPoint.
 *  - `self::f()` (a module path) is reported with no receiver; `self.f()` with receiver "self".
 */

const BUILTIN_MACROS = ("println print eprintln eprint format format_args write writeln vec assert assert_eq assert_ne debug_assert debug_assert_eq " +
  "debug_assert_ne panic todo unimplemented unreachable matches dbg include include_str include_bytes env option_env concat stringify line column file " +
  "module_path cfg compile_error thread_local const_format addr_of addr_of_mut").split(" ").map((m) => m + "!");
const BUILTIN_ATTRS = ("derive test cfg cfg_attr allow deny warn forbid expect inline must_use doc path macro_export macro_use repr non_exhaustive deprecated " +
  "no_mangle ignore should_panic bench automatically_derived track_caller cold export_name link link_name used global_allocator proc_macro " +
  "proc_macro_derive proc_macro_attribute rustfmt clippy feature no_std no_main recursion_limit crate_type crate_name windows_subsystem target_feature").split(" ");
const PRELUDE = ("Some None Ok Err Box Vec String Option Result drop Default Clone Copy Send Sync Sized Iterator IntoIterator Extend ToString ToOwned " +
  "Into From TryInto TryFrom AsRef AsMut PartialEq Eq PartialOrd Ord Fn FnMut FnOnce Drop size_of size_of_val align_of").split(" ");

export const RUST_BUILTINS: ReadonlySet<string> = new Set([...BUILTIN_MACROS, ...BUILTIN_ATTRS, ...PRELUDE]);

export const RUST_BUILTIN_TYPES: ReadonlySet<string> = new Set((
  "i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str String Vec Option Result HashMap HashSet BTreeMap BTreeSet VecDeque " +
  "BinaryHeap LinkedList Cell RefCell Mutex RwLock PathBuf Path OsString OsStr Duration Instant Cow Pin"
).split(" "));

/** Wrappers whose methods are those of their type argument (auto-deref). */
const DEREF_WRAPPERS = new Set(["Box", "Rc", "Arc"]);

function pathText(n: SyntaxNode | null): string | null {
  if (!n) return null;
  switch (n.type) {
    case "identifier": case "type_identifier": case "crate": case "super": case "self": case "metavariable": return n.text;
    case "scoped_identifier": case "scoped_type_identifier": {
      const p = n.childForFieldName("path"); const nm = n.childForFieldName("name");
      if (!nm) return null;
      if (!p) return nm.text; // `::name` (absolute)
      const pp = pathText(p); return pp ? `${pp}::${nm.text}` : null;
    }
    case "generic_type": return pathText(n.childForFieldName("type"));
    default: return null;
  }
}

/** A type as one name ("Foo", "a.b.Foo"): references, Box/Rc/Arc, `dyn Trait` and `impl Trait` are looked through. Otherwise null. */
export function rustTypeName(nIn: SyntaxNode | null): string | null {
  let n = nIn;
  for (let i = 0; n && i < 8; i++) {
    switch (n.type) {
      case "reference_type": case "pointer_type": n = n.childForFieldName("type"); continue;
      case "dynamic_type": case "abstract_type": n = n.childForFieldName("trait"); continue;
      case "generic_type": {
        const base = pathText(n.childForFieldName("type"));
        const arg = n.childForFieldName("type_arguments")?.namedChildren[0] ?? null;
        if (base && DEREF_WRAPPERS.has(base) && arg) { n = arg; continue; }
        return base ? base.replace(/::/g, ".") : null;
      }
      case "type_identifier": case "primitive_type": case "scoped_type_identifier": { const t = pathText(n) ?? n.text; return t.replace(/::/g, "."); }
      default: return null;
    }
  }
  return null;
}

/** Type parameter names in scope of a function: its own and those of an enclosing impl / trait. */
function typeParams(fn: SyntaxNode): Set<string> {
  const out = new Set<string>();
  for (let x: SyntaxNode | null = fn; x; x = x.parent) {
    const tp = x.childForFieldName("type_parameters");
    if (tp) for (const c of tp.namedChildren) { const nm = c.childForFieldName("name") ?? (c.type === "type_identifier" ? c : null); if (nm) out.add(nm.text); }
    if (x.type === "trait_item") out.add("Self");
    if (x.type === "source_file") break;
  }
  return out;
}

function parameters(fn: SyntaxNode, h: SpecHelpers): Declared[] {
  const ps = h.field(fn, "parameters");
  if (!ps) return [];
  const generic = typeParams(fn);
  const out: Declared[] = [];
  for (const c of ps.namedChildren) {
    if (c.type === "parameter") {
      const pat = h.field(c, "pattern"); if (!pat) continue;
      const t = rustTypeName(h.field(c, "type"));
      const names = h.patternNames(pat);
      for (const nm of names) out.push({ name: nm.text, type: names.length === 1 && pat.type === "identifier" && t && !generic.has(t) ? t : null, node: nm });
    } else if (c.type === "identifier") out.push({ name: c.text, type: null, node: c }); // closure |x|
    else if (c.type !== "self_parameter" && c.type !== "attribute_item" && !c.type.includes("comment")) for (const nm of h.patternNames(c)) out.push({ name: nm.text, type: null, node: nm });
  }
  return out;
}

function rustString(n: SyntaxNode): string | null {
  if (n.type !== "string_literal" && n.type !== "raw_string_literal") return null;
  let out = "";
  for (const c of n.namedChildren) {
    if (c.type === "string_content") out += c.text;
    else if (c.type === "escape_sequence") out += ({ "\\n": "\n", "\\t": "\t", "\\r": "\r", '\\"': '"', "\\\\": "\\", "\\'": "'", "\\0": "\0" } as Record<string, string>)[c.text] ?? c.text.slice(1);
    else return null;
  }
  return out;
}

/** The attribute items directly before an item. */
function attributesOf(n: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let p = n.previousNamedSibling; p && (p.type === "attribute_item" || p.type === "line_comment" || p.type === "block_comment"); p = p.previousNamedSibling) if (p.type === "attribute_item") out.unshift(p);
  return out;
}
function attrPath(a: SyntaxNode): string | null { const at = a.namedChildren.find((c) => c.type === "attribute"); return at ? pathText(at.namedChildren[0] ?? null) : null; }
function attrArgsText(a: SyntaxNode): string { const at = a.namedChildren.find((c) => c.type === "attribute"); return at?.childForFieldName("arguments")?.text ?? ""; }

/** meta.conditional / cfg / decorators / entryPoint / traitImpl from the attributes and position of an item. */
function itemMeta(n: SyntaxNode): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  const attrs = attributesOf(n);
  const names = attrs.map(attrPath).filter((x): x is string => !!x);
  const cfg = attrs.filter((a) => attrPath(a) === "cfg").map(attrArgsText);
  if (cfg.length) { meta.conditional = true; meta.cfg = cfg.join(" "); }
  if (n.type === "function_item") {
    const name = n.childForFieldName("name")?.text;
    const at = names.find((x) => x === "test" || x.endsWith("::test") || x === "bench" || x.endsWith("::main"));
    if (at) meta.entryPoint = at === "bench" ? "bench" : at.endsWith("main") ? at.replace(/::/g, ".") : "test";
    else if (name === "main" && n.parent?.type === "source_file") meta.entryPoint = "main";
    const impl = n.parent?.type === "declaration_list" ? n.parent.parent : null;
    if (impl?.type === "impl_item") { const tr = rustTypeName(impl.childForFieldName("trait")); if (tr) meta.traitImpl = tr; }
    const ok = okType(n.childForFieldName("return_type"));
    if (ok) meta.returnsOk = ok;
    const body = n.childForFieldName("body");
    if (body) { const ic = initCalls(n, body); if (ic) meta.initCalls = ic; }
  }
  return meta;
}

/** `Result<T, E>` / `Option<T>` → T (what `?` unwraps to). */
function okType(r: SyntaxNode | null): string | null {
  if (r?.type !== "generic_type") return null;
  const base = pathText(r.childForFieldName("type"));
  if (base !== "Result" && base !== "Option" && !base?.endsWith("::Result")) return null;
  return rustTypeName(r.childForFieldName("type_arguments")?.namedChildren[0] ?? null);
}

/**
 * Locals bound exactly once (`let x = …`, no type annotation, no other binding of the name anywhere in the function) to
 * a call of a path (`Type::new(…)`, `module::make(…)`, optionally followed by `?`): { x: "call:Type.new" } or
 * "try:Type.new". The resolver types them from the callee's declared return type (probable).
 */
function initCalls(fn: SyntaxNode, body: SyntaxNode): Record<string, string> | null {
  const count = new Map<string, number>(); const out = new Map<string, string>();
  const bump = (nm: string) => count.set(nm, (count.get(nm) ?? 0) + 1);
  // descendantsOfType includes the node itself
  const names = (p: SyntaxNode | null) => (p ? p.descendantsOfType("identifier").filter((x): x is SyntaxNode => !!x).map((x) => x.text) : []);
  for (const p of fn.childForFieldName("parameters")?.namedChildren ?? []) names(p.childForFieldName("pattern")).forEach(bump);
  const visit = (x: SyntaxNode) => {
    if (x.type === "let_declaration") {
      const pat = x.childForFieldName("pattern");
      names(pat).forEach(bump);
      let v = x.childForFieldName("value"); let tried = false;
      if (v?.type === "try_expression") { v = v.namedChildren[0] ?? null; tried = true; }
      if (pat?.type === "identifier" && !x.childForFieldName("type") && v?.type === "call_expression") {
        let f = v.childForFieldName("function");
        while (f?.type === "generic_function") f = f.childForFieldName("function");
        const p = f?.type === "scoped_identifier" || f?.type === "identifier" ? pathText(f) : null;
        if (p && !p.startsWith("self::")) out.set(pat.text, `${tried ? "try" : "call"}:${p.replace(/::/g, ".")}`);
      }
    } else if (x.type === "for_expression" || x.type === "let_condition" || x.type === "match_arm") names(x.childForFieldName("pattern")).forEach(bump);
    else if (x.type === "closure_parameters") names(x).forEach(bump);
    else if (x.type === "function_item") return; // nested functions have their own scope
    for (const c of x.namedChildren) visit(c);
  };
  visit(body);
  const res: Record<string, string> = {};
  for (const [k, v] of out) if (count.get(k) === 1 && !count.has(v.slice(v.indexOf(":") + 1).split(".")[0]!)) res[k] = v;
  return Object.keys(res).length ? res : null;
}

/** Name of an impl block: its type's last path segment; a blanket impl over a type parameter gets a name no path can reach. */
function implName(n: SyntaxNode): string | null {
  const t = rustTypeName(n.childForFieldName("type"));
  if (!t) return "<impl>";
  const last = t.split(".").pop()!;
  const tp = n.childForFieldName("type_parameters");
  if (tp?.namedChildren.some((c) => (c.childForFieldName("name") ?? c).text === last)) return `<impl ${last}>`;
  return last;
}

/** The qualified name of the item an attribute annotates (or null: the enclosing unit). */
function annotatedQn(attr: SyntaxNode, h: SpecHelpers): string | null {
  let item = attr.nextNamedSibling;
  while (item && (item.type === "attribute_item" || item.type === "line_comment" || item.type === "block_comment")) item = item.nextNamedSibling;
  if (!item) return null;
  let name: string | null = null;
  if (item.type === "impl_item") name = implName(item);
  else if (item.type === "macro_definition") { const nm = item.childForFieldName("name"); name = nm ? nm.text + "!" : null; }
  else if (/^(function_item|function_signature_item|struct_item|enum_item|union_item|trait_item|mod_item)$/.test(item.type)) name = item.childForFieldName("name")?.text ?? null;
  if (!name || (item.type === "mod_item" && !item.childForFieldName("body"))) return null;
  return h.owner === "<module>" ? name : `${h.owner}.${name}`;
}

function attribute(n: SyntaxNode, h: SpecHelpers): HookResult {
  const at = n.namedChildren.find((c) => c.type === "attribute");
  const p = at ? pathText(at.namedChildren[0] ?? null) : null;
  if (!at || !p || p === "doc") return "handled";
  const args = at.childForFieldName("arguments");
  const lits = (args?.namedChildren ?? []).map((c) => rustString(c)).filter((x): x is string => x !== null);
  const from = annotatedQn(n, h);
  h.addReference({ kind: "decorate", target: p.replace(/::/g, "."), node: n, literalArgs: lits, localHead: false, ...(from ? { from } : {}) });
  return "handled";
}

/** `m!(…)` → a call to "m!"; string literals directly in the token tree are its literal arguments. The tokens themselves are not walked. */
function macroInvocation(n: SyntaxNode, h: SpecHelpers): HookResult {
  const m = pathText(h.field(n, "macro"));
  if (!m) return "handled";
  const tt = n.namedChildren.find((c) => c.type === "token_tree");
  const lits = (tt?.namedChildren ?? []).map((c) => rustString(c)).filter((x): x is string => x !== null);
  h.addReference({ target: `${m.replace(/::/g, ".")}!`, node: n, literalArgs: lits, localHead: false });
  return "handled";
}

/** `self::f()`: a path relative to the current module, not a method on `self`. */
function callExpression(n: SyntaxNode, h: SpecHelpers): HookResult {
  let f = h.field(n, "function");
  while (f && f.type === "generic_function") f = h.field(f, "function");
  if (!f || f.type !== "scoped_identifier") return "continue";
  let head: SyntaxNode = f;
  while (head.type === "scoped_identifier" && head.childForFieldName("path")) head = head.childForFieldName("path")!;
  if (head.type !== "self") return "continue";
  const p = pathText(f);
  if (!p) return "continue";
  const args = h.field(n, "arguments");
  const lits = (args?.namedChildren ?? []).map((c) => rustString(c)).filter((x): x is string => x !== null);
  h.addReference({ target: p.replace(/::/g, "."), node: n, receiver: null, localHead: false, literalArgs: lits, args });
  if (args) for (const a of args.namedChildren) h.walk(a);
  return "handled";
}

/** Is this `use` / `mod` inside a function body (block scope) rather than a module? And is it under `#[cfg]`? */
function useContext(n: SyntaxNode): { inFunction: boolean; cfg: string | null } {
  let cfg: string | null = null;
  const cfgOf = (x: SyntaxNode) => attributesOf(x).filter((a) => attrPath(a) === "cfg").map(attrArgsText).join(" ") || null;
  cfg = cfgOf(n);
  for (let x = n.parent; x && x.type !== "source_file"; x = x.parent) {
    if (x.type === "function_item" || x.type === "closure_expression") return { inFunction: true, cfg };
    if (x.type === "mod_item") cfg ??= cfgOf(x);
  }
  return { inFunction: false, cfg };
}

function useDeclaration(n: SyntaxNode, h: SpecHelpers): HookResult {
  const arg = h.field(n, "argument");
  if (!arg) return "handled";
  const ctx = useContext(n);
  const conditional = ctx.inFunction ? undefined : !!ctx.cfg;
  const reason = ctx.cfg ? `under #[cfg${ctx.cfg}]` : ctx.inFunction ? "a use declaration inside a function body (visible only there)" : null;
  const add = (path: string, local: string | null, node: SyntaxNode, glob: boolean) => {
    if (glob) h.addImport({ module: path, names: ["*"], style: "star", node, reason, conditional });
    else if (local && local !== "_") h.addImport({ module: path, names: null, aliases: { [local]: path }, style: "import", node, reason, conditional });
    else h.addImport({ module: path, names: null, style: "import", node, reason, conditional }); // `use x as _` (trait in scope)
  };
  const walk = (x: SyntaxNode, prefix: string | null): void => {
    const join = (p: string | null) => (prefix && p ? `${prefix}::${p}` : (p ?? prefix ?? ""));
    switch (x.type) {
      case "use_as_clause": {
        const p = pathText(h.field(x, "path")); const al = h.field(x, "alias");
        const full = p === "self" ? (prefix ?? "self") : join(p);
        add(full, al?.text ?? null, x, false); return;
      }
      case "use_wildcard": { const p = x.namedChildren[0] ? pathText(x.namedChildren[0]) : null; add(join(p), null, x, true); return; }
      case "scoped_use_list": {
        const p = pathText(h.field(x, "path")); const list = h.field(x, "list");
        if (list) for (const c of list.namedChildren) walk(c, join(p));
        return;
      }
      case "use_list": for (const c of x.namedChildren) walk(c, prefix); return;
      default: {
        const p = pathText(x); if (!p) return;
        if (p === "self" && prefix) { add(prefix, prefix.split("::").pop()!, x, false); return; }
        const full = join(p);
        add(full, full.split("::").pop()!, x, false);
      }
    }
  };
  walk(arg, null);
  return "handled";
}

function modItem(n: SyntaxNode, h: SpecHelpers): HookResult {
  if (h.field(n, "body")) return "continue";
  const name = h.field(n, "name")?.text;
  if (!name) return "handled";
  const pathAttr = attributesOf(n).find((a) => attrPath(a) === "path");
  const at = pathAttr?.namedChildren.find((c) => c.type === "attribute");
  const pv = at?.childForFieldName("value");
  const custom = pv ? rustString(pv) : null;
  const ctx = useContext(n);
  h.addImport({ module: custom ? `mod ${name} #[path=${custom}]` : `mod ${name}`, names: null, aliases: { [name]: `mod ${name}` }, style: "import", node: n,
    reason: ctx.cfg ? `module declared under #[cfg${ctx.cfg}]` : null, conditional: !!ctx.cfg });
  return "handled";
}

function externCrate(n: SyntaxNode, h: SpecHelpers): HookResult {
  const name = h.field(n, "name")?.text; if (!name) return "handled";
  const alias = h.field(n, "alias")?.text ?? name;
  h.addImport({ module: `extern crate ${name}`, names: null, aliases: { [alias]: `extern crate ${name}` }, style: "import", node: n });
  return "handled";
}

export const rust: LanguageSpec = {
  language: "rust",
  grammar: "rust",
  family: ["rust"],

  classes: {
    struct_item: { classKind: "struct", meta: (n) => itemMeta(n) },
    enum_item: { classKind: "enum", meta: (n) => ({ ...itemMeta(n), variants: (n.childForFieldName("body")?.namedChildren ?? []).filter((v) => v.type === "enum_variant").map((v) => v.childForFieldName("name")?.text).filter(Boolean) }) },
    union_item: { classKind: "union", meta: (n) => itemMeta(n) },
    trait_item: {
      classKind: "trait",
      heritage: (n) => (n.childForFieldName("bounds")?.namedChildren ?? []).filter((b) => b.type === "type_identifier" || b.type === "scoped_type_identifier").map((b) => ({ node: b, relation: "extends" as const })),
      meta: (n) => itemMeta(n),
    },
    impl_item: {
      classKind: "impl",
      name: (n) => implName(n),
      heritage: (n) => { let t = n.childForFieldName("trait"); if (t?.type === "generic_type") t = t.childForFieldName("type"); return t && (t.type === "type_identifier" || t.type === "scoped_type_identifier") ? [{ node: t, relation: "implements" as const }] : []; },
      meta: (n) => { const m = itemMeta(n); const tr = rustTypeName(n.childForFieldName("trait")); if (tr) m.trait = tr; return m; },
    },
    mod_item: { classKind: "module", meta: (n) => itemMeta(n) },
  },
  functions: {
    function_item: { returns: "return_type", meta: (n) => itemMeta(n) },
    function_signature_item: { returns: "return_type", meta: (n) => itemMeta(n) },
    macro_definition: { name: (n) => { const nm = n.childForFieldName("name"); return nm ? `${nm.text}!` : null; }, meta: (n) => ({ ...itemMeta(n), macro: true, ...(attributesOf(n).some((a) => attrPath(a) === "macro_export") ? { macroExport: true } : {}) }) },
  },
  functionValues: ["closure_expression"],
  lexicalThis: ["closure_expression"],
  declarations: {
    let_declaration: { name: "pattern", type: "type", value: "value" },
    const_item: { name: "name", type: "type", value: "value", isConst: () => true },
    static_item: { name: "name", type: "type", value: "value" },
    field_declaration: { name: "name", type: "type", field: true },
    for_expression: { name: "pattern", localOnly: true },
    let_condition: { name: "pattern", localOnly: true },
    match_arm: { name: "pattern", localOnly: true },
  },
  parameters,
  patterns: { names: ["identifier", "shorthand_field_identifier"], skipFields: ["type"] },
  assignments: { assignment_expression: { left: "left", right: "right" }, compound_assignment_expr: { left: "left", right: "right" } },
  typeName: (n) => rustTypeName(n),
  blocks: ["block"],
  skip: ["line_comment", "block_comment", "string_literal", "raw_string_literal", "char_literal", "integer_literal", "float_literal", "boolean_literal",
    "inner_attribute_item", "type_arguments", "type_parameters", "where_clause", "trait_bounds", "lifetime", "visibility_modifier", "token_tree"],

  calls: {
    call_expression: { callee: "function", args: "arguments" },
    struct_expression: { callee: "name", args: "body", construct: true },
  },
  identifiers: ["identifier", "type_identifier", "crate", "super"],
  members: {
    field_expression: { object: "value", property: "field" },
    scoped_identifier: { object: "path", property: "name" },
    scoped_type_identifier: { object: "path", property: "name" },
  },
  transparent: ["parenthesized_expression", "try_expression"],
  transparentFields: { generic_function: "function", generic_type: "type", generic_type_with_turbofish: "type", reference_expression: "value" },
  receivers: { self: "self" },
  stringValue: (n) => rustString(n),
  // Level 3 (docs/level3.md): control flow inside a unit (match / if-let patterns bind names that are not listed as locals)
  body: {
    blockScoped: true,
    flow: {
      if_expression: ifRule("condition", "consequence", "alternative"),
      for_expression: { kind: "loop", form: "for", body: "body" },
      while_expression: { kind: "loop", form: "while", body: "body" },
      loop_expression: { kind: "loop", form: "loop", body: "body" },
      match_expression: { kind: "branch", form: "match", condition: "value", exhaustive: true, arms: (n) => (n.childForFieldName("body")?.namedChildren ?? []).filter((c) => c.type === "match_arm").map((c) => ({ label: `case ${(c.childForFieldName("pattern")?.text ?? "?").split("\n")[0]!.slice(0, 40)}`, body: c.childForFieldName("value") })) },
      return_expression: { kind: "exit", form: "return" },
      break_expression: { kind: "exit", form: "break" },
      continue_expression: { kind: "exit", form: "continue" },
      yield_expression: { kind: "exit", form: "yield" },
      line_comment: { kind: "ignore" }, block_comment: { kind: "ignore" }, empty_statement: { kind: "ignore" },
    },
    // `let x = x + 1` in the same block is a new binding that shadows the old one
    letShadows: true,
    // match / if-let patterns are not listed as locals (docs/level3.md); a match inside a `let` reads its arms and
    // `if let P = v` reads v, but binds nothing here (it used to make `None` a local)
    declares: { match_arm: (n) => ({ names: [], form: "case", value: n.childForFieldName("value") }), let_condition: (n) => ({ names: [], form: "let", value: n.childForFieldName("value") }),
      for_expression: (n) => { const p = n.childForFieldName("pattern"); return p ? { names: p.type === "identifier" ? [p] : p.descendantsOfType("identifier"), form: "for", value: n.childForFieldName("value") } : null; } },
  },
  // bridge detection (RawReference.args): `format!(...)` builds its string at runtime
  arguments: { lists: ["array_expression"], dynString: (n) => n.type === "macro_invocation" && /^(format|concat)$/.test(n.childForFieldName("macro")?.text ?? "") },
  conditionals: ["if_expression", "else_clause", "match_expression", "match_arm", "while_expression", "loop_expression", "for_expression"],
  hooks: {
    use_declaration: useDeclaration,
    mod_item: modItem,
    extern_crate_declaration: externCrate,
    attribute_item: attribute,
    macro_invocation: macroInvocation,
    call_expression: callExpression,
  },
  exportsMode: "all-top-level",

  builtins: RUST_BUILTINS,
  builtinTypes: RUST_BUILTIN_TYPES,
  resolve: {
    strategy: "module-path",
    stdlibModules: new Set(["std", "core", "alloc", "proc_macro", "test"]),
    stdlibWall: { key: "rust-stdlib", name: "Rust standard library" },
    uniqueNameFallback: "never",
  },
};
