import { edgeId } from "../domain/ids.js";
import type { Confidence, GraphEdge, GraphNode } from "../domain/kinds.js";
import { ensureSyntheticWall, fileNodeId, wallNodeId } from "../graph/build.js";
import { PYTHON_BUILTINS, PYTHON_STDLIB } from "./python-stdlib.js";
import type { FileRecord, LanguageResolver, ResolveContext, ResolveStats } from "./types.js";
import type { LocalNode, RawImport, RawReference } from "../adapters/contract.js";

/**
 * Python resolver, tier B (static). Turns RawImports into import edges and RawReferences into
 * calls / inherits / reads_global / writes_global edges. Anything it cannot prove is `unknown`
 * with a human-readable reason. It never guesses (D8, PG-2 tripwire).
 */

type ModuleTarget =
  | { kind: "file"; relPath: string }
  | { kind: "package"; dir: string; initPath: string | null }
  | { kind: "wall"; nodeId: string; name: string; confidence: Confidence; reason: string }
  | { kind: "stdlib"; nodeId: string }
  | { kind: "unresolved"; reason: string };

interface Binding {
  /** What the local name points at. */
  target: ModuleTarget;
  /** For `from m import x`: the name inside the module. null for `import m`. */
  member: string | null;
  line: number;
  conditional: boolean;
}

interface Scope {
  topLevel: Map<string, string>;          // module-level name → node id (functions, classes, globals)
  classes: Map<string, GraphNode>;        // top-level class name → node
  bindings: Map<string, Binding>;         // imported local names
  starModules: ModuleTarget[];            // `from x import *`
}

export class PythonResolver implements LanguageResolver {
  readonly language = "python";
  readonly stats: ResolveStats = { edges: 0, certain: 0, probable: 0, unknown: 0, builtinCallsSkipped: 0 };
  private scopes = new Map<string, Scope>();
  private sourceRoots: string[] | null = null;
  private units = new Map<string, Map<string, LocalNode>>();

  // ---------- imports ----------
  resolveImports(file: FileRecord, ctx: ResolveContext): void {
    const scope = this.scopeFor(file, ctx);
    for (const imp of file.result.imports) {
      const target = this.resolveModule(file.relPath, imp, ctx);
      const line = imp.line;
      const conf: Confidence = imp.conditional ? "probable" : "certain";
      const reason = imp.conditional ? (imp.reason ?? "import is conditional") : null;
      // Edge from the file node to the target.
      switch (target.kind) {
        case "file":
          this.emit(ctx, { kind: "imports", sourceId: file.fileNodeId, targetId: fileNodeId(target.relPath), rawTarget: describeImport(imp), confidence: conf, authority: "static-syntax", reason, path: file.relPath, line, conditional: imp.conditional });
          break;
        case "package":
          if (target.initPath) this.emit(ctx, { kind: "imports", sourceId: file.fileNodeId, targetId: fileNodeId(target.initPath), rawTarget: describeImport(imp), confidence: conf, authority: "static-syntax", reason, path: file.relPath, line, conditional: imp.conditional });
          else if (!imp.names || imp.names.includes("*")) {
            // Namespace package (EC-36) imported whole: the folder is the dependency.
            this.emit(ctx, { kind: "imports", sourceId: file.fileNodeId, targetId: folderId(target.dir), rawTarget: describeImport(imp), confidence: conf, authority: "static-syntax", reason: reason ?? "namespace package without __init__.py", path: file.relPath, line, conditional: imp.conditional });
          } else {
            // `from pkg import name` on a namespace package: each name must be a submodule, or it is unknown.
            for (const name of imp.names) {
              const sub = `${target.dir}/${name}.py`.replace(/^\//, ""); const subInit = `${target.dir}/${name}/__init__.py`.replace(/^\//, "");
              if (!ctx.filePaths.has(sub) && !ctx.filePaths.has(subInit) && !ctx.folderPaths.has(`${target.dir}/${name}`.replace(/^\//, "")))
                this.emit(ctx, { kind: "imports", sourceId: file.fileNodeId, targetId: null, rawTarget: `${describeImport(imp)} (${name})`, confidence: "unknown", authority: "static-syntax", reason: `'${name}' is not a module under ${target.dir || "the project root"} and there is no __init__.py to define it`, path: file.relPath, line, conditional: imp.conditional });
            }
          }
          break;
        case "stdlib":
          this.emit(ctx, { kind: "uses_library", sourceId: file.fileNodeId, targetId: target.nodeId, rawTarget: describeImport(imp), confidence: conf, authority: "static-syntax", reason, path: file.relPath, line, conditional: imp.conditional });
          break;
        case "wall":
          this.emit(ctx, { kind: "uses_library", sourceId: file.fileNodeId, targetId: target.nodeId, rawTarget: describeImport(imp), confidence: weakest(conf, target.confidence), authority: "static-inference", reason: target.reason, path: file.relPath, line, conditional: imp.conditional });
          break;
        case "unresolved":
          this.emit(ctx, { kind: "imports", sourceId: file.fileNodeId, targetId: null, rawTarget: describeImport(imp), confidence: "unknown", authority: "static-syntax", reason: target.reason, path: file.relPath, line, conditional: imp.conditional });
          break;
      }
      // `from pkg import sub` where sub is a submodule file: that file is a dependency too.
      if (imp.names && !imp.names.includes("*") && (target.kind === "package" || target.kind === "file")) {
        const dir = target.kind === "package" ? target.dir : target.relPath.replace(/\.py$/, "");
        for (const name of imp.names) {
          const sub = submoduleFile(`${dir}/${name}`.replace(/^\//, ""), ctx);
          const subInit = `${dir}/${name}/__init__.py`.replace(/^\//, "");
          if (sub) this.emit(ctx, { kind: "imports", sourceId: file.fileNodeId, targetId: fileNodeId(sub), rawTarget: `${describeImport(imp)} (${name})`, confidence: conf, authority: "static-syntax", reason, path: file.relPath, line, conditional: imp.conditional });
          else if (ctx.filePaths.has(subInit)) this.emit(ctx, { kind: "imports", sourceId: file.fileNodeId, targetId: fileNodeId(subInit), rawTarget: `${describeImport(imp)} (${name})`, confidence: conf, authority: "static-syntax", reason, path: file.relPath, line, conditional: imp.conditional });
        }
      }
      // Bindings for reference resolution.
      if (imp.style === "star") scope.starModules.push(target);
      else if (imp.names === null) {
        const local = Object.keys(imp.aliases)[0] ?? imp.module.split(".")[0]!;
        scope.bindings.set(local, { target: Object.keys(imp.aliases).length ? target : this.resolveModule(file.relPath, { ...imp, module: imp.module.split(".")[0]! }, ctx), member: null, line, conditional: imp.conditional });
        if (Object.keys(imp.aliases).length === 0 && imp.module.includes(".")) {
          // `import a.b.c` binds `a`; remember the full module too, for `a.b.c.func()` lookups.
          scope.bindings.set(imp.module, { target, member: null, line, conditional: imp.conditional });
        }
      } else {
        for (const name of imp.names) {
          const local = aliasFor(imp.aliases, name);
          // `from pkg import sub` may be a submodule rather than a member.
          let memberTarget: ModuleTarget = target; let member: string | null = name;
          if (target.kind === "package" || target.kind === "file") {
            const dir = target.kind === "package" ? target.dir : target.relPath.replace(/\.py$/, "");
            const sub = submoduleFile(`${dir}/${name}`.replace(/^\//, ""), ctx); const subInit = `${dir}/${name}/__init__.py`.replace(/^\//, "");
            if (sub) { memberTarget = { kind: "file", relPath: sub }; member = null; }
            else if (ctx.filePaths.has(subInit)) { memberTarget = { kind: "package", dir: `${dir}/${name}`.replace(/^\//, ""), initPath: subInit }; member = null; }
            else if (target.kind === "package" && !target.initPath) { memberTarget = { kind: "unresolved", reason: `'${name}' is not a module under ${target.dir || "the project root"} and there is no __init__.py to define it` }; member = null; }
          }
          scope.bindings.set(local, { target: memberTarget, member, line, conditional: imp.conditional });
        }
      }
    }
  }

  private resolveModule(fromPath: string, imp: Pick<RawImport, "module" | "relativeLevel" | "style">, ctx: ResolveContext): ModuleTarget {
    if (imp.style === "dynamic") {
      if (!imp.module || imp.module === "?" || !/^[\w.]+$/.test(imp.module)) return { kind: "unresolved", reason: "dynamic import; the module name is computed at runtime" };
    }
    const modParts = imp.module ? imp.module.split(".") : [];
    const roots = this.roots(ctx);
    if (imp.relativeLevel > 0) {
      let dir = dirname(fromPath);
      for (let i = 1; i < imp.relativeLevel; i++) {
        if (dir === "") return { kind: "unresolved", reason: `relative import goes ${imp.relativeLevel} levels up, above the project root` };
        dir = dirname(dir);
      }
      return this.lookup(dir, modParts, ctx) ?? { kind: "unresolved", reason: `relative module '${".".repeat(imp.relativeLevel)}${imp.module}' not found under ${dir || "the project root"}` };
    }
    if (modParts.length === 0) return { kind: "unresolved", reason: "empty module name" };
    for (const root of roots) {
      const hit = this.lookup(root, modParts, ctx);
      if (hit) return hit;
    }
    // Script-style sibling import: same folder as the importing file. Only outside packages: inside a package, Python 3
    // absolute imports never look at siblings, so `import typing` in flask/globals.py is the standard library, not flask/typing.py.
    const fromDir = dirname(fromPath);
    if (!ctx.filePaths.has(join(fromDir, "__init__.py"))) {
      const sibling = this.lookup(fromDir, modParts, ctx);
      if (sibling) return sibling;
    }
    const top = modParts[0]!;
    if (PYTHON_STDLIB.has(top)) return { kind: "stdlib", nodeId: ensureSyntheticWall(ctx.store, "python-stdlib", "Python standard library") };
    // External: attribute to a Python environment wall when there is exactly one, else to the synthetic external wall.
    const envWalls = ctx.wallPaths.filter((w) => /(^|\/)(\.?venv|env|site-packages|dist-packages|__pypackages__)$/.test(w) || ctx.walk.walls.find((x) => x.relPath === w)?.reason.includes("environment"));
    if (envWalls.length === 1) {
      return { kind: "wall", nodeId: wallNodeId(envWalls[0]!), name: top, confidence: "probable", reason: `module '${imp.module}' is not in the project; assumed to come from the environment at ${envWalls[0]}` };
    }
    const ext = ensureSyntheticWall(ctx.store, "external-packages", "external packages");
    notePackage(ctx, ext, top);
    return { kind: "wall", nodeId: ext, name: top, confidence: "probable", reason: `module '${imp.module}' is not in the project; assumed to be an installed package` };
  }

  private lookup(baseDir: string, parts: string[], ctx: ResolveContext): ModuleTarget | null {
    const rel = [baseDir, ...parts].filter((p) => p !== "").join("/");
    if (parts.length === 0) {
      const init = `${rel}/__init__.py`.replace(/^\//, "");
      if (ctx.filePaths.has(init)) return { kind: "package", dir: rel, initPath: init };
      if (ctx.folderPaths.has(rel) || rel === "") return { kind: "package", dir: rel, initPath: null };
      return null;
    }
    if (ctx.filePaths.has(`${rel}.py`)) return { kind: "file", relPath: `${rel}.py` };
    if (ctx.filePaths.has(`${rel}.pyi`) && !ctx.filePaths.has(`${rel}.py`)) return { kind: "file", relPath: `${rel}.pyi` };
    if (ctx.filePaths.has(`${rel}/__init__.py`)) return { kind: "package", dir: rel, initPath: `${rel}/__init__.py` };
    if (ctx.folderPaths.has(rel)) return { kind: "package", dir: rel, initPath: null };
    // A wall folder with this name (e.g. vendored package under third_party/)
    const wall = ctx.wallPaths.find((w) => w === rel);
    if (wall) return { kind: "wall", nodeId: wallNodeId(wall), name: parts[0]!, confidence: "certain", reason: `resolves into the library folder ${wall}` };
    return null;
  }

  /** Source roots: the project root, plus folders that hold a pyproject/setup.py (e.g. src/), plus `src` and `lib` if present. */
  private roots(ctx: ResolveContext): string[] {
    if (this.sourceRoots) return this.sourceRoots;
    const roots = new Set<string>([""]);
    for (const p of ctx.filePaths) {
      const base = p.split("/").pop()!;
      if (base === "pyproject.toml" || base === "setup.py" || base === "setup.cfg") {
        const dir = dirname(p); roots.add(dir);
        for (const sub of ["src", "lib", "python"]) if (ctx.folderPaths.has(join(dir, sub))) roots.add(join(dir, sub));
      }
    }
    for (const sub of ["src", "lib", "python", "scripts"]) if (ctx.folderPaths.has(sub)) roots.add(sub);
    // ROS-style: any folder that directly contains package.xml is a root for its python package.
    // Django: the folder holding manage.py is on sys.path when the project runs, so its apps import as top-level packages.
    for (const p of ctx.filePaths) { const base = p.split("/").pop(); if (base === "package.xml" || base === "manage.py") roots.add(dirname(p)); }
    this.sourceRoots = [...roots];
    return this.sourceRoots;
  }

  // ---------- references ----------
  resolveReferences(file: FileRecord, ctx: ResolveContext): void {
    const scope = this.scopeFor(file, ctx);
    const unitNode = (qn: string): string => file.unitIds.get(qn) ?? file.unitIds.get("<module>") ?? file.fileNodeId;
    const seenWallCalls = new Set<string>();
    for (const ref of file.result.references) {
      const source = unitNode(ref.fromQualifiedName);
      const edgeKind = ref.kind === "call" || ref.kind === "decorate" ? "calls" : ref.kind === "inherit" ? "inherits" : ref.kind === "read_global" ? "reads_global" : "writes_global";
      const base = { kind: edgeKind as GraphEdge["kind"], sourceId: source, rawTarget: ref.target, path: file.relPath, line: ref.line, conditional: ref.conditional };
      const condConf: Confidence = "certain"; // conditional code still definitely references the target when it runs
      if (ref.kind === "read_global" || ref.kind === "write_global") {
        const gid = scope.topLevel.get(ref.target);
        if (gid) this.emit(ctx, { ...base, targetId: gid, confidence: condConf, authority: "static-syntax", reason: null });
        continue;
      }
      if (ref.dynamic) {
        this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-syntax", reason: dynamicReason(ref) });
        continue;
      }
      if (ref.form === "value") {
        // A name passed as a value (callback, Django view, Thread target) is an edge only when it reaches a function, method or
        // class of the project; anything else (a wall, a builtin, an unresolved name) is data or unknowable and leaves no edge.
        const rv = this.resolveName(ref, file, scope, ctx);
        if (rv.kind !== "node") continue;
        const tn = ctx.store.getNode(rv.id);
        if (!tn || !(tn.kind === "function" || tn.kind === "method" || tn.kind === "class")) continue;
        this.emit(ctx, { ...base, targetId: rv.id, confidence: rv.confidence, authority: rv.authority, reason: rv.reason ? `passed as a value (callback); ${rv.reason}` : "passed as a value (callback)", meta: { form: "value" } });
        continue;
      }
      const res = this.resolveName(ref, file, scope, ctx);
      if (res.kind === "builtin") { this.stats.builtinCallsSkipped++; continue; }
      if (res.kind === "node") {
        this.emit(ctx, { ...base, targetId: res.id, confidence: res.confidence, authority: res.authority, reason: res.reason, meta: ref.kind === "decorate" ? { decorator: true } : undefined });
      } else if (res.kind === "wall") {
        const key = `${source}|${res.id}`;
        if (seenWallCalls.has(key)) continue; // one edge per unit → library; the count is for the viewer
        seenWallCalls.add(key);
        this.emit(ctx, { ...base, targetId: res.id, confidence: res.confidence, authority: "static-inference", reason: res.reason });
      } else {
        this.emit(ctx, { ...base, targetId: null, confidence: "unknown", authority: "static-inference", reason: res.reason });
      }
    }
  }

  private resolveName(ref: RawReference, file: FileRecord, scope: Scope, ctx: ResolveContext):
    | { kind: "node"; id: string; confidence: Confidence; authority: GraphEdge["authority"]; reason: string | null }
    | { kind: "wall"; id: string; confidence: Confidence; reason: string }
    | { kind: "builtin" }
    | { kind: "unresolved"; reason: string } {
    const parts = ref.target.split(".");
    const head = parts[0]!;
    const rest = parts.slice(1);
    const enclosingClass = this.enclosingClass(ref.fromQualifiedName, file);

    // self / cls / super
    if (ref.receiver === "self" || ref.receiver === "cls" || ref.receiver === "super") {
      if (!enclosingClass) return { kind: "unresolved", reason: `'${head}' used outside a class` };
      const member = rest[0];
      if (!member) return { kind: "unresolved", reason: `bare ${head} is not a call target` };
      if (rest.length > 1) {
        // self.attr.method(): the adapter recorded `self.attr = <param or Class()>` assignments on the class.
        const attrTypes = (enclosingClass.meta?.attrTypes as Record<string, string> | undefined) ?? {};
        const typeName = attrTypes[rest[0]!];
        if (!typeName) return { kind: "unresolved", reason: `attribute '${rest[0]}' of ${head} has no declared type, so '${rest.slice(1).join(".")}' cannot be resolved` };
        if (rest.length > 2) return { kind: "unresolved", reason: `'${rest.slice(1).join(".")}' is nested too deep on ${head}.${rest[0]} to resolve from source` };
        const cls = this.resolveClassByName(stripGeneric(typeName), file, scope, ctx);
        if (cls.kind === "node") {
          const m = this.methodOnClass(cls.node, rest[1]!, file, scope, ctx);
          if (m) return { kind: "node", id: m.id, confidence: "probable", authority: "static-inference", reason: `${head}.${rest[0]} is assigned a ${typeName} in the class` };
          return { kind: "unresolved", reason: this.externalBaseReason(cls.node, rest[1]!, file, scope, ctx) ?? `${head}.${rest[0]} is a ${typeName}, which has no method '${rest[1]}' in the project` };
        }
        if (cls.kind === "wall") return { kind: "wall", id: cls.id, confidence: "probable", reason: `${head}.${rest[0]} is a ${typeName}, a type from outside the project` };
        return { kind: "unresolved", reason: `${head}.${rest[0]} is assigned a ${typeName}, which could not be resolved` };
      }
      if (ref.receiver !== "super") {
        const own = file.unitIds.get(`${enclosingClass.qualifiedName}.${member}`);
        if (own) return { kind: "node", id: own, confidence: "certain", authority: "static-syntax", reason: null };
      }
      return this.lookupInBases(enclosingClass, member, file, scope, ctx, 0);
    }

    // Name whose first segment is a local variable or parameter
    if (ref.localHead) {
      const unit = this.unitsOf(file).get(ref.fromQualifiedName);
      // A decorator's head lives in the enclosing scope, so the decorated function's own annotations do not apply to it.
      const ann = ref.kind === "decorate" ? undefined : (unit?.meta?.annotations as Record<string, string> | undefined)?.[head];
      if (ann && rest.length === 1) {
        const cls = this.resolveClassByName(stripGeneric(ann), file, scope, ctx);
        if (cls.kind === "node") {
          const m = this.methodOnClass(cls.node, rest[0]!, file, scope, ctx);
          if (m) return { kind: "node", id: m.id, confidence: weakest("certain", cls.confidence), authority: "static-inference", reason: `parameter '${head}' is annotated as ${ann}` };
          return { kind: "unresolved", reason: this.externalBaseReason(cls.node, rest[0]!, file, scope, ctx) ?? `parameter '${head}' is annotated as ${ann} but no method '${rest[0]}' was found on it` };
        }
        if (cls.kind === "wall") return { kind: "wall", id: cls.id, confidence: "probable", reason: `parameter '${head}' is annotated as ${ann}, a type from outside the project` };
        return { kind: "unresolved", reason: `parameter '${head}' is annotated as ${ann}, which could not be resolved` };
      }
      if (rest.length === 0) return { kind: "unresolved", reason: `'${head}' is a local variable; what it refers to is decided at runtime` };
      return { kind: "unresolved", reason: `'${head}' is a parameter or local variable with no type annotation; the method '${rest.join(".")}' cannot be resolved from source` };
    }

    // Plain or dotted name starting at an enclosing unit, this file's top level, an import, or a builtin
    // 1. nested definitions and enclosing scopes
    // A class body is not an enclosing scope for the functions inside it (Python LEGB): from a method, a bare
    // `helper()` or `open()` never means the class's own `helper` or `open`. Only the class body itself sees its names.
    const chain = ref.fromQualifiedName.split(".");
    const units = this.unitsOf(file);
    for (let i = chain.length; i >= 1; i--) {
      const scopeKind = units.get(chain.slice(0, i).join("."))?.kind;
      if (i < chain.length && scopeKind === "class") continue;
      const candidate = [...chain.slice(0, i), ...parts].join(".");
      // A class body runs top to bottom: `vendor = set()` above `def set(self)` still calls the builtin (Pillow setup.py).
      if (scopeKind === "class" && (units.get(candidate)?.startLine ?? 0) > ref.line) continue;
      const id = file.unitIds.get(candidate);
      if (id && candidate !== ref.fromQualifiedName) return { kind: "node", id, confidence: "certain", authority: "static-syntax", reason: null };
      if (id && candidate === ref.fromQualifiedName && ref.kind === "call") return { kind: "node", id, confidence: "certain", authority: "static-syntax", reason: "direct recursion" };
    }
    // 2. top-level of this file (functions, classes, globals), including Class.method
    const top = scope.topLevel.get(head);
    if (top) {
      if (rest.length === 0) return { kind: "node", id: top, confidence: "certain", authority: "static-syntax", reason: null };
      const cls = scope.classes.get(head);
      if (cls) {
        if (rest.length === 1) {
          const m = this.methodOnClass(cls, rest[0]!, file, scope, ctx);
          if (m) return { kind: "node", id: m.id, confidence: "certain", authority: "static-syntax", reason: null };
          return { kind: "unresolved", reason: this.externalBaseReason(cls, rest[0]!, file, scope, ctx) ?? `class ${head} has no member '${rest[0]}' in this project` };
        }
        return { kind: "unresolved", reason: `'${rest.join(".")}' is nested too deep inside ${head} to resolve from source` };
      }
      return { kind: "unresolved", reason: `'${head}' is a module-level variable; its attribute '${rest.join(".")}' depends on its runtime value` };
    }
    // 3. imports
    const binding = this.findBinding(parts, scope);
    if (binding) {
      const { binding: b, consumed } = binding;
      const remaining = parts.slice(consumed);
      return this.resolveThroughBinding(b, remaining, ctx, 0);
    }
    // 4. builtins win over star imports from outside the project; a project star module that defines the name is checked first
    const starDefines = scope.starModules.some((m) => { const p = m.kind === "file" ? m.relPath : m.kind === "package" ? m.initPath : null; return !!p && !!ctx.files.get(p)?.unitIds.get(head); });
    if (PYTHON_BUILTINS.has(head) && !starDefines && rest.length === 0) return { kind: "builtin" };
    // 5. star imports: a name may come from any of them (EC-27: stays unknown unless exactly one star module defines it)
    if (scope.starModules.length) {
      const hits: { id: string }[] = [];
      for (const m of scope.starModules) {
        const path = m.kind === "file" ? m.relPath : m.kind === "package" ? m.initPath : null;
        if (!path) continue;
        const other = ctx.files.get(path);
        const id = other?.unitIds.get(head);
        if (id) hits.push({ id });
      }
      if (hits.length === 1 && rest.length === 0) return { kind: "node", id: hits[0]!.id, confidence: "probable", authority: "static-inference", reason: `'${head}' comes from a star import` };
      return { kind: "unresolved", reason: `'${head}' may come from a star import; it cannot be pinned to one definition` };
    }
    if (PYTHON_BUILTINS.has(head) && rest.length === 0) return { kind: "builtin" };
    // `dict.fromkeys`, `str.join`: the head is a builtin that nothing in this file shadows, so this is a builtin call too.
    if (PYTHON_BUILTINS.has(head) && rest.length === 1) return { kind: "builtin" };
    if (PYTHON_BUILTINS.has(head)) return { kind: "unresolved", reason: `'${ref.target}' is an attribute of the builtin '${head}'` };
    return { kind: "unresolved", reason: `'${head}' is not defined in this file and not imported` };
  }

  private findBinding(parts: string[], scope: Scope): { binding: Binding; consumed: number } | null {
    // Longest dotted prefix first: `a.b.c` bindings from `import a.b.c`.
    for (let n = parts.length; n >= 1; n--) {
      const key = parts.slice(0, n).join(".");
      const b = scope.bindings.get(key);
      if (b) return { binding: b, consumed: n };
    }
    return null;
  }

  private resolveThroughBinding(b: Binding, remaining: string[], ctx: ResolveContext, depth: number):
    | { kind: "node"; id: string; confidence: Confidence; authority: GraphEdge["authority"]; reason: string | null }
    | { kind: "wall"; id: string; confidence: Confidence; reason: string }
    | { kind: "builtin" }
    | { kind: "unresolved"; reason: string } {
    const t = b.target;
    const conf: Confidence = b.conditional ? "probable" : "certain";
    if (t.kind === "stdlib") return { kind: "wall", id: t.nodeId, confidence: conf, reason: "call into the Python standard library" };
    if (t.kind === "wall") return { kind: "wall", id: t.nodeId, confidence: weakest(conf, t.confidence), reason: t.reason };
    if (t.kind === "unresolved") return { kind: "unresolved", reason: t.reason };
    const path = t.kind === "file" ? t.relPath : t.initPath;
    const names = b.member ? [b.member, ...remaining] : remaining;
    if (names.length === 0) {
      // Calling a module (`pkg()`) or referring to it: the file itself is the target.
      if (path) return { kind: "node", id: fileNodeId(path), confidence: conf, authority: "static-inference", reason: "reference to a module" };
      return { kind: "unresolved", reason: "namespace package has no file to point at" };
    }
    if (!path) {
      // namespace package: `pkg.sub.func` → find pkg/sub.py
      const sub = `${t.kind === "package" ? t.dir : ""}/${names[0]}.py`.replace(/^\//, "");
      const other = ctx.files.get(sub);
      if (other && names.length >= 2) { const id = other.unitIds.get(names.slice(1).join(".")); if (id) return { kind: "node", id, confidence: conf, authority: "static-inference", reason: null }; }
      if (other && names.length === 1) return { kind: "node", id: other.fileNodeId, confidence: conf, authority: "static-inference", reason: "reference to a module" };
      return { kind: "unresolved", reason: `'${names.join(".")}' not found in namespace package ${t.kind === "package" ? t.dir : ""}` };
    }
    const other = ctx.files.get(path);
    if (!other) return { kind: "unresolved", reason: `${path} was not parsed` };
    // Direct definition in the module
    const direct = other.unitIds.get(names.join("."));
    if (direct) return { kind: "node", id: direct, confidence: conf, authority: "static-inference", reason: b.conditional ? "import is conditional" : null };
    // Submodule: pkg/__init__.py importing `from .sub import thing` → follow one re-export hop (EC-37)
    const otherScope = ctx.files.has(path) ? this.scopeFor(other, ctx) : null;
    if (otherScope) {
      const reb = this.findBinding(names, otherScope);
      if (reb && depth < 3) {
        const r = this.resolveThroughBinding(reb.binding, names.slice(reb.consumed), ctx, depth + 1);
        if (r.kind === "node") return { ...r, confidence: weakest(r.confidence, "probable"), reason: `re-exported through ${path}` };
        return r;
      }
      // `from .operations import *` in the target module: follow it when exactly one star source defines the name (EC-27)
      if (depth < 3 && otherScope.starModules.length) {
        const hits: { kind: "node"; id: string; confidence: Confidence; authority: GraphEdge["authority"]; reason: string | null }[] = [];
        for (const m of otherScope.starModules) {
          if (m.kind !== "file" && m.kind !== "package") continue;
          const r = this.resolveThroughBinding({ target: m, member: null, line: b.line, conditional: b.conditional }, names, ctx, depth + 1);
          if (r.kind === "node") hits.push(r);
        }
        if (hits.length === 1) return { ...hits[0]!, confidence: "probable", authority: "static-inference", reason: `re-exported through a star import in ${path}` };
      }
      // submodule file next to __init__
      const dir = dirname(path);
      const sub = `${dir}/${names[0]}.py`.replace(/^\//, "");
      const subFile = ctx.files.get(sub);
      if (subFile) {
        if (names.length === 1) return { kind: "node", id: subFile.fileNodeId, confidence: conf, authority: "static-inference", reason: "reference to a submodule" };
        const id = subFile.unitIds.get(names.slice(1).join("."));
        if (id) return { kind: "node", id, confidence: conf, authority: "static-inference", reason: null };
      }
    }
    // `Release.objects.create`: the head is defined there, the rest is an attribute chain on it.
    const headId = other.unitIds.get(names[0]!);
    if (headId && names.length > 1) {
      const headKind = this.unitsOf(other).get(names[0]!)?.kind ?? "name";
      if (headKind === "class" && names.length === 2) return { kind: "unresolved", reason: this.externalBaseReason(ctx.store.getNode(headId)!, names[1]!, other, this.scopeFor(other, ctx), ctx) ?? `class ${names[0]} in ${path} has no member '${names[1]}'` };
      return { kind: "unresolved", reason: `'${names.slice(1).join(".")}' is an attribute of the ${headKind} ${names[0]} in ${path}; its value is decided at runtime` };
    }
    if (path.endsWith(".pyi")) return { kind: "unresolved", reason: `'${names.join(".")}' is not declared in the type stub ${path}; the module itself is compiled (for example a C extension), so its code is not in the Python source` };
    return { kind: "unresolved", reason: `'${names.join(".")}' is not defined in ${path}` };
  }

  private resolveClassByName(name: string, file: FileRecord, scope: Scope, ctx: ResolveContext):
    | { kind: "node"; node: GraphNode; confidence: Confidence } | { kind: "wall"; id: string } | { kind: "unresolved" } {
    const parts = name.split(".");
    const local = scope.classes.get(parts[0]!);
    if (local && parts.length === 1) return { kind: "node", node: local, confidence: "certain" };
    const b = this.findBinding(parts, scope);
    if (b) {
      const r = this.resolveThroughBinding(b.binding, parts.slice(b.consumed), ctx, 0);
      if (r.kind === "node") { const n = ctx.store.getNode(r.id); if (n && n.kind === "class") return { kind: "node", node: n, confidence: r.confidence }; }
      if (r.kind === "wall") return { kind: "wall", id: r.id };
    }
    // Nested class in the same file
    const nested = file.unitIds.get(name);
    if (nested) { const n = ctx.store.getNode(nested); if (n && n.kind === "class") return { kind: "node", node: n, confidence: "certain" }; }
    return { kind: "unresolved" };
  }

  /** When a member is missing because it would come from a base class outside the project, say so (instead of "no method"). */
  private externalBaseReason(cls: GraphNode, member: string, file: FileRecord, scope: Scope, ctx: ResolveContext): string | null {
    const rec = ctx.files.get(cls.anchor?.path ?? file.relPath);
    const r = this.lookupInBases(cls, member, rec ?? file, rec ? this.scopeFor(rec, ctx) : scope, ctx, 0);
    return r.kind === "unresolved" && /outside the project/.test(r.reason) ? r.reason : null;
  }

  private methodOnClass(cls: GraphNode, member: string, file: FileRecord, scope: Scope, ctx: ResolveContext): GraphNode | null {
    const path = cls.anchor?.path ?? file.relPath;
    const rec = ctx.files.get(path);
    const id = rec?.unitIds.get(`${cls.qualifiedName}.${member}`);
    if (id) return ctx.store.getNode(id);
    const r = this.lookupInBases(cls, member, rec ?? file, rec ? this.scopeFor(rec, ctx) : scope, ctx, 0);
    return r.kind === "node" ? ctx.store.getNode(r.id) : null;
  }

  private lookupInBases(cls: GraphNode, member: string, file: FileRecord, scope: Scope, ctx: ResolveContext, depth: number):
    | { kind: "node"; id: string; confidence: Confidence; authority: GraphEdge["authority"]; reason: string | null }
    | { kind: "wall"; id: string; confidence: Confidence; reason: string }
    | { kind: "unresolved"; reason: string } {
    if (depth > 8) return { kind: "unresolved", reason: "inheritance chain too deep" };
    const bases = (cls.meta?.bases as string[] | undefined) ?? [];
    if (bases.length === 0) return { kind: "unresolved", reason: `'${member}' is not defined on ${cls.name}, which has no base classes in the project` };
    const externals: string[] = [];
    let deeperExternal: string | null = null;
    for (const b of bases) {
      const r = this.resolveClassByName(stripGeneric(b), file, scope, ctx);
      if (r.kind === "node") {
        const path = r.node.anchor?.path ?? file.relPath;
        const rec = ctx.files.get(path) ?? file;
        const id = rec.unitIds.get(`${r.node.qualifiedName}.${member}`);
        if (id) return { kind: "node", id, confidence: weakest(r.confidence, bases.length > 1 ? "probable" : "certain"), authority: "static-inference", reason: bases.length > 1 ? `inherited from ${r.node.name}; multiple bases, so the method resolution order is assumed` : `inherited from ${r.node.name}` };
        const deeper = this.lookupInBases(r.node, member, rec, this.scopeFor(rec, ctx), ctx, depth + 1);
        if (deeper.kind !== "unresolved") return deeper;
        if (!deeperExternal && /outside the project/.test(deeper.reason)) deeperExternal = deeper.reason;
      } else if (r.kind === "wall") externals.push(b);
    }
    if (externals.length) return { kind: "unresolved", reason: `'${member}' is inherited from ${externals.join(", ")}, which is outside the project` };
    if (deeperExternal) return { kind: "unresolved", reason: deeperExternal };
    return { kind: "unresolved", reason: `'${member}' was not found on ${cls.name} or its bases` };
  }

  private enclosingClass(qualifiedName: string, file: FileRecord): GraphNode | null {
    const parts = qualifiedName.split(".");
    for (let i = parts.length - 1; i >= 1; i--) {
      const qn = parts.slice(0, i).join(".");
      const n = this.unitsOf(file).get(qn);
      if (n?.kind === "class") {
        const id = file.unitIds.get(qn);
        return id ? ({ id, kind: "class", name: n.name, qualifiedName: qn, language: "python", anchor: { path: file.relPath, startLine: n.startLine, endLine: n.endLine }, parentId: null, isWall: false, isOwnCode: true, meta: n.meta } as GraphNode) : null;
      }
    }
    return null;
  }

  private unitsOf(file: FileRecord): Map<string, LocalNode> {
    let m = this.units.get(file.relPath);
    if (!m) { m = new Map(); for (const n of file.result.nodes) if (!m.has(n.qualifiedName)) m.set(n.qualifiedName, n); this.units.set(file.relPath, m); }
    return m;
  }

  private scopeFor(file: FileRecord, ctx: ResolveContext): Scope {
    let s = this.scopes.get(file.relPath);
    if (s) return s;
    s = { topLevel: new Map(), classes: new Map(), bindings: new Map(), starModules: [] };
    for (const n of file.result.nodes) {
      if (n.parentQualifiedName === null && n.kind !== "module_code") {
        const id = file.unitIds.get(n.qualifiedName);
        if (!id) continue;
        s.topLevel.set(n.name, id);
        if (n.kind === "class") s.classes.set(n.name, { id, kind: "class", name: n.name, qualifiedName: n.qualifiedName, language: "python", anchor: { path: file.relPath, startLine: n.startLine, endLine: n.endLine }, parentId: file.fileNodeId, isWall: false, isOwnCode: true, meta: n.meta } as GraphNode);
      }
    }
    this.scopes.set(file.relPath, s);
    void ctx;
    return s;
  }

  // ---------- emit ----------
  private emit(ctx: ResolveContext, e: { kind: GraphEdge["kind"]; sourceId: string; targetId: string | null; rawTarget: string | null; confidence: Confidence; authority: GraphEdge["authority"]; reason: string | null; path: string; line: number; conditional: boolean; meta?: Record<string, unknown> | undefined }): void {
    if (e.confidence === "unknown" && !e.rawTarget) e.rawTarget = "?";
    if (e.confidence !== "unknown" && !e.targetId) { e.confidence = "unknown"; e.reason = e.reason ?? "target missing"; }
    if (e.confidence === "unknown") e.targetId = null;
    const edge: GraphEdge = { id: edgeId(e.kind, e.sourceId, e.targetId, e.rawTarget, e.path, e.line), kind: e.kind, sourceId: e.sourceId, targetId: e.targetId, rawTarget: e.rawTarget,
      confidence: e.confidence, authority: e.authority, reason: e.reason, anchor: { path: e.path, startLine: e.line, endLine: e.line }, conditional: e.conditional };
    if (e.meta) edge.meta = e.meta;
    ctx.store.insertEdge(edge);
    this.stats.edges++; this.stats[e.confidence]++;
  }
}

// ---------- helpers ----------
/** `pkg/name.py`, or the stub `pkg/name.pyi` when only a stub exists (a compiled extension such as Pillow's _imaging). */
function submoduleFile(base: string, ctx: ResolveContext): string | null {
  if (ctx.filePaths.has(`${base}.py`)) return `${base}.py`;
  if (ctx.filePaths.has(`${base}.pyi`)) return `${base}.pyi`;
  return null;
}
function dirname(p: string): string { const i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i); }
function join(a: string, b: string): string { return a === "" ? b : `${a}/${b}`; }
function folderId(dir: string): string { return nodeIdForFolder(dir); }
import { folderNodeId as nodeIdForFolder } from "../graph/build.js";
function weakest(a: Confidence, b: Confidence): Confidence { const r = { certain: 2, probable: 1, unknown: 0 }; return r[a] <= r[b] ? a : b; }
function aliasFor(aliases: Record<string, string>, original: string): string { for (const [a, o] of Object.entries(aliases)) if (o === original) return a; return original; }
function describeImport(imp: RawImport): string {
  const mod = `${".".repeat(imp.relativeLevel)}${imp.module}`;
  if (imp.style === "star") return `from ${mod} import *`;
  if (imp.names) return `from ${mod} import ${imp.names.join(", ")}`;
  return `import ${mod}`;
}
function stripGeneric(t: string): string { return t.replace(/^Optional\[(.*)\]$/, "$1").replace(/^["']|["']$/g, "").split("[")[0]!.trim(); }
function dynamicReason(ref: RawReference): string {
  if (ref.target.startsWith("getattr")) return "dynamic attribute access with getattr; the target is decided at runtime";
  if (ref.target.includes("[...]")) return "the callee is taken from a container by index or key";
  if (ref.target.includes("(...)")) return "the callee is the result of another call";
  return `the target '${ref.target}' is computed at runtime`;
}
function notePackage(ctx: ResolveContext, wallId: string, pkg: string): void {
  const n = ctx.store.getNode(wallId); if (!n) return;
  const pk = ((n.meta?.packages as string[] | undefined) ?? []);
  if (!pk.includes(pkg)) { pk.push(pkg); pk.sort(); n.meta = { ...(n.meta ?? {}), packages: pk }; ctx.store.insertNode(n); }
}
