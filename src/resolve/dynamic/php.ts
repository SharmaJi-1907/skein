import type { LocalNode, RawReference } from "../../adapters/contract.js";
import { PHP_BUILTIN_CLASSES, PHP_BUILTIN_FUNCTIONS } from "../../adapters/generic/languages/php.js";
import type { ImportStrategy, ModuleTarget, StrategyEnv } from "../generic-imports.js";
import type { Res } from "../generic.js";
import type { FileRecord } from "../types.js";
import { BUILTIN, type Def, type DynamicLanguage, dirname, enclosingClass, existing, externalWall, importsOf, joinPath, memo, node, nodesOf, normalize, recording, unresolved } from "./common.js";

/**
 * PHP name lookup. The adapter has already applied each file's `namespace` and `use` lines, so class names arrive
 * fully qualified (`\App\Models\User`). Lookup is by the namespace each file itself declares (its exported fully
 * qualified names), then by composer.json `autoload` PSR-4 / PSR-0 maps for `use` imports of files not parsed.
 *
 *  certain  — a class named by its fully qualified name with exactly one definition in the project; a static call
 *             `Foo::m()` / `self::m()` / `$this->m()` to a method defined in that class body; a function defined in this
 *             file, in a file this file requires, or named by `use function` / a fully qualified name.
 *  probable — `static::` (late static binding), `parent::`, methods found in a trait or base class, calls through a
 *             declared type (parameter, property, return), functions found by the global fallback in another file
 *             (functions are not autoloaded), include paths relative to the working directory.
 *  unknown  — `$f()`, `$obj->$m()`, `call_user_func`, untyped variables, several definitions.
 * Classes and functions outside the project (vendor/, extensions) are walls; PHP built-ins are skipped.
 */

/** Functions that call a callable chosen at runtime. */
const DYNAMIC_FUNCTIONS = new Set(["call_user_func", "call_user_func_array", "forward_static_call", "forward_static_call_array", "eval", "create_function"]);

// ---------------------------------------------------------------------------------------------------------------
// project index

interface Index {
  classes: Map<string, Def[]>;    // lower-case FQN → class-like definitions
  functions: Map<string, Def[]>;  // lower-case FQN → top-level functions
  psr: { prefix: string; dirs: string[]; psr0: boolean }[];
  composerFiles: Set<string>;     // composer.json autoload "files": loaded whenever the autoloader is
}

function fqnOf(n: LocalNode): string {
  const ex = (n.meta?.exportedAs as string[] | undefined) ?? [];
  return ex.find((e) => e.includes("\\")) ?? n.name;
}

function index(env: StrategyEnv): Index {
  return memo(env, "php:index", () => {
    const ix: Index = { classes: new Map(), functions: new Map(), psr: [], composerFiles: new Set() };
    const push = (m: Map<string, Def[]>, k: string, d: Def) => { const l = m.get(k); if (l) l.push(d); else m.set(k, [d]); };
    for (const f of [...env.ctx.files.values()].sort((a, b) => (a.relPath < b.relPath ? -1 : 1))) {
      if (f.language !== "php") continue;
      for (const n of f.result.nodes) {
        if (n.parentQualifiedName !== null) continue;
        if (n.kind === "class") push(ix.classes, fqnOf(n).toLowerCase(), { file: f.relPath, node: n });
        else if (n.kind === "function") push(ix.functions, fqnOf(n).toLowerCase(), { file: f.relPath, node: n });
      }
    }
    for (const p of env.ctx.filePaths) {
      if (p !== "composer.json" && !p.endsWith("/composer.json")) continue;
      const j = env.readJson(p); if (!j) continue;
      const dir = dirname(p);
      for (const sect of ["autoload", "autoload-dev"]) {
        const a = j[sect] as Record<string, unknown> | undefined; if (!a || typeof a !== "object") continue;
        if (Array.isArray(a.files)) for (const f of a.files) if (typeof f === "string") { const p2 = normalize(joinPath(dir, f)); if (p2) ix.composerFiles.add(p2); }
        for (const [kind, psr0] of [["psr-4", false], ["psr-0", true]] as const) {
          const m = a[kind] as Record<string, unknown> | undefined; if (!m || typeof m !== "object") continue;
          for (const [prefix, v] of Object.entries(m)) {
            const dirs = (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string").map((d) => normalize(joinPath(dir, d)) ?? "").filter((d) => d !== null);
            ix.psr.push({ prefix: prefix.replace(/^\\/, ""), dirs, psr0 });
          }
        }
      }
    }
    ix.psr.sort((a, b) => b.prefix.length - a.prefix.length);
    return ix;
  });
}

/** composer autoload: the file a fully qualified class name maps to, when it exists in the project. */
function autoloadFile(fqn: string, env: StrategyEnv): { file: string | null; projectPrefix: boolean } {
  const ix = index(env);
  for (const p of ix.psr) {
    if (p.prefix && !fqn.toLowerCase().startsWith(p.prefix.toLowerCase())) continue;
    const rest = p.psr0 ? fqn : fqn.slice(p.prefix.length);
    const rel = rest.replace(/\\/g, "/") + ".php";
    for (const d of p.dirs) { const f = normalize(joinPath(d, rel)); if (f && env.ctx.filePaths.has(f)) return { file: f, projectPrefix: true }; }
    if (p.prefix) return { file: null, projectPrefix: true };
  }
  return { file: null, projectPrefix: false };
}

const phpStrategy: ImportStrategy = {
  id: "module-path",
  resolve(fromPath, imp, env): ModuleTarget {
    const mod = imp.module;
    if (!mod || mod === "?") return { kind: "unresolved", reason: imp.reason ?? "the included path is computed at runtime" };
    if (imp.style !== "from") {
      // require / include
      if (imp.relativeLevel === 1) {
        const p = normalize(joinPath(dirname(fromPath), mod));
        return p !== null && env.ctx.filePaths.has(p) ? { kind: "file", relPath: p } : { kind: "unresolved", reason: `${mod.slice(2)} was not found relative to ${fromPath}` };
      }
      if (mod.startsWith("/")) return { kind: "unresolved", reason: `absolute path '${mod}' depends on the machine` };
      const hits = existing(env, [normalize(joinPath(dirname(fromPath), mod)), normalize(mod)], []);
      if (hits.length === 1) return { kind: "file", relPath: hits[0]! };
      if (hits.length > 1) return { kind: "unresolved", reason: `'${mod}' depends on include_path and the working directory; it matches ${hits.join(" and ")}` };
      return { kind: "unresolved", reason: `'${mod}' was not found in the project (searched next to ${fromPath} and at the project root)` };
    }
    // use A\B\C (class, function or constant)
    const ix = index(env);
    const lower = mod.toLowerCase();
    const defs = [...(ix.classes.get(lower) ?? []), ...(ix.functions.get(lower) ?? [])];
    const files = [...new Set(defs.map((d) => d.file))];
    if (files.length === 1) return { kind: "file", relPath: files[0]! };
    if (files.length > 1) return { kind: "unresolved", reason: `${mod} is defined in ${files.length} project files (${files.slice(0, 3).join(", ")})` };
    const al = autoloadFile(mod, env);
    if (al.file) return { kind: "file", relPath: al.file };
    if (al.projectPrefix) return { kind: "unresolved", reason: `${mod} is in a namespace that composer.json maps to the project, but no file defines it` };
    if (!mod.includes("\\") && PHP_BUILTIN_CLASSES.has(mod)) return { kind: "wall", nodeId: env.stdlibWall(), confidence: "certain", reason: null };
    return env.externalWall(fromPath, mod.split("\\").slice(0, 2).join("\\"), mod);
  },
};

// ---------------------------------------------------------------------------------------------------------------
// references

class PhpResolver {
  readonly ix: Index;
  constructor(readonly env: StrategyEnv, readonly file: FileRecord) { this.ix = index(env); }
  get nodes(): Map<string, LocalNode> { return nodesOf(this.env, this.file.relPath); }

  requires(): Set<string> {
    return memo(this.env, `php:req:${this.file.relPath}`, () => new Set(importsOf(this.file.relPath, this.env).filter((x) => x.imp.style !== "from" && x.target.kind === "file").map((x) => (x.target as { relPath: string }).relPath)));
  }

  /** A class by fully qualified name (without the leading backslash). */
  cls(fqn: string): { def: Def } | { res: Res } {
    const defs = this.ix.classes.get(fqn.toLowerCase()) ?? [];
    if (defs.length === 1) return { def: defs[0]! };
    if (defs.length > 1) return { res: unresolved(`class ${fqn} is defined ${defs.length} times in the project (${defs.slice(0, 3).map((d) => d.file).join(", ")}); which one is loaded depends on the autoloader`) };
    if (!fqn.includes("\\") && PHP_BUILTIN_CLASSES.has(fqn)) return { res: BUILTIN };
    const al = autoloadFile(fqn, this.env);
    if (al.projectPrefix) return { res: unresolved(`class ${fqn} is in a namespace composer.json maps to the project, but no project file defines it`) };
    return { res: externalWall(this.env, `class ${fqn} is not defined in the project; assumed to come from a composer package or PHP extension`) };
  }

  method(def: Def, m: string): Def | null {
    const n = nodesOf(this.env, def.file).get(`${def.node.qualifiedName}.${m}`);
    return n && n.kind === "method" ? { file: def.file, node: n } : null;
  }

  /** Traits and bases (and interfaces, for abstract signatures), breadth first. */
  inAncestors(def: Def, m: string, depth = 0): { hit: Def | null; via: string | null; external: string | null; chain: string[] } {
    if (depth > 8) return { hit: null, via: null, external: null, chain: [] };
    const traits = ((def.node.meta?.implements as string[] | undefined) ?? []).map((x) => x.replace(/^\\/, ""));
    const bases = ((def.node.meta?.bases as string[] | undefined) ?? []).map((x) => x.replace(/^\\/, ""));
    let external: string | null = null;
    // traits first (their methods are copied into the class), then the parent class, then interfaces (abstract only)
    const order = [...traits.filter((t) => this.kindOf(t) === "trait"), ...bases, ...traits.filter((t) => this.kindOf(t) !== "trait")];
    for (const a of order) {
      const c = this.cls(a);
      if (!("def" in c)) { if (c.res.kind === "wall") external ??= a; continue; }
      const own = this.method(c.def, m);
      if (own) return { hit: own, via: a, external, chain: [a] };
      const deeper = this.inAncestors(c.def, m, depth + 1);
      if (deeper.hit) return { ...deeper, chain: [a, ...deeper.chain] };
      external ??= deeper.external;
    }
    return { hit: null, via: null, external, chain: [] };
  }
  private kindOf(fqn: string): string | null { const d = this.ix.classes.get(fqn.toLowerCase()); return d && d.length === 1 ? (d[0]!.node.meta?.classKind as string) : null; }

  /** `X::m()`, `$this->m()`, `self::m()`: own method certain (when allowed), else trait/base probable, external base → wall. */
  member(def: Def, m: string, certainOk: boolean, why: string | null): Res {
    const own = this.method(def, m);
    if (own) return node(own, certainOk ? "certain" : "probable", why ?? `resolved on ${fqnOf(def.node)}`);
    const anc = this.inAncestors(def, m);
    if (anc.hit) {
      const how = anc.chain.length === 1 ? (this.kindOf(anc.via!) === "trait" ? "a trait it uses" : this.kindOf(anc.via!) === "interface" ? "an interface it implements" : "its parent class") : `reached through ${anc.chain.join(" → ")}`;
      return node(anc.hit, "probable", `'${m}' is not defined in ${def.node.name}; found in ${anc.via} (${how}; another trait or a subclass may define it too)${why ? `; ${why}` : ""}`);
    }
    if (this.method(def, "__call") || this.method(def, "__callStatic")) return unresolved(`${def.node.name} has no method '${m}' and defines __call/__callStatic, which handles it at runtime`);
    if (anc.external) return externalWall(this.env, `'${m}' is not defined in ${def.node.name}; it inherits from ${anc.external}, which is outside the project`);
    return unresolved(`${fqnOf(def.node)} has no method '${m}' in the project`);
  }

  typed(type: string, m: string, what: string, from = "<module>"): Res {
    const t = type.replace(/^\\/, "");
    if (t === "self") {
      // `self` in a type is the class the declaration is written in
      const cls = enclosingClass(this.nodes, from);
      if (!cls) return unresolved(`${what} is declared as self outside a class`);
      return this.member({ file: this.file.relPath, node: cls }, m, false, `resolved through the declared type self (${cls.name}) of ${what}; a subclass may override it`);
    }
    if (t === "static") return unresolved(`${what} is declared as static; the class depends on the caller (late static binding)`);
    if (this.env.spec.builtinTypes.has(t)) return BUILTIN;
    const c = this.cls(t);
    if (!("def" in c)) return c.res.kind === "wall" ? { ...c.res, reason: `${what} is declared as ${t}, a class outside the project` } : c.res;
    const r = this.member(c.def, m, false, `resolved through the declared type ${t} of ${what}; a subclass may override it`);
    return r;
  }

  func(target: string): Res {
    const explicit = target.startsWith("\\");
    const name = target.replace(/^\\/, "");
    const short = name.split("\\").pop()!;
    const cands = explicit ? [name] : [name, ...(name.includes("\\") ? [short] : [])];
    for (const c of cands) {
      const defs = this.ix.functions.get(c.toLowerCase()) ?? [];
      const own = defs.find((d) => d.file === this.file.relPath);
      if (own) return node(own, own.node.meta?.conditional ? "probable" : "certain", `function ${c} is defined in this file inside a condition; another definition may be the one that exists`);
      if (defs.length > 1) return unresolved(`function ${c} is defined ${defs.length} times in the project (${defs.slice(0, 3).map((d) => d.file).join(", ")}); which one exists depends on what is included`);
      if (defs.length === 1) {
        const d = defs[0]!;
        if (d.file === this.file.relPath || this.requires().has(d.file) || (explicit && c === name)) return node(d, d.node.meta?.conditional ? "probable" : "certain", `function ${c} is defined inside a condition in ${d.file} (e.g. a function_exists guard); another definition may be the one that exists`);
        return node(d, "probable", this.ix.composerFiles.has(d.file)
          ? `function ${c} is defined in ${d.file}, which composer.json lists under autoload "files" (loaded once the composer autoloader runs)`
          : `function ${c} is defined in ${d.file}, which this file does not include; functions are not autoloaded, so it must be loaded elsewhere (composer "files" or a require)`);
      }
    }
    if (PHP_BUILTIN_FUNCTIONS.has(short.toLowerCase()) || PHP_BUILTIN_FUNCTIONS.has(short)) return BUILTIN;
    return externalWall(this.env, `function ${short} is not defined in the project; assumed to come from a composer package or PHP extension`);
  }

  resolve(ref: RawReference): Res {
    const parts = ref.target.split(".");
    const head = parts[0]!;
    const from = ref.fromQualifiedName;
    if (parts.slice(1).some((p) => p.startsWith("$"))) return unresolved(`the method name '${parts.find((p, i) => i > 0 && p.startsWith("$"))}' is a variable; the method is chosen at runtime`);
    if (ref.receiver) return this.receiverCall(ref, parts);
    if (ref.localHead || head.startsWith("$")) {
      const t = ((this.nodes.get(from)?.meta?.types as Record<string, string> | undefined) ?? {})[head];
      if (parts.length === 1) return unresolved(ref.form === "construct" ? `new ${head}: the class name is held in a variable, decided at runtime` : `'${head}' is a variable; calling it runs whatever callable it holds at runtime`);
      if (t && parts.length === 2) return this.typed(t, parts[1]!, head, from);
      return unresolved(`${head} has no declared type here; '${parts.slice(1).join("->")}' cannot be resolved from source`);
    }
    if (head.startsWith("\\") && (parts.length > 1 || ref.form === "construct" || ref.kind !== "call" || ref.form === "value")) {
      const c = this.cls(head.slice(1));
      if (!("def" in c)) return c.res;
      if (parts.length === 1) return node(c.def, "certain", null);
      if (parts.length === 2) return this.member(c.def, parts[1]!, true, null);
      return unresolved(`'${parts.slice(1).join("::")}' is nested too deep to resolve from source`);
    }
    if (parts.length === 1) {
      if (DYNAMIC_FUNCTIONS.has(head.split("\\").pop()!.toLowerCase())) {
        return unresolved(`${head.split("\\").pop()} calls a callable chosen at runtime`);
      }
      return this.func(head);
    }
    return unresolved(`'${ref.target}' cannot be resolved from source`);
  }

  private receiverCall(ref: RawReference, parts: string[]): Res {
    const cls = enclosingClass(this.nodes, ref.fromQualifiedName);
    if (!cls) return unresolved(`'${parts[0]}' is used outside a class`);
    const def: Def = { file: this.file.relPath, node: cls };
    const m = parts[1];
    if (ref.receiver === "super") {
      const bases = ((cls.meta?.bases as string[] | undefined) ?? []).map((b) => b.replace(/^\\/, ""));
      if (!bases.length) return unresolved(`${cls.name} has no parent class`);
      const c = this.cls(bases[0]!);
      if (!("def" in c)) return c.res.kind === "wall" ? { ...c.res, reason: `parent::${m ?? "__construct"} runs code of ${bases[0]}, outside the project` } : c.res;
      if (!m) return node(c.def, "probable", `parent refers to ${bases[0]}`);
      const r = this.member(c.def, m, false, `parent::${m} runs the parent class ${bases[0]}'s version`);
      return r;
    }
    if (!m) {
      // new self / new static
      return ref.receiver === "cls" ? node(def, "probable", "new static creates the class the method was called on (late static binding); a subclass may be created instead") : node(def, "certain", null);
    }
    if (ref.receiver === "cls") {
      const r = this.member(def, m, false, `static::${m} uses late static binding: a subclass's ${m} runs when called on a subclass`);
      return r;
    }
    if (parts.length === 2) return this.member(def, m, true, null);
    if (parts.length === 3 && parts[0] === "$this") {
      const ft = (cls.meta?.fieldTypes as Record<string, string> | undefined)?.[m];
      if (!ft) {
        // the property may be declared on an ancestor outside the project (a framework base class)
        const ext = this.inAncestors(def, "\u0000").external;
        return unresolved(ext && !(cls.meta?.fieldTypes as Record<string, string> | undefined)
          ? `property $this->${m} has no declared type in ${cls.name}; it may be declared by ${ext}, outside the project, so '${parts[2]}' cannot be resolved from source`
          : `property $this->${m} of ${cls.name} has no declared type, so '${parts[2]}' cannot be resolved from source`);
      }
      return this.typed(ft, parts[2]!, `$this->${m}`, ref.fromQualifiedName);
    }
    return unresolved(`'${parts.join("->")}' is nested too deep to resolve from source`);
  }
}

export const phpLanguage: DynamicLanguage = {
  strategy: recording(phpStrategy),
  resolveRef(ref, file, env) {
    let r = env.cache.get(`php:res:${file.relPath}`) as PhpResolver | undefined;
    if (!r || r.file !== file) { r = new PhpResolver(env, file); env.cache.set(`php:res:${file.relPath}`, r); }
    return r.resolve(ref);
  },
};
