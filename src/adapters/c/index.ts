import { countLines } from "../../domain/classify.js";
import { Parser, loadGrammar, type Language, type SyntaxNode } from "../grammar.js";
import { emptyResult, type Adapter, type AdapterResult, type UnitBody, type LocalNode, type RawReference } from "../contract.js";
import { buildUnitBody, findUnitNode } from "../generic/body.js";
import { C_BODY } from "./body.js";
import { tidyDefines } from "../../domain/defines.js";

/**
 * C adapter. One file in, facts out (D17). Works for .c and .h.
 *
 * Nodes: function (definitions, and function-like macros with meta.macro), class (struct/union/enum, meta.ctype),
 *        global (file-scope variables and object-like macros).
 * Imports: #include "x.h" (include_local) and #include <x.h> (include_system).
 * References: calls (identifier callee; anything else is dynamic → unknown), read_global / write_global.
 * D15: everything inside #if / #ifdef / #ifndef / #elif / #else is marked conditional.
 * Prototypes are not nodes: they are reported in exports with meta so the resolver can link declaration → definition (EC-50).
 */
export class CAdapter implements Adapter {
  readonly language = "c" as const;
  private parser: Parser | null = null;
  private lang: Language | null = null;

  async init(): Promise<void> {
    if (this.parser) return;
    this.lang = await loadGrammar("c");
    this.parser = new Parser();
    this.parser.setLanguage(this.lang);
  }

  /** Level 3 (docs/level3.md): the inside of one function (or "<module>"), from the c body tables. */
  parseUnit(relPath: string, text: string, startLine: number, endLine: number, qualifiedName: string): UnitBody | null {
    if (!this.parser) throw new Error("adapter init() not awaited");
    const tree = this.parser.parse(tidyDefines(text));
    if (!tree) return null;
    try {
      const root = tree.rootNode;
      if (qualifiedName === "<module>") return buildUnitBody(root, root.namedChildren, C_BODY, { module: true });
      const fn = findUnitNode(root, startLine, endLine, new Set(["function_definition"]), qualifiedName);
      if (!fn) return null;
      const r = buildUnitBody(fn, fn.childForFieldName("body"), C_BODY);
      if (fn.hasError) r.limitations.push("the unit has syntax errors; steps come from the part the parser could read");
      void relPath;
      return r;
    } finally { tree.delete(); }
  }

  parse(relPath: string, text: string): AdapterResult {
    if (!this.parser) throw new Error("CAdapter.init() not awaited");
    const lineCount = countLines(text);
    const result = emptyResult("c", lineCount);
    if (text.trim().length === 0) return result;
    const tree = this.parser.parse(tidyDefines(text));
    if (!tree) { result.failures.push({ severity: "failed", reason: "tree-sitter returned no tree", line: null }); return result; }
    const root = tree.rootNode;
    const ctx = new CFile(relPath, result);
    try {
      ctx.collectGlobals(root, false);
      ctx.visitTop(root, false);
    } finally {
      if (root.hasError) {
        const err = firstRealError(root);
        if (err) result.failures.push({ severity: "failed", reason: "syntax error; nodes from the valid part of the file were kept", line: err.startPosition.row + 1 });
      }
      tree.delete();
    }
    return result;
  }
}

class CFile {
  readonly globals = new Set<string>();
  readonly macros = new Set<string>();
  /** prototypes seen: name → line */
  readonly declarations = new Map<string, number>();
  constructor(readonly relPath: string, readonly out: AdapterResult) {}

  collectGlobals(scope: SyntaxNode, _cond: boolean): void {
    for (const n of scope.namedChildren) {
      if (n.type === "declaration") {
        if (isMacroBeforeName(n)) continue;
        for (const name of declaredNames(n)) if (!isFunctionDeclarator(n)) this.globals.add(name);
      } else if (n.type === "preproc_def") {
        const nm = n.childForFieldName("name"); if (nm) this.macros.add(nm.text);
      } else if (isPreprocBlock(n)) this.collectGlobals(n, !isIncludeGuard(n));
      else if (n.type === "linkage_specification") { const body = n.childForFieldName("body"); if (body) this.collectGlobals(body, _cond); }
      else if (n.type === "ERROR") this.collectGlobals(n, true);
    }
  }

  visitTop(scope: SyntaxNode, conditional: boolean): void {
    for (const n of scope.namedChildren) this.visitTopNode(n, conditional);
  }

  private visitTopNode(n: SyntaxNode, conditional: boolean): void {
      switch (n.type) {
        case "preproc_include": {
          const p = n.childForFieldName("path"); if (!p) break;
          const sys = p.type === "system_lib_string";
          const mod = p.text.replace(/^[<"]|[>"]$/g, "");
          this.out.imports.push({ module: mod, names: null, aliases: {}, relativeLevel: 0, style: sys ? "include_system" : "include_local", line: n.startPosition.row + 1, conditional, reason: conditional ? "include inside a preprocessor conditional" : null });
          break;
        }
        case "preproc_def": {
          const nm = n.childForFieldName("name"); if (!nm) break;
          this.push({ kind: "global", name: nm.text, qualifiedName: nm.text, startLine: n.startPosition.row + 1, endLine: n.endPosition.row + 1, parentQualifiedName: null, meta: { macro: true, ...(conditional ? { conditional: true } : {}) } });
          this.out.exports.push(nm.text);
          // `#define failf Curl_failf`: an alias whose whole value is one identifier expands to that name, so callers of
          // the alias reach it. Without this, impact of Curl_failf missed every `failf(...)` call in curl.
          const alias = n.childForFieldName("value")?.text.trim();
          if (alias && /^[A-Za-z_]\w*$/.test(alias) && alias !== nm.text && !C_KEYWORDS.has(alias))
            this.out.references.push({ kind: "call", fromQualifiedName: nm.text, target: alias, line: n.startPosition.row + 1, receiver: null, dynamic: false, localHead: false, conditional });
          break;
        }
        case "preproc_function_def": {
          const nm = n.childForFieldName("name"); if (!nm) break;
          const params = n.childForFieldName("parameters");
          this.push({ kind: "function", name: nm.text, qualifiedName: nm.text, startLine: n.startPosition.row + 1, endLine: n.endPosition.row + 1, parentQualifiedName: null, meta: { macro: true, params: params ? params.namedChildren.map((c) => c.text) : [], ...(conditional ? { conditional: true } : {}) } });
          this.out.exports.push(nm.text);
          const value = n.childForFieldName("value");
          if (value) this.collectReferences(value, nm.text, conditional, new Set(params ? params.namedChildren.map((c) => c.text) : []));
          break;
        }
        case "function_definition": this.visitFunction(n, conditional); break;
        case "declaration": this.visitDeclaration(n, conditional); break;
        case "struct_specifier": case "union_specifier": case "enum_specifier": this.visitAggregate(n, conditional, null); break;
        case "type_definition": {
          // typedef struct {...} Name;  or typedef struct tag Name;
          const inner = n.namedChildren.find((c) => c.type === "struct_specifier" || c.type === "union_specifier" || c.type === "enum_specifier");
          const alias = n.childForFieldName("declarator");
          const aliasName = alias ? innermostIdentifier(alias) : null;
          if (inner) this.visitAggregate(inner, conditional, aliasName);
          else if (aliasName) { this.push({ kind: "global", name: aliasName, qualifiedName: aliasName, startLine: n.startPosition.row + 1, endLine: n.endPosition.row + 1, parentQualifiedName: null, meta: { typedef: true, ...(conditional ? { conditional: true } : {}) } }); this.out.exports.push(aliasName); }
          break;
        }
        case "preproc_ifdef": case "preproc_if": case "preproc_elif": case "preproc_else": case "preproc_elifdef":
          // An include guard (#ifndef X / #define X ... #endif around the whole header) is not a real conditional.
          if (isCplusplusGuard(n)) {
            // `#ifdef __cplusplus / extern "C" {` : tree-sitter puts the rest of the header inside the linkage
            // specification. Only the `extern "C"` wrapper depends on __cplusplus; its contents are compiled either way.
            for (const c of n.namedChildren) this.visitTopNode(c, c.type === "linkage_specification" ? conditional : true);
            break;
          }
          this.visitTop(n, conditional || !isIncludeGuard(n)); break;
        case "linkage_specification": { const body = n.childForFieldName("body"); if (body) this.visitTop(body, conditional); break; }
        // Parse-error recovery can wrap well-formed directives and declarations (curl's curl_setup.h lost 300 lines of
        // #defines this way). They are still real syntax, but the #if structure around them is gone, so they are conditional.
        case "ERROR": this.visitTop(n, true); break;
        case "expression_statement": this.collectReferences(n, "<module>", conditional, new Set()); break;
        default: break;
      }
  }

  private visitAggregate(n: SyntaxNode, conditional: boolean, alias: string | null): void {
    const nameNode = n.childForFieldName("name");
    const name = alias ?? nameNode?.text;
    if (!name) return;
    const body = n.childForFieldName("body");
    if (!body && !alias) return; // forward declaration `struct foo;` is not a node
    const ctype = n.type.replace("_specifier", "");
    const meta: Record<string, unknown> = { ctype };
    if (nameNode && alias && nameNode.text !== alias) meta.tag = nameNode.text;
    if (body) {
      const fields = body.namedChildren.filter((c) => c.type === "field_declaration").flatMap((c) => declaredNames(c));
      if (fields.length) meta.fields = fields;
      const fnPtrs = body.namedChildren.filter((c) => c.type === "field_declaration" && c.descendantsOfType("function_declarator").length > 0).flatMap((c) => declaredNames(c));
      if (fnPtrs.length) meta.functionPointers = fnPtrs;
      // Enumerators are constants, not variables, and get no node: reading one is not a global read (it could only ever
      // produce an unresolvable "not defined in this file" edge, as for every TFTP_STATE_* in curl).
      if (ctype === "enum") { const vals = body.namedChildren.filter((c) => c.type === "enumerator").map((c) => c.childForFieldName("name")?.text).filter(Boolean); meta.values = vals; }
    }
    if (conditional) meta.conditional = true;
    this.push({ kind: "class", name, qualifiedName: name, startLine: n.startPosition.row + 1, endLine: n.endPosition.row + 1, parentQualifiedName: null, meta });
    this.out.exports.push(name);
  }

  private visitDeclaration(n: SyntaxNode, conditional: boolean): void {
    if (isMacroBeforeName(n)) return;
    const isExtern = n.namedChildren.some((c) => c.type === "storage_class_specifier" && c.text === "extern");
    const isStatic = n.namedChildren.some((c) => c.type === "storage_class_specifier" && c.text === "static");
    if (isFunctionDeclarator(n)) {
      for (const name of declaredNames(n)) { this.declarations.set(name, n.startPosition.row + 1); if (!isStatic) this.out.exports.push(name); }
      return;
    }
    for (const name of declaredNames(n)) {
      const meta: Record<string, unknown> = {};
      if (isExtern) meta.extern = true; if (isStatic) meta.static = true; if (conditional) meta.conditional = true;
      const typeNode = n.childForFieldName("type"); if (typeNode) meta.ctype = typeNode.text;
      this.push({ kind: "global", name, qualifiedName: name, startLine: n.startPosition.row + 1, endLine: n.endPosition.row + 1, parentQualifiedName: null, meta });
      if (!isStatic) this.out.exports.push(name);
    }
    // initialisers may call functions
    for (const init of n.descendantsOfType("init_declarator")) { const v = init.childForFieldName("value"); if (v) this.collectReferences(v, "<module>", conditional, new Set()); }
  }

  private visitFunction(n: SyntaxNode, conditional: boolean): void {
    const decl = n.childForFieldName("declarator"); if (!decl) return;
    const fdecl = findFunctionDeclarator(decl);
    if (decl.isMissing || fdecl?.hasError) {
      // A function declarator with a parse error inside it is tree-sitter's error recovery, not a definition: macros with
      // unbalanced braces (Unity's EXPECT_ABORT_BEGIN … VERIFY_FAILS_END) turn `MACRO(a, b, 4);` into a fake
      // `MACRO(...) { … }` that would otherwise attract certain calls. No node; the body's calls are attributed to the file.
      // (An error beside a clean declarator, like `void * CJSON_CDECL f(void)`, is only the macro and keeps the function.)
      const body = n.childForFieldName("body");
      if (body) this.collectReferences(body, "<module>", conditional, new Set());
      return;
    }
    // `int CJSON_CDECL main(void)`: tree-sitter reads `int CJSON_CDECL` as a declaration missing its `;`, then a
    // definition with type `main` and declarator `(void)`. A file-scope `name (params) { … }` with no function declarator
    // can only define the function `name`, so the name is taken from that position.
    const typeNode = n.childForFieldName("type");
    const recovered = !fdecl && decl.type === "parenthesized_declarator" && typeNode?.type === "type_identifier";
    const name = recovered ? typeNode!.text : innermostIdentifier(decl); if (!name) return;
    const isStatic = n.namedChildren.some((c) => c.type === "storage_class_specifier" && c.text === "static");
    const params = fdecl?.childForFieldName("parameters");
    const paramNames = params ? params.namedChildren.map((p) => (p.type === "parameter_declaration" ? (p.childForFieldName("declarator") ? innermostIdentifier(p.childForFieldName("declarator")!) : null) : null)).filter((x): x is string => !!x) : [];
    const meta: Record<string, unknown> = { params: paramNames };
    const ret = typeNode; if (ret && !recovered) meta.returns = ret.text + (decl.type === "pointer_declarator" ? "*" : "");
    if (recovered) meta.recovered = "a macro between the return type and the name confused the parser";
    if (isStatic) meta.static = true;
    if (conditional) meta.conditional = true;
    if (name === "main") meta.entryPoint = "main";
    this.push({ kind: "function", name, qualifiedName: name, startLine: n.startPosition.row + 1, endLine: n.endPosition.row + 1, parentQualifiedName: null, meta });
    if (!isStatic) this.out.exports.push(name);
    const body = n.childForFieldName("body"); if (!body) return;
    const locals = new Set<string>(paramNames);
    // A block-scope prototype (`int helper(int);`) declares a function, not a local variable; declarations inside
    // parse errors are recovery artifacts. Neither may shadow a callee.
    for (const d of body.descendantsOfType("declaration")) {
      if (d.hasError || isFunctionDeclarator(d) || hasErrorAncestor(d, body)) continue;
      for (const nm of declaredNames(d)) locals.add(nm);
    }
    this.collectReferences(body, name, conditional, locals);
  }

  private collectReferences(node: SyntaxNode, owner: string, conditional: boolean, locals: Set<string>): void {
    const visit = (n: SyntaxNode, cond: boolean): void => {
      switch (n.type) {
        case "call_expression": {
          const fn = n.childForFieldName("function");
          if (fn) {
            if (fn.type === "identifier") {
              const nm = fn.text;
              const isLocal = locals.has(nm);
              const ref: RawReference = { kind: "call", fromQualifiedName: owner, target: nm, line: n.startPosition.row + 1, receiver: null, dynamic: false, localHead: isLocal, conditional: cond };
              const args = n.childForFieldName("arguments");
              const lits = args ? args.namedChildren.filter((a) => a.type === "string_literal" || a.type === "concatenated_string").map((a) => a.descendantsOfType("string_content").map((c) => c.text).join("")) : [];
              if (lits.length) ref.literalArgs = lits;
              this.out.references.push(ref);
            } else {
              this.out.references.push({ kind: "call", fromQualifiedName: owner, target: summarize(fn), line: n.startPosition.row + 1, receiver: null, dynamic: true, localHead: false, conditional: cond });
              visit(fn, cond);
            }
          }
          const args = n.childForFieldName("arguments"); if (args) visit(args, cond);
          return;
        }
        case "assignment_expression": case "update_expression": {
          const left = n.childForFieldName("left") ?? n.childForFieldName("argument");
          if (left && left.type === "identifier" && !locals.has(left.text) && (this.globals.has(left.text))) {
            this.out.references.push({ kind: "write_global", fromQualifiedName: owner, target: left.text, line: n.startPosition.row + 1, receiver: null, dynamic: false, localHead: false, conditional: cond });
          }
          // A plain `g = …` only writes g; `g += …` and `g++` also read it (visited once). Compared by id: web-tree-sitter
          // returns a new wrapper object on every access, so `!==` between nodes was always true.
          const leftId = left && left.type === "identifier" ? left.id : null;
          for (const c of n.namedChildren) if (c.id !== leftId) visit(c, cond);
          if (left && leftId !== null && (n.type === "update_expression" || (n.childForFieldName("operator")?.text ?? "=") !== "=")) visit(left, cond);
          return;
        }
        case "identifier": {
          const nm = n.text;
          if (!locals.has(nm) && (this.globals.has(nm) || this.macros.has(nm)) && owner !== "<module>") {
            this.out.references.push({ kind: "read_global", fromQualifiedName: owner, target: nm, line: n.startPosition.row + 1, receiver: null, dynamic: false, localHead: false, conditional: cond });
          }
          return;
        }
        case "field_expression": { const arg = n.childForFieldName("argument"); if (arg) visit(arg, cond); return; }
        case "preproc_ifdef": case "preproc_if": case "preproc_elif": case "preproc_else": case "preproc_elifdef":
          for (const c of n.namedChildren) visit(c, true); return;
        case "if_statement": case "while_statement": case "for_statement": case "do_statement": case "switch_statement": case "conditional_expression":
          for (const c of n.namedChildren) visit(c, cond); return;
        case "comment": case "string_literal": case "char_literal": case "number_literal": return;
        default: for (const c of n.namedChildren) visit(c, cond);
      }
    };
    visit(node, conditional);
  }

  private push(n: LocalNode): void { this.out.nodes.push(n); }
}

// ----- helpers -----
const C_KEYWORDS = new Set(("auto break case char const continue default do double else enum extern float for goto if inline int long register restrict " +
  "return short signed sizeof static struct switch typedef union unsigned void volatile while _Bool _Complex _Noreturn _Thread_local bool true false " +
  "__inline __inline__ __forceinline __volatile__ __asm__ asm __restrict NULL").split(" "));
function hasErrorAncestor(n: SyntaxNode, stop: SyntaxNode): boolean {
  for (let c = n.parent; c && c.id !== stop.id; c = c.parent) if (c.type === "ERROR" || (c.type === "function_definition" && c.childForFieldName("declarator")?.hasError)) return true;
  return false;
}
/** The `int CJSON_CDECL` half of `int CJSON_CDECL main(void) {…}`: a declaration with a missing `;` directly before a definition that has no function declarator. */
function isMacroBeforeName(decl: SyntaxNode): boolean {
  if (!decl.hasError) return false;
  const next = decl.nextNamedSibling;
  const d = next?.type === "function_definition" ? next.childForFieldName("declarator") : null;
  return !!d && d.type === "parenthesized_declarator" && !findFunctionDeclarator(d) && decl.endPosition.row === next!.startPosition.row;
}
/**
 * First error or missing node in document order, skipping the one tree-sitter always reports for the closing half of the
 * C++ guard (`#ifdef __cplusplus / } / #endif`), which is noise: the header around it is fully read.
 */
function firstRealError(n: SyntaxNode): SyntaxNode | null {
  if (n.isMissing) return n.type === "#endif" && n.parent && isCplusplusGuard(n.parent) ? null : n;
  if (n.isError) return n;
  if (!n.hasError) return null;
  for (const c of n.children) { const e = firstRealError(c); if (e) return e; }
  return null;
}
function isCplusplusGuard(n: SyntaxNode): boolean {
  return n.type === "preproc_ifdef" && n.children[0]?.type === "#ifdef" && n.childForFieldName("name")?.text === "__cplusplus";
}
function isPreprocBlock(n: SyntaxNode): boolean { return /^preproc_(ifdef|if|elif|else|elifdef)$/.test(n.type); }
/** `#ifndef NAME` immediately followed by `#define NAME`, at file scope, is the classic include guard. */
function isIncludeGuard(n: SyntaxNode): boolean {
  if (n.type !== "preproc_ifdef") return false;
  const first = n.children[0]; if (!first || first.type !== "#ifndef") return false;
  const name = n.childForFieldName("name")?.text; if (!name) return false;
  const firstBody = n.namedChildren.find((c) => c.type !== "identifier" && c.type !== "comment");
  return !!firstBody && firstBody.type === "preproc_def" && firstBody.childForFieldName("name")?.text === name && n.parent?.type === "translation_unit";
}
function findFunctionDeclarator(n: SyntaxNode): SyntaxNode | null {
  if (n.type === "function_declarator") return n;
  for (const c of n.namedChildren) { const f = findFunctionDeclarator(c); if (f) return f; }
  return null;
}
function isFunctionDeclarator(decl: SyntaxNode): boolean {
  // a declaration whose declarator is a function_declarator (possibly wrapped in pointer_declarator) and not a pointer-to-function variable `int (*fp)(int)`
  for (const d of decl.namedChildren) {
    if (d.type === "function_declarator") return true;
    if (d.type === "pointer_declarator") { let cur: SyntaxNode | null = d; while (cur && cur.type === "pointer_declarator") cur = cur.childForFieldName("declarator"); if (cur?.type === "function_declarator") return cur.childForFieldName("declarator")?.type !== "parenthesized_declarator"; }
  }
  return false;
}
function innermostIdentifier(n: SyntaxNode): string | null {
  let cur: SyntaxNode | null = n;
  while (cur) {
    if (cur.type === "identifier" || cur.type === "type_identifier" || cur.type === "field_identifier") return cur.text;
    cur = cur.childForFieldName("declarator") ?? cur.namedChildren.find((c) => /declarator|identifier/.test(c.type)) ?? null;
  }
  return null;
}
function declaredNames(decl: SyntaxNode): string[] {
  const out: string[] = [];
  for (const d of decl.namedChildren) {
    if (/declarator$/.test(d.type) || d.type === "identifier" || d.type === "field_identifier") { const nm = innermostIdentifier(d); if (nm) out.push(nm); }
  }
  return out;
}
function summarize(fn: SyntaxNode): string {
  if (fn.type === "field_expression") return `${fn.childForFieldName("argument")?.text ?? "?"}${fn.text.includes("->") ? "->" : "."}${fn.childForFieldName("field")?.text ?? "?"}`;
  if (fn.type === "parenthesized_expression" || fn.type === "pointer_expression") return `(*${fn.text.replace(/^\(\*?|\)$/g, "")})`;
  if (fn.type === "subscript_expression") return `${fn.childForFieldName("argument")?.text ?? "?"}[...]`;
  if (fn.type === "call_expression") return `${fn.childForFieldName("function")?.text ?? "?"}(...)()`;
  return fn.text.length > 40 ? fn.text.slice(0, 38) + "…" : fn.text;
}
