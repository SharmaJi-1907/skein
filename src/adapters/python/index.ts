import { countLines } from "../../domain/classify.js";
import { Parser, loadGrammar, type Language, type SyntaxNode } from "../grammar.js";
import { emptyResult, type Adapter, type AdapterResult, type UnitBody, type LocalNode, type RawArg, type RawImport, type RawReference } from "../contract.js";
import { buildUnitBody, findUnitNode } from "../generic/body.js";
import { PY_BODY } from "./body.js";

/**
 * Python adapter. One file in, facts out. No resolution, no store, no other files (D17).
 *
 * Produces:
 *  - nodes: class, function, method, global, module_code
 *  - imports: import / from-import / star / dynamic (importlib) with conditional flag
 *  - references: call, inherit, decorate, read_global, write_global, each tagged with the enclosing unit
 *  - exports: module-level names another file can import
 */
export class PythonAdapter implements Adapter {
  readonly language = "python" as const;
  private parser: Parser | null = null;
  private lang: Language | null = null;

  async init(): Promise<void> {
    if (this.parser) return;
    this.lang = await loadGrammar("python");
    this.parser = new Parser();
    this.parser.setLanguage(this.lang);
  }

  /** Level 3 (docs/level3.md): the inside of one function (or "<module>"), from the python body tables. */
  parseUnit(relPath: string, text: string, startLine: number, endLine: number, qualifiedName: string): UnitBody | null {
    if (!this.parser) throw new Error("adapter init() not awaited");
    const tree = this.parser.parse(text);
    if (!tree) return null;
    try {
      const root = tree.rootNode;
      if (qualifiedName === "<module>") return buildUnitBody(root, root.namedChildren, PY_BODY, { module: true });
      const fn = findUnitNode(root, startLine, endLine, new Set(["function_definition", "lambda"]), qualifiedName);
      if (!fn) return null;
      const r = buildUnitBody(fn, fn.childForFieldName("body"), PY_BODY);
      if (fn.hasError) r.limitations.push("the unit has syntax errors; steps come from the part the parser could read");
      void relPath;
      return r;
    } finally { tree.delete(); }
  }

  parse(relPath: string, text: string): AdapterResult {
    if (!this.parser) throw new Error("PythonAdapter.init() not awaited");
    const lineCount = countLines(text);
    const result = emptyResult("python", lineCount);
    if (text.trim().length === 0) return result;
    const tree = this.parser.parse(text);
    if (!tree) { result.failures.push({ severity: "failed", reason: "tree-sitter returned no tree", line: null }); return result; }
    const root = tree.rootNode;
    const ctx = new FileContext(relPath, text, result);
    try {
      ctx.collectModuleGlobals(root);
      ctx.collectImportSources(root);
      ctx.visitBlock(root, "<module>", null, false);
      ctx.finishModule(root);
    } finally {
      const legacyPrint = root.descendantsOfType("print_statement")[0];
      if (legacyPrint) result.failures.push({ severity: "failed", reason: "Python 2 print statement; the file is Python 2 and was analysed as far as the grammar allows", line: legacyPrint.startPosition.row + 1 });
      if (root.hasError) {
        const err = firstError(root);
        const reason = looksLikePython2(text, err) ? "syntax error: looks like Python 2 code (print statement or similar)" : "syntax error; nodes from the valid part of the file were kept";
        result.failures.push({ severity: "failed", reason, line: err ? err.startPosition.row + 1 : null });
      }
      tree.delete();
    }
    return result;
  }
}

class FileContext {
  readonly moduleGlobals = new Set<string>();
  readonly importedNames = new Set<string>();
  private moduleCodeLines: [number, number][] = [];
  private hasMainGuard = false;
  private moduleLoops = 0;
  /** Locals of the enclosing functions, innermost last, each set cumulative. Nested functions see them (closures, LEGB). */
  private enclosing: Set<string>[] = [];
  /** Bridge hints (RawReference.recvInit, RawArg.constStr): what a name is bound to, per function scope (innermost last) and module. */
  private frames: Bindings[] = [];
  private moduleBindings: Bindings = { inits: new Map(), consts: new Map() };
  /** `self.x = Call(...)` in any method of a class: class qualified name → attribute → callee (null when assigned differently twice). */
  private attrInits = new Map<string, Map<string, string | null>>();

  constructor(readonly relPath: string, readonly text: string, readonly out: AdapterResult) {}

  /**
   * Names that every import of the file, at any depth, binds to the same thing and that no def, class or module-level
   * assignment also defines. A function that imports such a name uses that import, so its calls can be resolved; any
   * other function-level import stays an unresolved local (bindings are kept per file, so a name with two sources
   * could reach the wrong one).
   */
  private readonly singleSource = new Set<string>();
  collectImportSources(root: SyntaxNode): void {
    const sources = new Map<string, Set<string>>();
    const note = (local: string, source: string) => { const s = sources.get(local); if (s) s.add(source); else sources.set(local, new Set([source])); };
    for (const stmt of root.descendantsOfType(["import_statement", "import_from_statement"])) {
      if (!stmt) continue;
      const from = stmt.childForFieldName("module_name");
      for (const c of stmt.namedChildren) {
        if (from && c.id === from.id) continue;
        const name = c.type === "aliased_import" ? c.childForFieldName("name")?.text : c.type === "dotted_name" ? c.text : undefined; if (!name) continue;
        const alias = c.type === "aliased_import" ? c.childForFieldName("alias")?.text : undefined;
        if (from) note(alias ?? name, `${from.text}:${name}`); else note(alias ?? name.split(".")[0]!, alias ? name : name.split(".")[0]!);
      }
    }
    if (!sources.size) return;
    const defined = new Set<string>();
    for (const d of root.descendantsOfType(["function_definition", "class_definition"])) { const nm = d?.childForFieldName("name")?.text; if (nm) defined.add(nm); }
    for (const [name, s] of sources) if (s.size === 1 && !defined.has(name) && !this.moduleGlobals.has(name)) this.singleSource.add(name);
  }

  /** Names assigned at module level, so functions can report reads/writes of them. */
  collectModuleGlobals(root: SyntaxNode): void {
    for (const stmt of root.namedChildren) {
      const inner = stmt.type === "expression_statement" ? stmt.namedChildren[0] : null;
      if (inner && (inner.type === "assignment" || inner.type === "augmented_assignment")) {
        const right = inner.childForFieldName("right");
        if (right && right.type === "lambda") continue;
        for (const name of targetNames(inner.childForFieldName("left"))) this.moduleGlobals.add(name);
      }
    }
    this.moduleBindings = scanBindings(root);
  }

  /** What `name` is bound to where it is used: the innermost function scope that binds it, else the module. */
  private bindingOf(name: string, locals: Set<string>): { init?: string | null | undefined; konst?: { v: string; line: number } | null | undefined } {
    if (locals.has(name)) {
      for (let i = this.frames.length - 1; i >= 0; i--) { const f = this.frames[i]!; if (f.inits.has(name) || f.consts.has(name)) return { init: f.inits.get(name), konst: f.consts.get(name) }; }
      return {};
    }
    return { init: this.moduleBindings.inits.get(name), konst: this.moduleBindings.consts.get(name) };
  }

  /** RawReference.recvInit for a dotted call target: the callee that produced its receiver, when this file shows one. */
  private recvInit(target: string, locals: Set<string>, ownerClass: string | null): string | null {
    const parts = target.split(".");
    if (parts.length < 2) return null;
    if (parts[0] === "self" || parts[0] === "cls") return parts.length >= 3 && ownerClass ? (this.attrInits.get(ownerClass)?.get(parts[1]!) ?? null) : null;
    return this.bindingOf(parts[0]!, locals).init ?? null;
  }

  /** Arguments with position and shape (RawReference.args), for bridge detection. */
  private rawArgs(args: SyntaxNode | null, locals: Set<string>, depth = 0): RawArg[] | undefined {
    if (!args || args.type !== "argument_list") return undefined;
    const out: RawArg[] = [];
    for (const a of args.namedChildren) {
      if (a.type === "comment") continue;
      if (out.length >= 16) break;
      if (a.type === "keyword_argument") {
        const k = a.childForFieldName("name")?.text; const v = a.childForFieldName("value");
        out.push({ ...(k ? { key: k } : {}), ...(v ? this.argShape(v, locals, depth) : {}) });
        continue;
      }
      if (a.type === "list_splat" || a.type === "dictionary_splat") { out.push({}); continue; }
      out.push(this.argShape(a, locals, depth));
    }
    return out;
  }

  private argShape(nIn: SyntaxNode, locals: Set<string>, depth: number): RawArg {
    let n = nIn;
    while (n.type === "parenthesized_expression" && n.namedChildren.length === 1) n = n.namedChildren[0]!;
    const lit = literalOf(n);
    if (lit !== null) return { str: lit };
    if (isRuntimeString(n)) return { dyn: n.text.slice(0, 120) };
    if (n.type === "identifier" || (n.type === "attribute" && isDottedName(n))) {
      const r: RawArg = { name: n.text };
      if (n.type === "identifier") { const k = this.bindingOf(n.text, locals).konst; if (k) { r.constStr = k.v; r.constLine = k.line; } }
      return r;
    }
    if (n.type === "list" || n.type === "tuple" || n.type === "set") {
      const items = n.namedChildren.filter((c) => c.type !== "comment").map(literalOf);
      return items.length && items.every((x) => x !== null) ? { list: items as string[] } : {};
    }
    if (n.type === "dictionary" && depth < 1) {
      const entries: RawArg[] = [];
      for (const p of n.namedChildren) {
        if (p.type !== "pair") continue;
        const k = p.childForFieldName("key"); const v = p.childForFieldName("value");
        const key = k ? literalOf(k) : null;
        if (key !== null && v) entries.push({ key, ...this.argShape(v, locals, depth + 1) });
      }
      return { entries };
    }
    if (n.type === "call" && depth < 1) {
      const fn = n.childForFieldName("function");
      if (fn && isDottedName(fn)) return { call: { callee: fn.text, args: this.rawArgs(n.childForFieldName("arguments"), locals, depth + 1) ?? [] } };
      return {};
    }
    if (n.type === "lambda") return { fn: true };
    return {};
  }

  /**
   * Functions, methods and classes named as values in a call or decorator argument (`path("x/", views.detail)`,
   * `Thread(target=worker)`, `create_subscription(Msg, "/t", self.on_msg, 10)`): form "value" references, resolved like
   * calls and kept only when they reach a function, method or class of the project. Locals and module variables are data.
   */
  private valueRefs(args: SyntaxNode | null, from: string, ownerClass: string | null, locals: Set<string>, conditional: boolean): void {
    if (!args || args.type !== "argument_list") return;
    for (const a0 of args.namedChildren) {
      const a = a0.type === "keyword_argument" ? a0.childForFieldName("value") : a0;
      if (!a || !(a.type === "identifier" || (a.type === "attribute" && isDottedName(a)))) continue;
      const parts = a.text.split(".");
      const head = parts[0]!;
      if (head === "self" || head === "cls") { if (!ownerClass || parts.length !== 2) continue; }
      else {
        if (locals.has(head)) continue;
        if (parts.length === 1 && this.moduleGlobals.has(head)) continue;
        if (/^__\w+__$/.test(head)) continue;
      }
      this.out.references.push({ kind: "call", fromQualifiedName: from, target: a.text, line: a.startPosition.row + 1, receiver: receiverOf(a), dynamic: false, localHead: false, conditional, form: "value" });
    }
  }

  visitBlock(block: SyntaxNode, owner: string, ownerClass: string | null, conditional: boolean): void {
    for (const stmt of block.namedChildren) this.visitStatement(stmt, owner, ownerClass, conditional);
  }

  private visitStatement(stmt: SyntaxNode, owner: string, ownerClass: string | null, conditional: boolean): void {
    switch (stmt.type) {
      case "function_definition": return this.visitFunction(stmt, owner, ownerClass, conditional, []);
      case "class_definition": return this.visitClass(stmt, owner, conditional, []);
      case "decorated_definition": {
        const decorators = stmt.namedChildren.filter((c) => c.type === "decorator");
        const def = stmt.childForFieldName("definition") ?? stmt.namedChildren.find((c) => c.type === "function_definition" || c.type === "class_definition");
        if (!def) return;
        if (def.type === "function_definition") return this.visitFunction(def, owner, ownerClass, conditional, decorators);
        return this.visitClass(def, owner, conditional, decorators);
      }
      case "import_statement": return this.visitImport(stmt, conditional);
      case "import_from_statement": return this.visitImportFrom(stmt, conditional);
      case "future_import_statement": return;
      case "try_statement": {
        const catchesImportError = stmt.namedChildren.some((c) => c.type === "except_clause" && /ImportError|ModuleNotFoundError/.test(c.text.split("\n")[0] ?? ""));
        const body = stmt.childForFieldName("body") ?? stmt.namedChildren.find((c) => c.type === "block");
        if (body) this.visitBlock(body, owner, ownerClass, conditional || catchesImportError);
        for (const c of stmt.namedChildren) {
          if (c.type === "except_clause" || c.type === "finally_clause" || c.type === "else_clause") {
            const b = c.namedChildren.find((x) => x.type === "block");
            if (b) this.visitBlock(b, owner, ownerClass, true);
          }
        }
        if (owner === "<module>") this.noteModuleCode(stmt);
        return;
      }
      case "if_statement": {
        if (owner === "<module>" && isMainGuard(stmt)) this.hasMainGuard = true;
        if (owner === "<module>") this.noteModuleCode(stmt);
        this.visitNested(stmt, owner, ownerClass, true);
        return;
      }
      case "for_statement":
      case "while_statement":
        if (owner === "<module>") { this.moduleLoops++; this.noteModuleCode(stmt); }
        this.visitNested(stmt, owner, ownerClass, conditional);
        return;
      case "with_statement":
        if (owner === "<module>") this.noteModuleCode(stmt);
        this.visitNested(stmt, owner, ownerClass, conditional);
        return;
      case "expression_statement": {
        const inner = stmt.namedChildren[0];
        if (owner === "<module>" && inner && (inner.type === "assignment" || inner.type === "augmented_assignment")) {
          this.visitModuleAssignment(inner, conditional);
          return;
        }
        if (owner === "<module>" && inner && inner.type === "string") return; // docstring
        if (owner === "<module>") this.noteModuleCode(stmt);
        this.collectReferences(stmt, owner, ownerClass, conditional, new Set());
        return;
      }
      default:
        if (owner === "<module>") this.noteModuleCode(stmt);
        this.collectReferences(stmt, owner, ownerClass, conditional, new Set());
    }
  }

  private visitNested(stmt: SyntaxNode, owner: string, ownerClass: string | null, conditional: boolean): void {
    for (const c of stmt.namedChildren) {
      if (c.type === "block") this.visitBlock(c, owner, ownerClass, conditional);
      else if (c.type === "elif_clause" || c.type === "else_clause") {
        const b = c.namedChildren.find((x) => x.type === "block");
        if (b) this.visitBlock(b, owner, ownerClass, true);
        const cond = c.childForFieldName("condition");
        if (cond) this.collectReferences(cond, owner, ownerClass, true, new Set());
      } else if (c.type !== "comment") {
        this.collectReferences(c, owner, ownerClass, conditional, new Set());
      }
    }
  }

  private visitModuleAssignment(assign: SyntaxNode, conditional: boolean): void {
    const left = assign.childForFieldName("left");
    const right = assign.childForFieldName("right");
    const names = targetNames(left);
    for (const name of names) {
      if (right && right.type === "lambda" && names.length === 1) {
        // EC-40: lambda assigned to a name is a function
        this.out.nodes.push({ kind: "function", name, qualifiedName: name, startLine: assign.startPosition.row + 1, endLine: assign.endPosition.row + 1, parentQualifiedName: null, meta: { lambda: true } });
        this.out.exports.push(name);
        this.collectReferences(right, name, null, conditional, new Set(lambdaParams(right)));
        continue;
      }
      if (name.startsWith("__") && name.endsWith("__") && name !== "__all__") { /* dunder metadata is still a global */ }
      const gnode: LocalNode = { kind: "global", name, qualifiedName: name, startLine: assign.startPosition.row + 1, endLine: assign.endPosition.row + 1, parentQualifiedName: null };
      if (conditional) gnode.meta = { conditional: true };
      // a module constant bound once to a string literal: bridge detection can read `publish(TOPIC)` through an import of it
      const k = this.moduleBindings.consts.get(name); if (k && k.line === gnode.startLine) gnode.meta = { ...(gnode.meta ?? {}), literal: k.v };
      this.out.nodes.push(gnode);
      this.out.exports.push(name);
    }
    if (right && !(right.type === "lambda" && names.length === 1)) this.collectReferences(right, "<module>", null, conditional, new Set());
    this.noteModuleCode(assign);
  }

  private visitFunction(def: SyntaxNode, owner: string, ownerClass: string | null, conditional: boolean, decorators: SyntaxNode[]): void {
    const nameNode = def.childForFieldName("name");
    if (!nameNode) return;
    const name = nameNode.text;
    const isMethod = ownerClass !== null && owner === ownerClass;
    const qualifiedName = owner === "<module>" ? name : `${owner}.${name}`;
    const meta: Record<string, unknown> = {};
    const decoNames = decorators.map((d) => d.text.replace(/^@/, "").split("(")[0]!.trim());
    if (decoNames.length) meta.decorators = decoNames;
    if (decoNames.some((d) => /(^|\.)(staticmethod|classmethod|property|.*\.setter|.*\.getter|abstractmethod)$/.test(d))) meta.kindHint = decoNames.join(",");
    const isAsync = def.children.some((c) => c?.type === "async");
    if (isAsync) meta.async = true;
    const params = def.childForFieldName("parameters");
    const paramInfo = params ? parameterInfo(params) : { names: [], annotations: {} as Record<string, string> };
    meta.params = paramInfo.names;
    if (Object.keys(paramInfo.annotations).length) meta.annotations = paramInfo.annotations;
    const ret = def.childForFieldName("return_type");
    if (ret) meta.returns = ret.text;
    if (conditional) meta.conditional = true;
    this.out.nodes.push({ kind: isMethod ? "method" : "function", name, qualifiedName, startLine: def.startPosition.row + 1, endLine: def.endPosition.row + 1,
      parentQualifiedName: owner === "<module>" ? null : owner, meta });
    if (owner === "<module>") this.out.exports.push(name);
    for (const d of decorators) {
      const target = decoratorTarget(d);
      if (!target) continue;
      // A decorator is evaluated in the enclosing scope, so a parameter or local of the enclosing function can be its head.
      const ref: RawReference = { kind: "decorate", fromQualifiedName: qualifiedName, target: target.text, line: d.startPosition.row + 1, receiver: receiverOf(target), dynamic: !isDottedName(target), localHead: this.isEnclosingLocal(target.text), conditional };
      const inner = d.namedChildren[0]; const lits = inner && inner.type === "call" ? literalArgs(inner.childForFieldName("arguments")) : [];
      if (lits.length) ref.literalArgs = lits;
      // A decorator is evaluated in the enclosing scope: its receiver and arguments see the enclosing function's names.
      const encl = this.enclosing[this.enclosing.length - 1] ?? new Set<string>();
      const dargs = inner && inner.type === "call" ? inner.childForFieldName("arguments") : null;
      if (dargs) { const ra = this.rawArgs(dargs, encl); if (ra && ra.length) ref.args = ra; }
      if (isDottedName(target)) { const ri = this.recvInit(target.text, encl, ownerClass); if (ri) ref.recvInit = ri; }
      this.out.references.push(ref);
      if (dargs) this.valueRefs(dargs, qualifiedName, ownerClass, encl, conditional);
    }
    // Default values and annotations can reference names too.
    if (params) this.collectReferences(params, qualifiedName, ownerClass, conditional, new Set());
    const body = def.childForFieldName("body");
    if (!body) return;
    if (isMethod && ownerClass) this.recordSelfAttributes(body, ownerClass, paramInfo);
    const own = new Set<string>(paramInfo.names);
    const declaredGlobals = new Set<string>();
    const nestedDefs = new Set<string>();
    const imported = new Set<string>();
    collectLocals(body, own, declaredGlobals, nestedDefs, imported);
    for (const name of imported) if (!this.singleSource.has(name)) own.add(name);
    const locals = new Set<string>([...(this.enclosing[this.enclosing.length - 1] ?? []), ...own]);
    for (const g of declaredGlobals) locals.delete(g);
    for (const d of nestedDefs) locals.delete(d);
    this.enclosing.push(locals);
    this.frames.push(scanBindings(body));
    try {
    // Nested defs/classes become nodes with this function as parent; other statements yield references.
    for (const stmt of body.namedChildren) {
      if (stmt.type === "function_definition" || stmt.type === "class_definition" || stmt.type === "decorated_definition") {
        this.visitStatement(stmt, qualifiedName, stmt.type === "class_definition" ? null : ownerClass, conditional);
      } else if (stmt.type === "import_statement" || stmt.type === "import_from_statement") {
        this.visitStatement(stmt, qualifiedName, ownerClass, true); // function-local import: conditional on the call
      } else {
        this.collectReferences(stmt, qualifiedName, ownerClass, conditional, locals, declaredGlobals);
      }
    }
    } finally { this.enclosing.pop(); this.frames.pop(); }
  }

  private isEnclosingLocal(dotted: string): boolean {
    const head = dotted.split(".")[0]!;
    return head !== "self" && head !== "cls" && !!this.enclosing[this.enclosing.length - 1]?.has(head);
  }

  private visitClass(def: SyntaxNode, owner: string, conditional: boolean, decorators: SyntaxNode[]): void {
    const nameNode = def.childForFieldName("name");
    if (!nameNode) return;
    const name = nameNode.text;
    const qualifiedName = owner === "<module>" ? name : `${owner}.${name}`;
    const meta: Record<string, unknown> = {};
    const bases: string[] = [];
    const supers = def.childForFieldName("superclasses");
    if (supers) {
      for (const arg of supers.namedChildren) {
        if (arg.type === "keyword_argument") {
          const v = arg.childForFieldName("value");
          if (v && arg.childForFieldName("name")?.text === "metaclass" && v) meta.metaclass = v.text;
          continue;
        }
        bases.push(arg.text);
        this.out.references.push({ kind: "inherit", fromQualifiedName: qualifiedName, target: arg.text, line: arg.startPosition.row + 1, receiver: null, dynamic: !isDottedName(arg), localHead: isDottedName(arg) && this.isEnclosingLocal(arg.text), conditional });
      }
    }
    if (bases.length) meta.bases = bases;
    const decoNames = decorators.map((d) => d.text.replace(/^@/, "").split("(")[0]!.trim());
    if (decoNames.length) meta.decorators = decoNames;
    if (conditional) meta.conditional = true;
    this.out.nodes.push({ kind: "class", name, qualifiedName, startLine: def.startPosition.row + 1, endLine: def.endPosition.row + 1, parentQualifiedName: owner === "<module>" ? null : owner, meta });
    if (owner === "<module>") this.out.exports.push(name);
    for (const d of decorators) {
      const target = decoratorTarget(d);
      if (target) this.out.references.push({ kind: "decorate", fromQualifiedName: qualifiedName, target: target.text, line: d.startPosition.row + 1, receiver: receiverOf(target), dynamic: !isDottedName(target), localHead: this.isEnclosingLocal(target.text), conditional });
    }
    const body = def.childForFieldName("body");
    if (!body) return;
    this.attrInits.set(qualifiedName, scanAttrInits(body));
    for (const stmt of body.namedChildren) {
      if (stmt.type === "expression_statement") {
        const inner = stmt.namedChildren[0];
        if (inner && (inner.type === "assignment" || inner.type === "augmented_assignment")) {
          // class attribute: recorded in meta, references from the class body
          const attrs = (meta.attributes as string[] | undefined) ?? [];
          attrs.push(...targetNames(inner.childForFieldName("left")));
          meta.attributes = attrs;
          const right = inner.childForFieldName("right");
          if (right) this.collectReferences(right, qualifiedName, qualifiedName, conditional, new Set());
          continue;
        }
        if (inner && inner.type === "string") continue; // docstring
      }
      this.visitStatement(stmt, qualifiedName, qualifiedName, conditional);
    }
  }

  private visitImport(stmt: SyntaxNode, conditional: boolean): void {
    for (const c of stmt.namedChildren) {
      if (c.type === "dotted_name") {
        this.out.imports.push({ module: c.text, names: null, aliases: {}, relativeLevel: 0, style: "import", line: stmt.startPosition.row + 1, conditional, reason: conditional ? "import inside a conditional block" : null });
        this.importedNames.add(c.text.split(".")[0]!);
      } else if (c.type === "aliased_import") {
        const name = c.childForFieldName("name")?.text ?? "";
        const alias = c.childForFieldName("alias")?.text ?? name;
        this.out.imports.push({ module: name, names: null, aliases: { [alias]: name }, relativeLevel: 0, style: "import", line: stmt.startPosition.row + 1, conditional, reason: conditional ? "import inside a conditional block" : null });
        this.importedNames.add(alias);
      }
    }
  }

  private visitImportFrom(stmt: SyntaxNode, conditional: boolean): void {
    const modNode = stmt.childForFieldName("module_name");
    let module = ""; let relativeLevel = 0;
    if (modNode) {
      if (modNode.type === "relative_import") {
        const prefix = modNode.namedChildren.find((x) => x.type === "import_prefix");
        relativeLevel = prefix ? prefix.text.length : (modNode.text.match(/^\.+/)?.[0].length ?? 0);
        const dn = modNode.namedChildren.find((x) => x.type === "dotted_name");
        module = dn ? dn.text : "";
      } else module = modNode.text;
    }
    const names: string[] = []; const aliases: Record<string, string> = {};
    let star = false;
    for (const c of stmt.namedChildren) {
      if (modNode && c.id === modNode.id) continue;
      if (c.type === "wildcard_import") star = true;
      else if (c.type === "dotted_name") { names.push(c.text); this.importedNames.add(c.text); }
      else if (c.type === "aliased_import") {
        const n = c.childForFieldName("name")?.text ?? ""; const a = c.childForFieldName("alias")?.text ?? n;
        names.push(n); aliases[a] = n; this.importedNames.add(a);
      }
    }
    this.out.imports.push({ module, names: star ? ["*"] : names, aliases, relativeLevel, style: star ? "star" : "from", line: stmt.startPosition.row + 1, conditional,
      reason: conditional ? "import inside a conditional block" : null });
    // Re-exports: names imported at module level are importable from this module (EC-37).
    if (!star) for (const n of names) this.out.exports.push(aliasFor(aliases, n));
  }

  /** Walk an expression/statement subtree and emit call, read_global, write_global references. */
  private collectReferences(node: SyntaxNode, owner: string, ownerClass: string | null, conditional: boolean, locals: Set<string>, declaredGlobals: Set<string> = new Set()): void {
    const visit = (n: SyntaxNode, cond: boolean): void => {
      switch (n.type) {
        case "function_definition": case "class_definition": case "decorated_definition":
          // Nested definitions inside expressions/blocks are handled by visitStatement when reached via a block; here just register.
          this.visitStatement(n, owner, ownerClass, cond); return;
        // an import inside a try, if or with of a function; directly in its body it is handled by visitFunction
        case "import_statement": case "import_from_statement": this.visitStatement(n, owner, ownerClass, true); return;
        case "list_comprehension": case "set_comprehension": case "dictionary_comprehension": case "generator_expression": {
          // Comprehension targets are locals of the comprehension: `[item.close() for item in items]` never means a module-level `item`.
          const inner = new Set(locals);
          for (const c of n.descendantsOfType("for_in_clause")) for (const nm of targetNames(c.childForFieldName("left"))) inner.add(nm);
          for (const c of n.namedChildren) this.collectReferences(c, owner, ownerClass, cond, inner, declaredGlobals);
          return;
        }
        case "lambda": {
          const inner = new Set(locals); for (const p of lambdaParams(n)) inner.add(p);
          const body = n.childForFieldName("body"); if (body) this.collectReferences(body, owner, ownerClass, cond, inner, declaredGlobals); return;
        }
        case "call": {
          const fn = n.childForFieldName("function");
          if (fn) {
            const dyn = !isDottedName(fn);
            let target = fn.text;
            if (dyn) target = summarizeDynamic(fn);
            if (!dyn && isImportlib(fn)) {
              const arg = n.childForFieldName("arguments")?.namedChildren[0];
              // A non-literal argument is an expression, not a module name: `import_module(module_name)` must never be read as a
              // package called "module_name" (pip listed module, name, info, proxy as installed packages). `<…>` keeps it unresolvable.
              this.out.imports.push({ module: arg && arg.type === "string" ? stripQuotes(arg.text) : `<${arg?.text ?? "?"}>`, names: null, aliases: {}, relativeLevel: 0,
                style: "dynamic", line: n.startPosition.row + 1, conditional: cond, reason: arg && arg.type === "string" ? "dynamic import with a literal name" : "dynamic import; module name is computed at runtime" });
            }
            const head = target.split(".")[0]!;
            const localHead = !dyn && locals.has(head) && head !== "self" && head !== "cls";
            const ref: RawReference = { kind: "call", fromQualifiedName: owner, target, line: n.startPosition.row + 1, receiver: receiverOf(fn),
              dynamic: dyn || isGetattrCall(fn), localHead, conditional: cond };
            const argsNode = n.childForFieldName("arguments");
            const lits = literalArgs(argsNode);
            if (lits.length) ref.literalArgs = lits;
            if (argsNode && argsNode.namedChildCount > 0) { const ra = this.rawArgs(argsNode, locals); if (ra && ra.length) ref.args = ra; }
            if (!dyn) { const ri = this.recvInit(target, locals, ownerClass); if (ri) ref.recvInit = ri; }
            this.out.references.push(ref);
            if (argsNode) this.valueRefs(argsNode, owner, ownerClass, locals, cond);
          }
          // The callee is visited on purpose and first (source order): it is the only place a call nested inside the callee
          // (`a.b().c()`, `get()()`) is found, and where a global object the callee starts from is read (`CONFIG.get()`).
          // Nodes are compared by id: web-tree-sitter returns a new wrapper object on every access, so `!==` was always true.
          if (fn) visit(fn, cond);
          for (const c of n.namedChildren) if (!fn || c.id !== fn.id) visit(c, cond);
          return;
        }
        case "assignment": case "augmented_assignment": {
          const left = n.childForFieldName("left");
          for (const name of targetNames(left)) {
            if (declaredGlobals.has(name) || (owner === "<module>" && this.moduleGlobals.has(name))) {
              if (owner !== "<module>") this.out.references.push({ kind: "write_global", fromQualifiedName: owner, target: name, line: n.startPosition.row + 1, receiver: null, dynamic: false, localHead: false, conditional: cond });
            }
          }
          // attribute targets like self.x are reads of self; still walk for calls
          // A plain `x = …` only writes x; `x += …` also reads it. Compared by id: wrappers are new objects on every access.
          const skipLeft = n.type === "assignment" && left && left.type === "identifier" ? left.id : null;
          for (const c of n.namedChildren) if (c.id !== skipLeft) visit(c, cond);
          return;
        }
        case "identifier": {
          const name = n.text;
          if (owner !== "<module>" && !locals.has(name) && (this.moduleGlobals.has(name) || declaredGlobals.has(name)) && !this.importedNames.has(name)) {
            this.out.references.push({ kind: "read_global", fromQualifiedName: owner, target: name, line: n.startPosition.row + 1, receiver: null, dynamic: false, localHead: false, conditional: cond });
          }
          return;
        }
        case "attribute": {
          // Only the object side can hold a global read; the attribute name is not a name lookup.
          const obj = n.childForFieldName("object"); if (obj) visit(obj, cond); return;
        }
        case "if_statement": case "conditional_expression": case "try_statement": case "while_statement": case "for_statement": case "match_statement":
          for (const c of n.namedChildren) visit(c, true); return;
        case "string": {
          // f-strings carry interpolations
          for (const c of n.namedChildren) if (c.type === "interpolation") visit(c, cond);
          return;
        }
        case "comment": return;
        default:
          for (const c of n.namedChildren) visit(c, cond);
      }
    };
    visit(node, conditional);
  }

  /** `self.x = param` (annotated) or `self.x = Class(...)` inside a method tells us the attribute's type. Stored on the class node meta as attrTypes. */
  private recordSelfAttributes(body: SyntaxNode, ownerClass: string, params: { names: string[]; annotations: Record<string, string> }): void {
    const cls = this.out.nodes.find((n) => n.kind === "class" && n.qualifiedName === ownerClass);
    if (!cls) return;
    const attrTypes = ((cls.meta ??= {}).attrTypes as Record<string, string> | undefined) ?? {};
    for (const a of body.descendantsOfType("assignment")) {
      const left = a.childForFieldName("left"); const right = a.childForFieldName("right");
      if (!left || !right || left.type !== "attribute") continue;
      const obj = left.childForFieldName("object"); const attr = left.childForFieldName("attribute");
      if (!obj || !attr || obj.text !== "self") continue;
      const typeNode = a.childForFieldName("type");
      let t: string | null = null;
      if (typeNode) t = typeNode.text;
      else if (right.type === "identifier" && Object.hasOwn(params.annotations, right.text)) t = params.annotations[right.text]!; // own keys only (a name like `constructor`)
      else if (right.type === "call") { const fn = right.childForFieldName("function"); if (fn && isDottedName(fn) && /^[A-Z]/.test(fn.text.split(".").pop() ?? "")) t = fn.text; }
      if (t && !Object.hasOwn(attrTypes, attr.text)) attrTypes[attr.text] = t;
    }
    if (Object.keys(attrTypes).length) cls.meta.attrTypes = attrTypes; else delete cls.meta.attrTypes;
    if (cls.meta && Object.keys(cls.meta).length === 0) delete cls.meta;
  }

  private noteModuleCode(stmt: SyntaxNode): void {
    this.moduleCodeLines.push([stmt.startPosition.row + 1, stmt.endPosition.row + 1]);
  }

  finishModule(root: SyntaxNode): void {
    if (this.moduleCodeLines.length === 0 && !this.hasMainGuard) return;
    const start = Math.min(...this.moduleCodeLines.map((r) => r[0]));
    const end = Math.max(...this.moduleCodeLines.map((r) => r[1]));
    const meta: Record<string, unknown> = { statements: this.moduleCodeLines.length };
    if (this.hasMainGuard) meta.entryPoint = "__main__ guard";
    if (this.moduleLoops) meta.loops = this.moduleLoops;
    this.out.nodes.push({ kind: "module_code", name: "<module>", qualifiedName: "<module>", startLine: start, endLine: end, parentQualifiedName: null, meta });
    void root;
  }
}

// ----- helpers -----

interface Bindings { inits: Map<string, string | null>; consts: Map<string, { v: string; line: number } | null> }

/**
 * What names are bound to in one scope (a function body, or the module without its functions and classes): `x = a.B(...)`
 * records the callee "a.B", `X = "lit"` records the literal. A name bound twice differently, or bound any other way, maps to null.
 */
function scanBindings(scope: SyntaxNode): Bindings {
  const inits = new Map<string, string | null>(); const consts = new Map<string, { v: string; line: number } | null>();
  const setInit = (name: string, v: string | null) => { const p = inits.get(name); inits.set(name, p === undefined ? v : p === v ? p : null); };
  const kill = (name: string) => { inits.set(name, null); consts.set(name, null); };
  const visit = (n: SyntaxNode): void => {
    switch (n.type) {
      case "function_definition": case "class_definition": case "decorated_definition": case "lambda":
      case "list_comprehension": case "set_comprehension": case "dictionary_comprehension": case "generator_expression": return;
      case "assignment": {
        const left = n.childForFieldName("left"); const right = n.childForFieldName("right");
        if (left && left.type === "identifier" && right) {
          const name = left.text;
          const fn = right.type === "call" ? right.childForFieldName("function") : null;
          if (fn && isDottedName(fn)) setInit(name, fn.text); else inits.set(name, null);
          const lit = literalOf(right);
          if (lit !== null && !consts.has(name)) consts.set(name, { v: lit, line: n.startPosition.row + 1 }); else consts.set(name, null);
        } else for (const nm of targetNames(left)) kill(nm);
        if (right) visit(right);
        return;
      }
      case "augmented_assignment": case "named_expression": for (const nm of targetNames(n.childForFieldName("left") ?? n.childForFieldName("name"))) kill(nm); break;
      case "for_statement": for (const nm of targetNames(n.childForFieldName("left"))) kill(nm); break;
      case "with_item": {
        const v = n.childForFieldName("value");
        if (v && v.type === "as_pattern") {
          const call = v.namedChildren[0]; const alias = v.childForFieldName("alias");
          const id = alias?.namedChildren[0] ?? null;
          const fn = call && call.type === "call" ? call.childForFieldName("function") : null;
          if (id && id.type === "identifier") { if (fn && isDottedName(fn)) setInit(id.text, fn.text); else inits.set(id.text, null); consts.set(id.text, null); }
        }
        break;
      }
    }
    for (const c of n.namedChildren) visit(c);
  };
  visit(scope);
  return { inits, consts };
}

/** `self.x = a.B(...)` in the methods of a class body: attribute → callee, null when the attribute is assigned differently. */
function scanAttrInits(classBody: SyntaxNode): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const a of classBody.descendantsOfType("assignment")) {
    const left = a.childForFieldName("left"); const right = a.childForFieldName("right");
    if (!left || !right || left.type !== "attribute" || left.childForFieldName("object")?.text !== "self") continue;
    const attr = left.childForFieldName("attribute")?.text; if (!attr) continue;
    const fn = right.type === "call" ? right.childForFieldName("function") : null;
    const v = fn && isDottedName(fn) ? fn.text : null;
    const p = out.get(attr); out.set(attr, p === undefined ? v : p === v ? p : null);
  }
  return out;
}

/** A string literal with no interpolation (adjacent literals and `"a" + "b"` joined), else null. */
function literalOf(n: SyntaxNode): string | null {
  if (n.type === "string") { if (n.namedChildren.some((c) => c.type === "interpolation")) return null; return stripQuotes(n.text); }
  if (n.type === "concatenated_string") { const parts = n.namedChildren.map(literalOf); return parts.every((x) => x !== null) ? parts.join("") : null; }
  if (n.type === "binary_operator" && n.children.some((c) => c?.type === "+")) { const l = n.childForFieldName("left"), r = n.childForFieldName("right"); const a = l ? literalOf(l) : null, b = r ? literalOf(r) : null; return a !== null && b !== null ? a + b : null; }
  if (n.type === "parenthesized_expression") { const c = n.namedChildren[0]; return c ? literalOf(c) : null; }
  return null;
}

/** A string assembled when the code runs: an f-string, `"x" + var`, `"%s" % v`, `"{}".format(v)`. */
function isRuntimeString(n: SyntaxNode): boolean {
  if (n.type === "string") return n.namedChildren.some((c) => c.type === "interpolation");
  if (n.type === "concatenated_string") return true;
  if (n.type === "binary_operator") { const l = n.childForFieldName("left"), r = n.childForFieldName("right"); return (!!l && (l.type === "string" || isRuntimeString(l))) || (!!r && (r.type === "string" || isRuntimeString(r))); }
  if (n.type === "call") { const fn = n.childForFieldName("function"); return !!fn && fn.type === "attribute" && fn.childForFieldName("attribute")?.text === "format" && fn.childForFieldName("object")?.type === "string"; }
  return false;
}

function targetNames(left: SyntaxNode | null): string[] {
  if (!left) return [];
  switch (left.type) {
    case "identifier": return [left.text];
    case "pattern_list": case "tuple_pattern": case "list_pattern": case "tuple": case "list":
      return left.namedChildren.flatMap((c) => targetNames(c));
    case "typed_parameter": case "default_parameter": case "typed_default_parameter": return targetNames(left.childForFieldName("name") ?? left.namedChildren[0] ?? null);
    case "parenthesized_expression": return left.namedChildren.flatMap((c) => targetNames(c));
    case "list_splat_pattern": case "splat_pattern": return left.namedChildren.flatMap((c) => targetNames(c));
    default: return []; // attribute/subscript targets are not names
  }
}

function parameterInfo(params: SyntaxNode): { names: string[]; annotations: Record<string, string> } {
  const names: string[] = []; const annotations: Record<string, string> = {};
  for (const p of params.namedChildren) {
    switch (p.type) {
      case "identifier": names.push(p.text); break;
      case "typed_parameter": {
        const n = p.namedChildren.find((c) => c.type === "identifier" || c.type === "list_splat_pattern" || c.type === "dictionary_splat_pattern");
        const t = p.childForFieldName("type");
        if (n) { const nm = n.text.replace(/^\*+/, ""); names.push(nm); if (t) annotations[nm] = t.text; }
        break;
      }
      case "default_parameter": { const n = p.childForFieldName("name"); if (n) names.push(n.text); break; }
      case "typed_default_parameter": { const n = p.childForFieldName("name"); const t = p.childForFieldName("type"); if (n) { names.push(n.text); if (t) annotations[n.text] = t.text; } break; }
      case "list_splat_pattern": case "dictionary_splat_pattern": { const n = p.namedChildren[0]; if (n) names.push(n.text); break; }
      case "keyword_separator": case "positional_separator": break;
      default: names.push(p.text);
    }
  }
  return { names, annotations };
}

function lambdaParams(lambda: SyntaxNode): string[] {
  const params = lambda.childForFieldName("parameters");
  return params ? parameterInfo(params).names : [];
}

/** Names bound inside a function body: assignments, for targets, with-as, except-as, comprehensions are scoped so skipped, plus `global` declarations. */
function collectLocals(body: SyntaxNode, locals: Set<string>, declaredGlobals: Set<string>, nestedDefs: Set<string> = new Set(), imported: Set<string> = locals): void {
  const visit = (n: SyntaxNode): void => {
    switch (n.type) {
      case "function_definition": case "class_definition": {
        const nm = n.childForFieldName("name"); if (nm) nestedDefs.add(nm.text); return; // do not descend: separate scope
      }
      case "decorated_definition": { for (const c of n.namedChildren) if (c.type !== "decorator") visit(c); return; }
      case "lambda": case "list_comprehension": case "set_comprehension": case "dictionary_comprehension": case "generator_expression": return;
      case "global_statement": for (const c of n.namedChildren) declaredGlobals.add(c.text); return;
      case "nonlocal_statement": for (const c of n.namedChildren) locals.add(c.text); return;
      case "assignment": case "augmented_assignment": case "named_expression":
        for (const nm of targetNames(n.childForFieldName("left") ?? n.childForFieldName("name"))) locals.add(nm); break;
      case "for_statement": for (const nm of targetNames(n.childForFieldName("left"))) locals.add(nm); break;
      case "with_item": { const v = n.childForFieldName("value"); if (v && v.type === "as_pattern") { const t = v.childForFieldName("alias") ?? v.namedChildren[1]; if (t) for (const nm of targetNames(t.namedChildren[0] ?? t)) locals.add(nm); } break; }
      case "except_clause": { const alias = n.namedChildren.find((c) => c.type === "as_pattern"); if (alias) { const t = alias.namedChildren[1]; if (t) locals.add(t.text.replace(/^as\s+/, "")); } break; }
      case "import_statement": case "import_from_statement":
        for (const c of n.namedChildren) { if (c.type === "dotted_name") imported.add(c.text.split(".")[0]!); if (c.type === "aliased_import") imported.add((c.childForFieldName("alias") ?? c.childForFieldName("name"))!.text); }
        return;
    }
    for (const c of n.namedChildren) visit(c);
  };
  visit(body);
}

function isDottedName(n: SyntaxNode): boolean {
  if (n.type === "identifier") return true;
  if (n.type === "attribute") { const o = n.childForFieldName("object"); return !!o && isDottedName(o); }
  if (n.type === "call" && n.childForFieldName("function")?.text === "super") return true; // super().method
  return false;
}

function receiverOf(n: SyntaxNode): "self" | "cls" | "super" | null {
  let cur: SyntaxNode | null = n;
  while (cur && cur.type === "attribute") cur = cur.childForFieldName("object");
  if (!cur) return null;
  if (cur.type === "identifier") { if (cur.text === "self") return "self"; if (cur.text === "cls") return "cls"; }
  if (cur.type === "call" && cur.childForFieldName("function")?.text === "super") return "super";
  return null;
}

function decoratorTarget(d: SyntaxNode): SyntaxNode | null {
  const inner = d.namedChildren[0];
  if (!inner) return null;
  if (inner.type === "call") return inner.childForFieldName("function");
  return inner;
}

function isImportlib(fn: SyntaxNode): boolean {
  const t = fn.text;
  return t === "importlib.import_module" || t === "import_module" || t === "__import__";
}
function isGetattrCall(fn: SyntaxNode): boolean {
  // getattr(obj, "name")() — the callee is a call to getattr
  return fn.type === "call" && fn.childForFieldName("function")?.text === "getattr";
}

function summarizeDynamic(fn: SyntaxNode): string {
  if (fn.type === "call") {
    const inner = fn.childForFieldName("function")?.text ?? "?";
    return `${inner}(...)()`;
  }
  if (fn.type === "subscript") return `${fn.childForFieldName("value")?.text ?? "?"}[...]`;
  if (fn.type === "attribute") {
    // e.g. foo().bar or x[0].bar : keep the attribute name so the resolver can show it
    const attr = fn.childForFieldName("attribute")?.text ?? "?";
    const obj = fn.childForFieldName("object");
    return `${obj ? summarizeDynamic(obj) : "?"}.${attr}`;
  }
  if (fn.type === "identifier") return fn.text;
  return `<${fn.type}>`;
}

/** Direct string-literal arguments of a call (positional, keyword, and simple concatenations). f-strings with interpolation are skipped: they are built at runtime (EC-70). */
function literalArgs(args: SyntaxNode | null): string[] {
  if (!args) return [];
  const out: string[] = [];
  const lit = (n: SyntaxNode): string | null => {
    if (n.type === "string") { if (n.namedChildren.some((c) => c.type === "interpolation")) return null; return stripQuotes(n.text); }
    if (n.type === "concatenated_string") { const parts = n.namedChildren.map(lit); return parts.every((x) => x !== null) ? parts.join("") : null; }
    if (n.type === "binary_operator" && n.children.some((c) => c?.type === "+")) { const l = n.childForFieldName("left"), r = n.childForFieldName("right"); const a = l ? lit(l) : null, b = r ? lit(r) : null; return a !== null && b !== null ? a + b : null; }
    if (n.type === "parenthesized_expression") { const c = n.namedChildren[0]; return c ? lit(c) : null; }
    return null;
  };
  for (const a of args.namedChildren) {
    if (a.type === "keyword_argument") { const v = a.childForFieldName("value"); const s = v ? lit(v) : null; if (s !== null) out.push(s); continue; }
    if (a.type === "comment") continue;
    const s = lit(a); if (s !== null) out.push(s);
  }
  return out;
}

function aliasFor(aliases: Record<string, string>, original: string): string {
  for (const [a, o] of Object.entries(aliases)) if (o === original) return a;
  return original;
}

function stripQuotes(s: string): string {
  return s.replace(/^[rbuf]*['"]{1,3}/i, "").replace(/['"]{1,3}$/, "");
}

function isMainGuard(ifStmt: SyntaxNode): boolean {
  const cond = ifStmt.childForFieldName("condition");
  return !!cond && /__name__\s*==\s*["']__main__["']/.test(cond.text);
}

function firstError(root: SyntaxNode): SyntaxNode | null {
  const errs = root.descendantsOfType(["ERROR", "MISSING"]);
  return errs[0] ?? null;
}

function looksLikePython2(text: string, err: SyntaxNode | null): boolean {
  if (err) {
    const line = text.split("\n")[err.startPosition.row] ?? "";
    if (/^\s*print\s+[^(]/.test(line) || /^\s*exec\s+/.test(line) || /except\s+\w+\s*,\s*\w+\s*:/.test(line)) return true;
  }
  return /^\s*print\s+["'\w]/m.test(text) && !/^\s*print\(/m.test(text);
}
