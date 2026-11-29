import { promises as fs, constants as fsc } from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { CLIENTS, clientById, pathContext, type ClientDef, type PathContext } from "./clients.js";

/**
 * Setup, doctor, uninstall (D21). Setup is a reviewed transaction: dry-run by default, prints every file it would touch,
 * backs up before writing, changes are additive and idempotent. It never installs anything else.
 */

const SERVER_KEY = "skein";
const SKILL_NAME = "skein";

interface Launcher { command: string; args: string[] }

function packageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/application → package root
  return path.resolve(here, "..", "..");
}

async function launcher(): Promise<Launcher> {
  const root = packageRoot();
  const dispatcher = path.join(root, "scripts", "skein.mjs");
  await fs.access(dispatcher);
  // Pin the exact Node binary that runs setup (>= 22.5), so the client does not pick an older Node from PATH.
  return { command: process.execPath, args: [dispatcher, "mcp"] };
}

interface PlanItem {
  client: ClientDef;
  configPath: string;
  exists: boolean;
  action: "create" | "update" | "unchanged" | "error";
  detail: string;
  newContent?: string;
  skillDir?: string;
  skillAction?: "install" | "update" | "unchanged";
}

async function planClient(c: ClientDef, ctx: PathContext, l: Launcher): Promise<PlanItem> {
  const configPath = c.configPath(ctx);
  let current: string | null = null;
  try { current = await fs.readFile(configPath, "utf8"); } catch { current = null; }
  let newContent: string;
  try { newContent = render(c, current, l); }
  catch (e) { return { client: c, configPath, exists: current !== null, action: "error", detail: (e as Error).message }; }
  const item: PlanItem = { client: c, configPath, exists: current !== null,
    action: current === null ? "create" : current === newContent ? "unchanged" : "update",
    detail: current === null ? `create with ${SERVER_KEY} server entry` : current === newContent ? "already registered" : `add or refresh ${SERVER_KEY} server entry (other settings kept)`, newContent };
  if (c.skillsDir) {
    const dir = path.join(c.skillsDir(ctx), SKILL_NAME);
    item.skillDir = dir;
    const installed = await fs.readFile(path.join(dir, "SKILL.md"), "utf8").catch(() => null);
    const src = await fs.readFile(path.join(packageRoot(), "skills", SKILL_NAME, "SKILL.md"), "utf8").catch(() => null);
    item.skillAction = installed === null ? "install" : installed === src ? "unchanged" : "update";
  }
  return item;
}

function render(c: ClientDef, current: string | null, l: Launcher): string {
  switch (c.format) {
    case "json-mcpServers": case "json-servers": case "json-opencode": {
      let obj: Record<string, unknown> = {};
      if (current && current.trim()) {
        try { obj = JSON.parse(current) as Record<string, unknown>; } catch (e) { throw new Error(`${c.displayName} config is not valid JSON (${(e as Error).message}); Skein left it unchanged. Repair it by hand (or in ${c.displayName}), then run setup again`); }
        if (typeof obj !== "object" || obj === null || Array.isArray(obj)) throw new Error("config root is not an object");
      }
      if (c.format === "json-opencode") {
        const mcp = (obj.mcp as Record<string, unknown> | undefined) ?? {};
        mcp[SERVER_KEY] = { type: "local", command: [l.command, ...l.args], enabled: true };
        obj.mcp = mcp;
      } else {
        const key = c.format === "json-servers" ? "servers" : "mcpServers";
        const servers = (obj[key] as Record<string, unknown> | undefined) ?? {};
        servers[SERVER_KEY] = c.format === "json-servers" ? { type: "stdio", command: l.command, args: l.args } : { command: l.command, args: l.args };
        obj[key] = servers;
      }
      return JSON.stringify(obj, null, 2) + "\n";
    }
    case "toml-codex": {
      const block = `[mcp_servers.${SERVER_KEY}]\ncommand = ${JSON.stringify(l.command)}\nargs = ${JSON.stringify(l.args)}\n`;
      if (!current) return block;
      const lines = current.split("\n");
      const start = lines.findIndex((ln) => ln.trim() === `[mcp_servers.${SERVER_KEY}]`);
      if (start < 0) return current.replace(/\s*$/, "\n\n") + block;
      let end = start + 1;
      while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++;
      return [...lines.slice(0, start), ...block.trimEnd().split("\n"), ...lines.slice(end)].join("\n");
    }
  }
}

async function installedClients(ctx: PathContext, only?: string): Promise<ClientDef[]> {
  if (only) { const c = clientById(only); if (!c) throw new Error(`unknown client '${only}'. Known: ${CLIENTS.map((x) => x.id).join(", ")}`); return [c]; }
  const out: ClientDef[] = [];
  for (const c of CLIENTS) {
    const p = c.configPath(ctx);
    const dirExists = await fs.stat(path.dirname(p)).then(() => true).catch(() => false);
    const fileExists = await fs.stat(p).then(() => true).catch(() => false);
    if (dirExists || fileExists) out.push(c);
  }
  return out;
}

export async function runSetup(opts: { client?: string | undefined; dryRun: boolean; yes: boolean; json: boolean }, out: (s: string) => void): Promise<number> {
  const ctx = pathContext();
  const l = await launcher();
  const clients = await installedClients(ctx, opts.client);
  if (!clients.length) { out("no supported agent or IDE found on this machine. Use --client <id> to force one: " + CLIENTS.map((c) => c.id).join(", ")); return 1; }
  const plan: PlanItem[] = [];
  for (const c of clients) plan.push(await planClient(c, ctx, l));
  if (opts.json) out(JSON.stringify({ dryRun: opts.dryRun, launcher: l, plan: plan.map((p) => ({ client: p.client.id, configPath: p.configPath, action: p.action, detail: p.detail, skillDir: p.skillDir, skillAction: p.skillAction })) }, null, 2));
  else {
    out(`Skein setup ${opts.dryRun ? "(dry run: nothing will be written; add --yes to apply)" : ""}`);
    out(`MCP command: ${l.command} ${l.args.join(" ")}`);
    for (const p of plan) {
      out(`\n${p.client.displayName} (${p.client.id})`);
      out(`  config: ${p.configPath}  → ${p.action}: ${p.detail}`);
      if (p.action === "create" || p.action === "update") out(`  backup: ${p.configPath}.skein.backup${p.exists ? "" : " (none needed, file is new)"}`);
      if (p.skillDir) out(`  skill:  ${p.skillDir}  → ${p.skillAction}`);
      if (p.client.notes) out(`  note:   ${p.client.notes}`);
    }
  }
  if (opts.dryRun) return 0;
  for (const p of plan) {
    if (p.action === "error") continue;
    if ((p.action === "create" || p.action === "update") && p.newContent !== undefined) {
      await fs.mkdir(path.dirname(p.configPath), { recursive: true });
      if (p.exists) await backup(p.configPath);
      await fs.writeFile(p.configPath, p.newContent);
    }
    if (p.skillDir && p.skillAction !== "unchanged") await copyDir(path.join(packageRoot(), "skills", SKILL_NAME), p.skillDir);
  }
  if (!opts.json) out("\nDone. Restart the agent(s) so they pick up the new server, then ask: \"what breaks if I change <function>?\"");
  return 0;
}

export async function runDoctor(opts: { client?: string | undefined; json: boolean }, out: (s: string) => void): Promise<number> {
  const ctx = pathContext();
  const l = await launcher();
  const clients = await installedClients(ctx, opts.client);
  const rows: { client: string; configPath: string; registered: boolean; launcherOk: boolean; skill: string; healthy: boolean; detail: string }[] = [];
  for (const c of clients) {
    const p = c.configPath(ctx);
    const current = await fs.readFile(p, "utf8").catch(() => null);
    let registered = false; let detail = "";
    if (current === null) detail = "config file not found";
    else if (c.format === "toml-codex") registered = current.includes(`[mcp_servers.${SERVER_KEY}]`);
    else { try { const o = JSON.parse(current) as Record<string, Record<string, unknown>>; const k = c.format === "json-servers" ? "servers" : c.format === "json-opencode" ? "mcp" : "mcpServers"; registered = !!o[k]?.[SERVER_KEY]; } catch { detail = "config is not valid JSON"; } }
    if (current !== null && !registered && !detail) detail = "no skein entry; run skein setup";
    const launcherOk = await fs.access(l.args[0]!).then(() => true).catch(() => false);
    let skill = "n/a";
    if (c.skillsDir) {
      const installed = await fs.readFile(path.join(c.skillsDir(ctx), SKILL_NAME, "SKILL.md"), "utf8").catch(() => null);
      const src = await fs.readFile(path.join(packageRoot(), "skills", SKILL_NAME, "SKILL.md"), "utf8").catch(() => null);
      skill = installed === null ? "missing" : installed === src ? "installed" : "outdated";
    }
    rows.push({ client: c.id, configPath: p, registered, launcherOk, skill, healthy: registered && launcherOk && skill !== "outdated" && skill !== "missing" || (registered && launcherOk && skill === "n/a"), detail });
  }
  const healthy = rows.length > 0 && rows.every((r) => r.healthy);
  if (opts.json) out(JSON.stringify({ healthy, launcher: l, clients: rows }, null, 2));
  else {
    out(`Skein doctor — launcher ${l.command} ${l.args.join(" ")}`);
    for (const r of rows) out(`  ${r.healthy ? "ok  " : "FAIL"} ${r.client.padEnd(14)} registered=${r.registered} skill=${r.skill}  ${r.configPath}${r.detail ? "  (" + r.detail + ")" : ""}`);
    if (!rows.length) out("  no supported clients detected");
    out(healthy ? "all good" : "something needs attention; `skein setup --yes` repairs registrations. Doctor cannot tell whether a running agent has connected: restart it after setup.");
  }
  return healthy ? 0 : 1;
}

/** One file (or folder) uninstall changed, created or removed; every one is printed, so nothing happens unannounced. */
interface FileChange { path: string; change: "modified" | "deleted" | "created" | "removed folder"; why: string }

const exists = (p: string) => fs.stat(p).then(() => true, () => false);

export async function runUninstall(opts: { client?: string | undefined; yes: boolean; json: boolean }, out: (s: string) => void): Promise<number> {
  const ctx = pathContext();
  const clients = await installedClients(ctx, opts.client);
  const actions: string[] = [];
  const files: FileChange[] = [];
  for (const c of clients) {
    const p = c.configPath(ctx);
    const current = await fs.readFile(p, "utf8").catch(() => null);
    if (current !== null) {
      // No first backup means setup found no file here and created it: everything in it besides the user's later
      // additions is Skein's (the entry and its container key).
      const createdBySkein = !(await exists(`${p}.skein.backup`));
      let next = current; let onlyScaffolding = false;
      if (c.format === "toml-codex") {
        const lines = current.split("\n"); const start = lines.findIndex((ln) => ln.trim() === `[mcp_servers.${SERVER_KEY}]`);
        if (start >= 0) {
          // the table and its sub-tables ([mcp_servers.skein.env] ...): a leftover sub-table would declare a server with no command
          const own = (ln: string) => ln.trim() === `[mcp_servers.${SERVER_KEY}]` || ln.trim().startsWith(`[mcp_servers.${SERVER_KEY}.`);
          const kept: string[] = []; let skipping = false;
          for (const ln of lines) { if (/^\s*\[/.test(ln)) skipping = own(ln); if (!skipping) kept.push(ln); }
          next = kept.join("\n");
          onlyScaffolding = next.trim() === "";
        }
      } else {
        try {
          const o = JSON.parse(current) as Record<string, Record<string, unknown>>; const k = c.format === "json-servers" ? "servers" : c.format === "json-opencode" ? "mcp" : "mcpServers";
          if (o[k]?.[SERVER_KEY]) {
            delete o[k]![SERVER_KEY];
            // The container key goes too when it is now empty and the state before Skein did not have it.
            if (Object.keys(o[k]!).length === 0 && !(await keyBeforeSkein(p, k, createdBySkein))) delete o[k];
            onlyScaffolding = Object.keys(o).length === 0;
            next = JSON.stringify(o, null, 2) + "\n";
          }
        } catch { /* leave */ }
      }
      // Removing the entry gave back exactly the state before Skein: write that state's own bytes (its formatting), and
      // no new backup is needed because `<file>.skein.backup` already holds it.
      const before = createdBySkein || next === current ? null : await fs.readFile(`${p}.skein.backup`, "utf8").catch(() => null);
      let restored = false;
      if (before !== null) {
        if (c.format === "toml-codex") restored = next.trimEnd() === before.trimEnd();
        else { try { restored = JSON.stringify(JSON.parse(next)) === JSON.stringify(JSON.parse(before)); } catch { restored = false; } }
        if (restored) next = before;
      }
      if (next !== current) {
        actions.push(`${c.id}: remove ${SERVER_KEY} from ${p}`);
        if (onlyScaffolding && createdBySkein) {
          files.push({ path: p, change: "deleted", why: "Skein created this file and nothing else is in it" });
          if (opts.yes) await fs.rm(p, { force: true });
        } else {
          // A backup is made only when the file holds something besides Skein's own entry. It is always a dated copy:
          // `<file>.skein.backup` stays reserved for the state before Skein.
          if (!onlyScaffolding && !restored) {
            const b = opts.yes ? await backup(p, { dated: true }) : `${p}.skein.backup-<timestamp>`;
            files.push({ path: b, change: "created", why: "backup of the file before this change" });
          }
          files.push({ path: p, change: "modified", why: restored ? `removed the ${SERVER_KEY} entry; now identical to ${p}.skein.backup, the state before Skein` : `removed the ${SERVER_KEY} entry` });
          if (opts.yes) await fs.writeFile(p, next);
        }
      }
    }
    if (c.skillsDir) {
      const dir = path.join(c.skillsDir(ctx), SKILL_NAME);
      if (await exists(dir)) {
        // Only what Skein put there: files whose content is still what setup wrote. A same-named skill of the user's own,
        // or files the user added or edited, stay.
        const mine = await skeinFiles(dir);
        if (!mine.length) actions.push(`${c.id}: skill folder ${dir} was not installed by Skein; left in place`);
        else {
          actions.push(`${c.id}: remove skill files ${mine.join(", ")} from ${dir}`);
          for (const f of mine) files.push({ path: path.join(dir, f), change: "deleted", why: "skill file installed by Skein, unchanged since" });
          if (opts.yes) {
            for (const f of mine) await fs.rm(path.join(dir, f), { force: true });
            for (const d of await removeEmptyDirs(dir)) files.push({ path: d, change: "removed folder", why: "empty after removing Skein's files" });
          }
        }
      }
    }
  }
  if (opts.json) out(JSON.stringify({ applied: opts.yes, actions, files }, null, 2));
  else {
    out(opts.yes ? "Removed:" : "Would remove (add --yes to apply):"); for (const a of actions) out("  " + a); if (!actions.length) out("  nothing registered");
    if (files.length) { out(opts.yes ? "Files changed:" : "Files that would change:"); for (const f of files) out(`  ${f.change.padEnd(14)} ${f.path}  (${f.why})`); }
  }
  return 0;
}

/** Whether the state before Skein (the first backup) already had this top-level key. A file Skein created had nothing. */
async function keyBeforeSkein(file: string, key: string, createdBySkein: boolean): Promise<boolean> {
  if (createdBySkein) return false;
  try { const o = JSON.parse(await fs.readFile(`${file}.skein.backup`, "utf8")) as Record<string, unknown>; return typeof o === "object" && o !== null && key in o; }
  catch { return true; } // unreadable backup: keep the key rather than guess
}

/**
 * Back up a file before changing it and return the backup's path. The first backup is never overwritten (it holds the
 * state before Skein); later ones, and all of uninstall's (`dated`), are dated and never overwrite either.
 */
async function backup(file: string, opts: { dated?: boolean } = {}): Promise<string> {
  if (!opts.dated) {
    try { await fs.copyFile(file, `${file}.skein.backup`, fsc.COPYFILE_EXCL); return `${file}.skein.backup`; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  for (let i = 0; ; i++) {
    const b = `${file}.skein.backup-${stamp}${i ? "-" + i : ""}`;
    try { await fs.copyFile(file, b, fsc.COPYFILE_EXCL); return b; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST" || i > 100) throw e; }
  }
}

const MANIFEST = ".skein-manifest.json";
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

async function listFiles(dir: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const ent of await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...await listFiles(dir, r)); else if (ent.isFile()) out.push(r);
  }
  return out;
}

/** Hashes of what setup wrote into an installed skill folder (its manifest), plus the packaged skill's current files. */
async function knownHashes(dir: string): Promise<Map<string, Set<string>>> {
  const known = new Map<string, Set<string>>();
  const add = (f: string, h: string) => { const s = known.get(f) ?? new Set<string>(); s.add(h); known.set(f, s); };
  try { for (const [f, h] of Object.entries((JSON.parse(await fs.readFile(path.join(dir, MANIFEST), "utf8")) as { files: Record<string, string> }).files ?? {})) if (typeof h === "string") add(f, h); } catch { /* none */ }
  const src = path.join(packageRoot(), "skills", SKILL_NAME);
  for (const f of await listFiles(src)) add(f, sha(await fs.readFile(path.join(src, f))));
  return known;
}

/** Files in an installed skill folder that Skein wrote and nobody changed since (relative paths), plus the manifest. */
async function skeinFiles(dir: string): Promise<string[]> {
  const known = await knownHashes(dir);
  const out: string[] = [];
  for (const f of await listFiles(dir)) {
    if (f === MANIFEST) continue;
    if (known.get(f)?.has(sha(await fs.readFile(path.join(dir, f))))) out.push(f);
  }
  if (out.length && await fs.stat(path.join(dir, MANIFEST)).then(() => true).catch(() => false)) out.push(MANIFEST);
  return out;
}

/** Remove empty folders under (and including) dir; returns the folders removed. */
async function removeEmptyDirs(dir: string): Promise<string[]> {
  const removed: string[] = [];
  for (const ent of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) if (ent.isDirectory()) removed.push(...await removeEmptyDirs(path.join(dir, ent.name)));
  await fs.rmdir(dir).then(() => removed.push(dir), () => { /* not empty: the user's files stay */ });
  return removed;
}

/** Install the skill. A file that exists with content Skein did not write is backed up first; a manifest records what was written. */
async function copyDir(src: string, dest: string): Promise<void> {
  const known = await knownHashes(dest);
  const written: Record<string, string> = {};
  for (const f of await listFiles(src)) {
    const s = path.join(src, f); const d = path.join(dest, f);
    await fs.mkdir(path.dirname(d), { recursive: true });
    const existing = await fs.readFile(d).catch(() => null);
    if (existing && !known.get(f)?.has(sha(existing))) await backup(d);
    await fs.copyFile(s, d);
    written[f] = sha(await fs.readFile(s));
  }
  await fs.writeFile(path.join(dest, MANIFEST), JSON.stringify({ files: written }, null, 2) + "\n");
}
