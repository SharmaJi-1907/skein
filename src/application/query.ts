import { fmtInt } from "../domain/format.js";
import { extractZip } from "../intake/zip.js";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { GraphStore, DEFAULT_BUDGET, type CompactSlice, type ImpactResult } from "../graph/store.js";
import { LEVEL3_EDGE_KINDS, type Confidence, type Fact, type GraphEdge, type GraphNode } from "../domain/kinds.js";
import { atLeast } from "../domain/confidence.js";
import { contentHash } from "../domain/ids.js";
import { indexPathFor } from "./paths.js";

/** Read side. Every function here shapes store results into the contracts in src/contracts. */

export async function openIndex(root: string): Promise<GraphStore> {
  const abs = path.resolve(root);
  const st = await fs.stat(abs).catch(() => null);
  if (!st) throw new Error(`path not found: ${abs}`);
  const file = st.isFile() ? indexPathFor(abs, { external: true }) : indexPathFor(abs);
  const exists = await fs.stat(file).catch(() => null);
  if (!exists) throw new Error(`no index for ${abs} yet; index the folder first`);
  const store = await GraphStore.open(file);
  // A folder's index must have been built for this folder by Skein on this machine; one that names another root was
  // copied in (for example committed to the repository) and its rows cannot be trusted.
  // An index with no recorded root is either still being written by its first run or was planted with the row deleted.
  const built = store.getMeta("root");
  if (!st.isFile() && built !== abs) {
    const why = built !== null ? " (the index found there was built for another folder and was ignored)"
      : store.hasContent() ? " (the index found there does not say which folder it was built for and was ignored)" : "";
    store.close();
    throw new Error(`no index for ${abs} yet${why}; index the folder first`);
  }
  return store;
}

export interface Coverage { status: "complete" | "partial" | "unknown"; limitations: string[] }

export function impactReport(store: GraphStore, nodeId: string, direction: "backward" | "forward", maxDepth = 12, minConfidence?: "certain" | "probable") {
  const node = store.getNode(nodeId);
  if (!node) return null;
  if (node.isWall) return { refused: `'${node.name}' is a library wall. Walls have no internals, so impact cannot be computed through them.` } as const;
  const r: ImpactResult = store.impact(nodeId, direction, maxDepth)!;
  let hops = r.hops;
  if (minConfidence) hops = hops.filter((h) => atLeast(h.pathConfidence, minConfidence));
  const byDepth = new Map<number, number>();
  const byFile = new Map<string, { count: number; weakest: Confidence }>();
  for (const h of hops) {
    byDepth.set(h.depth, (byDepth.get(h.depth) ?? 0) + 1);
    const p = h.node.anchor?.path ?? "<none>";
    const e = byFile.get(p) ?? { count: 0, weakest: "certain" as Confidence };
    e.count++; if (h.pathConfidence === "probable") e.weakest = "probable";
    byFile.set(p, e);
  }
  const limitations: string[] = [];
  if (r.frontier.length) limitations.push(`${r.frontier.length} unresolved edge(s) near this node may hide further ${direction === "backward" ? "dependents" : "dependencies"}`);
  if (r.depthLimitReached) limitations.push(`stopped at depth ${maxDepth}; deeper impact was not explored`);
  if (hops.some((h) => h.pathConfidence === "probable")) limitations.push("some paths pass through a probable edge; treat those results as likely, not certain");
  if (direction === "backward" && node.language === "python" && (node.kind === "function" || node.kind === "method" || node.kind === "class"))
    limitations.push("code that keeps this in a variable, list or dict and calls it later is not tracked; calls, decorators, inheritance and passing it directly as an argument (a callback, a Django urls.py view) are");
  const bridgeNotes = bridgeLimitations(store, node, direction);
  limitations.push(...bridgeNotes);
  return {
    origin: node, direction, hops,
    byDepth: [...byDepth.entries()].sort((a, b) => a[0] - b[0]).map(([depth, count]) => ({ depth, count })),
    byFile: [...byFile.entries()].sort((a, b) => b[1].count - a[1].count).map(([p, e]) => ({ path: p, count: e.count, weakest: e.weakest })),
    frontier: r.frontier, depthLimitReached: r.depthLimitReached, maxDepth,
    coverage: { status: (r.frontier.length || r.depthLimitReached || bridgeNotes.length ? "partial" : "complete") as Coverage["status"], limitations },
  };
}

/**
 * Bridge sides of this node whose partner could not be matched by literal identifier (QA 2026-11-29: a route with an
 * unknown router prefix showed "0 dependents" with no word that its HTTP callers were never matched). A route with an
 * unknown prefix hides dependents (its callers); an identifier built at runtime hides dependents on a provider side and
 * dependencies on a consumer side. Read from the facts the bridge stage wrote; the node is the unit at the fact's line,
 * or the unit the fact names, or the file holding it.
 */
function bridgeLimitations(store: GraphStore, node: GraphNode, direction: "backward" | "forward"): string[] {
  const path = node.anchor?.path; if (!path) return [];
  const here = (f: Fact, unit: string | undefined) => f.path === path && (node.kind === "file" || unit === node.qualifiedName || (f.line !== null && store.unitAt(f.path, f.line)?.id === node.id));
  const out: string[] = [];
  if (direction === "backward") {
    const routes = store.listFacts("entry_points").map((f) => ({ f, m: f.value.match(/^(.*?)  \((.+?)\)  \[prefix unknown: (.*)\]$/) })).filter((x) => x.m && here(x.f, x.m[2]));
    const shown = routes.slice(0, 5).map(({ f, m }) => { const method = f.key.replace(/^http route\s*/, ""); return `${method ? method + " " : ""}${m![1]} (${m![3]}; ${f.path}:${f.line})`; });
    if (routes.length) out.push(`HTTP callers are not counted: the full path of ${routes.length === 1 ? "this route" : `${routes.length} routes here`} is not known because a router prefix is not a literal, so calls to it could not be matched: ${shown.join("; ")}${routes.length > 5 ? `; … ${routes.length - 5} more` : ""}`);
  }
  const role = direction === "backward" ? "provider" : "consumer";
  const dyn = store.listFacts("dynamic_identifiers").map((f) => ({ f, m: f.value.match(/^([\s\S]*)  \((.+?)\)$/), k: f.key.match(/^(\w+) (provider|consumer)\b/) })).filter((x) => x.k?.[2] === role && here(x.f, x.m?.[2]));
  if (dyn.length) {
    const kinds = [...new Set(dyn.map((x) => x.k![1]))].join(", ");
    const shown = dyn.slice(0, 5).map(({ f, m }) => `\`${m ? m[1] : f.value}\` (${f.path}:${f.line})`);
    out.push(`${direction === "backward" ? "dependents" : "dependencies"} across ${kinds} links are not listed: ${dyn.length === 1 ? "an identifier" : `${dyn.length} identifiers`} here ${dyn.length === 1 ? "is" : "are"} built at runtime and could not be matched: ${shown.join("; ")}${dyn.length > 5 ? `; … ${dyn.length - 5} more` : ""}`);
  }
  return out;
}

/** Wrapper types whose first type argument is the interesting one (Optional[Foo] → Foo, Vec<Foo> → Foo). */
const TYPE_WRAPPERS = new Set(["Optional", "List", "list", "Sequence", "Iterable", "Set", "set", "FrozenSet", "Tuple", "tuple", "Array", "ReadonlyArray", "Vec", "VecDeque", "Option", "Box", "Rc", "Arc", "RefCell", "Cell", "Promise", "Future", "Mono", "Flux", "Lazy", "Ref", "Final", "ClassVar", "Annotated", "std::vector", "std::shared_ptr", "std::unique_ptr", "std::optional", "vector", "shared_ptr", "unique_ptr", "optional", "IEnumerable", "ICollection", "IList", "Collection", "Iterator"]);
/** The class name a declared type refers to, or null for primitives and unreadable types. Text only: no resolution. */
export function typeName(t: string): string | null {
  // `X | None`, `X | null`: the one type besides the null type (a top-level union of several types names no one class)
  let depth = 0; const parts: string[] = []; let cur = "";
  for (const ch of t) { if ("<[(".includes(ch)) depth++; else if (">])".includes(ch)) depth--; if (ch === "|" && depth === 0) { parts.push(cur); cur = ""; } else cur += ch; }
  parts.push(cur);
  if (parts.length > 1) { const real = parts.map((p) => p.trim()).filter((p) => !/^(None|null|undefined|nil|void)$/.test(p)); if (real.length !== 1) return null; t = real[0]!; }
  let x = t.trim().replace(/^(const|readonly|final|mut|volatile)\s+/, "").replace(/[*&?]+$|^[*&]+|\[\]$/g, "").trim();
  for (let k = 0; k < 4; k++) {
    const m = x.match(/^([A-Za-z_][\w.:]*)\s*[<[](.*)[>\]]$/s);
    if (!m) break;
    const outer = m[1]!, inner = m[2]!.split(",")[0]!.trim();
    if (TYPE_WRAPPERS.has(outer) || TYPE_WRAPPERS.has(outer.split(/[.:]+/).pop()!)) x = inner.replace(/[*&?]+$|^[*&]+/g, "").trim(); else { x = outer; break; }
  }
  const last = x.split(/\.|::|\\/).pop() ?? "";
  return /^[A-Za-z_]\w*$/.test(last) ? last : null;
}

/**
 * Class fields with their declared types (generic adapters: meta.fieldTypes; Python: self-attribute types in
 * meta.attrTypes), each linked to the project class it names when exactly one class of that name exists in the same
 * language (a same-file class wins). Several or none: the type is shown as text with the candidate count. Plus the
 * places that construct the class (calls edges targeting it).
 */
function classFields(store: GraphStore, cls: GraphNode, incoming: GraphEdge[]) {
  const declared = (cls.meta?.fieldTypes ?? {}) as Record<string, string>;
  const attrs = (cls.meta?.attrTypes ?? {}) as Record<string, string>;
  const rows: { name: string; type: string; from: "declared" | "self-attribute"; target: ReturnType<typeof summary> | null; candidates: number }[] = [];
  const seen = new Set<string>();
  const add = (name: string, type: unknown, from: "declared" | "self-attribute") => {
    if (seen.has(name) || typeof type !== "string") return; seen.add(name);
    const tn = typeName(type);
    let target: GraphNode | null = null, candidates = 0;
    if (tn) {
      const all = store.findNodes({ name: tn, kind: "class", limit: 50 }).filter((c) => c.language === cls.language);
      const sameFile = all.filter((c) => c.anchor?.path === cls.anchor?.path);
      candidates = all.length;
      if (sameFile.length === 1) target = sameFile[0]!; else if (all.length === 1) target = all[0]!;
    }
    rows.push({ name, type, from, target: target ? summary(target) : null, candidates });
  };
  for (const [k, v] of Object.entries(declared)) add(k, v, "declared");
  for (const [k, v] of Object.entries(attrs)) add(k, v, "self-attribute");
  const constructedIn = incoming.filter((e) => e.kind === "calls").map((e) => { const o = store.getNode(e.sourceId); return { edge: e, other: o ? summary(o) : null }; });
  return { fields: rows, constructedIn };
}

/** Source text returned by nodeDetail is capped: a node's text is for reading code, not for copying whole files out. */
const SOURCE_MAX_BYTES = 200 * 1024;
const SOURCE_MAX_LINES = 5000;

/**
 * Files whose text is never returned, whatever their language: keys, tokens and passwords. A prompt-injected agent could
 * otherwise index a folder holding them and ask for the "source" of `id_rsa` or `.env`.
 */
export function isSecretFile(relPath: string): boolean {
  const base = (relPath.split(/[\\/]/).pop() ?? relPath).toLowerCase();
  return /^\.env(\..*)?$/.test(base) || base.endsWith(".env")
    || /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?(\..*)?$/.test(base)
    || /\.(pem|key|p12|pfx|jks|keystore|ppk|gpg|asc|kdbx)$/.test(base)
    || [".npmrc", ".pypirc", ".netrc", "_netrc", ".pgpass", ".git-credentials", ".htpasswd", ".dockercfg", "known_hosts", "authorized_keys"].includes(base)
    || /^\.?credentials(\..*)?$/.test(base);
}

/** Why a node's source text is not returned, or null when it may be. */
function sourceWithheld(node: GraphNode): string | null {
  const p = node.anchor?.path ?? "";
  if (isSecretFile(p)) return `source not returned: ${p} looks like a file of keys or credentials`;
  // Recognised text formats (code, config, docs) are readable; a file Skein does not recognise at all is not.
  if (node.language === "unknown") return `source not returned: ${p} is not a file type Skein recognises`;
  return null;
}

export async function nodeDetail(store: GraphStore, root: string, nodeId: string, includeSource = false) {
  const node = store.getNode(nodeId);
  if (!node) return null;
  const notL12 = new Set<string>(["contains", ...LEVEL3_EDGE_KINDS]);
  const outgoing = store.edgesFrom(nodeId).filter((e) => !notL12.has(e.kind));
  const incoming = store.edgesTo(nodeId).filter((e) => !notL12.has(e.kind));
  const children = store.children(nodeId);
  const parent = node.parentId ? store.getNode(node.parentId) : null;
  const named = (edges: GraphEdge[], side: "source" | "target") => edges.map((e) => {
    const other = side === "source" ? store.getNode(e.sourceId) : (e.targetId ? store.getNode(e.targetId) : null);
    return { edge: e, other: other ? summary(other) : null };
  });
  let source: { path: string; startLine: number; endLine: number; text: string; truncated?: string } | null = null;
  let sourceNote: string | undefined;
  const hasText = includeSource && node.anchor && node.kind !== "folder" && node.kind !== "library_wall" && !node.anchor.path.startsWith("<");
  if (hasText) sourceNote = sourceWithheld(node) ?? undefined;
  if (hasText && !sourceNote && node.anchor) {
    try {
      // The anchor comes from the index, which may be a crafted `.skein/index.db` shipped inside the workspace: read only
      // files that really are inside the root (after resolving `..` and symbolic links).
      const base = await fs.realpath(root);
      const file = await fs.realpath(path.resolve(base, node.anchor.path));
      if (file !== base && !file.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) throw new Error("outside the workspace");
      const text = await fs.readFile(file, "utf8");
      const lines = text.split("\n");
      const s = Math.max(1, node.anchor.startLine); const wanted = Math.min(lines.length, Math.max(s, node.anchor.endLine));
      let e = Math.min(wanted, s + SOURCE_MAX_LINES - 1);
      let body = lines.slice(s - 1, e).join("\n");
      let cut = e < wanted;
      if (Buffer.byteLength(body, "utf8") > SOURCE_MAX_BYTES) {
        body = Buffer.from(body, "utf8").subarray(0, SOURCE_MAX_BYTES).toString("utf8");
        const nl = body.lastIndexOf("\n"); if (nl > 0) body = body.slice(0, nl); // whole lines, unless one line is over the limit
        e = s + body.split("\n").length - 1; cut = true;
      }
      source = { path: node.anchor.path, startLine: s, endLine: e, text: body };
      if (cut) sourceNote = source.truncated = `source truncated: lines ${s}-${e} of ${s}-${wanted} shown (limit ${SOURCE_MAX_LINES} lines or ${SOURCE_MAX_BYTES / 1024} KB); read the file for the rest`;
    } catch { source = null; }
  }
  const extra = node.kind === "class" ? classFields(store, node, incoming) : {};
  return { node, parent: parent ? summary(parent) : null, children: children.map(summary), outgoing: named(outgoing, "target"), incoming: named(incoming, "source"), source, ...(sourceNote ? { sourceNote } : {}), ...extra };
}

/**
 * The folder source text is read from. For a folder this is the folder the caller named, never the `root` stored in the
 * index (the index can come from the workspace itself). For a zip the index lives outside the workspace, so its stored
 * extraction folder is used.
 */
export async function sourceRoot(store: GraphStore, root: string): Promise<string> {
  const abs = path.resolve(root);
  const st = await fs.stat(abs).catch(() => null);
  if (!st?.isFile()) return abs;
  // The index run removes its extraction folder when it finishes, so the zip is extracted again on demand (into the
  // same private, path-derived folder) when source text is needed. That folder is removed by the next index run.
  const stored = store.getMeta("root");
  if (stored && await fs.stat(stored).then((s) => s.isDirectory(), () => false)) return stored;
  try { return (await extractZip(abs)).root; } catch { return stored ?? abs; }
}

export function explainEdge(store: GraphStore, edgeId: string) {
  const e = store.getEdge(edgeId);
  if (!e) return null;
  const source = store.getNode(e.sourceId);
  const target = e.targetId ? store.getNode(e.targetId) : null;
  const how: Record<GraphEdge["authority"], string> = {
    structure: "found by walking the folder tree",
    "static-syntax": "directly visible in the parse tree of the source file",
    "static-inference": "resolved by Skein's own resolver by following imports, scopes or class bases",
    lsp: "reported by the language server running in the editor",
    "identifier-match": "two pieces of code share a literal identifier (route, topic, key); nothing in the syntax links them",
    "user-assertion": "stated by the user",
  };
  const why: Record<Confidence, string> = {
    certain: "the target was located unambiguously",
    probable: e.reason ?? "the link rests on an assumption that usually holds",
    unknown: e.reason ?? "the target could not be determined from source",
  };
  return { edge: e, source: source ? summary(source) : null, target: target ? summary(target) : null, how: how[e.authority], why: why[e.confidence], conditional: e.conditional ? "this code is inside a conditional block (if, try, or preprocessor branch)" : null };
}

export function summary(n: GraphNode) {
  return { id: n.id, kind: n.kind, name: n.name, qualifiedName: n.qualifiedName, path: n.anchor?.path ?? null, line: n.anchor?.startLine ?? null, language: n.language };
}

export function findSymbol(store: GraphStore, query: string, kind?: GraphNode["kind"], limit = 50) {
  let nodes = store.searchNodes(query, limit * 2);
  // A module-qualified name (`robot.util.clamp`, `crate::util::clamp`, `pkg/util.clamp`): the last part is the symbol,
  // the parts before it must appear in its file path. Tried only when the text as written matches nothing.
  if (!nodes.length) {
    const parts = query.split(/::|\.|\//).filter(Boolean);
    if (parts.length > 1) {
      const name = parts[parts.length - 1]!; const dirs = parts.slice(0, -1).map((x) => x.toLowerCase());
      nodes = store.searchNodes(name, 500).filter((n) => n.name === name || n.qualifiedName.endsWith("." + name))
        .filter((n) => { const p = (n.anchor?.path ?? "").toLowerCase().replace(/\.[^./]+$/, ""); const segs = p.split("/").concat(n.qualifiedName.toLowerCase().split(".")); return dirs.every((d) => segs.includes(d)); });
    }
  }
  // A file path: the file itself first, then what it contains.
  const file = /[/\\.]/.test(query) ? store.fileNode(query.replace(/^\.\//, "")) : null;
  if (file) nodes = [file, ...nodes.filter((n) => n.id !== file.id)];
  if (kind) nodes = nodes.filter((n) => n.kind === kind);
  return nodes.slice(0, limit).map(summary);
}

/**
 * What a node reference given by a caller stands for: a node id, or a name / qualified name that matches exactly one
 * symbol. Several matches are returned as candidates so the caller can pick; nothing is ever chosen for it.
 */
export function resolveNodeRef(store: GraphStore, ref: string): { id: string } | { candidates: ReturnType<typeof summary>[] } {
  if (store.getNode(ref)) return { id: ref };
  const exact = store.findNodes({ qualifiedName: ref, limit: 20 }).filter((n) => n.kind !== "folder");
  if (exact.length === 1) return { id: exact[0]!.id };
  if (exact.length > 1) return { candidates: exact.map(summary) };
  const byName = store.findNodes({ name: ref, limit: 20 }).filter((n) => n.kind !== "folder" && n.kind !== "file");
  if (byName.length === 1) return { id: byName[0]!.id };
  if (byName.length > 1) return { candidates: byName.map(summary) };
  const file = store.fileNode(ref.replace(/^\.\//, ""));
  if (file) return { id: file.id };
  return { candidates: [] };
}

export function groupedFacts(store: GraphStore): Record<string, Fact[]> {
  const out: Record<string, Fact[]> = {};
  for (const f of store.listFacts()) (out[f.category] ??= []).push(f);
  return out;
}

/** `humanNumbers` adds thousands separators to counts (CLI and viewer); MCP keeps the default plain digits. */
export function factsMarkdown(store: GraphStore, root: string, opts: { humanNumbers?: boolean } = {}): string {
  const g = groupedFacts(store);
  const n = (v: number | string): string => (opts.humanNumbers && /^\d+$/.test(String(v)) ? fmtInt(Number(v)) : String(v));
  const lines: string[] = [`# Skein project facts`, ``, `Workspace: \`${root}\`  `, `Indexed: ${store.getMeta("indexed_at") ?? "unknown"}`, ``];
  const section = (title: string, cat: string, fmt: (f: Fact) => string) => {
    const rows = g[cat]; if (!rows || rows.length === 0) { lines.push(`## ${title}`, ``, `_Nothing found._`, ``); return; }
    lines.push(`## ${title}`, ``); for (const f of rows) lines.push(fmt(f)); lines.push(``);
  };
  section("Size", "size", (f) => `- ${f.key.replace(/_/g, " ")}: ${n(f.value)}`);
  section("Languages", "languages", (f) => { try { const v = JSON.parse(f.value) as { files: number; lines: number; share: number }; return `- **${f.key}**: ${n(v.files)} files, ${n(v.lines)} lines (${v.share}% of bytes)`; } catch { return `- ${f.key}: ${f.value}`; } });
  section("Manifests", "manifests", (f) => `- \`${f.key}\` — ${f.value}`);
  section("Dependencies declared", "dependencies", (f) => `- ${f.value}${f.path ? ` (${f.path})` : ""}`);
  section("Build and configuration", "build", (f) => `- \`${f.key}\` — ${f.value}`);
  section("Environments", "environments", (f) => `- \`${f.key}\` — ${f.value}`);
  section("Docker", "docker", (f) => `- ${f.key}: ${f.value}${f.path ? ` (${f.path}${f.line ? `:${f.line}` : ""})` : ""}`);
  section("Git", "git", (f) => `- ${f.key}: ${f.value}`);
  section("Entry points", "entry_points", (f) => `- ${f.key}: \`${f.value}\`${f.path && f.line ? ` (${f.path}:${f.line})` : ""}`);
  section("Exit points (outbound calls with no matching provider in the project)", "exit_points", (f) => `- ${f.key}: \`${f.value}\`${f.path && f.line ? ` (${f.path}:${f.line})` : ""}`);
  section("Configuration keys read but defined nowhere in the project", "config_undefined", (f) => `- \`${f.key}\` — ${f.value}${f.path && f.line ? ` (${f.path}:${f.line})` : ""}`);
  section("Tables used with no definition in the project", "database_tables", (f) => `- \`${f.key}\` — ${f.value}${f.path && f.line ? ` (${f.path}:${f.line})` : ""}`);
  section("Dynamic identifiers (built at runtime; links through them could not be checked)", "dynamic_identifiers", (f) => `- ${f.key}: \`${f.value}\`${f.path && f.line ? ` (${f.path}:${f.line})` : ""}`);
  section("AI usage detected in the analysed code", "ai_usage", (f) => `- ${f.key} (${f.value}) at ${f.path}:${f.line}`);
  section("Library walls", "walls", (f) => `- \`${f.key}\` — ${f.value}`);
  section("Resolution coverage", "coverage", (f) => { try { const v = JSON.parse(f.value) as Record<string, number>; return f.key === "bridges" ? `- bridges: ${n(v.edges!)} matched, ${n(v.providers!)} providers, ${n(v.consumers!)} consumers, ${n(v.unmatched!)} unmatched` : `- ${f.key}: ${n(v.edges!)} edges, ${n(v.certain!)} certain, ${n(v.probable!)} probable, ${n(v.unknown!)} unknown (${v.unknownShare}%)`; } catch { return `- ${f.key}: ${f.value}`; } });
  // Notes, not failures: text decoded with a declared encoding or with replaced bytes, and binary data files (collapsed).
  if (g.text_decoding?.length) { lines.push(`## Text decoding notes`, ``); for (const f of g.text_decoding) lines.push(`- \`${f.key}\` — ${f.value}`); lines.push(``); }
  const binary = g.binary_files_skipped ?? [];
  if (binary.length) {
    lines.push(`## Binary files skipped`, ``, `${binary.length} binary data file(s) that are not source code were not read (for example ${binary.slice(0, 10).map((f) => `\`${f.key}\``).join(", ")}${binary.length > 10 ? ", …" : ""}).`, ``);
  }
  const failures = store.listFailures();
  lines.push(`## Files not fully analysed`, ``);
  if (!failures.length) lines.push(`_None._`, ``);
  else for (const f of failures) lines.push(`- \`${f.path}\`${f.line ? `:${f.line}` : ""} — ${f.severity}: ${f.reason}`);
  lines.push(``, `_Skein finds most links and marks the ones it is unsure about. It does not claim to find all of them._`, ``);
  return lines.join("\n");
}

export function listBridges(store: GraphStore, kind?: string, framework?: string) {
  const fw = framework?.toLowerCase();
  const edges = store.edgesByKind("bridges_to", 100000).filter((e) => (!kind || (e.meta?.bridge as string | undefined) === kind)
    && (!fw || String(e.meta?.framework ?? "").toLowerCase().includes(fw) || String(e.meta?.consumerFramework ?? "").toLowerCase().includes(fw)));
  return edges.map((e) => ({ edge: e, source: summary(store.getNode(e.sourceId)!), target: e.targetId ? summary(store.getNode(e.targetId)!) : null }));
}

/** Bridge sides with no partner (entry/exit facts written by the bridge stage) and identifiers built at runtime. */
export function bridgeSides(store: GraphStore, kind?: string, which: "unmatched" | "dynamic" = "unmatched") {
  const isBridge = (f: Fact) => /^(http |ros |queue )/.test(f.key) || f.category === "config_undefined" || f.category === "database_tables";
  const rows = which === "dynamic" ? store.listFacts("dynamic_identifiers") : [...store.listFacts("entry_points"), ...store.listFacts("exit_points"), ...store.listFacts("config_undefined"), ...store.listFacts("database_tables")].filter(isBridge);
  const kindOf = (f: Fact) => f.category === "config_undefined" ? "config" : f.category === "database_tables" ? "db" : f.key.split(" ")[0];
  return rows.filter((f) => !kind || kindOf(f) === kind).map((f) => ({ side: f.category === "entry_points" ? "provider" : f.category === "exit_points" || f.category === "config_undefined" || f.category === "database_tables" ? "consumer" : (f.key.split(" ")[1] ?? ""), key: f.key, value: f.value, path: f.path, line: f.line }));
}

export function viewSlice(store: GraphStore, level: 1 | 2, focusNodeId?: string, expandFolders: string[] = []) {
  if (level === 1) {
    const v = store.viewLevel1(new Set(expandFolders));
    return { ...v, coverage: { status: "complete" as const, limitations: ["edges between collapsed folders are aggregated; expand a folder to see file-level links"] } };
  }
  if (!focusNodeId) return null;
  const v = store.viewLevel2(focusNodeId);
  if (!v) return null;
  return { ...v, coverage: { status: "complete" as const, limitations: v.edges.some((e) => e.confidence === "unknown") ? ["unknown edges are shown as dangling stubs"] : [] } };
}

// ----- Level 3 (docs/level3.md): the inside of one unit, flat -----

export const LEVEL3_MAX_NODES = 2000;
export interface StepCall { edgeId: string; rawTarget: string | null; targetId: string | null; confidence: Confidence }

/** Read one source file of the workspace, refusing anything that resolves outside it (the index may be crafted). */
async function readWorkspaceFile(root: string, relPath: string): Promise<string | null> {
  try {
    const base = await fs.realpath(root);
    const file = await fs.realpath(path.resolve(base, relPath));
    if (file === base || !file.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) return null;
    return await fs.readFile(file, "utf8");
  } catch { return null; }
}

/**
 * Level 3 of a function, method or module code: parameters, locals, steps and flows, cached in the store on first use
 * (ensureLevel3: unit id + file content hash). Calls are not new edges: the unit's `calls` edges are attributed to steps
 * by line. `root` is the folder source text is read from (sourceRoot).
 */
export async function level3Slice(store: GraphStore, root: string, unitId: string) {
  const unit = store.getNode(unitId);
  if (!unit || !["function", "method", "module_code"].includes(unit.kind) || !unit.anchor) return null;
  const limitations: string[] = [];
  const { adapterFor } = await import("./index.js");
  const adapter = adapterFor(unit.language);
  let text: string | null = null;
  if (adapter?.parseUnit) { await adapter.init(); text = await readWorkspaceFile(root, unit.anchor.path); if (text !== null) text = text.replace(/^\uFEFF/, ""); }
  // the unit's lines come from the index: parsing an edited file with them would chart (and cache) the wrong code
  const indexed = store.getFileHash(unit.anchor.path);
  const stale = text !== null && indexed !== null && contentHash(text) !== indexed;
  if (stale) limitations.push("the file changed since it was indexed; re-index to see its current inside");
  const st = store.ensureLevel3(unit, stale ? null : () => (adapter?.parseUnit && text !== null ? adapter.parseUnit(unit.anchor!.path, text, unit.anchor!.startLine, unit.anchor!.endLine, unit.qualifiedName) : null));
  let { nodes, edges } = store.level3Rows(unit.id);
  if (!st.supported) {
    if (!stale) limitations.push(!adapter?.parseUnit ? `Level 3 is not available for ${unit.language} yet; only the parameters are listed` : text === null ? "the source file could not be read; only the parameters are listed" : unit.meta?.macro ? "a macro has no statements to chart; only its parameters are listed" : "the unit could not be located in its file; only the parameters are listed");
    const params = (unit.meta?.params as string[] | undefined) ?? [];
    nodes = params.map((name, i) => ({ id: `${unit.id}#p${i}`, kind: "parameter" as const, name, qualifiedName: `${unit.qualifiedName}#parameter:${i}`, language: unit.language,
      anchor: { path: unit.anchor!.path, startLine: unit.anchor!.startLine, endLine: unit.anchor!.startLine }, parentId: unit.id, isWall: false, isOwnCode: true, meta: { position: i } }));
    edges = [];
  }
  limitations.push(...st.limitations);
  // one node for several definitions of one name (overloads, #[cfg] copies): only the one at the node's lines is charted
  const overloads = Number(unit.meta?.overloads ?? 0);
  if (overloads > 1) limitations.push(`this node stands for ${overloads} definitions of the same name; only one of them is charted`);
  if (nodes.length > LEVEL3_MAX_NODES) {
    const keep = new Set(nodes.slice(0, LEVEL3_MAX_NODES).map((n) => n.id));
    limitations.push(`the unit has ${nodes.length} Level-3 nodes; only the first ${LEVEL3_MAX_NODES} are returned`);
    nodes = nodes.filter((n) => keep.has(n.id));
    edges = edges.filter((e) => (e.sourceId === unit.id || keep.has(e.sourceId)) && (!e.targetId || keep.has(e.targetId)));
  }
  // calls of the unit, attributed to the innermost step on their line
  const steps: Record<string, { calls: StepCall[] }> = {};
  const stepNodes = nodes.filter((n) => n.kind === "statement" || n.kind === "branch" || n.kind === "loop" || n.kind === "exit");
  for (const n of stepNodes) steps[n.id] = { calls: [] };
  let ambiguous = 0; let unplaced = 0;
  for (const e of store.edgesFrom(unit.id)) {
    if (e.kind !== "calls" || !e.anchor) continue;
    // a dispatch edge anchored in another file (an override's call site) has no step here: never match it by line alone
    if (e.anchor.path !== unit.anchor.path) { unplaced++; continue; }
    const line = e.anchor.startLine;
    const cands = stepNodes.filter((n) => n.anchor!.startLine <= line && n.anchor!.endLine >= line);
    if (!cands.length) { unplaced++; continue; }
    const span = (n: GraphNode) => n.anchor!.endLine - n.anchor!.startLine;
    const min = Math.min(...cands.map(span));
    let inner = cands.filter((n) => span(n) === min);
    if (inner.length > 1) {
      // several steps on one line: the one whose own text names the callee; else the enclosing one, and say so
      const callee = (e.rawTarget ?? "").split(/[.:]/).pop() ?? "";
      const named = callee ? inner.filter((n) => new RegExp(`(^|[^\\w$])${callee.replace(/[$^\\.*+?()[\]{}|]/g, "\\$&")}(?![\\w$])`).test(String(n.meta?.text ?? ""))) : [];
      const own = named.length > 1 ? named.filter((n) => !named.some((m) => m !== n && m.anchor!.startLine === n.anchor!.startLine && colWidth(m) < colWidth(n) && Number(m.meta?.col) >= Number(n.meta?.col))) : named;
      if (own.length === 1) inner = own;
      else { ambiguous++; inner = [inner.reduce((a, b) => (colWidth(b) > colWidth(a) ? b : a))]; }
    }
    steps[inner[0]!.id]!.calls.push({ edgeId: e.id, rawTarget: e.rawTarget, targetId: e.targetId, confidence: e.confidence });
  }
  if (ambiguous) limitations.push(`${ambiguous} call(s) are on a line shared by several steps; each is listed on the enclosing step`);
  if (unplaced && st.supported) limitations.push(`${unplaced} call(s) of the unit are on lines outside its steps (parameter defaults, decorators) and are not attributed to a step`);
  const recursive = recursionOf(store, unit.id);
  const focus: GraphNode = recursive ? { ...unit, meta: { ...(unit.meta ?? {}), recursive } } : unit;
  return { level: 3 as const, focus, nodes, edges, steps, coverage: { status: (limitations.length ? "partial" : "complete") as Coverage["status"], limitations } };
}
function colWidth(n: GraphNode): number { const m = n.meta ?? {}; return n.anchor!.endLine > n.anchor!.startLine ? 1e9 : Number(m.endCol ?? 0) - Number(m.col ?? 0); }

/** "direct" when the unit calls itself; "indirect" when it is on a cycle of certain/probable calls (strongly connected component). */
export function recursionOf(store: GraphStore, unitId: string): "direct" | "indirect" | null {
  const rows = store.db.prepare("SELECT source_id s, target_id t FROM edges WHERE kind = 'calls' AND confidence <> 'unknown' AND target_id IS NOT NULL").all() as { s: string; t: string }[];
  if (rows.some((r) => r.s === unitId && r.t === unitId)) return "direct";
  const fwd = new Map<string, string[]>(); const back = new Map<string, string[]>();
  for (const r of rows) { (fwd.get(r.s) ?? fwd.set(r.s, []).get(r.s)!).push(r.t); (back.get(r.t) ?? back.set(r.t, []).get(r.t)!).push(r.s); }
  const reach = (m: Map<string, string[]>) => { const seen = new Set<string>(); const st = [...(m.get(unitId) ?? [])]; while (st.length) { const x = st.pop()!; if (seen.has(x)) continue; seen.add(x); st.push(...(m.get(x) ?? [])); } return seen; };
  const f = reach(fwd); if (!f.size) return null;
  const b = reach(back);
  for (const x of f) if (x !== unitId && b.has(x)) return "indirect";
  return f.has(unitId) ? "indirect" : null;
}

// ----- viewer scopes (D24): compact slices over the same store -----

export type ViewScope = "overview" | "symbols" | "file";
export interface GraphSliceOptions { scope: ViewScope; focus?: string | undefined; folder?: string | undefined; expandFolders?: string[] | undefined; maxFiles?: number | undefined; maxSymbols?: number | undefined; maxEdges?: number | undefined }
/** Layout levels in the layout table: the overview and symbols scopes share one project layout (folders, files, walls); Level 2 keeps its own. */
export const LAYOUT_LEVEL = { project: 1, file: 2 } as const;

/**
 * The slice the viewer draws for a scope, in the compact columnar format (see CompactSlice in graph/store.ts), with
 * entry points resolved to node ids, the saved layout when there is one, and coverage. Symbols above budget fall back
 * to the overview with a notice; the overview above budget collapses folders (scope "folders").
 */
export function graphSlice(store: GraphStore, o: GraphSliceOptions) {
  let s: CompactSlice | null = null; const limitations: string[] = [];
  if (o.scope === "file") {
    let id = o.focus; if (id && !store.getNode(id)) id = store.fileNode(id)?.id ?? id; // a path is accepted too
    s = id ? store.viewFileCompact(id) : null;
    if (!s) return null;
  } else if (o.scope === "symbols") {
    const r = store.viewSymbolsCompact({ folder: o.folder, maxSymbols: o.maxSymbols, maxEdges: o.maxEdges, maxFiles: o.maxFiles });
    if ("overBudget" in r) {
      s = store.viewOverviewCompact({ maxFiles: o.maxFiles, expandFolders: o.expandFolders });
      s.notice = `The project has ${r.overBudget.symbols} symbols and ${r.overBudget.edges} symbol links, above the symbols budget (${o.maxSymbols ?? DEFAULT_BUDGET.symbols} symbols, ${o.maxEdges ?? DEFAULT_BUDGET.edges} links, ${o.maxFiles ?? DEFAULT_BUDGET.files} files). Showing files instead; select a folder and choose "symbols of this folder".`;
      s.aggregated = true;
    } else s = r;
  } else s = store.viewOverviewCompact({ maxFiles: o.maxFiles, expandFolders: o.expandFolders });
  if (s.aggregated) limitations.push(s.notice ?? "some nodes are aggregated");
  if (s.scope !== "file") limitations.push(s.scope === "symbols" ? "parallel edges between two symbols are merged; the edge keeps the weakest confidence and a count" : "edges are rolled up to file level; each keeps the weakest confidence of the edges it stands for and a count");
  if (s.totals.unknownEdges) limitations.push(`${s.totals.unknownEdges} unknown edge(s) have no target; they are counted on their source node${s.scope === "file" ? " and listed in `unknown`" : ""}`);
  // saved layout, aligned with nodes: [x,y,z] triples, null where the node has no saved position
  const level = s.scope === "file" ? LAYOUT_LEVEL.file : LAYOUT_LEVEL.project;
  const saved = store.loadLayout(level);
  let pos: (number | null)[] | null = null;
  if (saved.size) {
    pos = new Array(s.nodes.id.length * 3).fill(null); let hit = 0;
    s.nodes.id.forEach((id, i) => { const p = saved.get(id); if (p) { pos![i * 3] = round2(p.x); pos![i * 3 + 1] = round2(p.y); pos![i * 3 + 2] = round2(p.z); hit++; } });
    if (!hit) pos = null;
  }
  return { ...s, entryPoints: s.scope === "file" ? null : store.entryPointsResolved(), layout: { level, pos }, coverage: { status: (s.totals.unknownEdges || s.aggregated ? "partial" : "complete") as Coverage["status"], limitations } };
}
const round2 = (v: number) => Math.round(v * 100) / 100;

/** Persist viewer positions. Ids that are not nodes of the store are ignored (the layout table references nodes). */
export function saveViewLayout(store: GraphStore, level: number, positions: [string, number, number, number][]): { saved: number } {
  const ok = positions.filter((p) => Array.isArray(p) && typeof p[0] === "string" && p.slice(1, 4).every((v) => typeof v === "number" && Number.isFinite(v)) && store.nodeExists(p[0]));
  store.saveLayout(level, ok.map(([id, x, y, z]) => ({ id, x, y, z })));
  return { saved: ok.length };
}
