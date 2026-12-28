import { promises as fs } from "node:fs";
import * as path from "node:path";
import { indexWorkspace } from "../application/index.js";
import { CODE_LANGUAGES } from "../application/index.js";
import { projectOverview, overviewText, libraryCards, libraryText, codeCard, codeText } from "../application/explain.js";
import { changesText, guide, setReviewed, type GuideChanges } from "../application/guide.js";
import { fmtInt, fmtCountsInText } from "../domain/format.js";
import { openIndex, sourceRoot, impactReport, findSymbol, factsMarkdown, groupedFacts, nodeDetail, listBridges, bridgeSides } from "../application/query.js";
import { runSetup, runDoctor, runUninstall } from "../application/setup.js";
import { serveViewer } from "./serve.js";

const HELP = `skein — see how your code is connected. Local, offline, no AI.

Usage:
  skein index <folder|zip> [--reset] [--json]      build or refresh the index (.skein/index.db)
  skein explain [<folder>] [--json]                 the project in plain words: parts, libraries, how it starts, what to read first
  skein explain <name> [<folder>] [--json]          one file, class, function or library in plain words
  skein changes [<folder>] [--reviewed] [--json]    what changed since you last looked, and what that can break
  skein facts [<folder>] [--markdown|--json]        project facts panel
  skein find <name> [<folder>] [--kind k] [--limit n] [--json]   find symbols (node ids for the other commands)
  skein impact <name|nodeId> [<folder>] [--depth n] [--limit n] [--min certain] [--json]   what breaks if this changes
  skein deps <name|nodeId> [<folder>] [--depth n] [--limit n] [--min certain] [--json]   what this depends on
  skein bridges [<folder>] [--kind http|ros|queue|config|db|launch] [--framework f] [--unmatched] [--dynamic] [--json]   HTTP, ROS, queue, config and table links found by literal identifiers
  skein show <name|nodeId> [<folder>] [--source] [--json]   one node with its edges
  skein view [<folder>] [--port n] [--no-open]      open the graph viewer on 127.0.0.1
  skein setup [--client id] [--dry-run] [--yes]     register the MCP server and skill in your agents
  skein doctor [--client id] [--json]               check registrations without changing anything
  skein uninstall [--client id] [--yes]             remove what setup added
  skein mcp                                         start the MCP stdio server (clients launch this)

<folder> defaults to the current folder. \`skein <command> --help\` explains one command.
Confidence on every edge: certain · probable · unknown. Skein finds most links and marks the ones it is unsure about.`;

/** One paragraph per command for `skein <command> --help`, under its usage line from HELP. */
const DETAIL: Record<string, string> = {
  index: "Parses every file of the folder (or zip) and stores the graph in .skein/index.db inside it, or under $SKEIN_INDEX_DIR when that is set. Run it again after edits: unchanged files are reused. --reset rebuilds from scratch. Files that could not be parsed are listed, never skipped silently.",
  explain: "For code you did not write. With a folder: what the project says it is, how it starts, its main parts and how they rely on each other, which libraries it uses and for what, and which files to read first. With a name: what that file, class, function or library is, what it uses and who uses it. The index is refreshed first. Built from the code and its comments, without AI; links Skein could not follow are said. Save it with `skein explain > overview.md`.",
  changes: "Compares the code with the last time you said you had looked (the first index sets that point by itself): new, changed and removed files and functions, changed inputs, and the untouched code that uses them. Made for code an AI edits for you. --reviewed prints the list and then starts again from here. Nothing is written into your project except the .skein index.",
  facts: "Languages, manifests, dependencies, environments, Docker, git, entry and exit points, config keys and tables with no definition, AI usage in the analysed code, library walls, resolution coverage and the files not fully analysed. Markdown by default; save it with `skein facts > facts.md`.",
  find: "Matches names, qualified names (Class.method), module paths (pkg.module.func) and file paths by substring, exact names first. Prints one node per line: id, kind, qualified name, path:line. Exits 1 when nothing matches.",
  impact: "Everything that depends on the symbol, transitively: one line per dependent, indented by hops, with [certain] or [probable] for the weakest link on the way. The unknown frontier lists calls Skein could not resolve near it; they may hide more dependents. A name that matches several symbols uses the first and lists the others with their ids; pass an id (n_...) to pick one. --min certain hides probable results; --limit caps the lines printed (default 200); --depth caps the hops walked (default 12).",
  deps: "Everything the symbol depends on, transitively. Same output and options as impact.",
  bridges: "Links between pieces of code that never reference each other in the syntax: an HTTP call and the route that serves it, a ROS or MQTT publisher and its subscribers, a config key and where it is defined, a table and its definition. Always probable. --unmatched lists sides with no partner, --dynamic identifiers built at runtime that could not be checked.",
  show: "One node: where it is, its metadata, and every incoming and outgoing edge with its confidence and reason. --source prints its code.",
  view: "Serves the 3D viewer on 127.0.0.1 only and opens the browser (--no-open to skip). --port 0 picks a free port. Stop with Ctrl+C.",
  setup: "Registers the MCP server and copies the skill for the coding agents found on this machine. Without --yes it only shows the plan. Each changed config file is backed up next to itself as <file>.skein.backup. Restart the agent afterwards.",
  doctor: "Shows, for each supported agent, whether Skein is registered and the skill installed. Changes nothing.",
  uninstall: "Removes exactly what setup added. Without --yes it only shows the plan.",
  mcp: "Speaks MCP over stdin and stdout; agents launch this. Logs go to stderr.",
};

function commandHelp(cmd: string): string | null {
  const usage = HELP.split("\n").filter((l) => l.startsWith(`  skein ${cmd} `) || l === `  skein ${cmd}`);
  if (!usage.length) return null;
  return `${usage.map((l) => l.trim().replace(/\s{3,}/, "\n    ")).join("\n")}\n\n${DETAIL[cmd] ?? ""}`.trimEnd();
}

export async function runCli(argv: string[]): Promise<number> {
  const { cmd, positional, flags } = parse(argv);
  const out = (s: string) => process.stdout.write(s + "\n");
  const err = (s: string) => process.stderr.write(s + "\n");
  if ((cmd === undefined && flags.version) || cmd === "-v") { out("skein 0.6.0"); return 0; }
  if (cmd === "-h") { out(HELP); return 0; }
  if (cmd === "help" && positional[0] && commandHelp(positional[0])) { out(commandHelp(positional[0])!); return 0; }
  if (cmd !== undefined && cmd !== "help" && (flags.help || positional.includes("-h"))) {
    const h = commandHelp(cmd); if (h) { out(h); return 0; }
  }
  const wrong = cmd === undefined ? null : badFlags(cmd, flags); if (wrong) { err(wrong); return 2; }
  const usage = (c: string) => { err(commandHelp(c) ?? `usage: skein ${c}`); return 2; };
  try {
    switch (cmd) {
      case undefined: case "help": out(HELP); return 0;
      case "version": out("skein 0.6.0"); return 0;
      case "index": {
        const target = positional[0] ?? ".";
        const rep = await indexWorkspace(target, flags.json ? { reset: !!flags.reset } : { reset: !!flags.reset, onProgress: (m) => { err(`  ${m}`); } });
        if (flags.json) { out(JSON.stringify(rep, null, 2)); return 0; }
        const st = await fs.stat(path.resolve(target)).catch(() => null);
        out(st?.isFile() ? `indexed ${path.resolve(target)} (extracted to ${rep.root})` : `indexed ${rep.root}`);
        const c = rep.counts;
        out(`  ${n(c.files)} files, ${n(c.folders)} folders, ${n(c.walls)} library walls (${n(c.wallFolders)} on disk) → ${n(c.nodes)} nodes, ${n(c.edges)} edges in ${n(rep.durationMs)} ms (${n(c.parsed)} parsed, ${n(c.reused)} unchanged)`);
        for (const [lang, s] of Object.entries(rep.resolution)) if (s.edges > 0) out(`  ${lang}: ${n(s.certain)} certain, ${n(s.probable)} probable, ${n(s.unknown)} unknown edges`);
        if (rep.bridges.edges) out(`  bridges: ${n(rep.bridges.edges)} probable links by literal identifier (skein bridges to list them)`);
        if (rep.failures.length) {
          out(`  ${n(rep.failures.length)} file(s) not fully analysed:`); for (const f of rep.failures.slice(0, 20)) out(`    ${f.path}${f.line ? ":" + f.line : ""}  ${f.severity}: ${f.reason}`);
          if (rep.failures.length > 20) out(`    … ${n(rep.failures.length - 20)} more (skein facts, or --json, lists them all)`);
        }
        for (const l of rep.coverage.limitations) out(`  note: ${fmtCountsInText(l)}`);
        out(`  index: ${rep.indexFile}`);
        return 0;
      }
      case "facts": {
        const root = positional[0] ?? "."; const store = await openIndex(root);
        try { out(flags.json ? JSON.stringify({ facts: groupedFacts(store), failures: store.listFailures() }, null, 2) : factsMarkdown(store, store.getMeta("root") ?? path.resolve(root), { humanNumbers: true })); } finally { store.close(); }
        return 0;
      }
      case "explain": {
        // one argument is the folder when it is one, else a name in the current folder
        const isRoot = async (p: string) => { const st = await fs.stat(path.resolve(p)).catch(() => null); return !!st && (st.isDirectory() || /\.zip$/i.test(p)); };
        const name = positional.length > 1 ? positional[0] : positional[0] !== undefined && !(await isRoot(positional[0])) ? positional[0] : undefined;
        const root = name === undefined ? positional[0] ?? "." : positional[1] ?? ".";
        // written like a path but nothing is there: say so before reading some other folder
        if (name !== undefined && positional.length === 1 && /^(\.{0,2}\/|~)/.test(name) && !(await fs.stat(path.resolve(name)).catch(() => null))) { err(`path not found: ${path.resolve(name)}`); return 1; }
        await indexWorkspace(root, { onProgress: (m) => { err(`  ${m}`); } });
        const store = await openIndex(root);
        try {
          if (name === undefined) { const o = projectOverview(store, CODE_LANGUAGES); out(flags.json ? JSON.stringify(o, null, 2) : overviewText(o)); return 0; }
          const libs = libraryCards(store).filter((l) => l.name.toLowerCase() === name.toLowerCase());
          // the project's own code wins over a library of the same name
          const own = store.getNode(name) || store.fileNode(name.replace(/^\.\//, "")) || store.findNodes({ qualifiedName: name, limit: 20 }).some((x) => x.kind !== "library_wall" && x.kind !== "folder") || store.findNodes({ name, limit: 20 }).some((x) => x.kind !== "library_wall" && x.kind !== "folder");
          if (libs.length && !own) { out(flags.json ? JSON.stringify(libs, null, 2) : libraryText(libs)); return 0; }
          const id = resolveId(store, name); const card = id ? codeCard(store, id) : null;
          if (!card) { err(`nothing in this project is called '${name}'; skein find <part of the name> lists candidates, and skein explain lists the libraries`); return 1; }
          out(flags.json ? JSON.stringify(card, null, 2) : codeText(card));
        } finally { store.close(); }
        return 0;
      }
      case "changes": {
        const root = positional[0] ?? "."; await indexWorkspace(root, { onProgress: (m) => { err(`  ${m}`); } });
        const store = await openIndex(root);
        try { const c = guide(store, CODE_LANGUAGES, { ask: "changes" }) as GuideChanges; out(flags.json ? JSON.stringify(c, null, 2) : changesText(c)); if (flags.reviewed) { setReviewed(store); err("Noted: the next list starts from here."); } } finally { store.close(); }
        return 0;
      }
      case "find": {
        const q = positional[0]; if (!q) return usage("find");
        const limit = Number(flags.limit ?? 50);
        if (!Number.isInteger(limit) || limit < 1) { err(`--limit must be a whole number of 1 or more (got '${flags.limit}')`); return 2; }
        const store = await openIndex(positional[1] ?? ".");
        try {
          const ms = findSymbol(store, q, flags.kind as never, limit);
          if (flags.json) { out(JSON.stringify(ms, null, 2)); return ms.length ? 0 : 1; }
          if (!ms.length) { err(`nothing matches '${q}'${flags.kind ? ` with kind ${flags.kind}` : ""}; matching is by substring, so try a shorter part of the name or a file path`); return 1; }
          for (const m of ms) out(`${m.id}  ${m.kind.padEnd(11)} ${m.qualifiedName}  ${m.path ?? ""}${m.line ? ":" + m.line : ""}`);
        } finally { store.close(); }
        return 0;
      }
      case "impact": case "deps": {
        const q = positional[0]; if (!q) return usage(cmd);
        const store = await openIndex(positional[1] ?? ".");
        try {
          const depth = Number(flags.depth ?? 12); const limit = Number(flags.limit ?? 200);
          if (!Number.isInteger(depth) || depth < 1) { err(`--depth must be a whole number of 1 or more (got '${flags.depth}')`); return 2; }
          if (!Number.isInteger(limit) || limit < 1) { err(`--limit must be a whole number of 1 or more (got '${flags.limit}')`); return 2; }
          if (flags.min !== undefined && flags.min !== "certain" && flags.min !== "probable") { err(`--min must be 'certain' or 'probable' (got '${flags.min}')`); return 2; }
          const id = resolveId(store, q); if (!id) { err(`no node matches '${q}'; skein find <part of the name> lists candidates`); return 1; }
          const r = impactReport(store, id, cmd === "impact" ? "backward" : "forward", depth, flags.min as never);
          if (!r) { err("node not found"); return 1; }
          if ("refused" in r) { err(r.refused); return 1; }
          if (flags.json) { out(JSON.stringify(r, null, 2)); return 0; }
          const certainN = r.hops.filter((h) => h.pathConfidence === "certain").length;
          const origin = `${r.origin.kind} ${r.origin.qualifiedName} (${r.origin.anchor?.path}:${r.origin.anchor?.startLine})`;
          out((cmd === "impact" ? `what depends on ${origin}` : `what ${origin} depends on`) +
            (r.hops.length ? ` — ${plural(r.hops.length, cmd === "impact" ? "dependent" : "dependency", cmd === "impact" ? "dependents" : "dependencies")} (${n(certainN)} certain, ${n(r.hops.length - certainN)} probable) in ${plural(r.byFile.length, "file", "files")}` : ""));
          if (!r.hops.length) out(`  no ${cmd === "impact" ? "dependents" : "dependencies"} found`);
          for (const h of r.hops.slice(0, limit)) out(`  ${"  ".repeat(h.depth - 1)}${h.depth}. ${h.node.kind.padEnd(11)} ${h.node.qualifiedName.padEnd(36)} ${h.node.anchor?.path}${h.node.anchor?.startLine ? ":" + h.node.anchor.startLine : ""}  [${h.pathConfidence}${h.via.kind !== "calls" ? ", via " + h.via.kind : ""}]`);
          if (r.hops.length > limit) out(`  … ${n(r.hops.length - limit)} more not shown (--limit ${r.hops.length} to see all, or --json)`);
          if (r.frontier.length) { out(`  unknown frontier (${n(r.frontier.length)}) — may hide more:`); for (const f of r.frontier.slice(0, 15)) out(`    ${f.anchor?.path}:${f.anchor?.startLine}  ${f.rawTarget}  — ${f.reason}`); }
          for (const l of r.coverage.limitations) out(`  note: ${fmtCountsInText(l)}`);
        } finally { store.close(); }
        return 0;
      }
      case "show": {
        const q = positional[0]; if (!q) return usage("show");
        const root = positional[1] ?? "."; const store = await openIndex(root);
        try {
          const id = resolveId(store, q); if (!id) { err(`no node matches '${q}'; skein find <part of the name> lists candidates`); return 1; }
          const d = await nodeDetail(store, await sourceRoot(store, root), id, !!flags.source);
          if (!d) { err("node not found"); return 1; }
          if (flags.json) { out(JSON.stringify(d, null, 2)); return 0; }
          out(`${d.node.kind} ${d.node.qualifiedName}  ${d.node.anchor?.path}:${d.node.anchor?.startLine}-${d.node.anchor?.endLine}  id=${d.node.id}`);
          if (d.node.meta) out(`  meta: ${JSON.stringify(d.node.meta)}`);
          out(`  outgoing (${n(d.outgoing.length)}):`); for (const o of d.outgoing) out(`    ${o.edge.kind.padEnd(13)} ${o.edge.confidence.padEnd(8)} -> ${o.other ? o.other.qualifiedName : "? " + o.edge.rawTarget}  L${o.edge.anchor?.startLine}${o.edge.reason ? "  (" + o.edge.reason + ")" : ""}`);
          out(`  incoming (${n(d.incoming.length)}):`); for (const i of d.incoming) out(`    ${i.edge.kind.padEnd(13)} ${i.edge.confidence.padEnd(8)} <- ${i.other?.qualifiedName}  ${i.edge.anchor?.path}:${i.edge.anchor?.startLine}`);
          if (d.source) out(`\n${d.source.text}`);
        } finally { store.close(); }
        return 0;
      }
      case "bridges": {
        if (flags.kind !== undefined && !["http", "ros", "queue", "config", "db", "launch"].includes(String(flags.kind))) { err(`--kind must be one of http, ros, queue, config, db, launch (got '${flags.kind}')`); return 2; }
        const store = await openIndex(positional[0] ?? ".");
        try {
          const kind = flags.kind as string | undefined;
          if (flags.unmatched || flags.dynamic) {
            const sides = flags.unmatched ? bridgeSides(store, kind, "unmatched") : []; const dyn = flags.dynamic ? bridgeSides(store, kind, "dynamic") : [];
            if (flags.json) { out(JSON.stringify({ unmatched: flags.unmatched ? sides : undefined, dynamic: flags.dynamic ? dyn : undefined }, null, 2)); return 0; }
            if (flags.unmatched) { out(sides.length ? "sides with no partner in the project:" : "no unmatched sides"); for (const x of sides) out(`  ${x.side.padEnd(8)} ${x.key.padEnd(16)} ${x.value}  (${x.path}:${x.line})`); }
            if (flags.dynamic) { out(dyn.length ? "identifiers built at runtime (never matched):" : "no dynamic identifiers"); for (const x of dyn) out(`  ${x.key.padEnd(16)} ${x.value}  (${x.path}:${x.line})`); }
            return 0;
          }
          const rows = listBridges(store, kind, flags.framework as string | undefined);
          if (flags.json) { out(JSON.stringify(rows, null, 2)); return 0; }
          if (!rows.length) out("no bridges found");
          for (const b of rows) out(`${b.edge.confidence.padEnd(8)} ${String(b.edge.meta?.bridge ?? "").padEnd(5)} ${b.edge.rawTarget}  ${b.source.qualifiedName} (${b.source.path}:${b.edge.anchor?.startLine}) -> ${b.target ? `${b.target.qualifiedName} (${b.target.path}:${b.target.line})` : "?  " + (b.edge.reason ?? "")}`);
        } finally { store.close(); }
        return 0;
      }
      case "view": {
        const root = positional[0] ?? ".";
        const port = Number(flags.port ?? 0);
        if (!Number.isInteger(port) || port < 0 || port > 65535) { err(`--port must be a whole number from 0 to 65535, 0 picks a free port (got '${flags.port}')`); return 2; }
        const exists = await fs.stat(path.resolve(root)).catch(() => null);
        if (!exists) { err(`path not found: ${root}`); return 1; }
        await serveViewer(root, { port, open: !flags["no-open"], log: err });
        return 0;
      }
      case "setup": return await runSetup({ client: flags.client as string | undefined, dryRun: !!flags["dry-run"] || !flags.yes, yes: !!flags.yes, json: !!flags.json }, out);
      case "doctor": return await runDoctor({ client: flags.client as string | undefined, json: !!flags.json }, out);
      case "uninstall": return await runUninstall({ client: flags.client as string | undefined, yes: !!flags.yes, json: !!flags.json }, out);
      default: err(`unknown command: ${cmd}\n`); out(HELP); return 2;
    }
  } catch (e) {
    const msg = (e as Error).message;
    err(`error: ${msg}`);
    const m = /^no index for (.+?) yet/.exec(msg);
    if (m) err(`  run: skein index "${m[1]}"`);
    return 1;
  }
}

const plural = (k: number, one: string, many: string) => `${n(k)} ${k === 1 ? one : many}`;
/** Human-facing counts get thousands separators; --json output never goes through this. */
const n = fmtInt;

function resolveId(store: Awaited<ReturnType<typeof openIndex>>, q: string): string | null {
  if (store.getNode(q)) return q;
  const exact = store.findNodes({ qualifiedName: q, limit: 5 }).filter((n) => n.kind !== "folder");
  if (exact.length === 1) return exact[0]!.id;
  const byName = store.findNodes({ name: q, limit: 10 }).filter((n) => n.kind !== "folder" && n.kind !== "file");
  if (byName.length === 1) return byName[0]!.id;
  const matches = findSymbol(store, q, undefined, 10);
  if (matches.length === 0) return null;
  if (matches.length > 1 && (matches[0]!.name !== q || matches[1]!.name === q)) {
    process.stderr.write(`'${q}' is ambiguous; using ${matches[0]!.qualifiedName} (${matches[0]!.path}). Others:\n`);
    for (const m of matches.slice(1, 6)) process.stderr.write(`  ${m.id}  ${m.qualifiedName}  ${m.path}\n`);
  }
  return matches[0]!.id;
}

const WITH_VALUE = ["client", "port", "depth", "kind", "limit", "min", "framework"];
/** What is wrong with the options, in words; null when nothing is. A mistyped option must not look as if it worked. */
function badFlags(cmd: string, flags: Record<string, string | boolean>): string | null {
  const usage = HELP.split("\n").filter((l) => l.startsWith(`  skein ${cmd} `)).join(" "); if (!usage) return null;
  const known = new Set([...[...usage.matchAll(/--([a-z-]+)/g)].map((m) => m[1]!), "help", ...(["setup", "uninstall"].includes(cmd) ? ["json"] : [])]);
  for (const [k, v] of Object.entries(flags)) {
    if (!known.has(k)) return `unknown option --${k}; skein ${cmd} --help lists them`;
    if (WITH_VALUE.includes(k) && (v === true || v === "")) return `--${k} needs a value`;
    if (!WITH_VALUE.includes(k) && v !== true) return `--${k} takes no value`;
  }
  return null;
}

function parse(argv: string[]): { cmd: string | undefined; positional: string[]; flags: Record<string, string | boolean> } {
  const flags: Record<string, string | boolean> = {}; const positional: string[] = [];
  let cmd: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("="); const key = a.slice(2, eq < 0 ? undefined : eq); const next = argv[i + 1];
      if (eq > 0) flags[key] = a.slice(eq + 1);
      else if (next !== undefined && !next.startsWith("--") && WITH_VALUE.includes(key)) { flags[key] = next; i++; }
      else if (a === "--") { positional.push(...argv.slice(i + 1)); break; }
      else flags[key] = true;
    } else if (cmd === undefined) cmd = a;
    else positional.push(a);
  }
  return { cmd, positional, flags };
}
