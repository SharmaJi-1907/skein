import type { SyntaxNode } from "../grammar.js";
import type { UnitBody } from "../contract.js";

/**
 * Level 3 (docs/level3.md): the inside of one unit as a flat flowchart, built from the syntax tree alone.
 * Shared by every adapter (generic tier, Python, C): a language supplies a BodySpec of node types and small readers.
 *
 * Steps are the children of statement lists. Branches (if/switch/match/try), loops and exits (return/throw/break/
 * continue/yield/goto) get their own kinds; everything else is one statement. Nested functions, lambdas and classes are
 * one statement: their bodies are not part of this unit's flow (their reads of this unit's locals still count, as captures).
 * Variables: parameters and locals bound by the language's own scope rules; a name that does not resolve to one of them
 * is never linked.
 */

export type Ref = string | ((n: SyntaxNode) => SyntaxNode | null);
export interface Arm { label: string; body: SyntaxNode | SyntaxNode[] | null; /** names bound for this arm (catch parameter, `case x =>` pattern) */ binds?: SyntaxNode | null }

export type FlowRule =
  | { kind: "branch"; form: string; condition?: Ref; arms: (n: SyntaxNode) => Arm[]; /** C/Java/JS switch: an arm without break falls into the next */ fallthrough?: boolean; /** one arm always runs (Rust match) */ exhaustive?: boolean }
  | { kind: "loop"; form: string; body: Ref; /** header parts read/written by the loop step (default: every child but the body) */ header?: (n: SyntaxNode) => SyntaxNode[]; /** Python for/while else */ else?: Ref; /** do-while: the body runs before the test */ postTest?: boolean }
  | { kind: "try"; /** a field, or the statements themselves (Ruby `begin`) */ body: string | ((n: SyntaxNode) => SyntaxNode | SyntaxNode[] | null); handlers: (n: SyntaxNode) => Arm[]; finally?: Ref }
  | { kind: "exit"; form: "return" | "throw" | "break" | "continue" | "yield" | "goto" }
  | { kind: "block" }
  | { kind: "wrap"; body: Ref; header?: (n: SyntaxNode) => SyntaxNode | null }
  | { kind: "ignore" };

export interface BodySpec {
  /** Node type → rule; a function picks the rule from the node (shell `break` / `return` are commands, Kotlin `break` an identifier). */
  flow: Record<string, FlowRule | ((n: SyntaxNode) => FlowRule | null)>;
  /** Statement-list node types. */
  blocks: string[];
  /** Nested definitions: one statement each, never part of this unit's flow. */
  opaque: string[];
  /** Plain name node types. */
  identifiers: string[];
  /** Member access: node type → field holding the object (the member name is not a variable). */
  members: Record<string, Ref>;
  /** Never scanned for variables (types, strings, comments). */
  skip: string[];
  /** Parameters of a function-like node. */
  params: (fn: SyntaxNode) => { name: string; node: SyntaxNode; type?: string | null; default?: string | null }[];
  /** Declaration node → the names it binds (name nodes), its form, declared type and initialiser. */
  declares: Record<string, (n: SyntaxNode) => { names: SyntaxNode[]; form: string; type?: string | null; value?: SyntaxNode | null } | null>;
  /** Assignment node types: their left side is written (a compound assignment also reads it). */
  assigns: Record<string, { left: Ref; compound?: boolean }>;
  /** Names bound by a pattern (destructuring). */
  patternNames: (n: SyntaxNode) => SyntaxNode[];
  /** Locals live in blocks ({ ... }) rather than in the whole function. */
  blockScoped: boolean;
  /** Assigning a plain name makes it a local of the function (Python, Ruby, PHP). */
  assignDeclares?: boolean;
  /** Statements that make names not local (Python `global` / `nonlocal`): the names they list. */
  notLocal?: (n: SyntaxNode) => string[] | null;
  /** The variable name a name node stands for (PHP `$x` → "$x"). Default: its text. */
  nameOf?: (n: SyntaxNode) => string | null;
  /** Node types that open their own scope inside an expression (Python comprehensions): names they bind. */
  innerScopes?: Record<string, (n: SyntaxNode) => SyntaxNode[]>;
  /** Assigning an outer local inside a closure assigns that local (Ruby blocks) rather than binding a new one. */
  closureWrites?: boolean;
  /** Sentences always reported for this language's Level 3 (what it does not model). */
  limitations?: string[];
}

const MAX_STEPS = 2000;
/** `+=`, `-=`, `<<=`, `||=`, `.=`, `..=`: the assignment also reads its target. */
const COMPOUND_OPS = /^(\+|-|\*|\/|%|\||&|\^|<<|>>|>>>|\*\*|\/\/|\?\?|\|\||&&|&\^|\.|\.\.|@)=$|^(\+\+|--)$/;

// ---------- helpers shared by language tables ----------

/** The statement(s) an `else` arm holds: an else_clause wrapper is looked through to its body (or only child). */
export function elseBody(alt: SyntaxNode | null): SyntaxNode | null {
  if (!alt) return null;
  if (/^else(_clause|_statement)?$/.test(alt.type)) return alt.childForFieldName("body") ?? alt.namedChildren.find((c) => !/comment/.test(c.type)) ?? null;
  return alt;
}
/** if / else-if / else, with the else arm in field `alt` (nested if or an else wrapper). */
export function ifRule(cond: Ref, then: Ref, alt: Ref | null, form = "if"): FlowRule {
  return { kind: "branch", form, condition: cond, arms: (n) => {
    const th = typeof then === "function" ? then(n) : n.childForFieldName(then);
    const el = alt ? elseBody(typeof alt === "function" ? alt(n) : n.childForFieldName(alt)) : null;
    return [{ label: "then", body: th }, ...(el ? [{ label: "else", body: el }] : [])];
  } };
}
/**
 * if with sibling else-if / else clauses (Python `elif`, PHP `elseif`, bash `elif`): each else-if clause is a branch of its
 * own whose else arm is the clause after it. `alts(n)` lists the clauses of the if; `isElse` tells the final else.
 */
export function chainedIf(o: { cond: Ref; then: (n: SyntaxNode) => SyntaxNode | SyntaxNode[] | null; alts: (n: SyntaxNode) => SyntaxNode[]; isElse: (c: SyntaxNode) => boolean; elseBody: (c: SyntaxNode) => SyntaxNode | SyntaxNode[] | null }): { ifRule: FlowRule; elifRule: FlowRule } {
  const next = (c: SyntaxNode | null): Arm[] => (!c ? [] : [{ label: "else", body: o.isElse(c) ? o.elseBody(c) : c }]);
  const after = (c: SyntaxNode): SyntaxNode | null => { let x = c.nextNamedSibling; while (x && /comment/.test(x.type)) x = x.nextNamedSibling; return x && o.alts(c.parent!).some((a) => a.id === x!.id) ? x : null; };
  return {
    ifRule: { kind: "branch", form: "if", condition: o.cond, arms: (n) => [{ label: "then", body: o.then(n) }, ...next(o.alts(n)[0] ?? null)] },
    elifRule: { kind: "branch", form: "else-if", condition: o.cond, arms: (c) => [{ label: "then", body: o.then(c) }, ...next(after(c))] },
  };
}
/** Children of `n` after `skip` named children, minus comments (statements of a case arm). */
export function stmtsAfter(n: SyntaxNode, skip: (c: SyntaxNode) => boolean): SyntaxNode[] { return n.namedChildren.filter((c) => !skip(c) && !/comment/.test(c.type)); }
const caseText = (t: string): string => t.replace(/^\s*(case|when)\s+/, "").replace(/\s*(:|->|=>|then)\s*$/, "").split("\n")[0]!.trim().slice(0, 40);
export function caseLabel(labelNode: SyntaxNode | null, isDefault: boolean): string { return isDefault ? "default" : `case ${labelNode ? caseText(labelNode.text) : "?"}`; }

interface Out { from: number; label: string }
interface Scope { names: Map<string, number>; parent: Scope | null }

export function buildUnitBody(fn: SyntaxNode | null, body: SyntaxNode | SyntaxNode[] | null, spec: BodySpec, opts: { module?: boolean } = {}): UnitBody {
  return new BodyBuilder(spec).run(fn, body, !!opts.module);
}

const fieldOf = (n: SyntaxNode, f: Ref): SyntaxNode | null => (typeof f === "function" ? f(n) : n.childForFieldName(f));
const stripParens = (t: string): string => (/^\(.*\)$/.test(t) && !/\)\s*\(/.test(t) ? t.slice(1, -1).trim() : t);
const firstLine = (t: string, max = 60): string => { const l = t.split("\n").map((x) => x.trim()).find((x) => x.length > 0) ?? ""; return l.length > max ? l.slice(0, max) : l; };

class BodyBuilder {
  private readonly out: UnitBody = { vars: [], steps: [], flows: [], reads: [], writes: [], limitations: [] };
  private readonly sets: { blocks: Set<string>; opaque: Set<string>; ids: Set<string>; skip: Set<string> };
  private scope: Scope = { names: new Map(), parent: null };
  private readonly breakable: { loop: number | null; breaks: Out[] }[] = [];
  private readonly rw = new Set<string>();
  private notLocal = new Set<string>();
  private truncated = false;
  /** >0 while scanning inside a nested function / lambda: its bindings shadow ours and are not our locals. */
  private nested = 0;
  private gotoSeen = false;

  constructor(private readonly s: BodySpec) {
    this.sets = { blocks: new Set(s.blocks), opaque: new Set(s.opaque), ids: new Set(s.identifiers), skip: new Set(s.skip) };
  }

  run(fn: SyntaxNode | null, body: SyntaxNode | SyntaxNode[] | null, module: boolean): UnitBody {
    if (fn && !module) {
      this.s.params(fn).forEach((p, i) => {
        const meta: Record<string, unknown> = { position: i };
        if (p.type) meta.type = p.type;
        if (p.default) meta.default = p.default;
        this.declare(p.name, p.node, "parameter", meta);
      });
    }
    const nodes = body === null ? [] : Array.isArray(body) ? body : [body];
    if (!module) this.prescan(nodes);
    let outs: Out[] = [{ from: -1, label: "start" }];
    for (const n of nodes) {
      if (this.sets.blocks.has(n.type) && nodes.length === 1) outs = this.build(n.namedChildren, outs);
      else outs = this.stmt(n, outs);
    }
    if (this.truncated) this.out.limitations.push(`the unit has more than ${MAX_STEPS} steps; the flowchart was truncated`);
    if (this.gotoSeen) this.out.limitations.push("goto targets are not followed; a goto is drawn as an exit");
    if (module) this.out.limitations.push("module code: module-level variables are globals (Level 2), so no locals are listed");
    if (this.s.limitations) this.out.limitations.push(...this.s.limitations);
    return this.out;
  }

  // ---------- variables ----------

  private nameOf(n: SyntaxNode): string { return this.s.nameOf?.(n) ?? n.text; }

  private declare(name: string, node: SyntaxNode, kind: "parameter" | "local", meta: Record<string, unknown>): number {
    const i = this.out.vars.length;
    this.out.vars.push({ kind, name, line: node.startPosition.row + 1, col: node.startPosition.column, endLine: node.endPosition.row + 1, meta: kind === "local" ? { ...meta, line: node.startPosition.row + 1 } : meta });
    this.scope.names.set(name, i);
    return i;
  }
  private lookup(name: string): number | null {
    if (this.notLocal.has(name)) return null;
    for (let s: Scope | null = this.scope; s; s = s.parent) { const v = s.names.get(name); if (v !== undefined) return v; }
    return null;
  }
  private access(step: number, v: number, mode: "r" | "w"): void {
    const k = `${mode}${step}|${v}`; if (this.rw.has(k)) return; this.rw.add(k);
    (mode === "r" ? this.out.reads : this.out.writes).push([step, v]);
  }
  /** A name bound by an arm (catch parameter, case pattern): a new local in block-scoped languages, the function's local otherwise. */
  private bindLocal(nm: SyntaxNode, form: string): number {
    const name = this.nameOf(nm);
    if (!this.s.blockScoped) { const v = this.lookup(name); if (v !== null && v >= 0) return v; }
    return this.declare(name, nm, "local", { form });
  }
  private push(): void { this.scope = { names: new Map(), parent: this.scope }; }
  private pop(): void { if (this.scope.parent) this.scope = this.scope.parent; }

  /** Function-scoped languages: every name the function binds is its local from the start (Python), first binding first. */
  private prescan(nodes: SyntaxNode[]): void {
    if (this.s.blockScoped) return;
    const visit = (n: SyntaxNode): void => {
      if (this.sets.opaque.has(n.type) || this.sets.skip.has(n.type) || this.s.innerScopes?.[n.type]) return;
      const nl = this.s.notLocal?.(n); if (nl) { for (const x of nl) this.notLocal.add(x); return; }
      const d = this.s.declares[n.type]?.(n);
      if (d) for (const nm of d.names) { const name = this.nameOf(nm); if (this.lookup(name) === null && !this.notLocal.has(name)) this.declare(name, nm, "local", { form: d.form, ...(d.type ? { type: d.type } : {}) }); }
      const a = this.s.assigns[n.type];
      if (a && this.s.assignDeclares) {
        const left = fieldOf(n, a.left);
        if (left) for (const nm of this.s.patternNames(left)) { if (!this.sets.ids.has(nm.type)) continue; const name = this.nameOf(nm); if (this.lookup(name) === null && !this.notLocal.has(name)) this.declare(name, nm, "local", { form: "assign" }); }
      }
      for (const c of n.namedChildren) visit(c);
    };
    for (const n of nodes) visit(n);
    // `global x` after a binding still makes x non-local for the whole function
    if (this.notLocal.size) for (const [name] of this.scope.names) if (this.notLocal.has(name) && this.out.vars[this.scope.names.get(name)!]!.kind === "local") this.scope.names.delete(name);
  }

  /** Reads and writes of this unit's variables by one step, in source order; declarations bind as they are met. */
  private scan(step: number, n: SyntaxNode, skipIds?: Set<number>): void {
    const visit = (x: SyntaxNode, write: boolean): void => {
      const t = x.type;
      if (this.sets.skip.has(t) || skipIds?.has(x.id)) return;
      if (this.sets.ids.has(t)) {
        const v = this.lookup(this.nameOf(x));
        if (v !== null && v >= 0) this.access(step, v, write ? "w" : "r");
        return;
      }
      const inner = this.s.innerScopes?.[t];
      if (inner) { this.push(); for (const nm of inner(x)) this.scope.names.set(this.nameOf(nm), -1); for (const c of x.namedChildren) visit(c, false); this.pop(); return; }
      if (this.sets.opaque.has(t)) {
        // a nested function / lambda: its own parameters and locals shadow ours; its reads of ours are captures
        this.push(); this.nested++;
        try { for (const p of this.s.params(x)) this.scope.names.set(p.name, -1); } catch { /* not a function-like */ }
        for (const c of x.namedChildren) visit(c, false);
        this.nested--; this.pop(); return;
      }
      const m = this.s.members[t];
      if (m) { const o = fieldOf(x, m); if (o) visit(o, false); return; }
      const d = this.s.declares[t]?.(x);
      if (d) {
        if (d.value) visit(d.value, false);
        for (const nm of d.names) {
          const name = this.nameOf(nm);
          if (this.nested > 0) {
            // inside a nested function: a binding of its own, unless the language's closures assign the outer local (Ruby blocks)
            const outer = this.s.closureWrites ? this.lookup(name) : null;
            if (outer !== null && outer >= 0) this.access(step, outer, "w"); else this.scope.names.set(name, -1);
            continue;
          }
          let v: number | null;
          if (this.s.blockScoped) { const here = this.scope.names.get(name); v = here !== undefined && here >= 0 ? here : null; }
          else { v = this.lookup(name); if (v !== null && v < 0) v = null; }
          if (v === null) v = this.declare(name, nm, "local", { form: d.form, ...(d.type ? { type: d.type } : {}) });
          if (d.value || d.form === "for" || d.form === "catch" || d.form === "with") this.access(step, v, "w");
        }
        return;
      }
      const a = this.s.assigns[t];
      if (a) {
        const left = fieldOf(x, a.left);
        for (const c of x.namedChildren) if (!left || c.id !== left.id) visit(c, false);
        if (left) {
          if (this.sets.ids.has(left.type) || this.s.patternNames(left).length && !this.s.members[left.type]) {
            for (const nm of this.sets.ids.has(left.type) ? [left] : this.s.patternNames(left)) {
              const name = this.nameOf(nm);
              const v = this.lookup(name);
              if (this.nested > 0 && this.s.assignDeclares && v === null) { this.scope.names.set(name, -1); continue; }
              if (v === null || v < 0) continue;
              if (a.compound || x.children.some((c) => !!c && !c.isNamed && COMPOUND_OPS.test(c.type))) this.access(step, v, "r");
              this.access(step, v, "w");
            }
          } else visit(left, false);
        }
        return;
      }
      for (const c of x.namedChildren) visit(c, false);
    };
    visit(n, false);
  }
  private scanAll(step: number, nodes: (SyntaxNode | null)[]): void { for (const n of nodes) if (n) this.scan(step, n); }

  // ---------- flow ----------

  private addStep(kind: UnitBody["steps"][number]["kind"], n: SyntaxNode, label: string, meta: Record<string, unknown>): number {
    if (this.out.steps.length >= MAX_STEPS) { this.truncated = true; return -2; }
    const i = this.out.steps.length;
    const text = n.text.length > 400 ? n.text.slice(0, 400) : n.text;
    this.out.steps.push({ kind, label: label || firstLine(n.text), line: n.startPosition.row + 1, col: n.startPosition.column, endLine: n.endPosition.row + 1, endCol: n.endPosition.column, meta: { ...meta, text } });
    return i;
  }
  private connect(preds: Out[], to: number): void { if (to < 0) return; for (const p of preds) if (p.from !== -2) this.out.flows.push({ from: p.from, to, label: p.label }); }

  private build(nodes: SyntaxNode[], preds: Out[]): Out[] {
    let cur = preds;
    for (const n of nodes) { if (this.truncated) break; cur = this.stmt(n, cur); }
    return cur;
  }

  private armBody(body: SyntaxNode | SyntaxNode[] | null, preds: Out[]): Out[] {
    if (!body) return preds;
    if (Array.isArray(body)) { if (this.s.blockScoped) this.push(); const o = this.build(body, preds); if (this.s.blockScoped) this.pop(); return o; }
    if (this.sets.blocks.has(body.type)) { if (this.s.blockScoped) this.push(); const o = this.build(body.namedChildren, preds); if (this.s.blockScoped) this.pop(); return o; }
    return this.stmt(body, preds);
  }

  private rule(n: SyntaxNode): FlowRule | undefined {
    const r = this.s.flow[n.type];
    return typeof r === "function" ? (r(n) ?? undefined) : r;
  }

  private headerText(n: SyntaxNode, stop: SyntaxNode | null): string {
    if (!stop) return firstLine(n.text);
    const len = stop.startIndex - n.startIndex;
    return firstLine(len > 0 ? n.text.slice(0, len) : n.text);
  }

  private stmt(n: SyntaxNode, preds: Out[]): Out[] {
    const t = n.type;
    let rule = this.rule(n);
    if (!rule && this.sets.blocks.has(t)) rule = { kind: "block" };
    if (!rule && !this.sets.opaque.has(t) && n.namedChildCount === 1) {
      // `expression_statement` around an if/match/loop expression (Rust, Kotlin, Ruby): look through
      const c = n.namedChildren[0]!; const r = this.rule(c);
      if (r && r.kind !== "ignore" && r.kind !== "block" && r.kind !== "wrap") return this.stmt(c, preds);
    }
    if (!rule || this.sets.opaque.has(t)) {
      const i = this.addStep("statement", n, "", { form: t });
      this.connect(preds, i); if (i >= 0) this.scan(i, n);
      return i >= 0 ? [{ from: i, label: "next" }] : [];
    }
    switch (rule.kind) {
      case "ignore": return preds;
      case "block": { if (this.s.blockScoped) this.push(); const o = this.build(n.namedChildren, preds); if (this.s.blockScoped) this.pop(); return o; }
      case "wrap": {
        const h = rule.header ? rule.header(n) : null;
        const body = fieldOf(n, rule.body);
        let cur = preds;
        if (this.s.blockScoped) this.push();
        if (h || !body) {
          const i = this.addStep("statement", n, this.headerText(n, body), { form: t });
          this.connect(cur, i); if (i >= 0 && h) this.scan(i, h);
          cur = i >= 0 ? [{ from: i, label: "next" }] : [];
        }
        const o = this.armBody(body, cur);
        if (this.s.blockScoped) this.pop();
        return o;
      }
      case "exit": {
        if (rule.form === "goto") this.gotoSeen = true;
        const i = this.addStep("exit", n, "", { form: rule.form });
        this.connect(preds, i); if (i < 0) return [];
        this.scan(i, n);
        if (rule.form === "yield") return [{ from: i, label: "next" }];
        if (rule.form === "break") { const b = this.breakable[this.breakable.length - 1]; if (b) b.breaks.push({ from: i, label: "exit" }); return []; }
        if (rule.form === "continue") { const l = [...this.breakable].reverse().find((b) => b.loop !== null); if (l) this.out.flows.push({ from: i, to: l.loop!, label: "back" }); return []; }
        return [];
      }
      case "loop": {
        const body = fieldOf(n, rule.body);
        const i = this.addStep("loop", n, this.headerText(n, body), { form: rule.form });
        this.connect(preds, i); if (i < 0) return [];
        if (this.s.blockScoped) this.push();
        let header = rule.header ? rule.header(n) : n.namedChildren.filter((c) => !body || c.id !== body.id);
        const elseNode = rule.else ? fieldOf(n, rule.else) : null;
        // the loop variable (`for x in xs`, `for (const x of xs)`): bound and written by the loop step
        const d = this.s.declares[n.type]?.(n);
        if (d) {
          if (d.value) this.scan(i, d.value);
          for (const nm of d.names) { const name = this.nameOf(nm); const here = this.scope.names.get(name); const v = !this.s.blockScoped && this.lookup(name) !== null && this.lookup(name)! >= 0 ? this.lookup(name)! : here !== undefined && here >= 0 ? here : this.declare(name, nm, "local", { form: "for", ...(d.type ? { type: d.type } : {}) }); this.access(i, v, "w"); }
          // the rest of the header is still read (`for x in xs` reads xs); the bound names themselves are not reads
          const skip = new Set<number>([...d.names.map((nm) => nm.id), ...(d.value ? [d.value.id] : [])]);
          for (const c of header) if (!elseNode || c.id !== elseNode.id) this.scan(i, c, skip);
          header = [];
        }
        this.scanAll(i, header.filter((c) => !elseNode || c.id !== elseNode.id));
        this.breakable.push({ loop: i, breaks: [] });
        const o = this.armBody(body, [{ from: i, label: "body" }]);
        for (const p of o) if (p.from >= 0) this.out.flows.push({ from: p.from, to: i, label: "back" });
        const ctx = this.breakable.pop()!;
        if (this.s.blockScoped) this.pop();
        const after = elseNode ? this.armBody(elseNode, [{ from: i, label: "exit" }]) : [{ from: i, label: "exit" }];
        return [...after, ...ctx.breaks];
      }
      case "branch": {
        const arms = rule.arms(n);
        const cond = rule.condition ? fieldOf(n, rule.condition) : null;
        const firstArm = arms.map((a) => (Array.isArray(a.body) ? a.body[0] : a.body)).find((b): b is SyntaxNode => !!b) ?? null;
        const label = stripParens(cond ? firstLine(cond.text) : this.headerText(n, firstArm));
        const i = this.addStep("branch", n, label, { form: rule.form });
        this.connect(preds, i); if (i < 0) return [];
        const armNodes = new Set(arms.flatMap((a) => (Array.isArray(a.body) ? a.body : a.body ? [a.body] : [])).map((b) => b.id));
        if (cond) this.scan(i, cond);
        else for (const c of n.namedChildren) if (!armNodes.has(c.id) && !arms.some((a) => a.binds?.id === c.id)) this.scan(i, c);
        if (rule.fallthrough) this.breakable.push({ loop: null, breaks: [] });
        const outs: Out[] = []; let fall: Out[] = [];
        for (const a of arms) {
          if (this.s.blockScoped) this.push();
          if (a.binds) for (const nm of this.s.patternNames(a.binds)) { const v = this.bindLocal(nm, "case"); this.access(i, v, "w"); }
          // falling into the next case: from the previous arm's last steps ("next"); an empty case keeps its own label
          const preds2: Out[] = [{ from: i, label: a.label }, ...(rule.fallthrough ? fall.map((f) => (f.from === i ? f : { ...f, label: "next" })) : [])];
          const o = this.armBody(a.body, preds2);
          if (this.s.blockScoped) this.pop();
          if (rule.fallthrough) fall = o; else outs.push(...o);
        }
        if (rule.fallthrough) { outs.push(...fall); outs.push(...this.breakable.pop()!.breaks); }
        const covered = rule.exhaustive || arms.some((a) => a.label === "else" || a.label === "default" || a.label === "case _");
        if (!covered) outs.push({ from: i, label: "else" });
        return outs;
      }
      case "try": {
        const body = typeof rule.body === "function" ? rule.body(n) : n.childForFieldName(rule.body);
        const i = this.addStep("branch", n, "try", { form: "try" });
        this.connect(preds, i); if (i < 0) return [];
        const o: Out[] = [...this.armBody(body, [{ from: i, label: "body" }])];
        for (const h of rule.handlers(n)) {
          if (this.s.blockScoped) this.push();
          if (h.binds) for (const nm of this.s.patternNames(h.binds)) { const v = this.bindLocal(nm, "catch"); this.access(i, v, "w"); }
          o.push(...this.armBody(h.body, [{ from: i, label: h.label || "catch" }]));
          if (this.s.blockScoped) this.pop();
        }
        const fin = rule.finally ? fieldOf(n, rule.finally) : null;
        return fin ? this.armBody(fin, o.map((p) => ({ ...p, label: "finally" }))) : o;
      }
    }
  }
}

/** The function-like node of a unit: the outermost node of one of `types` starting on startLine (and ending on endLine when one does). */
export function findUnitNode(root: SyntaxNode, startLine: number, endLine: number, types: Set<string>): SyntaxNode | null {
  let best: SyntaxNode | null = null;
  const stack: SyntaxNode[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.endPosition.row + 1 < startLine || n.startPosition.row + 1 > endLine) continue;
    if (types.has(n.type) && n.startPosition.row + 1 >= startLine && n.endPosition.row + 1 <= endLine) {
      const exact = n.endPosition.row + 1 === endLine;
      if (!best || (exact && best.endPosition.row + 1 !== endLine) || (n.endPosition.row - n.startPosition.row > best.endPosition.row - best.startPosition.row && (exact || best.endPosition.row + 1 !== endLine))) best = n;
      continue;
    }
    for (const c of n.namedChildren) stack.push(c);
  }
  return best;
}
