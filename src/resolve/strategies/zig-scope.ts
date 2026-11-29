import type { LocalNode, RawReference } from "../../adapters/contract.js";
import type { FileInfo, Res } from "../generic.js";
import type { ScopeApi, ScopeExtension } from "./index.js";

/**
 * Zig name lookup on top of the default rules (registered through rustScope for the "module-path" strategy):
 *  - receivers: `self: *Self` with `const Self = @This()` (or the container's own name) inside a method of that
 *    container. A call on the first parameter when the container defines the method is certain (Zig dispatches
 *    struct methods statically; this is the product's receiver rule); other parameters of that type are probable.
 *  - locals bound once to `Type.f(…)` / `mod.f(…)` (meta.initCalls) are typed by the callee's declared return type.
 *  - typed members get Zig wording (no subclasses: what could make it wrong is a shadowing declaration or a
 *    comptime-chosen type).
 * Everything else falls through to the default rules.
 */

type Hit = { file: string; node: LocalNode; fi: FileInfo };

/** A container or function named `path` ("Vec", "vec.Vec", "Vec.init", "vec.dot") as seen from `fi`. */
function lookup(path: string[], fi: FileInfo, api: ScopeApi): Hit | null {
  let cur: Hit | null = null;
  const head = path[0]!;
  const top = fi.top.get(head);
  if (top) cur = { file: fi.rec.relPath, node: top, fi };
  else {
    const b = fi.bindings.get(head);
    if (!b || b.target.kind !== "file") return null;
    const tfi = api.info(b.target.relPath); if (!tfi) return null;
    if (b.member) { const n = tfi.top.get(b.member); if (!n) return null; cur = { file: b.target.relPath, node: n, fi: tfi }; }
    else {
      if (path.length < 2) return null;
      const n = tfi.top.get(path[1]!); if (!n) return null;
      cur = { file: b.target.relPath, node: n, fi: tfi };
      path = path.slice(1);
    }
  }
  for (const seg of path.slice(1)) {
    if (!cur || cur.node.kind !== "class") return null;
    const n: LocalNode | undefined = cur.fi.nodes.get(`${cur.node.qualifiedName}.${seg}`);
    if (!n) return null;
    cur = { ...cur, node: n };
  }
  return cur;
}

/** The container class enclosing a unit, if any. */
function enclosing(fi: FileInfo, qn: string): LocalNode | null {
  const parts = qn.split(".");
  for (let i = parts.length - 1; i >= 1; i--) { const n = fi.nodes.get(parts.slice(0, i).join(".")); if (n?.kind === "class") return n; }
  return null;
}

const isSelf = (type: string, cls: LocalNode | null) => !!cls && (type === cls.name || type === "@This()" || ((cls.meta?.selfAliases as string[] | undefined) ?? []).includes(type));

function member(cls: Hit, name: string): LocalNode | null {
  const n = cls.fi.nodes.get(`${cls.node.qualifiedName}.${name}`);
  return n && (n.kind === "method" || n.kind === "function") ? n : null;
}

function typed(typeName: string, m: string, what: string, fi: FileInfo, api: ScopeApi, cls0: LocalNode | null): Res | null {
  if (api.spec.builtinTypes.has(typeName)) return { kind: "builtin" };
  const cls = isSelf(typeName, cls0) ? { file: fi.rec.relPath, node: cls0!, fi } : lookup(typeName.split("."), fi, api);
  if (!cls || cls.node.kind !== "class") return null;
  const t = member(cls, m);
  if (!t) return null;
  return { kind: "node", file: cls.file, node: t, confidence: "probable", authority: "static-inference",
    reason: `resolved through the declared type ${cls.node.name} of ${what}; Zig dispatches struct methods statically, but Skein does not type-check, so a shadowing declaration or a comptime-chosen type could make this wrong` };
}

export const zigScope: ScopeExtension = {
  resolve(ref: RawReference, fi: FileInfo, _ctx, api): Res | null {
    if (!ref.localHead || ref.dynamic || ref.receiver) return null;
    const parts = ref.target.split(".");
    if (parts.length !== 2) return null;
    const [head, m] = [parts[0]!, parts[1]!];
    const unit = fi.nodes.get(ref.fromQualifiedName);
    const cls = enclosing(fi, ref.fromQualifiedName);
    const type = ((unit?.meta?.types as Record<string, string> | undefined) ?? {})[head];
    if (type) {
      if (isSelf(type, cls)) {
        const own = member({ file: fi.rec.relPath, node: cls!, fi }, m);
        const params = (unit?.meta?.params as string[] | undefined) ?? [];
        if (own && params[0] === head && unit?.kind === "method") return { kind: "node", file: fi.rec.relPath, node: own, confidence: "certain", authority: "static-syntax", reason: null };
      }
      return typed(type, m, `'${head}'`, fi, api, cls);
    }
    const init = (unit?.meta?.initCalls as Record<string, string> | undefined)?.[head];
    if (!init) return null;
    const callee = lookup(init.slice(5).split("."), fi, api);
    if (!callee || (callee.node.kind !== "function" && callee.node.kind !== "method")) return null;
    const ret = callee.node.meta?.returns as string | undefined;
    if (!ret) return null;
    const ccls = enclosing(callee.fi, callee.node.qualifiedName);
    const r = typed(ret, m, `'${head}' (bound to ${init.slice(5)}(…), declared to return ${isSelf(ret, ccls) ? ccls!.name : ret})`, callee.fi, api, ccls);
    return r;
  },
  typedMember(typeName, m, what, fi, _ctx, api) { return typed(typeName, m, what, fi, api, null); },
};
