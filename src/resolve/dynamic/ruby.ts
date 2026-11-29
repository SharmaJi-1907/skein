import type { LocalNode, RawReference } from "../../adapters/contract.js";
import { RUBY_BUILTINS, RUBY_DYNAMIC_DISPATCH } from "../../adapters/generic/languages/ruby.js";
import type { ImportStrategy, ModuleTarget, StrategyEnv } from "../generic-imports.js";
import type { Res } from "../generic.js";
import type { FileRecord } from "../types.js";
import { BUILTIN, readProjectText, type Def, type DynamicLanguage, dirname, enclosingClass, existing, externalWall, importsOf, joinPath, memo, node, nodesOf, normalize, plural, recording, stdlibWall, unresolved } from "./common.js";

/**
 * Ruby name lookup.
 *
 * Imports: `require_relative` is a path relative to the file (certain). `require` / `load` / `autoload` go through
 * $LOAD_PATH, which is set at runtime; they resolve inside the project only when a project file provably provides the
 * feature: `<gemspec dir>/<require_paths>` (default `lib`), the project's `lib/`, or `test/` / `spec/` for files under them.
 * Such imports are `probable`. A feature not in the project is the Ruby standard library or a gem (walls).
 *
 * Constants are global. A constant is looked up lexically (the enclosing modules, innermost first), then at the top.
 * It is `certain` only when it is defined in this file or in one file this file requires and nowhere else; a constant
 * found anywhere else in the project is `probable` (Rails/Zeitwerk autoloading maps names to files by convention, which
 * the syntax does not prove). Reopened classes (defined in several files) never give a certain member.
 *
 * Methods: `self.m` / bare `m(...)` inside a class → the class's own method (certain when the class is defined once and
 * the call is explicit), then its mixins and superclasses (probable), then a base outside the project (wall).
 * A bare name without arguments (`implicit`) may be a local the parser could not see: never certain.
 * `send`, `public_send`, `method_missing`, `define_method`, `instance_eval`, ... are dynamic: unknown.
 * Calls on locals and instance variables resolve only through `x = Foo.new` / `@x = Foo.new` (probable).
 */

const STDLIB_FEATURES = new Set(("abbrev base64 benchmark bigdecimal cgi coverage csv date delegate did_you_mean digest drb English erb etc expect fcntl fiddle " +
  "fileutils find forwardable getoptlong io/console io/nonblock io/wait ipaddr irb json logger matrix minitest monitor mutex_m net/ftp net/http net/https net/imap " +
  "net/pop net/protocol net/smtp nkf objspace observer open-uri open3 openssl optparse ostruct pathname pp prettyprint prime pstore psych racc rdoc readline reline " +
  "resolv rinda ripper securerandom set shellwords singleton socket stringio strscan syslog tempfile test/unit time timeout tmpdir tsort un uri weakref webrick " +
  "yaml zlib rbconfig ruby2_keywords bundler bundler/setup rubygems English io/console/size digest/md5 digest/sha1 digest/sha2 json/add/core net/http/persistent").split(" "));

const STDLIB_CONSTANTS = new Set(("JSON YAML Psych Net URI OpenURI FileUtils Pathname Tempfile SecureRandom Digest Base64 CSV ERB Logger OptionParser OpenStruct " +
  "Date DateTime Benchmark Forwardable Singleton Open3 Shellwords Socket TCPSocket TCPServer UDPSocket UNIXSocket Addrinfo Timeout Zlib StringIO StringScanner PP " +
  "BigDecimal Monitor MonitorMixin Delegator SimpleDelegator DelegateClass WeakRef Ripper Find CGI OpenSSL Set SortedSet Coverage Etc IPAddr Matrix Vector Prime " +
  "PStore Resolv Observable GetoptLong Abbrev TSort RbConfig Gem Bundler Minitest Test IRB Fiddle Readline Reline").split(" "));

// ---------------------------------------------------------------------------------------------------------------
// imports

interface LoadPath { roots: string[] }

function loadPath(env: StrategyEnv): LoadPath {
  return memo(env, "ruby:loadpath", () => {
    const roots = new Set<string>();
    if (env.ctx.folderPaths.has("lib")) roots.add("lib");
    for (const f of env.ctx.filePaths) {
      if (!f.endsWith(".gemspec")) continue;
      const dir = dirname(f);
      // require_paths is almost always the default ["lib"]; a literal list in the gemspec overrides it
      const text = readProjectText(env, f);
      const m = text ? /require_paths\s*=\s*\[([^\]]*)\]/.exec(text) : null;
      const paths = m ? [...m[1]!.matchAll(/["']([^"']+)["']/g)].map((x) => x[1]!) : ["lib"];
      for (const p of paths) { const r = normalize(joinPath(dir, p)); if (r !== null && env.ctx.folderPaths.has(r)) roots.add(r); }
    }
    return { roots: [...roots].sort() };
  });
}

/** Gems declared in Gemfiles (`gem "name"`) and gemspec dependencies, anywhere in the project. */
function declaredGems(env: StrategyEnv): Map<string, string> {
  return memo(env, "ruby:gems", () => {
    const out = new Map<string, string>();
    for (const f of [...env.ctx.filePaths].sort()) {
      const base = f.split("/").pop()!;
      if (base !== "Gemfile" && !base.endsWith(".gemspec") && base !== "gems.rb") continue;
      const text = readProjectText(env, f) ?? "";
      for (const m of text.matchAll(/^\s*(?:gem|\w+\.add_(?:runtime_|development_)?dependency)\s*\(?\s*["']([\w.-]+)["']/gm)) if (!out.has(m[1]!)) out.set(m[1]!, f);
    }
    return out;
  });
}

const rubyStrategy: ImportStrategy = {
  id: "module-path",
  resolve(fromPath, imp, env): ModuleTarget {
    const mod = imp.module;
    if (!mod || mod === "?") return { kind: "unresolved", reason: imp.reason ?? "the required feature is computed at runtime" };
    const strip = mod.replace(/\.rb$/, "");
    if (imp.relativeLevel === 1) {
      const p = normalize(joinPath(dirname(fromPath), strip));
      const hit = p === null ? [] : existing(env, [p], [".rb"]);
      return hit.length ? { kind: "file", relPath: hit[0]! } : { kind: "unresolved", reason: `require_relative "${mod}" was not found next to ${fromPath}` };
    }
    if (mod.startsWith("/")) return { kind: "unresolved", reason: `absolute path "${mod}" is outside the project or depends on the machine` };
    if (mod.startsWith("./") || mod.startsWith("../")) {
      // relative to the working directory: try the project root and the file's folder
      const hits = existing(env, [normalize(strip), normalize(joinPath(dirname(fromPath), strip))], [".rb"]);
      if (hits.length === 1) return { kind: "file", relPath: hits[0]! };
      if (hits.length > 1) return { kind: "unresolved", reason: `"${mod}" is relative to the working directory, which is not known; it matches ${hits.join(" and ")}` };
      return { kind: "unresolved", reason: `"${mod}" is relative to the working directory and was not found in the project` };
    }
    const lp = loadPath(env);
    // test runners put the nearest test/ or spec/ folder on the load path (rake -Itest, rspec -I spec)
    const segs = fromPath.split("/"); const testRoots: string[] = [];
    for (let i = segs.length - 2; i >= 0; i--) if (segs[i] === "test" || segs[i] === "spec") { testRoots.push(segs.slice(0, i + 1).join("/")); break; }
    const roots = [...lp.roots, ...testRoots];
    const hits = existing(env, roots.map((r) => joinPath(r, strip)), [".rb"]);
    if (hits.length === 1) return { kind: "file", relPath: hits[0]! };
    if (hits.length > 1) return { kind: "unresolved", reason: `"${mod}" is provided by ${hits.length} load-path folders (${hits.join(", ")}); which one wins depends on $LOAD_PATH order` };
    if (STDLIB_FEATURES.has(strip) || STDLIB_FEATURES.has(strip.split("/")[0]!)) return { kind: "wall", nodeId: env.stdlibWall(), confidence: "certain", reason: null };
    const top = strip.split("/")[0]!;
    const wall = env.externalWall(fromPath, top, mod);
    // a gem's require name is usually the gem name, or the gem name with "-" for "/" (net/ssh → net-ssh)
    const gems = declaredGems(env);
    const declaredIn = gems.get(top) ?? gems.get(strip.replace(/\//g, "-")) ?? gems.get(top.replace(/_/g, "-"));
    if (declaredIn && wall.kind === "wall") return { ...wall, confidence: "certain", reason: `gem '${gems.has(top) ? top : strip.replace(/\//g, "-")}' is declared in ${declaredIn}` };
    return wall;
  },
};

// ---------------------------------------------------------------------------------------------------------------
// project index

interface Index {
  classes: Map<string, Def[]>;          // qualified name → every definition (reopenings)
  methods: Map<string, Def[]>;          // "Class.m" → method definitions (instance and static)
  topFns: Map<string, Def[]>;           // top-level `def` (private methods of Object)
  constants: Set<string>;               // constants assigned a runtime value (`Point = Struct.new`)
  attrs: Map<string, Set<string>>;      // class → attr_reader/writer/accessor names
  missing: Set<string>;                 // classes defining method_missing
  extends: Map<string, Set<string>>;    // class → constants written in `extend X` in its body
}

function index(env: StrategyEnv): Index {
  return memo(env, "ruby:index", () => {
    const ix: Index = { classes: new Map(), methods: new Map(), topFns: new Map(), constants: new Set(), attrs: new Map(), missing: new Set(), extends: new Map() };
    const push = (m: Map<string, Def[]>, k: string, d: Def) => { const l = m.get(k); if (l) l.push(d); else m.set(k, [d]); };
    for (const f of [...env.ctx.files.values()].sort((a, b) => (a.relPath < b.relPath ? -1 : 1))) {
      if (f.language !== "ruby") continue;
      const names = new Set<string>();
      for (const n of f.result.nodes) {
        names.add(n.qualifiedName);
        const d = { file: f.relPath, node: n };
        if (n.kind === "class") push(ix.classes, n.qualifiedName, d);
        else if (n.kind === "method") { push(ix.methods, n.qualifiedName, d); if (n.name === "method_missing") ix.missing.add(n.parentQualifiedName ?? ""); }
        else if (n.kind === "function" && n.parentQualifiedName === null) push(ix.topFns, n.name, d);
      }
      for (const e of f.result.exports) if (!names.has(e)) ix.constants.add(e);
      for (const r of f.result.references) {
        if (r.kind === "call" && r.target === "extend" && r.literalArgs?.length) {
          let e = ix.extends.get(r.fromQualifiedName); if (!e) { e = new Set(); ix.extends.set(r.fromQualifiedName, e); }
          for (const a of r.literalArgs) e.add(a);
        }
        if (r.kind !== "call" || !/^attr_(reader|writer|accessor)$|^attr$/.test(r.target)) continue;
        let s = ix.attrs.get(r.fromQualifiedName); if (!s) { s = new Set(); ix.attrs.set(r.fromQualifiedName, s); }
        for (const a of r.literalArgs ?? []) { s.add(a); if (!r.target.endsWith("reader")) s.add(`${a}=`); }
      }
    }
    return ix;
  });
}

/** Files this file pulls in with require / require_relative / load that resolved inside the project; and whether it requires outside libraries. */
function requires(file: string, env: StrategyEnv): { files: Set<string>; walls: string[] } {
  return memo(env, `ruby:req:${file}`, () => {
    const files = new Set<string>(); const walls: string[] = [];
    for (const { imp, target } of importsOf(file, env)) {
      // only require_relative is certain; require / load go through $LOAD_PATH (probable), so they never make a link certain
      if (target.kind === "file") { if (imp.style === "import" && !imp.conditional) files.add(target.relPath); }
      else if (target.kind === "wall" && !walls.includes(target.nodeId)) walls.push(target.nodeId);
    }
    return { files, walls };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// references

type Found = { kind: "class"; qn: string; defs: Def[] } | { kind: "constant"; qn: string } | null;

class RubyResolver {
  readonly ix: Index;
  constructor(readonly env: StrategyEnv, readonly file: FileRecord) { this.ix = index(env); }

  get nodes(): Map<string, LocalNode> { return nodesOf(this.env, this.file.relPath); }

  /** Lexical constant lookup: `Name` from inside A::B tries A.B.Name, A.Name, Name. */
  constant(nameIn: string, fromQn: string): Found {
    const cands: string[] = [];
    const absolute = nameIn.startsWith("::"); // `::Foo`: the top-level constant, never a nested one
    const name = absolute ? nameIn.slice(2) : nameIn;
    if (fromQn !== "<module>" && !absolute) {
      const parts = fromQn.split(".");
      for (let i = parts.length; i >= 1; i--) {
        const p = parts.slice(0, i).join(".");
        if (this.ix.classes.has(p)) cands.push(`${p}.${name}`);
      }
    }
    cands.push(name);
    for (const c of cands) {
      const defs = this.ix.classes.get(c);
      if (defs) return { kind: "class", qn: c, defs };
      if (this.ix.constants.has(c)) return { kind: "constant", qn: c };
    }
    return null;
  }

  /** Is the class defined once, in this file or in a file this file requires? */
  provable(defs: Def[]): boolean {
    const files = new Set(defs.map((d) => d.file));
    if (files.size !== 1) return false;
    const f = defs[0]!.file;
    return f === this.file.relPath || requires(this.file.relPath, this.env).files.has(f);
  }

  /** The node standing for a class: its only definition, or the one in this file, or the one in a required file. */
  classNode(found: { qn: string; defs: Def[] }): { def: Def; certain: boolean; reason: string } | null {
    const defs = found.defs;
    if (defs.length === 1) return { def: defs[0]!, certain: this.provable(defs), reason: `${found.qn.replace(/\./g, "::")} is defined in ${defs[0]!.file}, which this file does not require; Ruby finds it through require or autoloading (by naming convention), which the source does not prove` };
    const here = defs.find((d) => d.file === this.file.relPath) ?? defs.find((d) => requires(this.file.relPath, this.env).files.has(d.file)) ?? defs.find((d) => d.node.meta?.bases) ?? defs[0]!;
    return { def: here, certain: false, reason: `${found.qn.replace(/\./g, "::")} is opened in ${plural(new Set(defs.map((d) => d.file)).size, "file")}; linked to its definition in ${here.file}` };
  }

  methodDefs(cls: string, m: string, isStatic: boolean): Def[] {
    return (this.ix.methods.get(`${cls}.${m}`) ?? []).filter((d) => !!d.node.meta?.static === isStatic);
  }

  /** Superclasses and mixins of every definition of `cls`, resolved from where each is written. */
  ancestors(cls: string): { project: { qn: string; via: "base" | "mixin" | "extend" }[]; external: string[] } {
    return memo(this.env, `ruby:anc:${cls}`, () => {
      const project: { qn: string; via: "base" | "mixin" | "extend" }[] = []; const external: string[] = [];
      const extended = this.ix.extends.get(cls) ?? new Set<string>();
      for (const d of this.ix.classes.get(cls) ?? []) {
        const ctx = d.node.parentQualifiedName ?? "<module>";
        const rel: [string, "base" | "mixin"][] = [...((d.node.meta?.bases as string[] | undefined) ?? []).map((b) => [b, "base"] as [string, "base"]), ...((d.node.meta?.implements as string[] | undefined) ?? []).map((b) => [b, "mixin"] as [string, "mixin"])];
        for (const [b, via] of rel) {
          const f = this.constant(b, ctx);
          if (f?.kind === "class") { if (f.qn !== cls && !project.some((p) => p.qn === f.qn)) project.push({ qn: f.qn, via: via === "mixin" && extended.has(b) ? "extend" : via }); }
          else if (!RUBY_BUILTINS.has(b.split(".")[0]!) || b === "Struct") { if (!external.includes(b)) external.push(b); }
        }
      }
      return { project, external };
    });
  }

  /** `m` in the mixins and superclasses of `cls`, recursively. */
  inAncestors(cls: string, m: string, isStatic: boolean, seen = new Set<string>()): { hit: Def | null; several: boolean; via: string | null; external: string[] } {
    seen.add(cls);
    const a = this.ancestors(cls);
    const external = [...a.external];
    for (const p of a.project) {
      if (seen.has(p.qn)) continue;
      // include/prepend M: M's instance methods are instance methods; extend M: they become class (singleton) methods
      if (p.via === "mixin" && isStatic) continue;
      if (p.via === "extend" && !isStatic) continue;
      const lookStatic = p.via === "base" ? isStatic : false;
      const own = this.methodDefs(p.qn, m, lookStatic);
      if (own.length === 1) return { hit: own[0]!, several: false, via: p.qn, external };
      if (own.length > 1) return { hit: null, several: true, via: p.qn, external };
      const deeper = this.inAncestors(p.qn, m, lookStatic, seen);
      external.push(...deeper.external);
      if (deeper.hit || deeper.several) return { ...deeper, external };
    }
    return { hit: null, several: false, via: null, external };
  }

  hasMissing(cls: string): boolean {
    if (this.ix.missing.has(cls)) return true;
    return this.ancestors(cls).project.some((p) => this.ix.missing.has(p.qn));
  }

  /** A method called on an object of class `cls` (instance) or on the class itself (static). */
  member(cls: string, m: string, isStatic: boolean, how: { certainOk: boolean; what: string }): Res {
    const own = this.methodDefs(cls, m, isStatic);
    const shown = cls.replace(/\./g, "::");
    if (own.length === 1) {
      const defs = this.ix.classes.get(cls) ?? [];
      const once = new Set(defs.map((d) => d.file)).size <= 1;
      if (how.certainOk && once) return node(own[0]!, "certain", null);
      return node(own[0]!, "probable", !once ? `${shown} is reopened in ${plural(new Set(defs.map((d) => d.file)).size, "file")}; '${m}' is defined once, in ${own[0]!.file}${how.what ? `; ${how.what}` : ""}` : how.what || `resolved by name on ${shown}`);
    }
    if (own.length > 1) return unresolved(`${shown} defines '${m}' ${own.length} times across its reopenings (${[...new Set(own.map((d) => d.file))].join(", ")}); which one runs depends on load order`);
    if (!isStatic && (this.ix.attrs.get(cls)?.has(m))) return BUILTIN; // attr_reader / attr_accessor: a generated accessor, not project code
    if (isStatic) {
      const inst = this.methodDefs(cls, m, false);
      const kind = this.ix.classes.get(cls)?.[0]?.node.meta?.classKind;
      if (inst.length === 1 && kind === "module") return node(inst[0]!, "probable", `'${m}' is an instance method of module ${shown}; ${shown}.${m} works through module_function or extend self`);
    }
    const anc = this.inAncestors(cls, m, isStatic);
    if (anc.hit) return node(anc.hit, "probable", `'${m}' is not defined on ${shown}; found in its ${(() => { const v = this.ancestors(cls).project.find((p) => p.qn === anc.via)?.via; return v === "mixin" ? "mixin (include)" : v === "extend" ? "extended module" : "ancestor"; })()} ${anc.via!.replace(/\./g, "::")} (another ancestor or a reopening may define it first)`);
    if (anc.several) return unresolved(`'${m}' is defined several times in ${anc.via!.replace(/\./g, "::")}, an ancestor of ${shown}`);
    if (this.hasMissing(cls)) return unresolved(`${shown} has no method '${m}' in the project and defines method_missing, which handles it at runtime`);
    if (RUBY_BUILTINS.has(m)) return BUILTIN; // Kernel / Module methods (attr_writer, throw, puts) before any library ancestor
    if (anc.external.length) return externalWall(this.env, `'${m}' is not defined on ${shown} in the project; ${shown} inherits from ${anc.external[0]!.replace(/\./g, "::")}, which is outside the project`);
    return unresolved(`${shown} has no method '${m}' in the project (it may be defined at runtime with define_method or by a library)`);
  }

  resolve(ref: RawReference): Res {
    const parts = ref.target.split(".");
    const head = parts[0]!;
    const last = parts[parts.length - 1]!;
    const from = ref.fromQualifiedName;

    if (ref.kind === "call" && !ref.form && RUBY_DYNAMIC_DISPATCH.has(last) && !(parts.length === 2 && /^(::)?[A-Z]/.test(head) && this.ix.classes.has(head) && this.methodDefs(head, last, true).length)) {
      return unresolved(`'${last}' chooses the method or code to run at runtime${ref.literalArgs?.length ? ` (named here as '${ref.literalArgs[0]}')` : ""}`);
    }

    if (ref.form === "construct" && (ref.localHead || !/^(::)?[A-Z]/.test(head))) return unresolved(`'${head}' is a ${ref.localHead ? "local variable" : "method call"}; the class it holds is decided at runtime`);
    // a constant: inherit / include / construct / passed as a value / `Foo` alone
    if (ref.kind === "inherit" || ref.form === "construct" || ref.form === "value" || (parts.every((p) => /^(::)?[A-Z]/.test(p)) && !ref.receiver)) return this.constRef(parts, from, ref);

    if (ref.receiver === "super") return this.superCall(last, from);
    if (ref.receiver === "self") {
      if (parts.length === 2) return this.selfCall(parts[1]!, from, ref, true);
      if (parts.length === 3) {
        const cls = enclosingClass(this.nodes, from);
        const t = (cls?.meta?.fieldTypes as Record<string, string> | undefined)?.[parts[1]!];
        if (!cls || !t) return unresolved(`@${parts[1]} has no class known from source (it is not assigned Foo.new in this class), so '${parts[2]}' cannot be resolved`);
        return this.typed(t, parts[2]!, `@${parts[1]}`, cls.qualifiedName);
      }
      return unresolved(`'${parts.slice(1).join(".")}' is nested too deep on self to resolve from source`);
    }
    if (ref.localHead) {
      const t = ((this.nodes.get(from)?.meta?.types as Record<string, string> | undefined) ?? {})[head];
      if (t && parts.length === 2) return this.typed(t, parts[1]!, `'${head}'`, from);
      if (parts.length === 1) return unresolved(`'${head}' is a local variable or block parameter; what it holds is decided at runtime`);
      return unresolved(`'${head}' is a local variable or parameter with no class known from source; '${parts.slice(1).join(".")}' cannot be resolved`);
    }
    // Foo.bar / A::B.baz
    if (/^(::)?[A-Z]/.test(head)) {
      let i = parts.length - 1;
      while (i > 1 && !/^[A-Z]/.test(parts[i - 1]!)) i--;
      const constName = parts.slice(0, i).join(".");
      if (i !== parts.length - 1) return unresolved(`'${parts.slice(i).join(".")}' is called on the value of ${constName.replace(/\./g, "::")}.${parts[i]}, decided at runtime`);
      const f = this.constant(constName, from);
      if (f?.kind === "class") {
        const cn = this.classNode(f)!;
        const certainOk = cn.certain;
        const r = this.member(f.qn, last, true, { certainOk, what: certainOk ? "" : `${f.qn.replace(/\./g, "::")} is found by name, not through a require of its file` });
        return r;
      }
      return this.outside(constName, f, last);
    }
    // a bare method call: `foo(1)`, `foo` (implicit)
    if (parts.length === 1) return this.selfCall(head, from, ref, false);
    return unresolved(`'${head}' is a method call (not a local); '${parts.slice(1).join(".")}' is called on what it returns, decided at runtime`);
  }

  private outside(constName: string, f: Found, member: string | null): Res {
    const top = constName.split(".")[0]!.replace(/^::/, "");
    if (f?.kind === "constant") return unresolved(`${constName.replace(/\./g, "::")} is a constant assigned at runtime (e.g. Struct.new); ${member ? `'${member}' on it` : "it"} cannot be resolved from source`);
    if (RUBY_BUILTINS.has(top)) return BUILTIN;
    if (STDLIB_CONSTANTS.has(top)) return stdlibWall(this.env, `${constName.replace(/\./g, "::")} is not defined in the project; it is from the Ruby standard library`);
    return externalWall(this.env, `${constName.replace(/\./g, "::")} is not defined in the project; assumed to come from a gem`);
  }

  private constRef(parts: string[], from: string, ref: RawReference): Res {
    const name = parts.join(".");
    // `class Foo < Bar` written inside module A: Bar is looked up from A, not from Foo
    const ctx = ref.kind === "inherit" ? (this.nodes.get(from)?.parentQualifiedName ?? "<module>") : from;
    const f = this.constant(name, ctx);
    if (f?.kind === "class") {
      const cn = this.classNode(f)!;
      if (ref.kind === "inherit" && cn.def.file === this.file.relPath && cn.def.node.qualifiedName === from) return unresolved(`${name} refers to the class itself`);
      return node(cn.def, cn.certain ? "certain" : "probable", cn.reason);
    }
    return this.outside(name, f, null);
  }

  private typed(type: string, m: string, what: string, from: string): Res {
    const f = this.constant(type, from);
    if (f?.kind === "class") {
      const r = this.member(f.qn, m, false, { certainOk: false, what: `${what} holds ${type.replace(/\./g, "::")}.new (assigned in this ${what.startsWith("@") ? "class" : "method"}); a subclass or a reassignment may change it` });
      return r.kind === "node" ? { ...r, confidence: "probable", authority: "static-inference", reason: r.reason ?? `${what} holds a ${type.replace(/\./g, "::")}` } : r;
    }
    return this.outside(type, f, m);
  }

  private superCall(m: string, from: string): Res {
    const cls = enclosingClass(this.nodes, from);
    if (!cls) return unresolved("'super' is used outside a class");
    const isStatic = !!this.nodes.get(from)?.meta?.static;
    const anc = this.inAncestors(cls.qualifiedName, m, isStatic);
    if (anc.hit) return node(anc.hit, "probable", `super runs '${m}' of the next ancestor of ${cls.name}: ${anc.via!.replace(/\./g, "::")} (a mixin included later may come first)`);
    if (anc.external.length) return externalWall(this.env, `super runs '${m}' of ${anc.external[0]!.replace(/\./g, "::")}, which is outside the project`);
    return unresolved(`super: no ancestor of ${cls.name} in the project defines '${m}'`);
  }

  /** `self.m`, `m(...)` and bare `m` from inside a class or at the top level. */
  private selfCall(m: string, from: string, ref: RawReference, explicitSelf: boolean): Res {
    const implicitWhy = ref.implicit ? `'${m}' is written without receiver, arguments or parentheses; it is a method call only if no local variable of that name exists at runtime` : null;
    const cls = enclosingClass(this.nodes, from);
    const unit = this.nodes.get(from);
    if (cls) {
      const isStatic = unit?.kind === "class" || !!unit?.meta?.static; // class body code and `def self.x` run with self = the class
      if (isStatic && m === "new") {
        // `new` inside the class's own singleton code constructs the class itself
        const defs = this.ix.classes.get(cls.qualifiedName) ?? [];
        const self = defs.find((d) => d.file === this.file.relPath && d.node.qualifiedName === cls.qualifiedName) ?? defs[0];
        if (self) return node(self, new Set(defs.map((d) => d.file)).size === 1 && !ref.implicit ? "certain" : "probable", ref.implicit ? implicitWhy : `${cls.name} is reopened in several files`);
      }
      const r = this.member(cls.qualifiedName, m, isStatic, { certainOk: !ref.implicit, what: implicitWhy ?? "" });
      if (r.kind !== "unresolved" || r.reason.includes("method_missing") || r.reason.includes("times")) return r;
      if (RUBY_BUILTINS.has(m)) return BUILTIN; // Kernel / Module methods (puts, raise, attr_reader, private, ...)
      // private methods of Object: top-level defs
      const top = this.ix.topFns.get(m) ?? [];
      if (!explicitSelf && top.length === 1) return node(top[0]!, "probable", `'${m}' is not defined on ${cls.name} in the project; the only top-level def of it is in ${top[0]!.file} (an ancestor outside the project could define it too)`);
      return r;
    }
    if (explicitSelf) return unresolved(`'self' at the top level is the main object; '${m}' on it is a top-level def or a library method`);
    const top = this.ix.topFns.get(m) ?? [];
    const here = top.filter((d) => d.file === this.file.relPath);
    if (here.length === 1) return node(here[0]!, implicitWhy ? "probable" : "certain", implicitWhy);
    const req = requires(this.file.relPath, this.env);
    const reqd = top.filter((d) => req.files.has(d.file));
    if (reqd.length === 1 && top.length === 1) return node(reqd[0]!, implicitWhy ? "probable" : "certain", implicitWhy);
    if (top.length === 1) return node(top[0]!, "probable", `'${m}' is not defined in this file or a file it requires; the only top-level def of it in the project is in ${top[0]!.file}`);
    if (top.length > 1) return unresolved(`'${m}' has ${top.length} top-level definitions in the project (${top.slice(0, 3).map((d) => d.file).join(", ")}); which one is loaded depends on require order`);
    if (RUBY_BUILTINS.has(m)) return BUILTIN;
    if (req.walls.length) return { kind: "wall", id: req.walls[0]!, confidence: "probable", reason: `'${m}' is not defined in the project; this file requires a library that may define it (a DSL method such as Sinatra's get or Rake's task)` };
    return unresolved(implicitWhy ? `'${m}' is not a local and no method of that name is defined in the project` : `no method '${m}' is defined in the project`);
  }
}

export const rubyLanguage: DynamicLanguage = {
  strategy: recording(rubyStrategy),
  resolveRef(ref, file, env) {
    let r = memo(env, `ruby:res:${file.relPath}`, () => new RubyResolver(env, file));
    if (r.file !== file) { r = new RubyResolver(env, file); env.cache.set(`ruby:res:${file.relPath}`, r); }
    return r.resolve(ref);
  },
};
