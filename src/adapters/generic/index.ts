import { countLines } from "../../domain/classify.js";
import { Parser, loadGrammar, type SyntaxNode } from "../grammar.js";
import { emptyResult, type Adapter, type AdapterResult, type LocalNode, type RawArg, type RawReference, type UnitBody } from "../contract.js";
import { buildUnitBody, findUnitNode, type BodySpec } from "./body.js";
import type { ClassRule, DeclarationRule, FieldRef, FunctionRule, LanguageSpec, SpecHelpers, CallRule } from "./spec.js";

/**
 * Generic adapter (D23). One class for every generic-tier language, driven by a `LanguageSpec`.
 * Reads one file, reports nodes, imports, references, exports and failures (D17). Never resolves names: it only
 * records what the syntax states (which names are locals, which receiver a call uses, declared types).
 *
 * Node meta written here (documented in docs/adding-a-language.md §Meta):
 *  - function / method: params, types {name → declared type of a parameter or local}, returns, async, static,
 *    abstract, decorators, conditional, exportedAs, reassigned
 *  - class: classKind, bases, implements, fieldTypes {field → declared type}, decorators, exportedAs
 *  - global: type, const, reassigned, exportedAs
 *  - module_code: statements, types (declared types of module-level callback parameters)
 */
export class GenericAdapter implements Adapter {
  readonly language: LanguageSpec["language"];
  private parsers = new Map<string, Parser>();

  constructor(readonly spec: LanguageSpec) {
    this.language = spec.language;
    // Level 3 is offered only by languages whose spec has a `body` section (callers test `adapter.parseUnit`)
    if (!spec.body) (this as { parseUnit?: unknown }).parseUnit = undefined;
  }

  async init(): Promise<void> {
    const names = new Set<string>([this.spec.grammar, ...Object.values(this.spec.grammarByExtension ?? {})]);
    for (const g of names) {
      if (this.parsers.has(g)) continue;
      const lang = await loadGrammar(g);
      const p = new Parser(); p.setLanguage(lang);
      this.parsers.set(g, p);
    }
  }

  parse(relPath: string, text: string): AdapterResult {
    const lineCount = countLines(text);
    const result = emptyResult(this.spec.language, lineCount);
    if (text.trim().length === 0) return result;
    const dot = relPath.lastIndexOf(".");
    const ext = dot >= 0 ? relPath.slice(dot).toLowerCase() : "";
    const grammar = this.spec.grammarByExtension?.[ext] ?? this.spec.grammar;
    const parser = this.parsers.get(grammar);
    if (!parser) throw new Error(`GenericAdapter(${this.spec.language}).init() not awaited`);
    const tree = parser.parse(this.spec.prepareText ? this.spec.prepareText(text) : text);
    if (!tree) { result.failures.push({ severity: "failed", reason: "tree-sitter returned no tree", line: null }); return result; }
    const root = tree.rootNode;
    try {
      new FileWalker(this.spec, relPath, result).run(root);
    } finally {
      if (root.hasError) {
        const err = firstError(root);
        result.failures.push({ severity: "failed", reason: "syntax error; nodes from the valid part of the file were kept", line: err ? err.startPosition.row + 1 : null });
      }
      tree.delete(); // trees hold wasm memory
    }
    return result;
  }

  /** Level 3 (docs/level3.md): the inside of one unit, from spec.body plus the spec's own scope rules. */
  parseUnit(relPath: string, text: string, startLine: number, endLine: number, qualifiedName: string): UnitBody | null {
    if (!this.spec.body) return null;
    const dot = relPath.lastIndexOf(".");
    const grammar = this.spec.grammarByExtension?.[dot >= 0 ? relPath.slice(dot).toLowerCase() : ""] ?? this.spec.grammar;
    const parser = this.parsers.get(grammar);
    if (!parser) throw new Error(`GenericAdapter(${this.spec.language}).init() not awaited`);
    const tree = parser.parse(this.spec.prepareText ? this.spec.prepareText(text) : text);
    if (!tree) return null;
    try {
      const walker = new FileWalker(this.spec, relPath, emptyResult(this.spec.language, 0));
      const bs = bodySpecOf(this.spec, walker);
      const root = tree.rootNode;
      let r: UnitBody;
      if (qualifiedName === "<module>") r = buildUnitBody(root, root.namedChildren, bs, { module: true });
      else {
        const fnTypes = new Set([...Object.keys(this.spec.functions), ...this.spec.functionValues]);
        const fn = findUnitNode(root, startLine, endLine, fnTypes, qualifiedName);
        if (!fn) return null;
        const rule = this.spec.functions[fn.type];
        r = buildUnitBody(fn, fieldOf(fn, rule?.body ?? "body"), bs);
        if (fn.hasError) r.limitations.push("the unit has syntax errors; steps come from the part the parser could read");
      }
      return r;
    } finally { tree.delete(); }
  }
}

/** Assignment targets that are places in a container or behind a pointer (Level 3: read, not written). */
const PLACE = /subscript|index_expression|element_access|element_reference|array_access|bracket_index|pointer_expression|dereference|call_expression|^call$|slice_expression/;
/** The BodySpec of a generic language: spec.body (control flow) plus tables derived from the spec's own scope rules. */
function bodySpecOf(spec: LanguageSpec, w: FileWalker): BodySpec {
  const b = spec.body!;
  const h = w.specHelpers();
  const declares: BodySpec["declares"] = {};
  for (const [t, rule] of Object.entries(spec.declarations)) {
    if (rule.field && !rule.alsoLocal) continue;
    declares[t] = (n) => {
      if (rule.onlyIf && !rule.onlyIf(n, h)) return null;
      const nameNode = fieldOf(n, rule.name);
      if (!nameNode) return null;
      const typeNode = rule.type ? fieldOf(n, rule.type) : null;
      const kw = n.parent?.children[0]?.type ?? "";
      const form = rule.localOnly ? (/catch|rescue|except/.test(n.type) ? "catch" : "for") : rule.isConst?.(n, h) ? "const" : /^(let|var|val|const|local|my)$/.test(kw) ? kw : "var";
      return { names: w.patternNames(nameNode), form, type: typeNode ? spec.typeName(typeNode, h) : null, value: rule.value ? fieldOf(n, rule.value) : null };
    };
  }
  for (const [t, f] of Object.entries(b.declares ?? {})) declares[t] = f;
  const assigns: BodySpec["assigns"] = {};
  for (const [t, a] of Object.entries(spec.assignments)) assigns[t] = { left: a.left, compound: /augmented|update|compound|operator/.test(t) };
  for (const [t, a] of Object.entries(b.assigns ?? {})) assigns[t] = a;
  const members: BodySpec["members"] = {};
  for (const [t, m] of Object.entries(spec.members)) members[t] = m.object;
  return {
    flow: b.flow,
    blocks: [...spec.blocks, ...(b.blocks ?? [])],
    opaque: [...Object.keys(spec.functions), ...spec.functionValues, ...Object.keys(spec.classes), ...(spec.classValues ?? []), ...(b.opaque ?? [])],
    identifiers: spec.identifiers,
    members,
    skip: [...spec.skip.filter((x) => !/^(template_string|interpolated)/.test(x)), ...(b.skip ?? [])],
    params: (fn) => spec.parameters(fn, h).map((p) => ({ name: p.name, node: p.node, type: p.type })),
    declares, assigns,
    // `a[i] = v`, `*p = v`, `o.f = v`: the target is a place, not a binding; its names are read (scan falls back to reading it)
    patternNames: (n) => {
      if (PLACE.test(n.type) || members[n.type]) return [];
      return w.patternNames(n).filter((id) => { for (let p = id.parent; p && p.id !== n.id; p = p.parent) if (PLACE.test(p.type) || members[p.type]) return false; return true; });
    },
    blockScoped: b.blockScoped,
    ...(b.assignDeclares ? { assignDeclares: true } : {}),
    ...(b.nameOf ? { nameOf: b.nameOf } : {}),
    ...(b.closureWrites ? { closureWrites: true } : {}),
    ...(b.limitations ? { limitations: b.limitations } : {}),
    ...(b.labelOf ? { labelOf: b.labelOf } : {}),
    ...(b.letShadows ? { letShadows: true } : {}),
    ...(b.nonVariableFields ? { nonVariableFields: b.nonVariableFields } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------

type BindKind = "local" | "unit" | "module-def" | "module-var";
interface Bind { kind: BindKind; type: string | null; /** bridge hints: callee of a call/construct initialiser, literal string value (null: assigned differently) */ init?: string | null; konst?: { v: string; line: number } | null }
class Scope {
  readonly names = new Map<string, Bind>();
  /** `gate`: enclosing locals are not visible from inside (spec.scopeGate, Ruby `def`). */
  constructor(readonly parent: Scope | null, readonly gate = false) {}
  lookup(name: string): Bind | null {
    let gated = false;
    for (let s: Scope | null = this; s; s = s.parent) {
      const b = s.names.get(name);
      if (b && !(gated && (b.kind === "local" || b.kind === "module-var"))) return b;
      if (s.gate) gated = true;
    }
    return null;
  }
}

interface Ctx {
  owner: string;              // qualified name of the enclosing unit, or "<module>"
  scope: Scope;
  thisClass: string | null;   // class `this` refers to here, null when rebound or at module level
  classBody: string | null;   // set while walking the direct members of a class body
  conditional: boolean;
  atTop: boolean;             // directly at module level (not in a block, function or expression argument)
  exporting: boolean | "default";
  ns?: string | null;         // opt-in (spec.namespaces / filePackage): enclosing namespace or package
  nsQualify?: boolean;        // the namespace prefixes qualified names (C++)
}

interface Path { parts: string[]; receiver: "self" | "cls" | "super" | null }

class FileWalker {
  readonly s: LanguageSpec;
  private readonly sets: { skip: Set<string>; fnValues: Set<string>; lexicalThis: Set<string>; identifiers: Set<string>; conditionals: Set<string>; blocks: Set<string>; decoTypes: Set<string>; jsx: Set<string>; objects: Set<string>; patternNames: Set<string>; patternSkip: Set<string>; transparent: Set<string> };
  private readonly nodesByQn = new Map<string, LocalNode>();
  private readonly reassigned = new Set<string>();
  private readonly unitTypes = new Map<string, Map<string, string | null>>();
  private readonly declaredFields = new Map<string, Map<string, string | null>>();
  private readonly inferredFields = new Map<string, Map<string, string | null>>();
  /** Bridge hints per class: field → callee of its initialiser / its literal string (null when assigned differently twice). */
  private readonly fieldInits = new Map<string, Map<string, string | null>>();
  private readonly fieldLits = new Map<string, Map<string, string | null>>();
  private readonly fieldLitLines = new Map<string, number>();
  /** Filled in finish(), once every field assignment of the file has been seen. */
  private readonly pendingRecv: { ref: RawReference; cls: string; field: string }[] = [];
  private readonly pendingConst: { arg: RawArg; cls: string; field: string }[] = [];
  readonly exportsPending: [string, string | null][] = [];
  private readonly consumedDecorators = new Set<number>();
  private readonly readSeen = new Set<string>();
  private moduleLines: [number, number][] = [];
  private moduleRefs = 0;
  entryPoint: string | null = null;
  private filePkg: string | null = null;
  private readonly preTypes: Set<string>;
  private readonly signatures = new Map<string, Set<string>>();

  constructor(spec: LanguageSpec, readonly relPath: string, readonly out: AdapterResult) {
    this.s = spec;
    this.sets = {
      skip: new Set(spec.skip), fnValues: new Set(spec.functionValues), lexicalThis: new Set(spec.lexicalThis ?? []),
      identifiers: new Set(spec.identifiers), conditionals: new Set(spec.conditionals), blocks: new Set(spec.blocks),
      decoTypes: new Set(spec.decorators?.types ?? []), jsx: new Set(spec.jsx?.elements ?? []), objects: new Set(spec.objectLiteral?.types ?? []),
      patternNames: new Set(spec.patterns.names), patternSkip: new Set(spec.patterns.skipFields), transparent: new Set(spec.transparent ?? []),
    };
    this.preTypes = new Set(spec.preprocessor?.types ?? []);
  }

  run(root: SyntaxNode): void {
    this.collectReassigned(root);
    const moduleScope = new Scope(null);
    this.collectScope(root, moduleScope, true, "<module>");
    const ctx: Ctx = { owner: "<module>", scope: moduleScope, thisClass: null, classBody: null, conditional: false, atTop: true, exporting: false };
    if (this.s.filePackage) { this.filePkg = this.s.filePackage(root, this.helpers(null)); ctx.ns = this.filePkg; }
    for (const stmt of root.namedChildren) {
      const before = this.moduleRefs;
      this.walk(stmt, ctx);
      if (this.moduleRefs > before) this.moduleLines.push([line(stmt), stmt.endPosition.row + 1]);
    }
    this.finish();
  }

  // ---------- pre-passes ----------

  /** Names assigned anywhere in the file (`f = other`, `x++`). A function or variable assigned this way is not a fixed target. */
  private collectReassigned(root: SyntaxNode): void {
    // A TreeCursor walk: no node objects are materialised except for assignments (this pass touches every node).
    const rules = this.s.assignments;
    const cursor = root.walk();
    try {
      for (;;) {
        const r = rules[cursor.nodeType];
        if (r) {
          const n = cursor.currentNode;
          // opt-in (Ruby/PHP): an assignment that binds a local is its declaration; conflicting types are caught by addType
          const isDecl = !!this.s.declarations[n.type]?.onlyIf && !!this.declRule(n);
          const left = fieldOf(n, r.left); if (left && !isDecl && this.sets.identifiers.has(left.type)) this.reassigned.add(left.text);
          else if (left && !isDecl && r.multi) for (const x of this.patternNames(left)) this.reassigned.add(x.text);
        }
        if (cursor.gotoFirstChild()) continue;
        while (!cursor.gotoNextSibling()) { if (!cursor.gotoParent()) return; }
      }
    } finally { cursor.delete(); }
  }

  /**
   * Names declared in one scope (a function, a function value, or the module), not descending into nested function-likes
   * or classes, which have their own scopes. Module-level declarations outside blocks are module names; everything else local.
   */
  private collectScope(node: SyntaxNode, scope: Scope, isModule: boolean, unit: string): void {
    // Nested definitions are units only inside a named unit. Inside callbacks and blocks at module level they are locals:
    // as units they would share a qualified name with each other or with a top-level definition (two test callbacks
    // each defining `helper`), and a call could be linked to the wrong one.
    const nestedKind: BindKind = unit === "<module>" ? "local" : "unit";
    const visit = (n: SyntaxNode, depth: number): void => {
      const t = n.type;
      if (this.sets.skip.has(t)) return;
      const cls = this.s.classes[t];
      const topDef = isModule && (depth === 0 || !!this.s.globalDefinitions);
      if (cls) { const nm = ruleName(cls.name, n, this.helpers(null)); if (nm) this.bindName(scope, nm, { kind: topDef ? "module-def" : nestedKind, type: null }); return; }
      const fn = this.s.functions[t];
      if (fn) {
        if (fn.memberOnly) return;
        const nm = ruleName(fn.name, n, this.helpers(null));
        if (nm && !fn.owner?.(n, this.helpers(null))) this.bindName(scope, nm, { kind: topDef ? "module-def" : nestedKind, type: null });
        return;
      }
      if (this.sets.fnValues.has(t)) return;
      const decl = this.declRule(n);
      if (decl && (!decl.field || decl.alsoLocal)) {
        const nameNode = fieldOf(n, decl.name);
        const value = decl.value ? fieldOf(n, decl.value) : null;
        const names = nameNode ? this.patternNames(nameNode) : [];
        const isConst = decl.isConst?.(n, this.helpers(null)) ?? false;
        const isFn = !!value && names.length === 1 && this.sets.fnValues.has(this.unwrap(value).type);
        const declared = decl.type ? fieldOf(n, decl.type) : null;
        for (const nmNode of names) {
          const nm = nmNode.text;
          let type = declared ? this.s.typeName(declared, this.helpers(null)) : null;
          if (!type && value && names.length === 1 && (isConst || !this.reassigned.has(nm))) type = this.ctorType(value);
          let kind: BindKind;
          if (decl.localOnly) kind = "local";
          else if (isModule && depth === 0) kind = isFn ? "module-def" : "module-var";
          else kind = isFn && isConst ? nestedKind : "local";
          const bind: Bind = { kind, type };
          if (value && names.length === 1 && !isFn && (isConst || !this.reassigned.has(nm))) {
            const init = this.initCalleeOf(value); if (init) bind.init = init;
            const k = this.s.stringValue(this.unwrap(value), this.helpers(null)); if (k !== null) bind.konst = { v: k, line: line(n) };
          }
          this.bindName(scope, nm, bind);
          if (kind === "local") this.addType(unit, nm, type);
        }
        if (value) visit(value, depth + 1);
        // loop/catch declarations: their bodies still hold declarations of this scope
        if (decl.localOnly) for (const c of n.namedChildren) if (c.id !== nameNode?.id && c.id !== value?.id) visit(c, depth + 1);
        return;
      }
      const d = this.sets.blocks.has(t) || this.sets.conditionals.has(t) ? depth + 1 : depth;
      for (const c of n.namedChildren) visit(c, d);
    };
    if (isModule) for (const c of node.namedChildren) visit(c, 0);
    else visit(node, 1);
  }

  /** A name bound twice in one scope with different kinds (a block-local shadowing a function) is treated as a local. */
  private bindName(scope: Scope, name: string, b: Bind): void {
    const prev = scope.names.get(name);
    scope.names.set(name, prev && prev.kind !== b.kind ? { kind: "local", type: null } : b);
  }

  /** The declaration rule for a node, honouring the opt-in `onlyIf`. */
  private declRule(n: SyntaxNode): DeclarationRule | undefined {
    const d = this.s.declarations[n.type];
    return d && (!d.onlyIf || d.onlyIf(n, this.helpers(null))) ? d : undefined;
  }

  /** A reference reported by a hook (SpecHelpers.addReference). */
  addHookRef(ctx: Ctx, r: Parameters<SpecHelpers["addReference"]>[0]): void {
    const head = r.target.split(".")[0]!;
    const ref: RawReference = { kind: r.kind ?? "call", fromQualifiedName: r.from ?? ctx.owner, target: r.target, line: line(r.node), receiver: r.receiver ?? null, dynamic: !!r.dynamic,
      localHead: r.localHead ?? (!r.receiver && !r.dynamic && this.isLocalHead(head, ctx)), conditional: ctx.conditional };
    if (r.literalArgs?.length) ref.literalArgs = r.literalArgs;
    if (r.form) ref.form = r.form;
    if (r.implicit) ref.implicit = true;
    if (r.args) this.attachArgs(ref, r.args, ctx);
    if (!ref.dynamic && (r.kind ?? "call") === "call" && !r.form) { const parts = r.target.split("."); this.noteRecvInit(ref, { parts, receiver: ref.receiver }, ctx); }
    this.pushRef(ref);
  }
  isLocalName(ctx: Ctx, name: string): boolean { return ctx.scope.lookup(name)?.kind === "local"; }

  // ---------- the walk ----------

  walk(n: SyntaxNode, ctxIn: Ctx): void {
    const t = n.type;
    if (this.sets.skip.has(t)) return;
    let ctx = ctxIn;
    if (this.preTypes.has(t)) {
      // D15: a preprocessor branch is conditional but not a scope; its name/condition is not code of this unit
      const c2 = this.s.preprocessor!.guard?.(n) ? ctx : { ...ctx, conditional: true };
      const skipF = new Set([n.childForFieldName("name")?.id, n.childForFieldName("condition")?.id]);
      for (const c of n.namedChildren) if (!skipF.has(c.id)) this.walk(c, c2);
      return;
    }
    if (this.sets.conditionals.has(t)) ctx = { ...ctx, conditional: true, atTop: false };
    else if (this.sets.blocks.has(t) && ctx.atTop) ctx = { ...ctx, atTop: false };
    const hook = this.s.hooks[t];
    if (hook) {
      const r = hook(n, this.helpers(ctx));
      if (r === "handled") return;
      if (r !== "continue") { const c2: Ctx = r.exported ? { ...ctx, exporting: r.exported } : ctx; for (const c of r.visit) this.walk(c, c2); return; }
    }
    if (this.sets.decoTypes.has(t)) { if (!this.consumedDecorators.has(n.id)) this.emitDecorator(n, ctx); return; }
    const nsr = this.s.namespaces?.[t];
    if (nsr) {
      const nm = nsr.name(n, this.helpers(ctx));
      const body = fieldOf(n, nsr.body);
      const ns = nm ? (ctx.ns ? `${ctx.ns}.${nm}` : nm) : (ctx.ns ?? null);
      if (body) { const c2: Ctx = { ...ctx, ns, nsQualify: !!nsr.qualify }; for (const c of /list$/.test(body.type) ? body.namedChildren : [body]) this.walk(c, c2); }
      return;
    }
    const inModuleCallback = ctx.owner === "<module>" && !ctx.atTop && !ctx.classBody && !this.s.globalDefinitions;
    const cls = this.s.classes[t];
    if (cls) { this.visitClass(n, ctx, cls, inModuleCallback ? "" : null); return; }
    const fn = this.s.functions[t];
    if (fn) {
      if ((fn.memberOnly && !ctx.classBody) || inModuleCallback) { this.visitAnon(n, ctx); return; }
      this.visitFunction(n, ctx, fn, null); return;
    }
    if (this.sets.fnValues.has(t)) {
      if (ctx.exporting === "default" && ctx.atTop) { this.visitFunction(n, ctx, null, "default"); return; }
      this.visitAnon(n, ctx); return;
    }
    const decl = this.declRule(n);
    if (decl) { this.visitDeclaration(n, ctx, decl); return; }
    const call = this.s.calls[t];
    if (call) { this.visitCall(n, ctx, call); return; }
    const asg = this.s.assignments[t];
    if (asg) { this.visitAssignment(n, ctx, asg); return; }
    if (this.sets.identifiers.has(t)) { this.visitIdentifier(n, ctx); return; }
    const mem = this.s.members[t];
    if (mem) { const o = fieldOf(n, mem.object); if (o) this.walk(o, ctx); return; }
    if (this.sets.jsx.has(t)) { this.visitJsx(n, ctx); return; }
    const inner = ctx.atTop && n.namedChildCount > 0 && !this.isStatementWrapper(n) ? { ...ctx, atTop: false } : ctx;
    for (const c of n.namedChildren) this.walk(c, inner);
  }

  /** Statement wrappers keep "directly at module level": `export const x`, `const a = 1, b = 2`, `x;`, Go `var ( a = 1 )`. */
  private isStatementWrapper(n: SyntaxNode): boolean {
    return n.parent?.type === n.tree.rootNode.type || /declaration|statement|export|_spec_list$/.test(n.type);
  }

  private visitClass(n: SyntaxNode, ctx: Ctx, rule: ClassRule, nameOverride: string | null): void {
    let name = nameOverride === "" ? null : (nameOverride ?? ruleName(rule.name, n, this.helpers(ctx)));
    if (!name && nameOverride !== "" && ctx.exporting === "default" && ctx.atTop) name = "default";
    const body = fieldOf(n, rule.body ?? "body");
    if (!name) { if (body) this.walkMembers(body, { ...ctx, atTop: false, exporting: false }, null); return; }
    const qn = this.qualify(ctx, name);
    const meta: Record<string, unknown> = { classKind: rule.classKind };
    const h = this.helpers(ctx);
    const bases: string[] = []; const impls: string[] = [];
    for (const her of rule.heritage?.(n, h) ?? []) {
      const p = this.dotted(her.node);
      const target = p ? p.parts.join(".") : summarize(her.node, this.s);
      (her.relation === "extends" ? bases : impls).push(target);
      this.pushRef({ kind: "inherit", fromQualifiedName: qn, target, line: line(her.node), receiver: null, dynamic: !p, localHead: false, conditional: ctx.conditional });
      if (!p) this.walk(her.node, { ...ctx, atTop: false });
    }
    if (bases.length) meta.bases = bases;
    if (impls.length) meta.implements = impls;
    if (ctx.conditional) meta.conditional = true;
    if (ctx.ns && ctx.owner === "<module>") meta.namespace = ctx.ns;
    if (rule.meta) Object.assign(meta, rule.meta(n, h) ?? {});
    this.pushNode({ kind: "class", name, qualifiedName: qn, startLine: line(n), endLine: n.endPosition.row + 1, parentQualifiedName: ctx.owner === "<module>" ? null : ctx.owner, meta });
    if (ctx.exporting && ctx.atTop) this.exportsPending.push([ctx.exporting === "default" ? "default" : name, name]);
    this.decorate(n, qn, ctx, meta);
    if (body) this.walkMembers(body, { ...ctx, owner: qn, classBody: qn, thisClass: qn, atTop: false, exporting: false }, qn);
  }

  private walkMembers(body: SyntaxNode, ctx: Ctx, _qn: string | null): void {
    for (const m of body.namedChildren) {
      if (this.sets.decoTypes.has(m.type)) continue; // attached to the next member via spec.decorators.of
      this.walk(m, ctx);
    }
  }

  visitFunction(n: SyntaxNode, ctx: Ctx, rule: FunctionRule | null, nameOverride: string | null, ownerOverride?: { name: string; static?: boolean }): void {
    const h = this.helpers(ctx);
    let name = nameOverride ?? ruleName(rule?.name, n, h);
    if (!name && ctx.exporting === "default" && ctx.atTop) name = "default";
    if (!name) { this.visitAnon(n, ctx); return; }
    const ownerRaw = ownerOverride?.name ?? rule?.owner?.(n, h) ?? null;
    const ownerClass = ownerRaw && ctx.ns && ctx.nsQualify && ctx.owner === "<module>" ? `${ctx.ns}.${ownerRaw}` : ownerRaw;
    const isMethod = !!ownerClass || ctx.classBody !== null;
    const qn = ownerClass ? `${ownerClass}.${name}` : this.qualify(ctx, name);
    const parent = ownerClass ?? (ctx.owner === "<module>" ? null : ctx.owner);
    const prev = this.nodesByQn.get(qn);
    if (prev && !isMethod && parent !== null && prev.startLine !== line(n)) {
      // a second nested definition with the same qualified name: not a unit of its own, and calls to it are not linked
      const b = ctx.scope.names.get(name); if (b) b.kind = "local";
      this.visitAnon(n, ctx); return;
    }
    const params = this.s.parameters(n, h);
    const meta: Record<string, unknown> = { params: params.map((p) => p.name) };
    const mods = rule?.modifiers?.(n, h) ?? {};
    if (mods.async) meta.async = true;
    if (mods.static || ownerOverride?.static) meta.static = true;
    if (mods.local) meta.local = true;
    const bodyNode = fieldOf(n, rule?.body ?? (!rule && this.s.functionValueBody && this.sets.fnValues.has(n.type) ? this.s.functionValueBody : "body"));
    const bodyStmts = bodyNode && bodyNode.id === n.id ? n.namedChildren : bodyNode ? [bodyNode] : []; // opt-in functionValueBody: statements are children
    if (mods.abstract || (!bodyNode && !rule?.emptyBodyOk)) meta.abstract = true;
    const retField = rule?.returns ? n.childForFieldName(rule.returns) : null;
    if (retField) { const rt = this.s.typeName(retField, h); if (rt) meta.returns = rt; }
    if (ctx.conditional) meta.conditional = true;
    if (!parent && this.reassigned.has(name)) meta.reassigned = true;
    if (!parent && ctx.ns) meta.namespace = ctx.ns;
    if (rule?.meta) Object.assign(meta, rule.meta(n, h) ?? {});
    this.pushNode({ kind: isMethod ? "method" : "function", name, qualifiedName: qn, startLine: line(n), endLine: n.endPosition.row + 1, parentQualifiedName: parent, meta });
    if (rule?.signature) this.noteSignature(qn, rule.signature(n, h), !!prev, n, !!bodyNode);
    if (ctx.exporting && ctx.atTop) this.exportsPending.push([ctx.exporting === "default" ? "default" : name, name]);
    this.decorate(n, qn, ctx, meta);
    const thisClass = ctx.classBody ?? ownerClass ?? (this.sets.lexicalThis.has(n.type) ? ctx.thisClass : null);
    const scope = new Scope(ctx.scope, !!this.s.scopeGate);
    for (const p of params) {
      scope.names.set(p.name, { kind: "local", type: p.type });
      this.addType(qn, p.name, p.type);
      if (p.field && ctx.classBody) this.setField(this.declaredFields, ctx.classBody, p.name, p.type);
    }
    for (const b of bodyStmts) this.collectScope(b, scope, false, qn);
    const inner: Ctx = { owner: qn, scope, thisClass, classBody: null, conditional: ctx.conditional, atTop: false, exporting: false };
    this.walkParams(n, inner);
    if (rule?.also) for (const x of rule.also(n, h)) this.walk(x, inner);
    for (const b of bodyStmts) this.walk(b, inner);
  }

  /** Opt-in (FunctionRule.signature): count overloads; a declaration followed by its definition is one node at the definition. */
  private noteSignature(qn: string, sig: string | null, merged: boolean, n: SyntaxNode, hasBody: boolean): void {
    const node = this.nodesByQn.get(qn); if (!node) return;
    let set = this.signatures.get(qn);
    if (!set) { set = new Set(); this.signatures.set(qn, set); }
    set.add(sig ?? `@${line(n)}`);
    if (set.size > 1) (node.meta ??= {}).overloads = set.size;
    if (merged && hasBody && node.meta?.abstract) { delete node.meta.abstract; node.startLine = line(n); node.endLine = n.endPosition.row + 1; }
  }

  /** A function value that is not its own unit (callback, IIFE, object-literal method): its calls belong to the enclosing unit. */
  private visitAnon(n: SyntaxNode, ctx: Ctx): void {
    const h = this.helpers(ctx);
    const params = this.s.parameters(n, h);
    const scope = new Scope(ctx.scope);
    for (const p of params) { scope.names.set(p.name, { kind: "local", type: p.type }); this.addType(ctx.owner, p.name, p.type); }
    const fvb = this.s.functionValueBody;
    const body = fvb ? fieldOf(n, fvb) : n.childForFieldName("body");
    // opt-in: a body field that returns the function value itself means "its statements are its direct children" (Kotlin lambdas)
    const stmts = body && body.id === n.id ? n.namedChildren : body ? [body] : [];
    for (const b of stmts) this.collectScope(b, scope, false, ctx.owner);
    const thisClass = this.sets.lexicalThis.has(n.type) ? ctx.thisClass : null;
    const inner: Ctx = { ...ctx, scope, thisClass, classBody: null, atTop: false, exporting: false };
    const from = this.out.references.length;
    this.walkParams(n, inner);
    for (const b of stmts) this.walk(b, inner);
    if (this.s.markClosures) for (let i = from; i < this.out.references.length; i++) this.out.references[i]!.inClosure = true;
  }

  /** Default values and parameter decorators. */
  private walkParams(fn: SyntaxNode, ctx: Ctx): void {
    const p = fn.childForFieldName("parameters");
    if (p) for (const c of p.namedChildren) this.walk(c, ctx);
  }

  private visitDeclaration(n: SyntaxNode, ctx: Ctx, rule: DeclarationRule): void {
    const nameNode = fieldOf(n, rule.name);
    const value = rule.value ? fieldOf(n, rule.value) : null;
    const uv = value ? this.unwrap(value) : null;
    const names = nameNode ? this.patternNames(nameNode).map((x) => x.text) : [];
    const typeNode = rule.type ? fieldOf(n, rule.type) : null;
    const h = this.helpers(ctx);
    const declared = typeNode ? this.s.typeName(typeNode, h) : null;
    const sub: Ctx = { ...ctx, atTop: false, exporting: false };
    if (rule.localOnly) { for (const c of n.namedChildren) if (c.id !== nameNode?.id) this.walk(c, sub); return; }
    if (rule.field && ctx.classBody) {
      const name = names[0];
      // a field holding a function is a method, unless the spec says the binding can be reassigned (Kotlin `var`)
      if (name && uv && this.sets.fnValues.has(uv.type) && (!rule.isConst || rule.isConst(n, h))) { this.decorate(n, ctx.classBody, ctx, null); this.visitFunction(uv, ctx, null, name); return; }
      if (name) this.setField(this.declaredFields, ctx.classBody, name, declared ?? (value ? this.ctorType(value) : null));
      if (name && value) this.noteFieldValue(ctx.classBody, name, value, n);
      this.decorate(n, ctx.classBody, ctx, null);
      if (value) this.walk(value, { ...sub, classBody: null });
      return;
    }
    if (ctx.atTop && ctx.owner === "<module>") {
      if (names.length === 1 && uv && this.sets.fnValues.has(uv.type)) { this.visitFunction(uv, ctx, null, names[0]!); return; }
      const cr = uv ? this.s.classes[uv.type] : undefined;
      if (names.length === 1 && uv && cr) { this.visitClass(uv, ctx, cr, names[0]!); return; }
      const isConst = rule.isConst?.(n, h) ?? false;
      for (const name of names) {
        const meta: Record<string, unknown> = {};
        const ctor = value && names.length === 1 && (isConst || !this.reassigned.has(name)) ? this.ctorType(value) : null;
        if (declared ?? ctor) meta.type = declared ?? ctor;
        if (isConst) meta.const = true;
        if (this.reassigned.has(name)) meta.reassigned = true;
        if (uv && names.length === 1 && (isConst || !this.reassigned.has(name))) { const lit = this.s.stringValue(uv, h); if (lit !== null) meta.literal = lit; }
        if (ctx.conditional) meta.conditional = true;
        if (ctx.ns) meta.namespace = ctx.ns;
        this.pushNode({ kind: "global", name, qualifiedName: name, startLine: line(n), endLine: n.endPosition.row + 1, parentQualifiedName: null, meta });
        if (ctx.exporting) this.exportsPending.push([name, name]);
      }
      if (names.length === 1 && uv && this.sets.objects.has(uv.type)) { this.visitObjectLiteral(uv, ctx, names[0]!); return; }
      if (value) this.walk(value, sub);
      return;
    }
    // inside a function or block: a constant bound to a function is a nested unit
    if (names.length === 1 && uv && this.sets.fnValues.has(uv.type) && ctx.scope.lookup(names[0]!)?.kind === "unit") { this.visitFunction(uv, { ...ctx, classBody: null }, null, names[0]!); return; }
    if (value) this.walk(value, sub);
  }

  /** `const api = { get() {}, post: () => {} }` at module level: api.get and api.post are units. */
  private visitObjectLiteral(obj: SyntaxNode, ctx: Ctx, globalName: string): void {
    const ol = this.s.objectLiteral!;
    const owner: Ctx = { ...ctx, owner: globalName, classBody: null, thisClass: null, atTop: false, exporting: false };
    const sub: Ctx = { ...ctx, atTop: false, exporting: false };
    for (const m of obj.namedChildren) {
      const fr = this.s.functions[m.type];
      if (fr) { const nm = ruleName(fr.name, m, this.helpers(ctx)); if (nm && /^[\w$]+$/.test(nm)) { this.visitFunction(m, owner, fr, nm); continue; } }
      if (m.type === ol.pair) {
        const k = m.childForFieldName(ol.key); const v = m.childForFieldName(ol.value);
        const key = k ? (this.s.stringValue(k, this.helpers(ctx)) ?? (/^[\w$]+$/.test(k.text) ? k.text : null)) : null;
        if (key && v && this.sets.fnValues.has(this.unwrap(v).type)) { this.visitFunction(this.unwrap(v), owner, null, key); continue; }
      }
      this.walk(m, sub);
    }
  }

  private visitCall(n: SyntaxNode, ctx: Ctx, rule: CallRule): void {
    const sub: Ctx = { ...ctx, atTop: false, exporting: false };
    const args = rule.args ? fieldOf(n, rule.args) : null;
    const ln = line(n);
    let p: Path | null = null;
    let dynTarget: string | null = null;
    let construct = !!rule.construct;
    if (rule.method) {
      // split callee: receiver field + method name field
      const nameNode = n.childForFieldName(rule.method);
      const recv = rule.receiver ? n.childForFieldName(rule.receiver) : null;
      if (!nameNode) { for (const c of n.namedChildren) this.walk(c, sub); return; }
      if (!recv) p = { parts: [nameNode.text], receiver: null };
      else if (rule.constructMethod && nameNode.text === rule.constructMethod) {
        // `Foo.new(...)`: constructs the receiver
        p = this.dotted(recv);
        if (p) construct = true; else { dynTarget = `${summarize(recv, this.s)}.${nameNode.text}`; this.walk(recv, sub); }
      } else {
        const rp = this.dotted(recv);
        if (rp) p = { parts: [...rp.parts, nameNode.text], receiver: rp.receiver };
        else { dynTarget = `${summarize(recv, this.s)}.${nameNode.text}`; this.walk(recv, sub); }
      }
    } else {
      const calleeRaw = rule.callee ? n.childForFieldName(rule.callee) : rule.calleeChild ? (n.namedChildren.find((c) => rule.calleeChild!.includes(c.type)) ?? null) : null;
      if (!calleeRaw) { for (const c of n.namedChildren) this.walk(c, sub); return; }
      const callee = this.unwrap(calleeRaw);
      if (this.sets.fnValues.has(callee.type)) { this.walk(callee, sub); if (args) this.walkArgs(args, sub); return; } // IIFE: no target to link
      p = this.dotted(callee);
      if (!p) { dynTarget = summarize(callee, this.s); this.walk(callee, sub); }
    }
    let ref: RawReference;
    if (p) {
      const target = p.parts.join(".");
      if (p.receiver === "self" && !ctx.thisClass) {
        ref = { kind: "call", fromQualifiedName: ctx.owner, target, line: ln, receiver: null, dynamic: true, localHead: false, conditional: ctx.conditional };
      } else {
        ref = { kind: "call", fromQualifiedName: ctx.owner, target, line: ln, receiver: p.receiver, dynamic: false, localHead: !p.receiver && this.isLocalHead(p.parts[0]!, ctx), conditional: ctx.conditional };
      }
      // read of a module variable used as receiver (`config.get()`)
      if (!p.receiver && p.parts.length > 1) this.noteRead(p.parts[0]!, n, ctx);
    } else {
      ref = { kind: "call", fromQualifiedName: ctx.owner, target: dynTarget ?? "?", line: ln, receiver: null, dynamic: true, localHead: false, conditional: ctx.conditional };
    }
    if (construct) ref.form = "construct";
    const lits = this.literalArgs(args, ctx);
    if (lits.length) ref.literalArgs = lits;
    if (p && !ref.dynamic) this.noteRecvInit(ref, p, ctx);
    if (args) this.attachArgs(ref, args, ctx);
    this.pushRef(ref);
    if (args) this.walkArgs(args, sub);
    const block = rule.block ? fieldOf(n, rule.block) : null;
    if (block) this.walk(block, sub);
  }

  /** Arguments: a function named by value (callback) becomes a "value" reference; everything else is walked. */
  private walkArgs(args: SyntaxNode, ctx: Ctx): void {
    for (const a of args.namedChildren) {
      if (this.valueRef(a, ctx)) continue;
      this.walk(a, ctx);
    }
  }

  /** `handler`, `this.onClick`, `mod.fn` passed as a value. Locals are skipped: they hold data far more often than functions. */
  private valueRef(a: SyntaxNode, ctx: Ctx): boolean {
    const u = this.unwrap(a);
    const mref = this.s.methodReferences?.[u.type];
    let p: Path | null;
    if (mref) {
      const r = mref(u, this.helpers(ctx));
      if (!r) return false;
      const op = r.object ? this.dotted(r.object) : { parts: [], receiver: null };
      p = op ? { parts: [...op.parts, r.name.text], receiver: op.receiver } : null;
    } else {
      if (!this.sets.identifiers.has(u.type) && !this.s.members[u.type]) return false;
      if (this.s.valueTypes && !this.s.valueTypes.includes(u.type)) return false;
      p = this.dotted(u);
    }
    if (!p) return false;
    if (p.receiver) {
      if (p.receiver !== "self" || !ctx.thisClass || p.parts.length !== 2) return false;
    } else {
      const head = p.parts[0]!;
      const b = ctx.scope.lookup(head);
      if (b && b.kind === "local") return false;
      if (!b && this.s.builtins.has(head)) return false;
      if (b && b.kind === "module-var" && p.parts.length === 1) {
        // a module variable passed as an argument (`app.use("/api", usersRouter)`): usually data. Reported for bridge
        // detection, marked so resolvers never make it unknown; still walked (return false) so its global read stays.
        this.pushRef({ kind: "call", fromQualifiedName: ctx.owner, target: p.parts[0]!, line: line(a), receiver: null, dynamic: false, localHead: false, conditional: ctx.conditional, form: "value", valueOfVariable: true });
        return false;
      }
    }
    this.pushRef({ kind: "call", fromQualifiedName: ctx.owner, target: p.parts.join("."), line: line(a), receiver: p.receiver, dynamic: false, localHead: false, conditional: ctx.conditional, form: "value" });
    return true;
  }

  private visitJsx(n: SyntaxNode, ctx: Ctx): void {
    const nameNode = n.childForFieldName(this.s.jsx!.name);
    const p = nameNode ? this.dotted(nameNode) : null;
    if (p && !p.receiver && /^[A-Z]/.test(p.parts[0]!)) {
      this.pushRef({ kind: "call", fromQualifiedName: ctx.owner, target: p.parts.join("."), line: line(n), receiver: null, dynamic: false, localHead: this.isLocalHead(p.parts[0]!, ctx), conditional: ctx.conditional, form: "jsx" });
    }
    for (const c of n.namedChildren) {
      if (c.id === nameNode?.id) continue;
      // onClick={handler}: an event handler registration is a value reference
      const expr = c.namedChildren.length === 2 && c.namedChildren[1]!.namedChildren.length === 1 ? c.namedChildren[1]!.namedChildren[0]! : null;
      if (expr && c.namedChildren[1]!.type.includes("expression") && this.valueRef(expr, ctx)) continue;
      this.walk(c, ctx);
    }
  }

  private visitAssignment(n: SyntaxNode, ctx: Ctx, rule: { left: FieldRef; right?: FieldRef }): void {
    const left = fieldOf(n, rule.left);
    const right = rule.right ? fieldOf(n, rule.right) : null;
    const sub: Ctx = { ...ctx, atTop: false, exporting: false };
    if (left && this.sets.identifiers.has(left.type)) {
      const b = ctx.scope.lookup(left.text);
      if (b?.kind === "module-var" && ctx.owner !== "<module>") this.pushRef({ kind: "write_global", fromQualifiedName: ctx.owner, target: left.text, line: line(n), receiver: null, dynamic: false, localHead: false, conditional: ctx.conditional });
    } else if (left) {
      const p = this.dotted(left);
      if (p && p.receiver === "self" && p.parts.length === 2 && ctx.thisClass && right) {
        let t = this.ctorType(right);
        const ur = this.unwrap(right);
        if (!t && this.sets.identifiers.has(ur.type)) t = ctx.scope.lookup(ur.text)?.type ?? null;
        this.setField(this.inferredFields, ctx.thisClass, p.parts[1]!, t);
        this.noteFieldValue(ctx.thisClass, p.parts[1]!, right, n);
      }
      this.walk(left, sub);
    }
    if (right) this.walk(right, sub);
  }

  private visitIdentifier(n: SyntaxNode, ctx: Ctx): void { this.noteRead(n.text, n, ctx); }

  private noteRead(name: string, n: SyntaxNode, ctx: Ctx): void {
    if (ctx.owner === "<module>") return;
    const b = ctx.scope.lookup(name);
    if (b?.kind !== "module-var") return;
    const key = `${ctx.owner}|${name}|${line(n)}`;
    if (this.readSeen.has(key)) return; this.readSeen.add(key);
    this.pushRef({ kind: "read_global", fromQualifiedName: ctx.owner, target: name, line: line(n), receiver: null, dynamic: false, localHead: false, conditional: ctx.conditional });
  }

  // ---------- decorators ----------

  private decorate(def: SyntaxNode, unitQn: string, ctx: Ctx, meta: Record<string, unknown> | null): void {
    const d = this.s.decorators; if (!d) return;
    const names: string[] = [];
    for (const deco of d.of(def, this.helpers(ctx))) {
      if (this.consumedDecorators.has(deco.id)) continue;
      this.consumedDecorators.add(deco.id);
      const r = this.emitDecorator(deco, { ...ctx, owner: unitQn });
      if (r) names.push(r);
    }
    if (meta && names.length) meta.decorators = names;
  }

  private emitDecorator(deco: SyntaxNode, ctx: Ctx): string | null {
    const r = this.s.decorators!.read(deco, this.helpers(ctx));
    if (!r) return null;
    const p = this.dotted(r.callee);
    const target = p ? p.parts.join(".") : summarize(r.callee, this.s);
    const ref: RawReference = { kind: "decorate", fromQualifiedName: ctx.owner, target, line: line(deco), receiver: p?.receiver ?? null, dynamic: !p, localHead: !!p && !p.receiver && this.isLocalHead(p.parts[0]!, ctx), conditional: ctx.conditional };
    const lits = this.literalArgs(r.args, ctx);
    if (lits.length) ref.literalArgs = lits;
    if (r.args) this.attachArgs(ref, r.args, ctx);
    this.pushRef(ref);
    if (r.args) this.walkArgs(r.args, { ...ctx, atTop: false, exporting: false });
    return target;
  }

  // ---------- bridge hints: args, recvInit, constants (opt-in, spec.arguments) ----------

  private fk(name: string): string { return this.s.fieldKey ? this.s.fieldKey(name) : name; }

  /** The callee text of an initialiser that builds a value: `new Foo()` → "Foo", `axios.create()` → "axios.create", `Faraday.new` → "Faraday.new". */
  private initCalleeOf(value: SyntaxNode): string | null {
    const custom = this.s.initCallee?.(value, this.helpers(null)); if (custom) return custom;
    const u = this.unwrap(value);
    const rule = this.s.calls[u.type];
    if (!rule) return null;
    return this.calleeText(u, rule);
  }

  private calleeText(n: SyntaxNode, rule: CallRule): string | null {
    if (rule.method) {
      const m = n.childForFieldName(rule.method); if (!m) return null;
      const r = rule.receiver ? n.childForFieldName(rule.receiver) : null;
      if (!r) return m.text;
      const rp = this.dotted(r);
      return rp ? [...rp.parts, m.text].join(".") : null;
    }
    const c = rule.callee ? n.childForFieldName(rule.callee) : rule.calleeChild ? (n.namedChildren.find((x) => rule.calleeChild!.includes(x.type)) ?? null) : null;
    const p = c ? this.dotted(c) : null;
    return p ? p.parts.join(".") : null;
  }

  /** `this.x = <value>` or a field declaration: remember what built it and any literal string, for recvInit / constStr. */
  private noteFieldValue(cls: string, field: string, value: SyntaxNode, at: SyntaxNode): void {
    const key = this.fk(field);
    const put = (m: Map<string, Map<string, string | null>>, v: string | null) => {
      let x = m.get(cls); if (!x) { x = new Map(); m.set(cls, x); }
      if (!x.has(key)) x.set(key, v); else if (x.get(key) !== v) x.set(key, null);
    };
    put(this.fieldInits, this.initCalleeOf(value));
    const lit = this.s.stringValue(this.unwrap(value), this.helpers(null));
    put(this.fieldLits, lit);
    if (lit !== null && !this.fieldLitLines.has(`${cls}|${key}`)) this.fieldLitLines.set(`${cls}|${key}`, line(at));
  }

  /** RawReference.recvInit: the receiver is a variable or field of this file built by one call. */
  private noteRecvInit(ref: RawReference, p: Path, ctx: Ctx): void {
    if (p.parts.length < 2) return;
    if (p.receiver === "self") { if (p.parts.length >= 3 && ctx.thisClass) this.pendingRecv.push({ ref, cls: ctx.thisClass, field: p.parts[1]! }); return; }
    if (p.receiver) return;
    const b = ctx.scope.lookup(p.parts[0]!);
    if (b?.init) ref.recvInit = b.init;
    else if (!b && ctx.thisClass && this.s.arguments?.implicitFields) this.pendingRecv.push({ ref, cls: ctx.thisClass, field: p.parts[0]! });
  }

  private attachArgs(ref: RawReference, args: SyntaxNode | SyntaxNode[], ctx: Ctx): void {
    if (!this.s.arguments) return;
    const list = Array.isArray(args) ? args : args.namedChildren;
    if (!list.length) return;
    const ra = this.rawArgs(list, ctx, 0);
    if (ra.length) ref.args = ra;
  }

  /** Arguments in source order with position and shape (RawArg). */
  private rawArgs(list: SyntaxNode[], ctx: Ctx, depth: number): RawArg[] {
    const A = this.s.arguments!;
    const h = this.helpers(ctx);
    const out: RawArg[] = [];
    for (const a of list) {
      if (out.length >= 16) break;
      if (/comment/.test(a.type)) continue;
      if (A.spread?.includes(a.type)) { out.push({}); continue; }
      const item = A.items?.[a.type];
      if (item) {
        const v = fieldOf(a, item.value);
        const k = item.key ? fieldOf(a, item.key) : null;
        const key = k ? (A.keyText ? A.keyText(k, h) : (this.s.stringValue(k, h) ?? k.text.replace(/^[:$@]+|[\s:=]+$/g, ""))) : null;
        out.push({ ...(key ? { key } : {}), ...(v ? this.argShape(v, ctx, depth) : {}) });
        continue;
      }
      out.push(this.argShape(a, ctx, depth));
    }
    return out;
  }

  private argShape(nIn: SyntaxNode, ctx: Ctx, depth: number): RawArg {
    const A = this.s.arguments!;
    const h = this.helpers(ctx);
    const n = this.unwrap(nIn);
    const s = this.s.stringValue(n, h);
    if (s !== null) return { str: s };
    if (A.dynString?.(n, h)) return { dyn: n.text.slice(0, 120) };
    const cat = this.concat(n, ctx);
    if (cat) return cat;
    if (this.sets.fnValues.has(n.type)) return { fn: true };
    if (this.sets.identifiers.has(n.type) || this.s.members[n.type] || this.s.selfFields?.[n.type]) {
      const p = this.dotted(n);
      if (p && (!p.receiver || p.receiver === "self")) {
        const r: RawArg = { name: p.parts.join(".") };
        if (p.parts.length === 1 && !p.receiver) {
          const b = ctx.scope.lookup(p.parts[0]!);
          if (b?.konst) { r.constStr = b.konst.v; r.constLine = b.konst.line; }
          else if (!b && ctx.thisClass && A.implicitFields) this.pendingConst.push({ arg: r, cls: ctx.thisClass, field: p.parts[0]! }); // a class constant used by its bare name (Java)
        } else if (p.receiver === "self" && p.parts.length === 2 && ctx.thisClass) this.pendingConst.push({ arg: r, cls: ctx.thisClass, field: p.parts[1]! });
        return r;
      }
      return {};
    }
    if (A.lists?.includes(n.type)) {
      // items may sit in a body (Go `[]string{...}`) and be wrapped once (Lua `field`, Go `literal_element`, PHP `array_element_initializer`)
      const box = A.listItems?.[n.type] ? fieldOf(n, A.listItems[n.type]!) : n;
      const items = (box?.namedChildren ?? []).filter((c) => !/comment/.test(c.type)).map((c) => {
        const direct = this.s.stringValue(this.unwrap(c), h);
        return direct !== null ? direct : c.namedChildCount === 1 ? this.s.stringValue(this.unwrap(c.namedChildren[0]!), h) : null;
      });
      if (items.length && items.every((x) => x !== null)) return { list: items as string[] };
      // not all strings: a map or a constructor call may still describe it below
    }
    const ol = this.s.objectLiteral;
    const maps = [...(ol ? [{ types: ol.types, pair: ol.pair, key: ol.key as FieldRef, value: ol.value as FieldRef }] : []), ...(A.maps ?? [])];
    const map = maps.find((m) => m.types.includes(n.type));
    if (map) {
      if (depth >= 1) return {};
      const entries: RawArg[] = [];
      for (const c of n.namedChildren) {
        if (c.type !== map.pair) continue;
        const k = fieldOf(c, map.key); const v = fieldOf(c, map.value);
        if (!k || !v) continue;
        const key = this.s.stringValue(k, h) ?? (/identifier|name|symbol|constant/.test(k.type) ? k.text.replace(/^:|:$/g, "") : null);
        if (key !== null) entries.push({ key, ...this.argShape(v, ctx, depth + 1) });
      }
      return { entries };
    }
    const rule = this.s.calls[n.type];
    if (rule) {
      const callee = this.calleeText(n, rule);
      if (callee && A.formatCallees?.test(callee)) return { dyn: n.text.slice(0, 120) };
      if (depth >= 1 || !callee) return {};
      const an = rule.args ? fieldOf(n, rule.args) : null;
      return { call: { callee, args: an ? this.rawArgs(an.namedChildren, ctx, depth + 1) : [] } };
    }
    return {};
  }

  /** `"a" + "b"` → one literal; a concatenation with a non-literal side that involves a string → dyn. Null: not a concatenation. */
  private concat(n: SyntaxNode, ctx: Ctx): RawArg | null {
    const ops = this.s.arguments?.concat; if (!ops) return null;
    const l = n.childForFieldName("left"), r = n.childForFieldName("right");
    if (!l || !r || !n.children.some((c) => !!c && !c.isNamed && ops.includes(c.type))) return null;
    const h = this.helpers(ctx);
    const side = (x: SyntaxNode): { s: string } | "dyn" | "other" => {
      const u = this.unwrap(x);
      const v = this.s.stringValue(u, h); if (v !== null) return { s: v };
      if (this.s.arguments?.dynString?.(u, h)) return "dyn";
      const c = this.concat(u, ctx);
      if (c) return c.str !== undefined ? { s: c.str } : "dyn";
      return "other";
    };
    const a = side(l), b = side(r);
    if (typeof a === "object" && typeof b === "object") return { str: a.s + b.s };
    if (typeof a === "object" || typeof b === "object" || a === "dyn" || b === "dyn") return { dyn: n.text.slice(0, 120) };
    return null; // numeric or unknown: not a string
  }

  // ---------- helpers ----------

  private isLocalHead(head: string, ctx: Ctx): boolean {
    const b = ctx.scope.lookup(head);
    if (!b) return false;
    if (b.kind === "local") return true;
    if ((b.kind === "module-def" || b.kind === "module-var") && this.reassigned.has(head)) return true;
    return false;
  }

  /** Callee as a dotted path (`a.b.c`, `this.x.y`), or null when it is computed. */
  private dotted(nIn: SyntaxNode): Path | null {
    const n = this.unwrap(nIn);
    const sf = this.s.selfFields?.[n.type];
    if (sf) { const f = sf(n); return f ? { parts: ["self", f], receiver: "self" } : null; }
    const recvByType = this.s.receivers[n.type];
    if (recvByType && !this.sets.identifiers.has(n.type)) return { parts: [n.text], receiver: recvByType };
    if (this.sets.identifiers.has(n.type)) {
      // own keys only: a name like `hasOwnProperty` or `constructor` must not find Object.prototype's member (it made
      // `hasOwnProperty.call(...)` a this-receiver call)
      const recv = Object.hasOwn(this.s.receivers, n.text) ? this.s.receivers[n.text]! : null;
      const q = this.s.nameOf && !recv ? this.s.nameOf(n, this.helpers(null)) : null;
      return { parts: [q ?? n.text], receiver: recv };
    }
    const m = this.s.members[n.type];
    if (m) {
      const obj = fieldOf(n, m.object); const prop0 = fieldOf(n, m.property);
      const prop = prop0 && this.s.transparentFields ? this.unwrap(prop0) : prop0;
      if (prop && obj && this.s.scopedNames && this.s.members[prop.type]) {
        // C++ `a::b::c` is right-nested: (a, (b, c))
        const inner = this.dotted(obj); const rest = this.dotted(prop);
        return inner && rest && !rest.receiver ? { parts: [...inner.parts, ...rest.parts], receiver: inner.receiver } : null;
      }
      if (!obj || !prop || prop.namedChildCount > 0 || !/identifier|name|^constant$/.test(prop.type)) return null;
      const inner = this.dotted(obj);
      if (!inner) return null;
      return { parts: [...inner.parts, prop.text], receiver: inner.receiver };
    }
    return null;
  }

  unwrap(n: SyntaxNode): SyntaxNode {
    let cur = n;
    for (;;) {
      if (this.sets.transparent.has(cur.type) && cur.namedChildCount === 1) { cur = cur.namedChildren[0]!; continue; }
      const tf = this.s.transparentFields?.[cur.type];
      const inner = tf ? fieldOf(cur, tf) : null;
      if (inner) { cur = inner; continue; }
      return cur;
    }
  }

  /** `new Foo()` → "Foo". */
  private ctorType(value: SyntaxNode): string | null {
    const u = this.unwrap(value);
    const rule = this.s.calls[u.type];
    if (rule?.constructMethod && !rule.construct) {
      const m = u.childForFieldName(rule.method ?? ""); const r = rule.receiver ? u.childForFieldName(rule.receiver) : null;
      if (!m || !r || m.text !== rule.constructMethod) return null;
      const rp = this.dotted(r);
      return rp && !rp.receiver ? rp.parts.join(".") : null;
    }
    if (!rule?.construct) return null;
    const c = rule.calleeChild && !rule.callee ? (u.namedChildren.find((x) => rule.calleeChild!.includes(x.type)) ?? null) : u.childForFieldName(rule.callee ?? rule.method ?? "");
    const p = c ? this.dotted(c) : null;
    return p && !p.receiver ? p.parts.join(".") : null;
  }

  private literalArgs(args: SyntaxNode | null, ctx: Ctx): string[] {
    if (!args) return [];
    const h = this.helpers(ctx);
    const out: string[] = [];
    const lit = (n: SyntaxNode): string | null => {
      const s = this.s.stringValue(n, h);
      if (s !== null) return s;
      const l = n.childForFieldName("left"), r = n.childForFieldName("right");
      if (l && r && n.children.some((c) => c?.type === "+")) { const a = lit(l), b = lit(r); return a !== null && b !== null ? a + b : null; }
      if (this.sets.transparent.has(n.type) && n.namedChildCount === 1) return lit(n.namedChildren[0]!);
      return null;
    };
    const ol = this.s.objectLiteral;
    for (const a of args.namedChildren) {
      const s = lit(a);
      if (s !== null) { out.push(s); continue; }
      if (ol && this.sets.objects.has(a.type)) {
        for (const m of a.namedChildren) if (m.type === ol.pair) { const v = m.childForFieldName(ol.value); const sv = v ? lit(v) : null; if (sv !== null) out.push(sv); }
      }
      else if (ol && a.type === ol.pair) { const v = a.childForFieldName(ol.value); const sv = v ? lit(v) : null; if (sv !== null) out.push(sv); } // Ruby `get "/x", to: "a#b"`
    }
    return out;
  }

  patternNames(n: SyntaxNode): SyntaxNode[] {
    const out: SyntaxNode[] = [];
    const visit = (x: SyntaxNode): void => {
      if (this.sets.patternNames.has(x.type)) { out.push(x); return; }
      for (let i = 0; i < x.childCount; i++) {
        const c = x.child(i);
        if (!c || !c.isNamed) continue;
        const f = x.fieldNameForChild(i);
        if (f && this.sets.patternSkip.has(f)) continue;
        visit(c);
      }
    };
    visit(n);
    return out;
  }

  private qualify(ctx: Ctx, name: string): string { return ctx.owner === "<module>" ? (ctx.ns && ctx.nsQualify ? `${ctx.ns}.${name}` : name) : `${ctx.owner}.${name}`; }

  private addType(unit: string, name: string, type: string | null): void {
    let m = this.unitTypes.get(unit);
    if (!m) { m = new Map(); this.unitTypes.set(unit, m); }
    if (!m.has(name)) m.set(name, type);
    else if (m.get(name) !== type) m.set(name, null); // declared twice with different types: no single type
  }

  private setField(store: Map<string, Map<string, string | null>>, cls: string, nameIn: string, type: string | null): void {
    const name = this.s.fieldKey ? this.s.fieldKey(nameIn) : nameIn;
    let m = store.get(cls);
    if (!m) { m = new Map(); store.set(cls, m); }
    if (!m.has(name)) m.set(name, type);
    else if (m.get(name) !== type) m.set(name, null);
  }

  private pushNode(n: LocalNode): void {
    const prev = this.nodesByQn.get(n.qualifiedName);
    if (prev) { if (n.startLine > prev.endLine + 1) { const m = (prev.meta ??= {}); m.parts = [...((m.parts as [number, number][] | undefined) ?? [[prev.startLine, prev.endLine]]), [n.startLine, n.endLine]]; } prev.endLine = Math.max(prev.endLine, n.endLine); return; } // getter/setter pairs, overloads, declaration merging
    this.nodesByQn.set(n.qualifiedName, n);
    this.out.nodes.push(n);
  }

  private pushRef(r: RawReference): void {
    if (r.fromQualifiedName === "<module>") this.moduleRefs++;
    this.out.references.push(r);
  }

  private helpers(ctx: Ctx | null): SpecHelpers { return new Helpers(this, ctx); }
  /** Helpers with no walk context, for Level 3 (parseUnit) readers. */
  specHelpers(): SpecHelpers { return this.helpers(null); }

  // ---------- finish ----------

  private finish(): void {
    for (const { ref, cls, field } of this.pendingRecv) { const v = this.fieldInits.get(cls)?.get(this.fk(field)); if (v) ref.recvInit = v; }
    for (const { arg, cls, field } of this.pendingConst) {
      const v = this.fieldLits.get(cls)?.get(this.fk(field));
      if (v !== undefined && v !== null) { arg.constStr = v; const l = this.fieldLitLines.get(`${cls}|${this.fk(field)}`); if (l !== undefined) arg.constLine = l; }
    }
    // exports
    const seen = new Set<string>();
    const topByName = new Map<string, LocalNode>();
    for (const n of this.out.nodes) if (n.parentQualifiedName === null && n.kind !== "module_code" && !topByName.has(n.name)) topByName.set(n.name, n);
    if (this.s.exportsMode === "all-top-level") for (const n of topByName.values()) this.exportsPending.push([n.name, n.name]);
    for (const [exported, local] of this.exportsPending) {
      if (!seen.has(exported)) { seen.add(exported); this.out.exports.push(exported); }
      const node = local ? topByName.get(local) : undefined;
      if (node) {
        const meta = (node.meta ??= {});
        const list = (meta.exportedAs as string[] | undefined) ?? [];
        if (!list.includes(exported)) list.push(exported);
        meta.exportedAs = list;
      }
    }
    // module code
    if (this.moduleLines.length) {
      const meta: Record<string, unknown> = { statements: this.moduleLines.length };
      const mt = this.unitTypes.get("<module>");
      if (mt) { const t = typesRecord(mt); if (t) meta.types = t; }
      if (this.entryPoint) meta.entryPoint = this.entryPoint;
      if (this.filePkg) meta.namespace = this.filePkg;
      this.out.nodes.push({ kind: "module_code", name: "<module>", qualifiedName: "<module>", startLine: Math.min(...this.moduleLines.map((r) => r[0])), endLine: Math.max(...this.moduleLines.map((r) => r[1])), parentQualifiedName: null, meta });
    }
    // declared types of parameters and locals
    for (const [qn, m] of this.unitTypes) {
      const n = this.nodesByQn.get(qn); if (!n) continue;
      const t = typesRecord(m); if (t) (n.meta ??= {}).types = t;
    }
    // field types: declared wins over inferred from `this.x = new T()`
    const classes = new Set([...this.declaredFields.keys(), ...this.inferredFields.keys()]);
    for (const cls of classes) {
      const n = this.nodesByQn.get(cls); if (!n) continue;
      const out: Record<string, string> = {};
      const inf = this.inferredFields.get(cls); const dec = this.declaredFields.get(cls);
      if (inf) for (const [k, v] of inf) if (v) out[k] = v;
      if (dec) for (const [k, v] of dec) { if (v) out[k] = v; else if (dec.has(k)) delete out[k]; }
      // field types already in meta come from ClassRule.meta (Kotlin primary-constructor properties); the body's declarations win
      if (Object.keys(out).length) (n.meta ??= {}).fieldTypes = sortRecord({ ...((n.meta?.fieldTypes as Record<string, string> | undefined) ?? {}), ...out });
    }
  }
}

/** What hooks see (SpecHelpers). One small object per hook call; methods live on the prototype. */
class Helpers implements SpecHelpers {
  readonly relPath: string;
  readonly conditional: boolean;
  readonly atTop: boolean;
  constructor(private readonly w: FileWalker, private readonly c: Ctx | null) {
    this.relPath = w.relPath;
    this.conditional = c ? c.conditional || !c.atTop : false;
    this.atTop = c ? c.atTop : false;
  }
  field(n: SyntaxNode, name: string): SyntaxNode | null { return n.childForFieldName(name); }
  str(n: SyntaxNode | null): string | null { return n ? this.w.s.stringValue(n, this) : null; }
  line(n: SyntaxNode): number { return line(n); }
  patternNames(n: SyntaxNode): SyntaxNode[] { return this.w.patternNames(n); }
  addImport(imp: Parameters<SpecHelpers["addImport"]>[0]): void {
    const c = this.c;
    const conditional = imp.conditional ?? this.conditional;
    this.w.out.imports.push({ module: imp.module, names: imp.names, aliases: imp.aliases ?? {}, relativeLevel: imp.relativeLevel ?? 0, style: imp.style, line: line(imp.node), conditional,
      reason: imp.reason ?? (conditional ? (c && c.owner !== "<module>" ? "import inside a function; it runs only when the function is called" : "import inside a conditional block") : null) });
  }
  exportName(exported: string, local: string | null): void { this.w.exportsPending.push([exported, local]); }
  defineFunction(name: string, fn: SyntaxNode, exportedAs?: string, owner?: { name: string; static?: boolean }): void {
    if (!this.c) return;
    this.w.visitFunction(this.w.unwrap(fn), { ...this.c, exporting: false }, null, name, owner);
    if (exportedAs) this.w.exportsPending.push([exportedAs, name]);
  }
  walk(n: SyntaxNode): void { if (this.c) this.w.walk(n, { ...this.c, atTop: false, exporting: false }); }
  get owner(): string { return this.c?.owner ?? "<module>"; }
  isLocal(name: string): boolean { return this.c ? this.w.isLocalName(this.c, name) : false; }
  addReference(r: Parameters<SpecHelpers["addReference"]>[0]): void { if (this.c) this.w.addHookRef(this.c, r); }
  markEntryPoint(kind: string): void { this.w.entryPoint ??= kind; }
}

// ---------- free helpers ----------

function line(n: SyntaxNode): number { return n.startPosition.row + 1; }

function fieldOf(n: SyntaxNode, f: FieldRef): SyntaxNode | null { return typeof f === "function" ? f(n) : n.childForFieldName(f); }

function ruleName(name: string | ((n: SyntaxNode, h: SpecHelpers) => string | null) | undefined, n: SyntaxNode, h: SpecHelpers): string | null {
  if (typeof name === "function") return name(n, h);
  const f = n.childForFieldName(name ?? "name");
  return f ? f.text : null;
}

function typesRecord(m: Map<string, string | null>): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const [k, v] of m) if (v) out[k] = v;
  return Object.keys(out).length ? sortRecord(out) : null;
}
function sortRecord(r: Record<string, string>): Record<string, string> { const o: Record<string, string> = {}; for (const k of Object.keys(r).sort()) o[k] = r[k]!; return o; }

/** Short text for a computed callee: `table[...]`, `factory(...)()`, `a.b(...).c`. */
export function summarize(n: SyntaxNode, spec: LanguageSpec): string {
  const m = spec.members[n.type];
  if (m) { const o = fieldOf(n, m.object); const p = fieldOf(n, m.property); return `${o ? summarize(o, spec) : "?"}.${p?.text ?? "?"}`; }
  const c = spec.calls[n.type];
  if (c) {
    if (c.method) { const r = c.receiver ? n.childForFieldName(c.receiver) : null; const m = n.childForFieldName(c.method); return `${r ? summarize(r, spec) + "." : ""}${m?.text ?? "?"}(...)`; }
    const f = c.callee ? n.childForFieldName(c.callee) : c.calleeChild ? (n.namedChildren.find((x) => c.calleeChild!.includes(x.type)) ?? null) : null; return `${f ? summarize(f, spec) : "?"}(...)`;
  }
  if (spec.identifiers.includes(n.type) || spec.receivers[n.type]) return n.text;
  const obj = n.childForFieldName("object") ?? n.childForFieldName("value");
  if (obj && (n.childForFieldName("index") || /subscript|index|element_access/.test(n.type))) return `${summarize(obj, spec)}[...]`;
  if ((spec.transparent ?? []).includes(n.type) && n.namedChildCount === 1) return summarize(n.namedChildren[0]!, spec);
  const t = n.text.replace(/\s+/g, " ");
  return t.length > 40 ? `<${n.type}>` : t;
}

function firstError(root: SyntaxNode): SyntaxNode | null {
  if (!root.hasError) return null;
  const stack: SyntaxNode[] = [root];
  while (stack.length) {
    const n = stack.shift()!;
    if (n.isError || n.isMissing) return n;
    for (const c of n.children) if (c && (c.hasError || c.isMissing || c.isError)) stack.push(c);
  }
  return null;
}
