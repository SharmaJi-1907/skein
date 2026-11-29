import { promises as fs } from "node:fs";
import * as path from "node:path";
import { indexWorkspace } from "../application/index.js";
import { openIndex, sourceRoot, impactReport, findSymbol, factsMarkdown, groupedFacts, nodeDetail, listBridges, bridgeSides } from "../application/query.js";
import { runSetup, runDoctor, runUninstall } from "../application/setup.js";
import { serveViewer } from "./serve.js";

const HELP = `skein — see how your code is connected. Local, offline, no AI.

Usage:
  skein index <folder|zip> [--reset] [--json]      build or refresh the index (.skein/index.db)
  skein facts [<folder>] [--markdown|--json]        project facts panel
  skein find <name> [<folder>] [--kind k]           find symbols
  skein impact <name|nodeId> [<folder>] [--depth n] [--limit n] [--min certain] [--json]   what breaks if this changes
  skein deps <name|nodeId> [<folder>] [--depth n] [--limit n]   what this depends on
  skein bridges [<folder>] [--kind http|ros|queue|config|db] [--framework f] [--unmatched] [--dynamic] [--json]   HTTP, ROS and queue links found by literal identifiers
  skein show <name|nodeId> [<folder>] [--source]    one node with its edges
  skein view [<folder>] [--port n] [--no-open]      open the graph viewer on 127.0.0.1
  skein setup [--client id] [--dry-run] [--yes]     register the MCP server and skill in your agents
  skein doctor [--client id] [--json]               check registrations without changing anything
  skein uninstall [--client id] [--yes]             remove what setup added
  skein mcp                                         start the MCP stdio server (clients launch this)

Confidence on every edge: certain · probable · unknown. Skein finds most links and marks the ones it is unsure about.`;

export async function runCli(argv: string[]): Promise<number> {
  const { cmd, positional, flags } = parse(argv);
  const out = (s: string) => process.stdout.write(s + "\n");
  const err = (s: string) => process.stderr.write(s + "\n");
  try {
    switch (cmd) {
      case undefined: case "help": case "--help": case "-h": out(HELP); return 0;
      case "version": case "--version": out("skein 0.1.0"); return 0;
      case "index": {
        const target = positional[0] ?? ".";
        const rep = await indexWorkspace(target, flags.json ? { reset: !!flags.reset } : { reset: !!flags.reset, onProgress: (m) => { err(`  ${m}`); } });
        if (flags.json) { out(JSON.stringify(rep, null, 2)); return 0; }
        out(`indexed ${rep.root}`);
        out(`  ${rep.counts.files} files, ${rep.counts.folders} folders, ${rep.counts.walls} library walls → ${rep.counts.nodes} nodes, ${rep.counts.edges} edges in ${rep.durationMs} ms (${rep.counts.parsed} parsed, ${rep.counts.reused} unchanged)`);
        for (const [lang, s] of Object.entries(rep.resolution)) if (s.edges > 0) out(`  ${lang}: ${s.certain} certain, ${s.probable} probable, ${s.unknown} unknown edges`);
        if (rep.bridges.edges) out(`  bridges: ${rep.bridges.edges} probable links by literal identifier (skein bridges to list them)`);
        if (rep.failures.length) { out(`  ${rep.failures.length} file(s) not fully analysed:`); for (const f of rep.failures.slice(0, 20)) out(`    ${f.path}${f.line ? ":" + f.line : ""}  ${f.severity}: ${f.reason}`); }
        for (const l of rep.coverage.limitations) out(`  note: ${l}`);
        out(`  index: ${rep.indexFile}`);
        return 0;
      }
      case "facts": {
        const root = positional[0] ?? "."; const store = await openIndex(root);
        try { out(flags.json ? JSON.stringify({ facts: groupedFacts(store), failures: store.listFailures() }, null, 2) : factsMarkdown(store, store.getMeta("root") ?? path.resolve(root))); } finally { store.close(); }
        return 0;
      }
      case "find": {
        const q = positional[0]; if (!q) { err("usage: skein find <name> [<folder>]"); return 2; }
        const store = await openIndex(positional[1] ?? ".");
        try { for (const m of findSymbol(store, q, flags.kind as never, Number(flags.limit ?? 50))) out(`${m.id}  ${m.kind.padEnd(11)} ${m.qualifiedName}  ${m.path ?? ""}${m.line ? ":" + m.line : ""}`); } finally { store.close(); }
        return 0;
      }
      case "impact": case "deps": {
        const q = positional[0]; if (!q) { err(`usage: skein ${cmd} <name|nodeId> [<folder>]`); return 2; }
        const store = await openIndex(positional[1] ?? ".");
        try {
          const depth = Number(flags.depth ?? 12); const limit = Number(flags.limit ?? 200);
          if (!Number.isInteger(depth) || depth < 1) { err(`--depth must be a whole number of 1 or more (got '${flags.depth}')`); return 2; }
          if (!Number.isInteger(limit) || limit < 1) { err(`--limit must be a whole number of 1 or more (got '${flags.limit}')`); return 2; }
          if (flags.min !== undefined && flags.min !== "certain" && flags.min !== "probable") { err(`--min must be 'certain' or 'probable' (got '${flags.min}')`); return 2; }
          const id = resolveId(store, q); if (!id) { err(`no node matches '${q}'`); return 1; }
          const r = impactReport(store, id, cmd === "impact" ? "backward" : "forward", depth, flags.min as never);
          if (!r) { err("node not found"); return 1; }
          if ("refused" in r) { err(r.refused); return 1; }
          if (flags.json) { out(JSON.stringify(r, null, 2)); return 0; }
          const certainN = r.hops.filter((h) => h.pathConfidence === "certain").length;
          const origin = `${r.origin.kind} ${r.origin.qualifiedName} (${r.origin.anchor?.path}:${r.origin.anchor?.startLine})`;
          out((cmd === "impact" ? `what depends on ${origin}` : `what ${origin} depends on`) +
            (r.hops.length ? ` — ${r.hops.length} ${cmd === "impact" ? "dependents" : "dependencies"} (${certainN} certain, ${r.hops.length - certainN} probable) in ${r.byFile.length} files` : ""));
          if (!r.hops.length) out("  nothing found");
          for (const h of r.hops.slice(0, limit)) out(`  ${"  ".repeat(h.depth - 1)}${h.depth}. ${h.node.kind.padEnd(11)} ${h.node.qualifiedName.padEnd(36)} ${h.node.anchor?.path}:${h.node.anchor?.startLine}  [${h.pathConfidence}${h.via.kind !== "calls" ? ", via " + h.via.kind : ""}]`);
          if (r.hops.length > limit) out(`  … ${r.hops.length - limit} more not shown (--limit ${r.hops.length} to see all, or --json)`);
          if (r.frontier.length) { out(`  unknown frontier (${r.frontier.length}) — may hide more:`); for (const f of r.frontier.slice(0, 15)) out(`    ${f.anchor?.path}:${f.anchor?.startLine}  ${f.rawTarget}  — ${f.reason}`); }
          for (const l of r.coverage.limitations) out(`  note: ${l}`);
        } finally { store.close(); }
        return 0;
      }
      case "show": {
        const q = positional[0]; if (!q) { err("usage: skein show <name|nodeId> [<folder>]"); return 2; }
        const root = positional[1] ?? "."; const store = await openIndex(root);
        try {
          const id = resolveId(store, q); if (!id) { err(`no node matches '${q}'`); return 1; }
          const d = await nodeDetail(store, await sourceRoot(store, root), id, !!flags.source);
          if (!d) { err("node not found"); return 1; }
          if (flags.json) { out(JSON.stringify(d, null, 2)); return 0; }
          out(`${d.node.kind} ${d.node.qualifiedName}  ${d.node.anchor?.path}:${d.node.anchor?.startLine}-${d.node.anchor?.endLine}  id=${d.node.id}`);
          if (d.node.meta) out(`  meta: ${JSON.stringify(d.node.meta)}`);
          out(`  outgoing (${d.outgoing.length}):`); for (const o of d.outgoing) out(`    ${o.edge.kind.padEnd(13)} ${o.edge.confidence.padEnd(8)} -> ${o.other ? o.other.qualifiedName : "? " + o.edge.rawTarget}  L${o.edge.anchor?.startLine}${o.edge.reason ? "  (" + o.edge.reason + ")" : ""}`);
          out(`  incoming (${d.incoming.length}):`); for (const i of d.incoming) out(`    ${i.edge.kind.padEnd(13)} ${i.edge.confidence.padEnd(8)} <- ${i.other?.qualifiedName}  ${i.edge.anchor?.path}:${i.edge.anchor?.startLine}`);
          if (d.source) out(`\n${d.source.text}`);
        } finally { store.close(); }
        return 0;
      }
      case "bridges": {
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
        const exists = await fs.stat(path.resolve(root)).catch(() => null);
        if (!exists) { err(`path not found: ${root}`); return 1; }
        await serveViewer(root, { port: Number(flags.port ?? 0), open: !flags["no-open"], log: err });
        return 0;
      }
      case "setup": return runSetup({ client: flags.client as string | undefined, dryRun: !!flags["dry-run"] || !flags.yes, yes: !!flags.yes, json: !!flags.json }, out);
      case "doctor": return runDoctor({ client: flags.client as string | undefined, json: !!flags.json }, out);
      case "uninstall": return runUninstall({ client: flags.client as string | undefined, yes: !!flags.yes, json: !!flags.json }, out);
      default: err(`unknown command: ${cmd}\n`); out(HELP); return 2;
    }
  } catch (e) {
    err(`error: ${(e as Error).message}`);
    return 1;
  }
}

function resolveId(store: Awaited<ReturnType<typeof openIndex>>, q: string): string | null {
  if (store.getNode(q)) return q;
  const exact = store.findNodes({ qualifiedName: q, limit: 5 }).filter((n) => n.kind !== "folder");
  if (exact.length === 1) return exact[0]!.id;
  const byName = store.findNodes({ name: q, limit: 10 }).filter((n) => n.kind !== "folder" && n.kind !== "file");
  if (byName.length === 1) return byName[0]!.id;
  const matches = findSymbol(store, q, undefined, 10);
  if (matches.length === 0) return null;
  if (matches.length > 1 && matches[0]!.name !== q) {
    process.stderr.write(`'${q}' is ambiguous; using ${matches[0]!.qualifiedName} (${matches[0]!.path}). Others:\n`);
    for (const m of matches.slice(1, 6)) process.stderr.write(`  ${m.id}  ${m.qualifiedName}  ${m.path}\n`);
  }
  return matches[0]!.id;
}

function parse(argv: string[]): { cmd: string | undefined; positional: string[]; flags: Record<string, string | boolean> } {
  const flags: Record<string, string | boolean> = {}; const positional: string[] = [];
  let cmd: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2); const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && ["client", "port", "depth", "kind", "limit", "min", "framework"].includes(key)) { flags[key] = next; i++; }
      else flags[key] = true;
    } else if (cmd === undefined) cmd = a;
    else positional.push(a);
  }
  return { cmd, positional, flags };
}
