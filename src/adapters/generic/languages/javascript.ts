import type { SyntaxNode } from "../../grammar.js";
import type { Declared, Heritage, HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * JavaScript (ESM and CommonJS, JSX) for the generic tier. Grammar: tree-sitter-javascript 0.25.
 * TypeScript extends this spec (typescript.ts); keep shared behaviour here.
 */

export const NODE_BUILTIN_MODULES: ReadonlySet<string> = new Set(("assert async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns domain events fs http http2 https inspector module net os path perf_hooks process punycode querystring readline repl stream string_decoder sys timers tls trace_events tty url util v8 vm wasi worker_threads zlib test sqlite sea").split(" "));

export const JS_BUILTINS: ReadonlySet<string> = new Set((
  "console JSON Math Object Array String Number Boolean Symbol BigInt Date RegExp Error TypeError RangeError SyntaxError ReferenceError EvalError URIError AggregateError " +
  "Promise Map Set WeakMap WeakSet WeakRef FinalizationRegistry Reflect Proxy Intl Atomics SharedArrayBuffer ArrayBuffer DataView " +
  "Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float32Array Float64Array BigInt64Array BigUint64Array " +
  "globalThis window self document navigator location history localStorage sessionStorage performance crypto process Buffer require module exports __dirname __filename " +
  "parseInt parseFloat isNaN isFinite eval encodeURIComponent decodeURIComponent encodeURI decodeURI escape unescape atob btoa structuredClone queueMicrotask " +
  "setTimeout setInterval setImmediate clearTimeout clearInterval clearImmediate requestAnimationFrame cancelAnimationFrame requestIdleCallback " +
  "fetch alert confirm prompt URL URLSearchParams TextEncoder TextDecoder AbortController AbortSignal Blob File FileReader FormData Headers Request Response " +
  "WebSocket Worker XMLHttpRequest Event EventTarget CustomEvent MessageChannel BroadcastChannel Image Audio MutationObserver ResizeObserver IntersectionObserver " +
  "getComputedStyle matchMedia Function undefined NaN Infinity arguments"
).split(" "));

// ---------- shared syntax helpers (also used by typescript.ts) ----------

export function jsStringValue(n: SyntaxNode): string | null {
  if (n.type !== "string" && n.type !== "template_string") return null;
  let out = "";
  for (const c of n.namedChildren) {
    if (c.type === "string_fragment") out += c.text;
    else if (c.type === "escape_sequence") out += unescape1(c.text);
    else return null; // template substitution: built at runtime (EC-70)
  }
  return out;
}
function unescape1(s: string): string { const m: Record<string, string> = { "\\n": "\n", "\\t": "\t", "\\r": "\r", "\\'": "'", '\\"': '"', "\\\\": "\\", "\\/": "/" }; return m[s] ?? s.slice(1); }

/** Parameters of a function-like: plain JS patterns, plus TS required/optional parameters with types and parameter properties. */
export function jsParameters(typeName: (n: SyntaxNode, h: SpecHelpers) => string | null) {
  return (fn: SyntaxNode, h: SpecHelpers): Declared[] => {
    const single = h.field(fn, "parameter");
    if (single) return h.patternNames(single).map((n) => ({ name: n.text, type: null, node: n }));
    const ps = h.field(fn, "parameters");
    if (!ps) return [];
    const out: Declared[] = [];
    for (const c of ps.namedChildren) {
      if (c.type === "required_parameter" || c.type === "optional_parameter") {
        const pat = h.field(c, "pattern"); if (!pat) continue;
        const typeNode = h.field(c, "type");
        const isField = c.namedChildren.some((x) => x.type === "accessibility_modifier" || x.type === "override_modifier") || c.children.some((x) => x?.type === "readonly");
        const names = h.patternNames(pat).filter((x) => x.text !== "this");
        for (const nm of names) out.push({ name: nm.text, type: names.length === 1 && pat.type === "identifier" && typeNode ? typeName(typeNode, h) : null, node: nm, field: isField });
      } else if (c.type !== "decorator" && c.type !== "comment") {
        for (const nm of h.patternNames(c)) out.push({ name: nm.text, type: null, node: nm });
      }
    }
    return out;
  };
}

/** `extends X` (JS: any expression; TS: extends_clause), `implements I, J`, interface `extends A, B`. */
export function jsHeritage(n: SyntaxNode): Heritage[] {
  const out: Heritage[] = [];
  const typeRef = (t: SyntaxNode): SyntaxNode => (t.type === "generic_type" ? (t.childForFieldName("name") ?? t) : t);
  for (const c of n.namedChildren) {
    if (c.type === "class_heritage") {
      for (const x of c.namedChildren) {
        if (x.type === "extends_clause") { for (const v of x.childrenForFieldName("value")) if (v) out.push({ node: v, relation: "extends" }); }
        else if (x.type === "implements_clause") { for (const t of x.namedChildren) out.push({ node: typeRef(t), relation: "implements" }); }
        else if (x.type !== "comment") out.push({ node: x, relation: "extends" });
      }
    } else if (c.type === "extends_type_clause") {
      for (const t of c.namedChildren) out.push({ node: typeRef(t), relation: "extends" });
    }
  }
  return out;
}

function requireCall(v: SyntaxNode): { module: string | null; dynamicImport: boolean; args: SyntaxNode | null } | null {
  if (v.type !== "call_expression") return null;
  const f = v.childForFieldName("function");
  const args = v.childForFieldName("arguments");
  const isRequire = f?.type === "identifier" && f.text === "require";
  const isImport = f?.type === "import";
  if (!isRequire && !isImport) return null;
  const first = args?.namedChildren[0];
  return { module: first ? jsStringValue(first) : null, dynamicImport: isImport, args };
}

/** `import a, { b as c } from "m"`, `import * as ns from "m"`, `import "m"`, TS `import x = require("m")`. */
function importStatement(n: SyntaxNode, h: SpecHelpers): HookResult {
  const req = n.namedChildren.find((c) => c.type === "import_require_clause");
  const source = h.field(n, "source") ?? (req ? h.field(req, "source") : null);
  const module = h.str(source);
  if (module === null) return "handled";
  if (req) { const id = req.namedChildren.find((c) => c.type === "identifier"); h.addImport({ module, names: null, aliases: id ? { [id.text]: module } : {}, style: "import", node: n }); return "handled"; }
  const clause = n.namedChildren.find((c) => c.type === "import_clause");
  if (!clause) { h.addImport({ module, names: null, style: "import", node: n }); return "handled"; }
  const names: string[] = []; const aliases: Record<string, string> = {};
  for (const c of clause.namedChildren) {
    if (c.type === "identifier") { names.push("default"); aliases[c.text] = "default"; }
    else if (c.type === "namespace_import") { const id = c.namedChildren[0]; if (id) h.addImport({ module, names: null, aliases: { [id.text]: module }, style: "import", node: n }); }
    else if (c.type === "named_imports") {
      for (const s of c.namedChildren) {
        if (s.type !== "import_specifier") continue;
        const nm = h.field(s, "name"); const al = h.field(s, "alias");
        if (!nm) continue;
        const original = h.str(nm) ?? nm.text;
        names.push(original);
        if (al) aliases[al.text] = original;
      }
    }
  }
  if (names.length) h.addImport({ module, names, aliases, style: "from", node: n });
  return "handled";
}

/** Every ESM export form. Re-exports become imports plus exported names; `export default` is recorded as the name "default". */
function exportStatement(n: SyntaxNode, h: SpecHelpers): HookResult {
  const source = h.field(n, "source");
  const isDefault = n.children.some((c) => c?.type === "default");
  const clause = n.namedChildren.find((c) => c.type === "export_clause");
  if (source) {
    const module = h.str(source); if (module === null) return "handled";
    const ns = n.namedChildren.find((c) => c.type === "namespace_export");
    if (clause) {
      const names: string[] = []; const aliases: Record<string, string> = {};
      for (const s of clause.namedChildren) {
        if (s.type !== "export_specifier") continue;
        const nm = h.field(s, "name"); const al = h.field(s, "alias"); if (!nm) continue;
        const original = h.str(nm) ?? nm.text; const local = al ? (h.str(al) ?? al.text) : original;
        names.push(original); if (local !== original) aliases[local] = original;
        h.exportName(local, local);
      }
      h.addImport({ module, names, aliases, style: "from", node: n });
    } else if (ns) {
      const id = ns.namedChildren[0];
      if (id) { h.addImport({ module, names: null, aliases: { [id.text]: module }, style: "import", node: n }); h.exportName(id.text, id.text); }
    } else h.addImport({ module, names: ["*"], style: "star", node: n });
    return "handled";
  }
  if (clause) {
    for (const s of clause.namedChildren) {
      if (s.type !== "export_specifier") continue;
      const nm = h.field(s, "name"); const al = h.field(s, "alias"); if (!nm) continue;
      h.exportName(al ? (h.str(al) ?? al.text) : nm.text, nm.text);
    }
    return "handled";
  }
  const decl = h.field(n, "declaration");
  if (decl) return { visit: [decl], exported: isDefault ? "default" : true };
  const value = h.field(n, "value") ?? n.namedChildren.find((c) => c.type !== "decorator" && c.type !== "comment") ?? null;
  if (!value) return "handled";
  if (value.type === "identifier") { h.exportName("default", value.text); return "handled"; }   // export default foo;  TS: export = foo;
  if (/function|class|arrow/.test(value.type)) return { visit: [value], exported: "default" };
  h.exportName("default", null); // an expression: its value is decided at runtime
  return { visit: [value] };
}

/** `const x = require("m")`, `const { a, b: c } = require("m")`, `const y = require("m").y`, `const m = await import("m")`. */
function requireDeclarator(n: SyntaxNode, h: SpecHelpers): HookResult {
  const value = h.field(n, "value"); const name = h.field(n, "name");
  if (!value || !name) return "continue";
  let v = value.type === "await_expression" ? (value.namedChildren[0] ?? value) : value;
  let member: string | null = null;
  if (v.type === "member_expression") {
    const o = h.field(v, "object"); const p = h.field(v, "property");
    if (o && p && requireCall(o)) { member = p.text; v = o; }
  }
  const req = requireCall(v);
  if (!req) return "continue";
  if (req.module === null) {
    h.addImport({ module: "?", names: null, style: "dynamic", node: n, reason: req.dynamicImport ? "dynamic import(); the module name is computed at runtime" : "require() with a computed module name" });
    return req.args ? { visit: [req.args] } : "handled";
  }
  const style = req.dynamicImport ? "dynamic" as const : "import" as const;
  const reason = req.dynamicImport ? "dynamic import(); the module is loaded when this code runs" : undefined;
  if (name.type === "identifier") {
    if (member) h.addImport({ module: req.module, names: [member], aliases: { [name.text]: member }, style: req.dynamicImport ? "dynamic" : "from", node: n, reason });
    else h.addImport({ module: req.module, names: null, aliases: { [name.text]: req.module }, style, node: n, reason });
    return "handled";
  }
  if (name.type === "object_pattern" && !member) {
    const names: string[] = []; const aliases: Record<string, string> = {};
    for (const c of name.namedChildren) {
      if (c.type === "shorthand_property_identifier_pattern") names.push(c.text);
      else if (c.type === "pair_pattern") { const k = h.field(c, "key"); const vv = h.field(c, "value"); if (k && vv?.type === "identifier") { names.push(k.text); aliases[vv.text] = k.text; } }
    }
    h.addImport({ module: req.module, names, aliases, style: req.dynamicImport ? "dynamic" : "from", node: n, reason });
    return "handled";
  }
  h.addImport({ module: req.module, names: null, style, node: n, reason });
  return "handled";
}

/** A bare `require("m")` or `import("m")` anywhere else. */
function requireExpression(n: SyntaxNode, h: SpecHelpers): HookResult {
  const req = requireCall(n);
  if (!req) return "continue";
  if (req.module === null) h.addImport({ module: "?", names: null, style: "dynamic", node: n, reason: req.dynamicImport ? "dynamic import(); the module name is computed at runtime" : "require() with a computed module name" });
  else h.addImport({ module: req.module, names: null, style: req.dynamicImport ? "dynamic" : "import", node: n, reason: req.dynamicImport ? "dynamic import(); the module is loaded when this code runs" : undefined });
  return req.args && req.module === null ? { visit: [req.args] } : "handled";
}

/** CommonJS: `module.exports = X`, `module.exports = { a, b: c, d() {} }`, `exports.x = ...`, `module.exports.x = ...` at module level. */
function commonJsExport(n: SyntaxNode, h: SpecHelpers): HookResult {
  if (!h.atTop) return "continue";
  const left = h.field(n, "left"); const right = h.field(n, "right");
  if (!left || !right) return "continue";
  const m = /^(module\.)?exports(?:\.([A-Za-z_$][\w$]*))?$/.exec(left.text);
  if (!m || (!m[1] && !m[2])) return "continue";
  const prop = m[2];
  const isFn = (x: SyntaxNode) => /^(function_expression|arrow_function|generator_function|function)$/.test(x.type);
  if (prop) {
    if (isFn(right)) h.defineFunction(prop, right, prop);
    else if (right.type === "identifier") h.exportName(prop, right.text);
    else { h.exportName(prop, null); h.walk(right); }
    return "handled";
  }
  if (right.type === "identifier") { h.exportName("default", right.text); return "handled"; }
  if (isFn(right) || right.type === "class") return { visit: [right], exported: "default" };
  const req = requireCall(right);
  if (req && req.module !== null) { h.addImport({ module: req.module, names: ["*"], style: "star", node: n, reason: "module.exports = require(...) re-exports another module" }); return "handled"; }
  if (right.type === "object") {
    for (const c of right.namedChildren) {
      if (c.type === "shorthand_property_identifier") h.exportName(c.text, c.text);
      else if (c.type === "method_definition") { const nm = h.field(c, "name"); if (nm) h.defineFunction(nm.text, c, nm.text); }
      else if (c.type === "pair") {
        const k = h.field(c, "key"); const v = h.field(c, "value"); if (!k || !v) continue;
        const key = h.str(k) ?? k.text;
        if (isFn(v)) h.defineFunction(key, v, key);
        else if (v.type === "identifier") h.exportName(key, v.text);
        else { h.exportName(key, null); h.walk(v); }
      } else h.walk(c);
    }
    return "handled";
  }
  h.exportName("default", null);
  h.walk(right);
  return "handled";
}

const isConstDecl = (n: SyntaxNode): boolean => n.parent?.type === "lexical_declaration" && n.parent.children[0]?.type === "const";

export const javascript: LanguageSpec = {
  language: "javascript",
  grammar: "javascript",
  family: ["javascript", "typescript"],

  classes: {
    class_declaration: { classKind: "class", heritage: jsHeritage },
    class: { classKind: "class", heritage: jsHeritage },
  },
  functions: {
    function_declaration: { modifiers: (n) => ({ async: n.children.some((c) => c?.type === "async") }) },
    generator_function_declaration: {},
    method_definition: { memberOnly: true, modifiers: (n) => ({ static: n.children.some((c) => c?.type === "static"), async: n.children.some((c) => c?.type === "async") }) },
  },
  functionValues: ["arrow_function", "function_expression", "generator_function", "function"],
  lexicalThis: ["arrow_function"],
  declarations: {
    variable_declarator: { name: "name", value: "value", isConst: isConstDecl },
    field_definition: { name: "property", value: "value", field: true },
    for_in_statement: { name: "left", localOnly: true },
    catch_clause: { name: "parameter", localOnly: true },
  },
  objectLiteral: { types: ["object"], pair: "pair", key: "key", value: "value", shorthand: "shorthand_property_identifier" },
  parameters: jsParameters(() => null),
  patterns: { names: ["identifier", "shorthand_property_identifier_pattern", "property_identifier", "private_property_identifier"], skipFields: ["key", "right", "type", "decorator"] },
  assignments: {
    assignment_expression: { left: "left", right: "right" },
    augmented_assignment_expression: { left: "left", right: "right" },
    update_expression: { left: "argument" },
  },
  typeName: () => null,
  blocks: ["statement_block", "switch_body", "class_static_block"],
  skip: ["comment", "string", "regex", "number", "hash_bang_line", "html_comment", "jsx_closing_element", "jsx_text", "true", "false", "null", "undefined"],

  calls: {
    call_expression: { callee: "function", args: "arguments" },
    new_expression: { callee: "constructor", args: "arguments", construct: true },
  },
  identifiers: ["identifier", "shorthand_property_identifier"],
  members: { member_expression: { object: "object", property: "property" } },
  transparent: ["parenthesized_expression"],
  receivers: { this: "self", super: "super" },
  stringValue: (n) => jsStringValue(n),
  // Level 3 (docs/level3.md): control flow inside a unit
  body: {
    blockScoped: true,
    flow: {
      if_statement: { kind: "branch", form: "if", condition: "condition", arms: (n) => {
        const alt = n.childForFieldName("alternative");
        return [{ label: "then", body: n.childForFieldName("consequence") }, ...(alt ? [{ label: "else", body: alt.namedChildren.find((c) => c.type !== "comment") ?? null }] : [])];
      } },
      switch_statement: { kind: "branch", form: "switch", condition: "value", fallthrough: true, arms: (n) => (n.childForFieldName("body")?.namedChildren ?? []).filter((c) => c.type === "switch_case" || c.type === "switch_default").map((c) => {
        const v = c.childForFieldName("value");
        return { label: c.type === "switch_default" ? "default" : `case ${(v?.text ?? "").split("\n")[0]!.slice(0, 40)}`, body: c.namedChildren.filter((x) => !v || x.id !== v.id) };
      }) },
      for_statement: { kind: "loop", form: "for", body: "body" },
      for_in_statement: { kind: "loop", form: "for-in", body: "body" },
      while_statement: { kind: "loop", form: "while", body: "body" },
      do_statement: { kind: "loop", form: "do-while", body: "body", postTest: true },
      try_statement: { kind: "try", body: "body", finally: (n) => n.childForFieldName("finalizer")?.childForFieldName("body") ?? null,
        handlers: (n) => { const h = n.childForFieldName("handler"); return h ? [{ label: "catch", body: h.childForFieldName("body"), binds: h.childForFieldName("parameter") }] : []; } },
      return_statement: { kind: "exit", form: "return" },
      throw_statement: { kind: "exit", form: "throw" },
      break_statement: { kind: "exit", form: "break" },
      continue_statement: { kind: "exit", form: "continue" },
      yield_expression: { kind: "exit", form: "yield" },
      labeled_statement: { kind: "wrap", body: "body" },
      empty_statement: { kind: "ignore" },
      comment: { kind: "ignore" },
    },
  },
  // bridge detection (RawReference.args): object literals are entries, never keywords
  arguments: { lists: ["array"], spread: ["spread_element"], concat: ["+"], dynString: (n) => n.type === "template_string", formatCallees: /(^|\.)(format|sprintf)$/ },
  conditionals: ["if_statement", "else_clause", "switch_statement", "switch_case", "switch_default", "try_statement", "catch_clause", "finally_clause",
    "for_statement", "for_in_statement", "while_statement", "do_statement", "ternary_expression"],
  decorators: {
    types: ["decorator"],
    of: (def) => {
      const out: SyntaxNode[] = [];
      let p = def.previousNamedSibling;
      while (p && p.type === "decorator") { out.unshift(p); p = p.previousNamedSibling; }
      for (const c of def.namedChildren) if (c.type === "decorator") out.push(c);
      if (def.parent?.type === "export_statement") for (const c of def.parent.namedChildren) if (c.type === "decorator") out.push(c);
      return out;
    },
    read: (deco) => {
      const inner = deco.namedChildren[0]; if (!inner) return null;
      if (inner.type === "call_expression") { const f = inner.childForFieldName("function"); return f ? { callee: f, args: inner.childForFieldName("arguments") } : null; }
      return { callee: inner, args: null };
    },
  },
  jsx: { elements: ["jsx_opening_element", "jsx_self_closing_element"], name: "name" },
  hooks: {
    import_statement: importStatement,
    export_statement: exportStatement,
    variable_declarator: requireDeclarator,
    call_expression: requireExpression,
    assignment_expression: commonJsExport,
  },
  exportsMode: "explicit",

  builtins: JS_BUILTINS,
  builtinTypes: new Set(),
  resolve: {
    strategy: "relative-path",
    extensions: [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".d.ts", ".json"],
    indexFiles: ["index"],
    configFiles: ["jsconfig.json", "tsconfig.json"],
    stdlibModules: NODE_BUILTIN_MODULES,
    stdlibWall: { key: "node-builtins", name: "Node.js built-in modules" },
    uniqueNameFallback: "scripts-only",
  },
};
