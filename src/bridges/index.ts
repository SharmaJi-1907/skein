import type { StatementSync } from "node:sqlite";
import type { GraphStore } from "../graph/store.js";
import type { FileRecord } from "../resolve/types.js";
import type { RawArg, RawReference } from "../adapters/contract.js";
import { edgeId } from "../domain/ids.js";
import type { GraphEdge } from "../domain/kinds.js";
import { CATALOG, CLASS_PREFIXES, MOUNTS, ROUTER_CTORS, type ArgPos, type BridgeKind, type CatalogRow } from "./catalog.js";
import { configSides, curlSides, executableSources, launchNodes, lineIndex, nextRoute, rosPackages, tableSides, type TextSide } from "./text.js";
import { namedFiles } from "./names.js";
import { rosLinks, rosParameters, type ParamValue } from "./ros.js";

export type { BridgeKind } from "./catalog.js";

/**
 * Bridge detection (D7, plan §7). A bridge is a real dependency with no symbol reference in the source: an HTTP call whose
 * path matches a declared route, a ROS/MQTT publisher whose topic a subscriber uses. The call shapes live in catalog.ts.
 * Matched on literal identifiers only (a constant bound once to a literal in the same file counts as literal). Always
 * `probable`, authority `identifier-match`, never `certain` (D20). Identifiers built at runtime are never matched; they are
 * returned as `dynamic` so the facts can list what could not be checked.
 */

export interface Side {
  kind: BridgeKind; role: "provider" | "consumer"; identifier: string; method: string | null; unitId: string; file: string; line: number; unit: string;
  framework: string;
  /** HTTP route whose prefix could not be proven: never matched; the reason says what is missing. */
  partial?: string;
  /** Extra words for the reason (constant used, convention relied on). */
  note?: string;
  /** Topic family bus (mqtt, ros, kafka, amqp, redis, nats, socketio): sides match only on the same bus. */
  bus?: string;
  /** ASP.NET Core routes are case-insensitive. */
  ci?: boolean;
  /** HTTP consumer: the literal host of an absolute URL (lower case, no port) and the URL as written (scheme://authority/path). */
  host?: string; url?: string;
  /** HTTP consumer whose literal host is neither local nor defined in the project's configuration: never matched (bug 10). */
  outbound?: string;
}
export interface DynamicIdentifier { kind: BridgeKind; role: "provider" | "consumer"; framework: string; text: string; file: string; line: number; unit: string }

export interface BridgeStats {
  edges: number; /** HTTP calls whose path matched several routes: stored as unknown bridges. */ ambiguous: number; providers: number; consumers: number;
  unmatchedProviders: Side[]; matchedProviders: Side[]; unmatchedConsumers: Side[]; dynamic: DynamicIdentifier[];
}

const VERBS = new Set(["get", "post", "put", "delete", "patch", "head", "options"]);
const TEST_CLIENT_PARAMS = new Set(["client", "test_client", "api_client", "admin_client", "async_client", "app_client"]);

export function detectBridges(store: GraphStore, files: Map<string, FileRecord>, texts?: Map<string, string>): BridgeStats {
  const ctx = new Ctx(store, files, texts ?? new Map());
  const sides: Side[] = [];
  const dynamic: DynamicIdentifier[] = [];
  const routes = new RouteComposer(ctx);
  const params = new Map<string, (written: string) => ParamValue | null>();
  const parameter = (f: FileRecord, written: string) => { let p = params.get(f.relPath); if (!p) params.set(f.relPath, p = rosParameters(f.relPath, ctx.texts.get(f.relPath) ?? "")); return p(written); };
  for (const f of files.values()) {
    const imports = ctx.importMap(f);
    for (const ref of f.result.references) {
      if (ref.kind !== "call" && ref.kind !== "decorate") continue;
      if (ref.form === "value" || ref.form === "jsx") continue;
      // Rows whose library is proven by the call itself (import of its head, receiver constructor) win over rows proven only
      // by an import elsewhere in the file: a file importing both paho and redis calls `r.publish` on whichever made `r`.
      let pick: { row: CatalogRow; proof: true | string } | null = null;
      for (const row of CATALOG) {
        if (row.ref !== ref.kind || !row.languages.includes(f.language) || !row.target.test(ref.target)) continue;
        if (row.pathFilter && !row.pathFilter.test(f.relPath)) continue;
        if (row.minArgs && ref.args && ref.args.length < row.minArgs) continue;
        const proof = proves(row, ref, f, imports, ctx);
        if (!proof) continue;
        if (proof === true) { pick = { row, proof }; break; }
        pick ??= { row, proof };
      }
      if (!pick) continue;
      const { row, proof } = pick;
      // Django `path("blog/", include("blog.urls"))` mounts another urls module (prefix composition); it is not a route
      if (row.framework === "django" && ref.args?.some((a) => (a.call && /(^|\.)include$/.test(a.call.callee)) || /\.urls$/.test(a.name ?? ""))) continue;
      // Spring @RequestMapping / ASP.NET [Route] / JAX-RS @Path on a class is the class prefix, not a route
      if (row.classPrefix && f.result.nodes.some((n) => n.kind === "class" && n.qualifiedName === ref.fromQualifiedName)) continue;
      // AMQP: only a publish to the default exchange names the queue it lands in
      if (row.defaultExchange) { const ex = argAt(ref, row.defaultExchange); if (!ex || ex.str !== "") continue; }
      const unitId = ctx.unitNode(f, ref.fromQualifiedName);
      const base = { unitId, file: f.relPath, line: ref.line, unit: ref.fromQualifiedName, framework: row.framework, role: row.role, kind: row.kind };
      const listed = row.kind === "http" && row.role === "provider" && ref.args ? (row.ident ?? []).map((p) => argAt(ref, p)).find(Boolean)?.list : undefined;
      const ids: { value?: string; dyn?: string; note?: string }[] = listed ? listed.map((value) => ({ value }))
        : row.identAll && ref.args ? allIdentifiers(row, ref)
        : row.method === "sibling" ? [siblingPath(ref, f)]
        : [identifierOf(row, ref, f, ctx)];
      for (let id of ids) {
        if (id.dyn !== undefined && row.kind === "ros") id = parameter(f, id.dyn.endsWith("(...)") ? (ctx.linesOf(f.relPath) ?? []).slice(ref.line - 1, ref.line + 3).join(" ") : id.dyn) ?? id;
        if (id.dyn !== undefined) { dynamic.push({ kind: row.kind, role: row.role, framework: row.framework, text: id.dyn, file: f.relPath, line: ref.line, unit: ref.fromQualifiedName }); continue; }
        if (id.value === undefined) continue;
        if (row.exclude?.test(id.value)) continue;
        const notes = [proof === true ? null : proof, id.note].filter(Boolean).join("; ") || undefined;
        if (row.kind === "http") {
          const handler = handlerUnit(row, ref, f, ctx);
          const side: Side = { ...base, unitId: handler?.id ?? unitId, unit: handler?.qn ?? ref.fromQualifiedName, identifier: "", method: httpMethod(row, ref) };
          if (notes) side.note = notes;
          let raw = id.value;
          const mp = raw.match(/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+(\/.*)$/); // Go 1.22 ServeMux "GET /items/{id}"
          if (mp) { side.method = mp[1]!; raw = mp[2]!; }
          if (row.framework.startsWith("asp.net")) side.ci = true;
          if (row.role === "provider") {
            for (const full of routes.compose(row, ref, f, raw)) sides.push({ ...side, identifier: normPath(full.path), ...(full.partial ? { partial: full.partial } : {}) });
          } else {
            const p = pathOf(raw) ?? (row.relative && /^[\w.{}-]+(\/[^\s]*)?$/.test(raw) ? "/" + raw : null); if (p === null) continue;
            sides.push({ ...side, identifier: normPath(p), ...hostOf(raw, normPath(p)) });
          }
        } else {
          if (!topicLike(id.value, row, proof)) continue;
          const handler = row.role === "consumer" || row.service ? handlerUnit(row, ref, f, ctx) : null;
          const side: Side = { ...base, unitId: handler?.id ?? unitId, unit: handler?.qn ?? ref.fromQualifiedName, identifier: id.value, method: row.service ? "service" : "topic", bus: row.bus ?? (row.kind === "ros" ? "ros" : "mqtt") };
          if (notes) side.note = notes;
          sides.push(side);
        }
      }
    }
  }
  textSides(ctx, sides, dynamic);
  applyRemaps(ctx, sides);
  markOutbound(ctx, sides);
  const stats = link(store, sides, dynamic);
  linkLaunches(ctx, stats);
  return stats;
}

/** Launch files, manifests, container files and web pages: the programs and files of this project that they name (ros.ts, names.ts). */
function linkLaunches(ctx: Ctx, stats: BridgeStats): void {
  const { store } = ctx; const unit = (file: string, func: string | null, cls?: string): string | undefined => {
    const units = ctx.files.get(file)?.unitIds; const c = cls === undefined ? undefined : [...(units ?? [])].find(([qn]) => qn.split(/::|\./).pop() === cls)?.[1];
    return c ?? (func ? units?.get(func) : undefined) ?? (func ? undefined : units?.get("main")) ?? store.fileNode(file)?.id;
  };
  const seen = new Set<string>();
  store.transaction(() => {
    for (const l of [...rosLinks(ctx.texts), ...namedFiles(ctx.texts)]) {
      const source = store.unitAt(l.from, l.line)?.id ?? store.fileNode(l.from)?.id; if (!source) continue;
      const one = l.to.length === 1 ? l.to[0]! : null; const target = one ? (l.how === "uses" ? store.fileNode(one.file)?.id : unit(one.file, one.func, one.cls)) : null; if (one && (!target || target === source)) continue;
      const id = edgeId("bridges_to", source, target ?? null, l.raw, l.from, l.line); if (seen.has(id)) continue; seen.add(id);
      store.insertEdge({ id, kind: "bridges_to", sourceId: source, targetId: target ?? null, rawTarget: l.raw, confidence: one ? "probable" : "unknown", authority: "identifier-match",
        reason: one ? l.reason : `${l.reason}; ${l.to.length} files fit (${l.to.slice(0, 5).map((t) => t.file).join(", ")}) and the name alone cannot tell which one`,
        anchor: { path: l.from, startLine: l.line, endLine: l.line }, conditional: false, meta: { bridge: "launch", how: l.how, identifier: l.raw, ...(one ? { providerFile: one.file } : { candidates: l.to.length }) } });
      if (one) stats.edges++; else stats.ambiguous++;
    }
  });
}

/** JAX-RS: the HTTP method annotation's sibling `@Path` on the same method is the route ("" when none: the class path). */
function siblingPath(ref: RawReference, f: FileRecord): { value?: string; dyn?: string; note?: string } {
  const p = f.result.references.find((r) => r.kind === "decorate" && r.target === "Path" && r.fromQualifiedName === ref.fromQualifiedName);
  if (!p) return { value: "" };
  const a = p.args?.[0];
  return a?.str !== undefined ? { value: a.str } : p.literalArgs?.[0] !== undefined ? { value: p.literalArgs[0] } : {};
}

/** `subscribe(["a", "b"])`, `KafkaConsumer("a", "b", group_id=...)`: every literal topic is one side. */
function allIdentifiers(row: CatalogRow, ref: RawReference): { value?: string; dyn?: string; note?: string }[] {
  const out: { value?: string; dyn?: string; note?: string }[] = [];
  const pool = ref.args!.filter((a) => a.key === undefined || (row.ident ?? []).some((p) => p.key === a.key));
  for (const a of pool) {
    if (a.str !== undefined) out.push({ value: a.str });
    else if (a.list) for (const x of a.list) out.push({ value: x });
    else if (a.constStr !== undefined) out.push({ value: a.constStr });
    else if (a.dyn !== undefined) out.push({ dyn: a.dyn });
    if (out.length && a.key === undefined && a.str === undefined && !a.list && a.constStr === undefined) break;
  }
  return out;
}

/**
 * ROS launch remappings: a node started with `<remap from="image" to="/camera/image_raw"/>` uses the remapped name. Its
 * sides gain a second side with the new name (the original stays: the same executable may be started without the launch
 * file). Only literal remappings of nodes whose executable maps to source files in this project.
 */
function applyRemaps(ctx: Ctx, sides: Side[]): void {
  const norm = (t: string) => t.replace(/^\/+/, ""); const packages = rosPackages(ctx.texts);
  for (const [file, text] of ctx.texts) {
    if (!/launch/.test(file)) continue;
    for (const n of launchNodes(file, text)) {
      if (!n.remaps.length) continue;
      const srcs = new Set(executableSources(n.pkg, n.exec, ctx.texts, packages)); if (!srcs.size) continue;
      for (const s of [...sides]) {
        if (s.kind !== "ros" || !srcs.has(s.file)) continue;
        for (const [from, to] of n.remaps) if (norm(s.identifier) === norm(from)) {
          sides.push({ ...s, identifier: to.startsWith("/") || !s.identifier.startsWith("/") ? to : "/" + to, note: [s.note, `remapped from '${s.identifier}' by ${n.file}:${n.line}`].filter(Boolean).join("; ") });
        }
      }
    }
  }
}

/** Sides read from file text (text.ts): configuration keys, tables, Next.js file routes, curl. Attributed to the unit containing the line. */
function textSides(ctx: Ctx, sides: Side[], dynamic: DynamicIdentifier[]): void {
  const unitFor = (file: string, line: number): { id: string; qn: string } | null => {
    let n = ctx.store.unitAt(file, line);
    // Django `class Meta: db_table = ...` sits in a nested class: the model is its parent
    if (n && n.kind === "class" && n.name === "Meta" && n.parentId) { const p = ctx.store.getNode(n.parentId); if (p && p.kind === "class") n = p; }
    return n ? { id: n.id, qn: n.kind === "file" ? "<file>" : n.qualifiedName } : null;
  };
  // JPQL/HQL (`SELECT p FROM PetType p` in a JPA @Query) names entity classes, not tables: a JVM "table" that is a class of the project is skipped
  const classNames = new Set<string>();
  for (const f of ctx.files.values()) if (f.language === "java" || f.language === "kotlin" || f.language === "scala") for (const n of f.result.nodes) if (n.kind === "class") classNames.add(n.name);
  const add = (t: TextSide) => {
    if (t.kind === "db" && t.role === "consumer" && classNames.has(t.identifier) && /\.(java|kt|kts|scala)$/.test(t.file)) return;
    const u = t.unitQn ? (() => { const f = ctx.files.get(t.file); const id = f?.unitIds.get(t.unitQn!); return id ? { id, qn: t.unitQn! } : null; })() ?? unitFor(t.file, t.line) : unitFor(t.file, t.line);
    if (!u) return;
    const side: Side = { kind: t.kind, role: t.role, identifier: t.kind === "http" ? normPath(t.identifier) : t.identifier, method: t.method ?? null, unitId: u.id, file: t.file, line: t.line, unit: u.qn, framework: t.framework };
    if (t.note) side.note = t.note;
    if (t.kind === "http" && t.url) Object.assign(side, hostOf(t.url, side.identifier));
    sides.push(side);
  };
  for (const [file, text] of ctx.texts) {
    if (text.length > 2_000_000) continue;
    for (const r of [configSides(file, text), tableSides(file, text), curlSides(file, text)]) {
      for (const t of r.sides) add(t);
      for (const d of r.dynamic) dynamic.push({ kind: d.kind, role: d.role, framework: d.framework, text: d.text, file: d.file, line: d.line, unit: unitFor(d.file, d.line)?.qn ?? "<file>" });
    }
  }
  // Next.js: the file path is the route. App router: exported GET/POST/... functions; pages/api: the default export.
  for (const f of ctx.files.values()) {
    if (f.language !== "javascript" && f.language !== "typescript") continue;
    const r = nextRoute(f.relPath); if (!r) continue;
    if (r.router === "app") {
      for (const n of f.result.nodes) if (n.parentQualifiedName === null && /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/.test(n.name))
        add({ kind: "http", role: "provider", identifier: r.route, file: f.relPath, line: n.startLine, framework: "Next.js app router", method: n.name, unitQn: n.qualifiedName });
    } else {
      const d = f.result.nodes.find((n) => (n.meta?.exportedAs as string[] | undefined)?.includes("default"));
      add({ kind: "http", role: "provider", identifier: r.route, file: f.relPath, line: d?.startLine ?? 1, framework: "Next.js pages/api", method: null, ...(d ? { unitQn: d.qualifiedName } : {}) });
    }
  }
}

// ------------------------------------------------------------------ matching and edges

function link(store: GraphStore, sides: Side[], dynamic: DynamicIdentifier[]): BridgeStats {
  const providers = sides.filter((s) => s.role === "provider"); const consumers = sides.filter((s) => s.role === "consumer");
  const matchedP = new Set<Side>(); const matchedC = new Set<Side>();
  let edges = 0; let ambiguous = 0;
  store.transaction(() => {
    const seen = new Set<string>();
    for (const c of consumers) {
      let hits = providers.filter((p) => p.unitId !== c.unitId && matches(p, c));
      // a route written out literally wins over parameterised ones it also matches (`/owners/new` over `/owners/{id}`): the
      // rule of Spring, ASP.NET, Werkzeug and Starlette path matching, and the declared order of most others
      let preferred = 0;
      if (c.kind === "http" && hits.length > 1) {
        const exact = hits.filter((p) => p.identifier === c.identifier && !/[{<:]/.test(p.identifier));
        if (exact.length && new Set(exact.map((p) => p.unitId)).size === 1) { preferred = hits.length - exact.length; hits = exact; }
      }
      // An HTTP request reaches exactly one handler. When the literal path matches routes in several places the identifier
      // cannot say which one, so the link is unknown with the candidates named, never one probable edge per candidate (D8).
      // A table is defined once; a definition in several files (two schemas, a model and a migration) is equally ambiguous.
      // A ROS service call is answered by one server: several servers of the same name in the project are equally ambiguous.
      const oneTarget = c.kind === "http" || c.kind === "db" || (c.kind === "ros" && c.method === "service");
      if (oneTarget && new Set(hits.map((p) => c.kind === "db" ? p.file : p.unitId)).size > 1) {
        for (const p of hits) matchedP.add(p);
        matchedC.add(c);
        const where = hits.slice(0, 5).map((p) => `${p.file}:${p.line}`).join(", ") + (hits.length > 5 ? `, and ${hits.length - 5} more` : "");
        store.insertEdge({ id: edgeId("bridges_to", c.unitId, null, c.identifier, c.file, c.line), kind: "bridges_to", sourceId: c.unitId, targetId: null, rawTarget: c.identifier,
          confidence: "unknown", authority: "identifier-match", reason: c.kind === "ros" ? `service '${c.identifier}' is served in ${hits.length} places in the project (${where}); the name alone cannot tell which server answers this call` : c.kind === "http" ? `URL path '${c.identifier}' matches ${hits.length} routes declared in the project (${where}); the path alone cannot tell which one handles this call`
            : `table '${c.identifier}' is defined in ${new Set(hits.map((p) => p.file)).size} places (${where}); the name alone cannot tell which definition this code uses`,
          anchor: { path: c.file, startLine: c.line, endLine: c.line }, conditional: false, meta: { bridge: c.kind, identifier: c.identifier, method: c.method ?? undefined, candidates: hits.length, framework: c.framework } });
        ambiguous++;
        continue;
      }
      for (const p of hits) {
        matchedP.add(p); matchedC.add(c);
        const key = `${c.unitId}|${p.unitId}|${c.identifier}|${c.file}|${c.line}`;
        if (seen.has(key)) continue; seen.add(key);
        const what = p.kind === "ros" ? (p.method === "service" ? "service" : "topic") : BUS_WORD[p.bus ?? ""] ?? "queue or topic";
        let reason = p.kind === "http" ? `URL path '${c.identifier}' matches the route '${p.identifier}' declared at ${p.file}:${p.line}`
          : p.kind === "config" ? `configuration key '${c.identifier}' is read at ${c.file}:${c.line} and defined at ${p.file}:${p.line} (${p.framework})`
          : p.kind === "db" ? `table '${c.identifier}' is used at ${c.file}:${c.line} and defined at ${p.file}:${p.line} (${p.framework})`
          : `${what} '${c.identifier}' is ${p.method === "service" ? "served" : "published"} at ${p.file}:${p.line} and ${p.method === "service" ? "called" : "consumed"} at ${c.file}:${c.line}`;
        const notes = [p.note, c.note, p.bus === "ros" && p.identifier !== c.identifier ? `'${p.identifier}' and '${c.identifier}' are one name unless a program is started in a namespace` : null, preferred ? `the literal route is preferred over ${preferred} parameterised route(s) that also match` : null].filter(Boolean);
        if (notes.length) reason += ` (${notes.join("; ")})`;
        // Direction: from the side that depends to the side it depends on. HTTP: caller → route handler.
        // ROS/queue: subscriber depends on publisher (data flows publisher → subscriber), so consumer → provider.
        const e: GraphEdge = { id: edgeId("bridges_to", c.unitId, p.unitId, c.identifier, c.file, c.line), kind: "bridges_to", sourceId: c.unitId, targetId: p.unitId, rawTarget: c.identifier,
          confidence: "probable", authority: "identifier-match", reason, anchor: { path: c.file, startLine: c.line, endLine: c.line }, conditional: false,
          meta: { bridge: p.kind, ...(p.bus ? { bus: p.bus } : {}), identifier: c.identifier, method: c.method ?? p.method ?? undefined, providerFile: p.file, providerLine: p.line, framework: p.framework, consumerFramework: c.framework } };
        store.insertEdge(e); edges++;
      }
    }
  });
  return { edges, ambiguous, providers: providers.length, consumers: consumers.length, unmatchedProviders: providers.filter((p) => !matchedP.has(p)), matchedProviders: providers.filter((p) => matchedP.has(p)), unmatchedConsumers: consumers.filter((c) => !matchedC.has(c)), dynamic };
}

/** ROS and MQTT/queue sides are both topic buses; `subscribe` and `publish` names are shared between them, so the topic family matches across the two labels. */
function sameFamily(a: BridgeKind, b: BridgeKind): boolean { return a === b || ((a === "ros" || a === "queue") && (b === "ros" || b === "queue")); }

/** Does consumer side `c` reach provider side `p`? Exported for the matcher's tests. */
export function matches(p: Side, c: Side): boolean {
  if (!sameFamily(p.kind, c.kind)) return false;
  if (p.kind === "http") {
    if (c.outbound) return false; // a third-party host is not this project's server, whatever its path
    if (p.partial) return false; // the unknown prefix would decide the match
    if (p.method && c.method && p.method !== c.method) return false;
    // A route made only of parameters (`/<lang>/<path:url>`, `/{id}`) matches almost any path: never matched by identifier.
    if (p.identifier !== "/" && !hasLiteralSegment(p.identifier)) return false;
    if (p.identifier.length > MAX_IDENT || c.identifier.length > MAX_IDENT) return false; // never a real route; bounds the matcher's work
    const pat = routePattern(p.identifier);
    return pat !== null && patternMatch(pat, c.identifier, !!p.ci);
  }
  if (p.kind === "config" || p.kind === "db") return p.kind === c.kind && sameTable(p.identifier, c.identifier);
  // topic family: same bus; services only match services; exact (EC-75, case-sensitive) or by the bus's wildcard syntax
  if ((p.bus ?? "mqtt") !== (c.bus ?? "mqtt")) return false;
  const pm = p.method ?? "topic", cm = c.method ?? "topic";
  if ((pm === "service") !== (cm === "service")) return false;
  if (p.identifier === c.identifier) return true;
  if (p.identifier.length > MAX_IDENT || c.identifier.length > MAX_IDENT) return false;
  if (c.bus === "mqtt" || c.bus === undefined) { const pat = mqttPattern(c.identifier); return pat !== null && patternMatch(pat, p.identifier, false); }
  // ROS: `cmd_vel` is `/cmd_vel` for a program started without a namespace; `~/x` belongs to one program only
  if (c.bus === "ros") return !/^~/.test(p.identifier) && !/^~/.test(c.identifier) && p.identifier.startsWith("/") !== c.identifier.startsWith("/") && p.identifier.replace(/^\//, "") === c.identifier.replace(/^\//, "");
  if (c.bus === "nats") return natsMatch(c.identifier, p.identifier);
  if (c.bus === "redis" && /[*?]/.test(c.identifier)) return patternMatch(globPattern(c.identifier), p.identifier, false);
  return false;
}

// ------------------------------------------------------------------ linear-time identifier patterns
//
// Routes and topic wildcards used to be compiled to regular expressions (`<path:x>` → `.+`, `*` → `.*`, `+` → `[^/]+`).
// Several such wildcards in one pattern backtrack exponentially (or as a high power of the length) on a path that almost
// matches, and both the pattern and the path are text of the analysed project. The same patterns are now matched by a
// Thompson NFA simulation, O(pattern × subject) whatever the input, with exactly the regular expressions' semantics.

/** Routes, channels and topics longer than this are never matched by pattern (no real one comes close). */
const MAX_IDENT = 2048;
/** Pattern element: a UTF-16 code unit (≥ 0) or a class: one char other than "/" (`[^/]`), or any char but a line terminator (`.`). */
const SEG = -1, ANY = -2;
interface Pattern { code: Int32Array; star: Uint8Array; literal: boolean }

function compilePattern(elems: { c: number; star?: boolean }[]): Pattern {
  const code = new Int32Array(elems.length), star = new Uint8Array(elems.length);
  elems.forEach((e, i) => { code[i] = e.c; star[i] = e.star ? 1 : 0; });
  return { code, star, literal: elems.every((e) => e.c >= 0) };
}
/** One-or-more of a class, as the regex `X+` = `X X*`. */
const plus = (c: number) => [{ c }, { c, star: true }];
const lits = (s: string) => [...Array(s.length).keys()].map((i) => ({ c: s.charCodeAt(i) }));

/** Canonicalize of a non-unicode case-insensitive RegExp (ECMA-262): the upper case of a char, unless that is not one char or maps non-ASCII to ASCII. */
function canon(c: number): number {
  const u = String.fromCharCode(c).toUpperCase();
  if (u.length !== 1) return c;
  const uc = u.charCodeAt(0);
  return c >= 128 && uc < 128 ? c : uc;
}
function isLineTerminator(ch: number): boolean { return ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029; }
function accepts(code: number, ch: number, ci: boolean): boolean {
  if (code >= 0) return code === ch || (ci && canon(code) === canon(ch));
  return code === SEG ? ch !== 47 : !isLineTerminator(ch);
}

/** Does the whole subject match the pattern (anchored at both ends, like `^…$`)? O(|pattern| × |subject|). */
function patternMatch(p: Pattern, s: string, ci: boolean): boolean {
  const m = p.code.length;
  if (p.literal) {
    if (s.length !== m) return false;
    for (let i = 0; i < m; i++) if (!accepts(p.code[i]!, s.charCodeAt(i), ci)) return false;
    return true;
  }
  let cur = new Uint8Array(m + 1), nxt = new Uint8Array(m + 1);
  const closure = (a: Uint8Array) => { for (let j = 0; j < m; j++) if (a[j] && p.star[j]) a[j + 1] = 1; };
  cur[0] = 1; closure(cur);
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    nxt.fill(0); let alive = false;
    for (let j = 0; j < m; j++) {
      if (!cur[j] || !accepts(p.code[j]!, ch, ci)) continue;
      if (p.star[j]) nxt[j] = 1; else nxt[j + 1] = 1;
      alive = true;
    }
    if (!alive) return false;
    closure(nxt);
    const t = cur; cur = nxt; nxt = t;
  }
  return cur[m] === 1;
}

/**
 * Flask `<int:id>`, FastAPI `{id}`, Express/NestJS `:id`, Django `<slug>` all become one path segment (EC-68); Django
 * `<path:rest>` spans segments. The rewriting steps (and their order) are those of the former regular expression, applied
 * with placeholder characters:  for one segment (`[^/]+`),  for the rest of the path (`.+`).
 */
const routeCache = new Map<string, Pattern | null>();
function routePattern(route: string): Pattern | null {
  if (routeCache.has(route)) return routeCache.get(route)!;
  let r: Pattern | null = null;
  if (!/[]/.test(route)) {
    const s = route.replace(/\{[^}]*\}/g, "")   // {id}
      .replace(/<path:[^>]*>/g, "")              // Django <path:rest> spans segments
      .replace(/<[^>]*>/g, "")                   // <int:id>
      .replace(/:[A-Za-z_][\w]*/g, "");          // :id
    r = compilePattern([...s].flatMap((ch) => ch === "" ? plus(SEG) : ch === "" ? plus(ANY) : lits(ch)));
  }
  routeCache.set(route, r); return r;
}
/** MQTT: `+` is one level (`[^/]+`, wherever it is written), a final `#` the rest (`.*`); without either, the topic is literal. */
function mqttPattern(sub: string): Pattern | null {
  if (!/[+#]/.test(sub)) return null; // literal: only an equal topic matches, checked by the caller
  const elems: { c: number; star?: boolean }[] = [];
  for (let i = 0; i < sub.length; i++) {
    const ch = sub[i]!;
    if (ch === "+") elems.push(...plus(SEG));
    else if (ch === "#" && i === sub.length - 1) elems.push({ c: ANY, star: true });
    else elems.push({ c: sub.charCodeAt(i) });
  }
  return compilePattern(elems);
}
/** Redis PSUBSCRIBE glob: `*` any run, `?` one char; everything else literal (`[...]` and `\` are not interpreted). */
function globPattern(g: string): Pattern {
  return compilePattern([...Array(g.length).keys()].map((i) => g[i] === "*" ? { c: ANY, star: true } : g[i] === "?" ? { c: ANY } : { c: g.charCodeAt(i) }));
}
/** NATS subjects: `*` is exactly one non-empty token; `>` is one or more tokens and only valid as the last token. */
function natsMatch(sub: string, subject: string): boolean {
  const s = sub.split("."), t = subject.split(".");
  for (let i = 0; i < s.length; i++) {
    const tok = s[i]!;
    if (tok === ">") {
      if (i !== s.length - 1 || i >= t.length) return false;
      const rest = t.slice(i).join(".");
      return rest.length > 0 && ![...rest].some((ch) => isLineTerminator(ch.charCodeAt(0)));
    }
    if (i >= t.length) return false;
    if (tok === "*" ? t[i] === "" : tok !== t[i]) return false;
  }
  return s.length === t.length;
}
function hasLiteralSegment(route: string): boolean {
  return route.split("/").some((seg) => seg !== "" && !/^(\{[^}]*\}|<[^>]*>|:[A-Za-z_]\w*)$/.test(seg));
}
const BUS_WORD: Record<string, string> = { mqtt: "MQTT topic", kafka: "Kafka topic", amqp: "AMQP queue", redis: "Redis channel", "redis-stream": "Redis stream", nats: "NATS subject", socketio: "Socket.IO event" };
/** Tables match exactly (case-sensitive), or on the last part when only one side names a schema (`public.users` ↔ `users`). */
function sameTable(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.split(".").pop()!, lb = b.split(".").pop()!;
  return la === lb && (a.includes(".") !== b.includes("."));
}
export function normPath(p: string): string {
  let out = p.split("?")[0]!.split("#")[0]!.replace(/\/{2,}/g, "/");
  if (!out.startsWith("/")) out = "/" + out;
  if (out.length > 1) out = out.replace(/\/+$/, "");   // EC-69 trailing slash
  return out || "/";
}
// ------------------------------------------------------------------ hosts of absolute URLs (bug 10)

/**
 * The literal host of an absolute URL ("https://slack.com/api/x" -> slack.com). A host that is not a plain host name (a
 * template such as `{host}` or `${API}`) is configured at runtime and is not returned: such a call keeps matching by path.
 */
function hostOf(raw: string, path: string): { host?: string; url?: string } {
  const m = raw.match(/^((?:https?|wss?):)?\/\/(?:[^@/]*@)?([^/?#]+)/i);
  if (!m) return {};
  const authority = m[2]!;
  const host = authority.replace(/^\[([^\]]+)\](:\d+)?$/, "$1").replace(/:\d+$/, "").toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host) && !/^[0-9a-f:]+$/.test(host)) return {};
  return { host, url: `${m[1] ?? ""}//${authority}${path}` };
}

/** localhost, loopback, the unspecified address, *.local / *.internal / *.lan, and a bare single-label name (a compose service). */
export function isLocalHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0" || /^127\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (/\.(local|internal|lan)$/.test(host)) return true;
  return !host.includes(".") && !host.includes(":") && !/^\d+$/.test(host);
}

/** Files whose literal values configure the running project: env files, compose, Kubernetes/Helm, Docker and config formats. */
const CONFIG_FILE = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.env|Dockerfile[^/]*|[^/]*\.(ya?ml|toml|ini|cfg|conf|properties|json|hcl|tf|tfvars))$/i;
const CONFIG_DIR = /(^|\/)(k8s|kubernetes|helm|charts|deploy|deployment|manifests)\//i;
/** Settings modules: every literal in them is configuration (Django settings.py, config.js, application config). */
const SETTINGS_MODULE = /(^|\/)(settings|local_settings|config|configuration|conf)(\/[^/]*|[._-][^/]*)?\.(py|js|mjs|cjs|ts|rb|php|go|java|kt|exs?)$/i;
/** Package manifests and lock files name the project's own homepage and registries, not hosts the running code calls. */
const NOT_CONFIG = /(^|\/)(package(-lock)?\.json|composer\.(json|lock)|tsconfig[^/]*\.json|Cargo\.(toml|lock)|pyproject\.toml|Pipfile(\.lock)?|poetry\.lock|yarn\.lock|pnpm-lock\.yaml|[^/]*\.lock|go\.(mod|sum)|\.pre-commit-config\.yaml|\.github\/.*)$/i;
/** A source line that reads configuration with a literal default: `os.environ.get("X", "https://host")`, `process.env.X || "..."`. */
const CONFIG_DEFAULT = /\b(getenv|Getenv|environ\b|process\.env|ENV\[|ENV\.fetch|System\.getenv|env\(|config\(|getProperty\(|settings\.)/;
const URL_HOST = /\b(?:https?|wss?):\/\/(?:[^\s@/"'`]*@)?(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)/g;
const BARE_HOST_VALUE = /[=:]\s*["']?([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?::\d+)?["']?\s*,?\s*$/;

function projectHosts(texts: Map<string, string>): Set<string> {
  const hosts = new Set<string>();
  const addUrls = (s: string) => { for (const m of s.matchAll(URL_HOST)) hosts.add(m[1]!.replace(/^\[|\]$/g, "").toLowerCase()); };
  for (const [file, text] of texts) {
    if (text.length > 2_000_000 || NOT_CONFIG.test(file)) continue;
    if (CONFIG_FILE.test(file) || CONFIG_DIR.test(file) || SETTINGS_MODULE.test(file)) {
      for (const line of text.split("\n")) { addUrls(line); const b = line.match(BARE_HOST_VALUE); if (b) hosts.add(b[1]!.toLowerCase()); }
      continue;
    }
    if (!/:\/\//.test(text)) continue;
    for (const line of text.split("\n")) if (CONFIG_DEFAULT.test(line)) addUrls(line);
  }
  return hosts;
}

/**
 * An HTTP call to an absolute URL may reach this project's routes only when its host is local or is written as a value in the
 * project's configuration (env, compose, k8s, settings, a config default). Any other host is a third-party server: its call is
 * never matched by path (https://slack.com/api/api.test is not the project's /api/<slug>) and becomes an outbound exit point.
 */
function markOutbound(ctx: Ctx, sides: Side[]): void {
  let known: Set<string> | null = null;
  for (const s of sides) {
    if (s.kind !== "http" || s.role !== "consumer" || !s.host || isLocalHost(s.host)) continue;
    known ??= projectHosts(ctx.texts);
    if (!known.has(s.host)) s.outbound = s.host;
  }
}

/** Path of a URL literal: "/x" or "http(s)://host/x"; anything else (a relative word, a format string) is not a path. */
function pathOf(url: string): string | null {
  if (/\s/.test(url) || /%[sd]|\{\}/.test(url)) return null;
  if (url.startsWith("/")) return url.startsWith("//") ? (url.match(/^\/\/[^/]+(\/.*)?$/)?.[1] ?? "/") : url;
  const m = url.match(/^(?:https?|wss?):\/\/[^/]+(\/.*)?$/);
  return m ? (m[1] ?? "/") : null;
}
function topicLike(t: string, row: CatalogRow, proof: true | string): boolean {
  if (t.length === 0 || t.length > 200 || /\s/.test(t) || /%[sd]/.test(t)) return false;
  // generic publish/subscribe proven only by an import elsewhere in the file: the literal must also look like a topic
  if (row.topicShape && proof !== true && /file imports/.test(proof)) return /[/._\-+#]/.test(t);
  return true;
}

// ------------------------------------------------------------------ per-reference helpers

function httpMethod(row: CatalogRow, ref: RawReference): string | null {
  const listed = argAt(ref, { key: "methods" })?.list;
  if (listed && listed.length === 1) return listed[0]!.toUpperCase();
  if (listed && listed.length > 1) return null;
  const mk = argAt(ref, { key: "method" });
  if (mk?.name) { const v = mk.name.split(".").pop()!.toLowerCase(); if (VERBS.has(v)) return v.toUpperCase(); }
  if (row.method === "chain") { const m = ref.target.match(/\.(get|post|put|delete|patch|head|options)\(\.\.\.\)\.\w+$/); return m ? m[1]!.toUpperCase() : null; }
  if (row.method?.startsWith("arg:")) { const a = argAt(ref, { index: Number(row.method.slice(4)) }); const v = (a?.str ?? "").toLowerCase(); return VERBS.has(v) ? v.toUpperCase() : null; }
  if (row.method?.startsWith("argcall:")) { const c = argAt(ref, { index: Number(row.method.slice(8)) })?.call?.callee.split(/\.|::/).pop()?.toLowerCase(); return c && VERBS.has(c) ? c.toUpperCase() : null; }
  if (row.method === "sibling") return ref.target.toUpperCase(); // JAX-RS: the annotation is the method
  // fetch(url) is a GET unless its options name another method
  if (row.method === "fetch" && ref.args) {
    // the options object's `method` member; with a URL held in a variable, the first literal is not the URL (`fetch(url, { method: "POST" })`)
    const opt = argAt(ref, { index: 1 });
    if (opt?.entries) { const v = opt.entries.find((e) => e.key === "method"); if (!v) return "GET"; const m = v.str?.toLowerCase(); return m && VERBS.has(m) ? m.toUpperCase() : null; }
    if (opt === undefined) return "GET";
  }
  if (row.method === "fetch") { const v = (ref.literalArgs ?? []).slice(1).map((x) => x.toLowerCase()).find((x) => VERBS.has(x)); return (v ?? "get").toUpperCase(); }
  if (row.method === "name") {
    const last = ref.target.split(".").pop()!;
    const m = last.toLowerCase();
    if (VERBS.has(m)) return m.toUpperCase();
    // aiohttp add_get / add_post
    const added = m.match(/^add_(get|post|put|delete|patch|head|options)$/)?.[1];
    if (added) return added.toUpperCase();
    // GetMapping, HttpPost, getForObject, PostAsync, GetFromJsonAsync: the verb leads or follows a known affix
    const v = last.match(/^(?:Http)?(Get|Post|Put|Delete|Patch|Head|Options)(?:Mapping|Async|ForObject|ForEntity|ForLocation|FromJsonAsync|AsJsonAsync|StringAsync|ByteArrayAsync|StreamAsync)?$/i)?.[1] ?? last.match(/^(get|post|put|delete|patch)/)?.[1];
    return v ? v.toUpperCase() : null;
  }
  return null;
}

/** The argument at a position (index or keyword); negative index counts from the end. */
function argAt(ref: RawReference, pos: ArgPos): RawArg | undefined {
  const a = ref.args; if (!a) return undefined;
  if (pos.key !== undefined) { const k = a.find((x) => x.key === pos.key); if (k) return k; }
  if (pos.index === undefined) return undefined;
  const positional = a.filter((x) => x.key === undefined);
  return pos.index < 0 ? positional[positional.length + pos.index] : positional[pos.index];
}

function identifierOf(row: CatalogRow, ref: RawReference, f: FileRecord, ctx: Ctx): { value?: string; dyn?: string; note?: string } {
  if (row.identFirstStr) { const a = ref.args?.find((x) => x.key === undefined && x.str !== undefined)?.str ?? ref.literalArgs?.[0]; return a !== undefined ? { value: a } : {}; }
  const positions = row.ident ?? [];
  if (ref.args) {
    let found: RawArg | undefined;
    for (const p of positions) { found = argAt(ref, p); if (found) break; }
    // HTTP clients: `request("POST", url)` — the URL may be the second positional argument
    if (row.kind === "http" && row.role === "consumer" && found?.str !== undefined && pathOf(found.str) === null) { const second = argAt(ref, { index: 1 }); if (second?.str !== undefined || second?.dyn !== undefined) found = second; }
    if (!found) return positions.length || row.kind !== "http" ? {} : {};
    if (found.str !== undefined) return { value: found.str };
    if (found.constStr !== undefined) return { value: found.constStr, note: `'${found.name}' is the constant ${JSON.stringify(found.constStr)} at ${f.relPath}:${found.constLine}` };
    if (found.dyn !== undefined) return { dyn: found.dyn };
    if (found.name !== undefined) {
      const k = ctx.importedConstant(f, found.name);
      if (k) return { value: k.value, note: `'${found.name}' is the constant ${JSON.stringify(k.value)} at ${k.where}` };
      return { dyn: found.name };
    }
    if (found.call !== undefined) {
      // URI.create("http://..."), URI("..."), url.Parse("..."), new URL("..."): the URL literal inside a parser call
      if (/^(URI\.create|URI|URI\.parse|url\.Parse|URL|Uri|new Uri|java\.net\.URI\.create)$/.test(found.call.callee) && found.call.args[0]?.str !== undefined) return { value: found.call.args[0].str };
      return { dyn: `${found.call.callee}(...)` };
    }
    return {};
  }
  // adapters without `args` (generic tier, C): the literal must sit at the catalogued position in the source line
  const lits = ref.literalArgs ?? [];
  if (row.identLiteral) return lits.length ? { value: lits[0]! } : {};
  const idx = positions.find((p) => p.index !== undefined)?.index;
  if (idx !== undefined) {
    const fromText = ctx.argTextAt(f, ref, idx);
    // `@Post()` with no argument: the route is the controller's own path
    if (fromText === null) return row.role === "provider" && row.ref === "decorate" && lits.length === 0 ? { value: "" } : {};
    if (fromText.kind === "str") return { value: fromText.value };
    if (fromText.kind === "dyn") return { dyn: fromText.value };
    if (fromText.kind === "other") return {};
    const macro = ctx.macroString(fromText.value);
    if (macro) return { value: macro.value, note: `'${fromText.value}' is defined as ${JSON.stringify(macro.value)} at ${macro.where}` };
    return { dyn: fromText.value };
  }
  return lits.length ? { value: lits[0]! } : {};
}

/**
 * The line of the value reference for a handler named in a call's arguments. A call written over several lines
 * (`create_subscription(\n Msg,\n "odom",\n self.on_odom,\n 10)`) records the handler on its own line, not the call's:
 * take the first value reference with that text in the same unit at or after the call's line.
 */
function valueLine(f: FileRecord, ref: RawReference, name: string): number {
  let best = ref.line;
  let found = false;
  for (const r of f.result.references) {
    if (r.form !== "value" || r.target !== name || r.fromQualifiedName !== ref.fromQualifiedName || r.line < ref.line) continue;
    if (!found || r.line < best) { best = r.line; found = true; }
  }
  return best;
}

/** The unit a route or callback is attributed to: the decorated function, or the function passed as the handler. */
function handlerUnit(row: CatalogRow, ref: RawReference, f: FileRecord, ctx: Ctx): { id: string; qn: string } | null {
  if (row.handlerString) {
    // Rails `to: "users#show"` → UsersController#show; Laravel "UserController@show" (also `[UserController::class, "show"]`)
    const a = row.handlerString === "rails" ? argAt(ref, { key: "to" })?.str : argAt(ref, { index: 1 })?.str;
    const m = a?.match(row.handlerString === "rails" ? /^([\w/]+)#(\w+)$/ : /^\\?([\w\\]+)@(\w+)$/);
    if (!m) return null;
    const cls = row.handlerString === "rails" ? m[1]!.split("/").pop()!.split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join("") + "Controller" : m[1]!.split("\\").pop()!;
    const hits: { id: string; qn: string }[] = [];
    for (const g of ctx.files.values()) for (const n of g.result.nodes) if (n.name === m[2] && (n.qualifiedName.endsWith(`${cls}.${m[2]}`))) { const id = g.unitIds.get(n.qualifiedName); if (id) hits.push({ id, qn: n.qualifiedName }); }
    return hits.length === 1 ? hits[0]! : null;
  }
  // axum `.route("/x", get(handler))`: the handler is the argument of the method-router call
  if (!row.handler && row.method?.startsWith("argcall:") && ref.args) {
    const name = argAt(ref, { index: Number(row.method.slice(8)) })?.call?.args[0]?.name;
    if (name) return ctx.valueEdgeTarget(f, ref.fromQualifiedName, valueLine(f, ref, name), name) ?? (() => { const r = ctx.resolveDotted(f, name); return r ? ctx.nodeOf(r.file, r.qn) : null; })();
  }
  if (!row.handler || row.handler === "decorated") return null; // decorated: the reference's own unit is the handler
  if (ref.args) {
    const a = argAt(ref, row.handler);
    let name = a?.name;
    if (!name && a?.call) name = a.call.callee.replace(/\.as_view$/, ""); // Django class-based view: `Views.as_view()`
    if (!name) return null;
    const viaEdge = ctx.valueEdgeTarget(f, ref.fromQualifiedName, valueLine(f, ref, name), name);
    if (viaEdge) return viaEdge;
    const r = ctx.resolveDotted(f, name);
    return r ? ctx.nodeOf(r.file, r.qn) : null;
  }
  // generic tier: the function passed by name on the same line (the last one: Express middleware come first)
  const values = f.result.references.filter((r) => r.form === "value" && r.line === ref.line && r.fromQualifiedName === ref.fromQualifiedName);
  const last = values[values.length - 1];
  return last ? ctx.valueEdgeTarget(f, ref.fromQualifiedName, ref.line, last.target) : null;
}

/** Is the library proven for this reference? true (by name, import or receiver), a note (a weaker but stated reason), or null. */
function proves(row: CatalogRow, ref: RawReference, f: FileRecord, imports: Map<string, string>, ctx: Ctx): true | string | null {
  if (row.specific) return true;
  const pr = row.proof; if (!pr) return null;
  const parts = ref.target.split(".");
  const head = parts[0]!;
  const mod = imports.get(head);
  if (mod !== undefined && pr.modules.test(mod)) return true;
  if (ref.recvInit && pr.inits?.test(ref.recvInit)) {
    const im = imports.get(ref.recvInit.split(".")[0]!);
    if (im !== undefined && pr.modules.test(im)) return true;
    // the constructor is written with its library's own path (`reqwest.Client.new`, `\GuzzleHttp\Client`), or the file
    // requires the library (Ruby `require "faraday"` binds no name): the receiver is that library's client
    const head = ref.recvInit.replace(/^\\/, "").split(/[.\\]/)[0]!;
    if (im === undefined && (pr.modules.test(head) || [...imports.values()].some((x) => pr.modules.test(x)))) return true;
    if (f.language === "javascript" || f.language === "typescript") { if (im === undefined && /^(express|Router)$/.test(ref.recvInit)) return null; }
  }
  // a field whose declared type is the library's client (Angular `constructor(private http: HttpClient)`)
  if (ref.receiver === "self" && parts.length === 3 && pr.inits) {
    const cls = f.result.nodes.find((n) => n.kind === "class" && ref.fromQualifiedName.startsWith(n.qualifiedName + "."));
    const t = (cls?.meta?.fieldTypes as Record<string, string> | undefined)?.[parts[1]!];
    if (t && pr.inits.test(t)) { const im = imports.get(t); if (im === undefined || pr.modules.test(im)) return true; }
  }
  if (row.kind === "http" && row.role === "consumer" && f.language === "python") {
    // pytest-flask / pytest-django `client` fixture: a test function's `client` parameter is the framework's test client
    const fnName = ref.fromQualifiedName.split(".").pop() ?? "";
    if (parts.length === 2 && ref.localHead && TEST_CLIENT_PARAMS.has(head) && /^test/.test(fnName)) return `'${head}' is the pytest test-client fixture of ${fnName}`;
    if (parts.length === 3 && head === "self" && /client$/.test(parts[1]!) && [...imports.values()].some((m) => /^(django\.test|rest_framework\.test)(\.|$)/.test(m))) return "self.client of a Django test case";
  }
  if (pr.fileImport) {
    const m = [...imports.values()].find((x) => pr.modules.test(x));
    if (m) return `the file imports ${m}`;
  }
  return null;
}

// ------------------------------------------------------------------ HTTP prefix composition

interface Composed { path: string; partial?: string }
interface RouterInfo { isApp: boolean; isRouter: boolean; ownPrefix: string | null | undefined; framework: string }
interface Mount { parentFile: string; parentVar: string | null; prefix: string | null; replaces: boolean; where: string }

class RouteComposer {
  private routers = new Map<string, RouterInfo>();         // file#var → router facts
  private mounts = new Map<string, Mount[]>();             // file#var → where it is mounted
  private classPrefix = new Map<string, string | null>();  // file#Class → prefix
  private djangoMounts = new Map<string, Mount[]>();       // urls file → includes of it
  private djangoFiles = new Set<string>();
  private makerLines = new Map<string, Set<number>>();       // file\0var\0init → lines where the var is assigned by init(...)

  constructor(private ctx: Ctx) {
    for (const f of ctx.files.values()) {
      const globalsAt = new Map<number, string>();
      for (const n of f.result.nodes) if (n.kind === "global") globalsAt.set(n.startLine, n.name);
      for (const ref of f.result.references) {
        if (ref.kind === "decorate") {
          for (const cp of CLASS_PREFIXES) if (cp.languages.includes(f.language) && cp.target.test(ref.target)) {
            const lits = ref.literalArgs ?? [];
            this.classPrefix.set(`${f.relPath}#${ref.fromQualifiedName}`, ref.args ? (firstStr(ref, cp.prefix) ?? (ref.args.length ? null : "")) : (lits[0] ?? (ctx.argTextAt(f, ref, 0) === null ? "" : null)));
          }
          continue;
        }
        if (ref.kind !== "call" || ref.form === "value") continue;
        for (const rc of ROUTER_CTORS) {
          if (!rc.languages.includes(f.language) || !rc.callee.test(ref.target) || ref.fromQualifiedName !== "<module>") continue;
          const v = globalsAt.get(ref.line); if (!v) continue;
          const pa = rc.prefix ? rc.prefix.map((p) => argAt(ref, p)).find(Boolean) : undefined;
          this.routers.set(`${f.relPath}#${v}`, { isApp: !!rc.isApp, isRouter: !rc.isApp, ownPrefix: pa === undefined ? undefined : pa.str ?? null, framework: rc.framework });
        }
        for (const m of MOUNTS) {
          if (!m.languages.includes(f.language) || !m.target.test(ref.target)) continue;
          let parentVar = ref.target.split(".").length === 2 && !ref.dynamic ? ref.target.split(".")[0]! : null;
          // a chain on a fresh router, `const api = Router().use(a).use(b)` / `export default Router().use("/api", api)`:
          // the router is what the declaration binds, or the module's default export
          if (ref.dynamic && /^\w+\(\.\.\.\)(\.use\(\.\.\.\))*\.use$/.test(ref.target)) {
            const lineText = ctx.linesOf(f.relPath)?.[ref.line - 1] ?? "";
            parentVar = globalsAt.get(ref.line) ?? (/^\s*(export\s+default|module\.exports\s*=)/.test(lineText) ? "<default>" : null);
            if (!parentVar) continue;
          }
          let routerName: string | undefined; let prefix: string | null = "";
          if (ref.args) {
            const ra = argAt(ref, m.router);
            routerName = ra?.name;
            const pa = m.prefix?.map((p) => argAt(ref, p)).find(Boolean);
            // `app.use(router)`: the only argument is the router itself, so there is no prefix
            prefix = pa === undefined || pa === ra ? "" : pa.str ?? null;
          } else {
            const values = f.result.references.filter((r) => r.form === "value" && r.line === ref.line && r.fromQualifiedName === ref.fromQualifiedName);
            routerName = values[values.length - 1]?.target;
            if (!routerName) { const last = ctx.argTextAt(f, ref, -1); if (last?.kind === "ident") routerName = last.value; } // a module variable is not a value reference
            const first = ctx.argTextAt(f, ref, 0);
            prefix = first === null ? "" : first.kind === "str" ? first.value : first.value === routerName ? "" : null;
          }
          if (!routerName) continue;
          const r = ctx.resolveDotted(f, routerName);
          if (!r) continue;
          const key = `${r.file.relPath}#${r.qn}`;
          const list = this.mounts.get(key) ?? []; list.push({ parentFile: f.relPath, parentVar, prefix, replaces: !!m.replaces, where: `${f.relPath}:${ref.line}` }); this.mounts.set(key, list);
        }
        // Django: path("api/", include("blog.urls")) in a urls module
        if (f.language === "python" && /^(django\.urls\.)?(re_)?path$|^url$/.test(ref.target) && ref.args) {
          this.djangoFiles.add(f.relPath);
          const inc = ref.args.find((a) => a.call && /(^|\.)include$/.test(a.call.callee))?.call;
          const route = argAt(ref, { index: 0 });
          if (!inc || !route) continue;
          const tgt = inc.args[0];
          let file: string | null = null;
          if (tgt?.str) file = ctx.pythonModuleFile(f.relPath, tgt.str, 0);
          else if (tgt?.name) { const r = ctx.resolveDotted(f, tgt.name); file = r && r.qn === "" ? r.file.relPath : null; }
          if (!file) continue;
          const list = this.djangoMounts.get(file) ?? []; list.push({ parentFile: f.relPath, parentVar: null, prefix: route.str !== undefined ? djangoRoute(route.str, ref.target) : null, replaces: false, where: `${f.relPath}:${ref.line}` }); this.djangoMounts.set(file, list);
        }
      }
    }
  }

  compose(row: CatalogRow, ref: RawReference, f: FileRecord, raw: string): Composed[] {
    if (row.framework === "django") {
      const own = djangoRoute(raw, ref.target);
      if (own === null) return [{ path: raw, partial: "a regular-expression route that is not a plain path" }];
      return this.djangoPrefixes(f.relPath, 0).map((p) => ({ path: joinPath(p.path, own), ...(p.partial ? { partial: p.partial } : {}) }));
    }
    if (row.partialIf && row.partialIf.re.test(this.ctx.texts.get(f.relPath) ?? "")) return [{ path: raw, partial: row.partialIf.reason }];
    if (row.framework === "nestjs" || row.classPrefix) {
      const cls = ref.fromQualifiedName.split(".").slice(0, -1).join(".");
      let pre = this.classPrefix.get(`${f.relPath}#${cls}`);
      if (pre === null) return [{ path: raw, partial: `the class-level route prefix of ${cls} is not a literal` }];
      // ASP.NET tokens: [controller] is the class name without "Controller", [action] the method name
      const clsName = cls.split(".").pop() ?? "";
      const method = ref.fromQualifiedName.split(".").pop() ?? "";
      const tok = (x: string) => x.replace(/\[controller\]/gi, clsName.replace(/Controller$/, "")).replace(/\[action\]/gi, method);
      if (pre !== undefined) pre = tok(pre);
      // ASP.NET: a method template starting with "/" or "~/" ignores the controller's prefix
      if (/^~?\//.test(raw) && row.framework === "asp.net") return [{ path: tok(raw.replace(/^~/, "")) }];
      return [{ path: joinPath(pre ?? "", tok(raw)) }];
    }
    // `g.Group("/user").Use(auth).POST("", h)`: the group is built inline in a call chain whose arguments are not kept
    if (row.groups && /(^|\.)(Group|MapGroup|group|Route|Subrouter|PathPrefix)\(/.test(ref.target)) return [{ path: raw, partial: `the route is registered on a group built inline (${ref.target.split(".").slice(0, -1).join(".")}), whose prefix is not followed` }];
    if (row.groups) return this.groupPrefixes(f, ref, 0).map((p) => ({ path: joinPath(p.path, raw), ...(p.partial ? { partial: p.partial } : {}) }));
    if (!row.onReceiver) return [{ path: raw }];
    const parts = ref.target.split(".");
    if (parts.length !== 2) return [{ path: raw }];
    return this.prefixes(f.relPath, parts[0]!, 0).map((p) => ({ path: joinPath(p.path, raw), ...(p.partial ? { partial: p.partial } : {}) }));
  }

  /**
   * Group objects (`api := r.Group("/api")`, `g := app.MapGroup("/api")`): the receiver's RawReference.recvInit names the call
   * that built it; that call, in the same unit, carries the prefix, and its own receiver may be a group again.
   */
  private groupPrefixes(f: FileRecord, ref: RawReference, depth: number): Composed[] {
    const init = ref.recvInit;
    if (!init || !/(^|\.)(Group|MapGroup|group|Route|Subrouter|PathPrefix)$/.test(init) || depth > 5) return [{ path: "" }];
    let makers = f.result.references.filter((r) => r.kind === "call" && r.target === init && r.fromQualifiedName === ref.fromQualifiedName);
    // `api := g.Group("/api")` and `admin := g.Group("/admin")` in one unit: the maker of this receiver is the call on the
    // line where the variable is assigned
    if (makers.length > 1) {
      const v = ref.target.split(".")[0]!;
      const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const key = `${f.relPath}\0${v}\0${init}`;
      let lines = this.makerLines.get(key);
      if (!lines) {
        const text = this.ctx.texts.get(f.relPath) ?? "";
        const lineAt = lineIndex(text);
        lines = new Set<number>();
        for (const m of text.matchAll(new RegExp(`(^|[^\\w.$])${esc(v)}\\s*:?=\\s*${esc(init)}\\s*\\(`, "gm"))) lines.add(lineAt(m.index! + m[1]!.length));
        this.makerLines.set(key, lines);
      }
      const bound = makers.filter((m) => lines.has(m.line));
      if (bound.length) makers = bound;
    }
    const prefixes = new Set(makers.map((m) => m.args?.[0]?.str ?? m.literalArgs?.[0] ?? null));
    if (prefixes.size !== 1 || prefixes.has(null)) return [{ path: "", partial: `the group '${init.split(".")[0]}' gets its prefix from ${makers.length ? "a value that is not one literal" : "code that is not visible here"}` }];
    const own = [...prefixes][0]!;
    return this.groupPrefixes(f, makers[0]!, depth + 1).map((p) => ({ path: joinPath(p.path, own), ...(p.partial ? { partial: p.partial } : {}) }));
  }

  /** Every full prefix a router variable is reachable under. No visible mount and not a known router: no prefix assumed. */
  private prefixes(file: string, v: string, depth: number): Composed[] {
    const key = `${file}#${v}`;
    const info = this.routers.get(key);
    const mounts = this.mounts.get(key) ?? [];
    const own = info?.ownPrefix;
    if (own === null) return [{ path: "", partial: `the prefix given to '${v}' at its creation is not a literal` }];
    if (!mounts.length || depth > 6) {
      if (info?.isRouter && !mounts.length) return [{ path: own ?? "", partial: `router '${v}' (${file}) is not mounted anywhere Skein can follow (no mount call with it as a plain argument), so its full path is unknown` }];
      return [{ path: own ?? "" }];
    }
    const out: Composed[] = [];
    for (const m of mounts) {
      if (m.prefix === null) { out.push({ path: own ?? "", partial: `'${v}' is mounted at ${m.where} under a prefix built at runtime` }); continue; }
      const parents = m.parentVar ? this.prefixes(m.parentFile, m.parentVar, depth + 1) : [{ path: "" }];
      for (const p of parents) out.push({ path: joinPath(p.path, m.prefix, m.replaces && m.prefix !== "" ? "" : own ?? ""), ...(p.partial ? { partial: p.partial } : {}) });
    }
    return dedupe(out);
  }

  private djangoPrefixes(file: string, depth: number): Composed[] {
    const mounts = this.djangoMounts.get(file) ?? [];
    if (!mounts.length || depth > 6) return [{ path: "" }];
    const out: Composed[] = [];
    for (const m of mounts) {
      if (m.prefix === null) { out.push({ path: "", partial: `included at ${m.where} under a route that is not a plain path` }); continue; }
      for (const p of this.djangoPrefixes(m.parentFile, depth + 1)) out.push({ path: joinPath(p.path, m.prefix), ...(p.partial ? { partial: p.partial } : {}) });
    }
    return dedupe(out);
  }
}

function dedupe(xs: Composed[]): Composed[] { const seen = new Set<string>(); return xs.filter((x) => { const k = `${x.path}|${x.partial ?? ""}`; if (seen.has(k)) return false; seen.add(k); return true; }); }
function joinPath(...parts: string[]): string { return "/" + parts.map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/"); }
function firstStr(ref: RawReference, pos: ArgPos[]): string | undefined { for (const p of pos) { const a = argAt(ref, p); if (a?.str !== undefined) return a.str; } return undefined; }
/** Django route text as a path: `path()` routes are paths already; `re_path`/`url` regexes only when they are plain text between ^ and $. */
function djangoRoute(route: string, target: string): string | null {
  if (!/(^|\.)(re_path|url)$/.test(target)) return route;
  let r = route.replace(/^\^/, "").replace(/\$$/, "").replace(/\/\?$/, "/");
  // named groups with balanced parentheses: (?P<slug>[-\w]+) → {slug}
  for (let i = r.indexOf("(?P<"); i >= 0; i = r.indexOf("(?P<")) {
    const name = r.slice(i + 4, r.indexOf(">", i)); let depth = 0; let j = i;
    for (; j < r.length; j++) { if (r[j] === "\\") { j++; continue; } if (r[j] === "(") depth++; if (r[j] === ")" && --depth === 0) break; }
    r = r.slice(0, i) + `{${name}}` + r.slice(j + 1);
  }
  r = r.replace(/\\([.\-/])/g, "$1");
  return /[\\()[\]*+?|^$]/.test(r) ? null : r;
}

// ------------------------------------------------------------------ name and import lookups over this run's files

class Ctx {
  private importMaps = new Map<string, Map<string, string>>();
  private macros: Map<string, { value: string; where: string } | null> | null = null;
  private byPath: Map<string, FileRecord>;
  private valueEdgeStmt: StatementSync | undefined;
  constructor(readonly store: GraphStore, readonly files: Map<string, FileRecord>, readonly texts: Map<string, string>) { this.byPath = files; }

  private lineCache = new Map<string, string[]>();
  /** The file's text split into lines, once per file (callers ask per reference; splitting each time was quadratic). */
  linesOf(relPath: string): string[] | undefined {
    let l = this.lineCache.get(relPath); if (l) return l;
    const text = this.texts.get(relPath); if (!text) return undefined;
    l = text.split("\n"); this.lineCache.set(relPath, l); return l;
  }

  unitNode(f: FileRecord, qn: string): string { return f.unitIds.get(qn) ?? f.unitIds.get("<module>") ?? f.fileNodeId; }
  nodeOf(f: FileRecord, qn: string): { id: string; qn: string } | null { const id = f.unitIds.get(qn); return id ? { id, qn } : null; }

  /** Local name → module it is imported from (Python: "pkg.mod" or "pkg.mod.Name"; JS: the specifier; C: the header). */
  importMap(f: FileRecord): Map<string, string> {
    let m = this.importMaps.get(f.relPath); if (m) return m;
    m = new Map();
    for (const imp of f.result.imports) {
      const mod = (imp.relativeLevel ? ".".repeat(imp.relativeLevel) : "") + imp.module;
      if (f.language === "python") {
        if (imp.style === "import") { const al = Object.keys(imp.aliases); if (al.length) for (const a of al) m.set(a, imp.aliases[a]!); else m.set(imp.module.split(".")[0]!, imp.module); }
        else if (imp.names) for (const n of imp.names) { if (n === "*") continue; const local = Object.entries(imp.aliases).find(([, o]) => o === n)?.[0] ?? n; m.set(local, `${mod}.${n}`); }
      } else {
        for (const [local] of Object.entries(imp.aliases)) m.set(local, imp.module);
        if (imp.names) for (const n of imp.names) if (n !== "default" && n !== "*" && !m.has(n)) m.set(n, imp.module);
        m.set(`<import:${imp.module}>`, imp.module);
      }
    }
    this.importMaps.set(f.relPath, m);
    return m;
  }

  /** The value edge the resolver drew for a function passed by name at this call site. */
  valueEdgeTarget(f: FileRecord, fromQn: string, line: number, raw: string): { id: string; qn: string } | null {
    const src = this.unitNode(f, fromQn);
    // Through the source-id index, first inserted row first. Left to itself SQLite scanned every `calls` edge through the
    // kind index (rowid order, so the same row), which was a quarter of index time on Django.
    this.valueEdgeStmt ??= this.store.db.prepare("SELECT e.target_id id, n.qualified_name qn FROM edges e INDEXED BY idx_edges_source JOIN nodes n ON n.id = e.target_id WHERE e.source_id = ? AND e.kind = 'calls' AND e.raw_target = ? AND e.start_line = ? AND e.target_id IS NOT NULL ORDER BY e.rowid LIMIT 1");
    const row = this.valueEdgeStmt.get(src, raw, line) as { id: string; qn: string } | undefined;
    return row ? { id: row.id, qn: row.qn } : null;
  }

  /** A dotted name in file f → the file and qualified name it denotes ("" = the module itself). Same file first, then imports. */
  resolveDotted(f: FileRecord, dotted: string): { file: FileRecord; qn: string } | null {
    const parts = dotted.split(".");
    if (f.unitIds.has(dotted) || f.result.nodes.some((n) => n.parentQualifiedName === null && n.name === parts[0])) return { file: f, qn: dotted };
    const imp = f.result.imports.find((i) => i.names?.some((n) => (Object.entries(i.aliases).find(([, o]) => o === n)?.[0] ?? n) === parts[0]) || Object.keys(i.aliases).includes(parts[0]!) || (i.style === "import" && !Object.keys(i.aliases).length && i.module.split(".")[0] === parts[0]));
    if (!imp) return null;
    if (f.language === "python") {
      if (imp.style === "import") {
        const alias = Object.keys(imp.aliases).includes(parts[0]!);
        const modParts = alias ? imp.module.split(".") : parts.slice(0, imp.module.split(".").length);
        const file = this.pythonModuleFile(f.relPath, modParts.join("."), 0);
        if (!file) return null;
        return { file: this.byPath.get(file)!, qn: parts.slice(alias ? 1 : modParts.length).join(".") };
      }
      const orig = Object.entries(imp.aliases).find(([a]) => a === parts[0])?.[1] ?? parts[0]!;
      const sub = this.pythonModuleFile(f.relPath, imp.module ? `${imp.module}.${orig}` : orig, imp.relativeLevel);
      if (sub) return { file: this.byPath.get(sub)!, qn: parts.slice(1).join(".") };
      const file = this.pythonModuleFile(f.relPath, imp.module, imp.relativeLevel);
      if (!file) return null;
      return { file: this.byPath.get(file)!, qn: [orig, ...parts.slice(1)].join(".") };
    }
    if (f.language === "javascript" || f.language === "typescript") {
      const file = this.jsModuleFile(f.relPath, imp.module);
      if (!file) return null;
      const rec = this.byPath.get(file)!;
      const member = imp.aliases[parts[0]!] ?? parts[0]!;
      if (member === imp.module && parts.length > 1) return { file: rec, qn: parts.slice(1).join(".") }; // namespace / require: a member of the module
      if (member === "default" || member === imp.module) { // default import, or `const r = require("./x")`: what the module exports as default
        const d = rec.result.nodes.find((n) => (n.meta?.exportedAs as string[] | undefined)?.includes("default"));
        // an expression exported as default (`export default Router().use(...)`) has no node: the mount table keys it as <default>
        return d ? { file: rec, qn: [d.qualifiedName, ...parts.slice(1)].join(".") } : parts.length === 1 ? { file: rec, qn: "<default>" } : null;
      }
      return { file: rec, qn: [member, ...parts.slice(1)].join(".") };
    }
    return null;
  }

  /** A Python module name → its file in the project (pkg/mod.py or pkg/mod/__init__.py), when exactly one file fits. */
  pythonModuleFile(fromPath: string, module: string, level: number): string | null {
    const rel = module.split(".").filter(Boolean).join("/");
    const cands = [`${rel}.py`, `${rel}/__init__.py`];
    if (level > 0) {
      let dir = fromPath.split("/").slice(0, -1);
      for (let i = 1; i < level; i++) dir = dir.slice(0, -1);
      const base = dir.join("/");
      for (const c of cands) { const p = base ? `${base}/${c}` : c; if (rel && this.byPath.has(p)) return p; }
      return null;
    }
    for (const c of cands) {
      const hits = [...this.byPath.keys()].filter((p) => p === c || p.endsWith("/" + c));
      if (hits.length === 1) return hits[0]!;
    }
    return null;
  }

  jsModuleFile(fromPath: string, spec: string): string | null {
    if (!spec.startsWith(".")) return null;
    const dir = fromPath.split("/").slice(0, -1);
    for (const seg of spec.split("/")) { if (seg === "." || seg === "") continue; if (seg === "..") dir.pop(); else dir.push(seg); }
    const base = dir.join("/");
    for (const ext of ["", ".js", ".ts", ".jsx", ".tsx", ".mjs", ".cjs", "/index.js", "/index.ts"]) if (this.byPath.has(base + ext)) return base + ext;
    return null;
  }

  /** `TOPIC` imported from another file where it is a module constant bound once to a literal (global node meta.literal). */
  importedConstant(f: FileRecord, name: string): { value: string; where: string } | null {
    const r = this.resolveDotted(f, name); if (!r || r.file === f || !r.qn) return null;
    const n = r.file.result.nodes.find((x) => x.kind === "global" && x.qualifiedName === r.qn && typeof x.meta?.literal === "string");
    return n ? { value: n.meta!.literal as string, where: `${r.file.relPath}:${n.startLine}` } : null;
  }

  /** C/C++ `#define NAME "literal"`, when the name is defined with one value in the whole project. */
  macroString(name: string): { value: string; where: string } | null {
    if (!this.macros) {
      this.macros = new Map();
      for (const f of this.files.values()) {
        if (f.language !== "c" && f.language !== "cpp") continue;
        const text = this.texts.get(f.relPath); if (!text) continue;
        text.split("\n").forEach((l, i) => {
          const m = l.match(/^\s*#\s*define\s+([A-Za-z_]\w*)\s+"([^"\\]*)"\s*(\/\/.*|\/\*.*)?$/); if (!m) return;
          const prev = this.macros!.get(m[1]!);
          this.macros!.set(m[1]!, prev === undefined ? { value: m[2]!, where: `${f.relPath}:${i + 1}` } : prev && prev.value === m[2] ? prev : null);
        });
      }
    }
    return this.macros.get(name) ?? null;
  }

  /**
   * For adapters that report only `literalArgs`: the argument at `index` read from the call's source line, split at
   * top-level commas. A quoted literal → str; a template/concatenation → dyn; a bare identifier → ident. Null when the call
   * spans lines or the argument is absent.
   */
  argTextAt(f: FileRecord, ref: RawReference, index: number): { kind: "str" | "dyn" | "ident" | "other"; value: string } | null {
    const allLines = this.linesOf(f.relPath); if (!allLines) return null;
    // a call laid out one argument per line (`rclc_publisher_init_default(\n &pub,\n &node,\n type,\n "odom")`) needs more
    // than four lines; reading stops at the closing parenthesis, so a wider window never reads past the call
    const lines = allLines.slice(ref.line - 1, ref.line + 11).join("\n");
    const name = ref.target.split(/\.|::|->/).pop()!;
    const re = new RegExp(`\\b${name.replace(/[$]/g, "\\$")}\\s*(<[^()]*>)?\\s*\\(`, "g");
    const first = allLines[ref.line - 1] ?? "";
    const hits = [...first.matchAll(re)];
    // the name must sit on the reference's own line, once: in `Router()\n.use(a)\n.use(b)` every `.use` reports the chain's
    // first line, so which argument list belongs to which call cannot be read from the text
    if (hits.length !== 1) return null;
    const at = hits[0]!.index!;
    const open = lines.indexOf("(", at + name.length);
    const args: string[] = []; let depth = 0; let cur = ""; let q: string | null = null;
    for (let i = open + 1; i < lines.length; i++) {
      const ch = lines[i]!;
      if (q) { cur += ch; if (ch === "\\") { cur += lines[++i] ?? ""; continue; } if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'" || ch === "`") { q = ch; cur += ch; continue; }
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      if (ch === ")" || ch === "]" || ch === "}") { if (depth === 0) { args.push(cur.trim()); break; } depth--; }
      if (ch === "," && depth === 0) { args.push(cur.trim()); cur = ""; continue; }
      cur += ch;
    }
    const all = args.filter((x) => x !== "");
    const a = index < 0 ? all[all.length + index] : all[index];
    if (a === undefined) return null;
    const lit = a.match(/^(?:u8|L|u|U)?(["'])((?:\\.|(?!\1).)*)\1$/);
    if (lit) return { kind: "str", value: lit[2]! };
    if (/^`[^`$]*`$/.test(a)) return { kind: "str", value: a.slice(1, -1) };
    if (/^`/.test(a) || /["'`]/.test(a)) return { kind: "dyn", value: a.slice(0, 120) };
    if (/^[A-Za-z_$][\w$]*$/.test(a)) return { kind: "ident", value: a };
    return { kind: "other", value: a.slice(0, 120) }; // a number, an expression: not an identifier at all
  }
}
