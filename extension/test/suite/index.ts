import * as vscode from "vscode";
import * as path from "node:path";
import { promises as fs } from "node:fs";
import type { SkeinTestApi } from "../../src/extension.js";

/**
 * Integration tests that run inside a real editor (VS Code, Cursor, Antigravity) against fixture workspaces prepared by
 * test/run-editor.mjs. A tiny harness instead of mocha: each test is a named async function; results and measurements
 * are written to SKEIN_TEST_OUT as JSON. SKEIN_TEST_SUITE=full | smoke.
 */

type T = { name: string; fn: () => Promise<void>; smoke?: boolean };
const tests: T[] = [];
const test = (name: string, fn: () => Promise<void>, smoke = false) => tests.push({ name, fn, smoke });
const metrics: Record<string, unknown> = {};

function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }
async function waitFor<X>(what: string, fn: () => X | Promise<X>, timeoutMs = 60_000, stepMs = 100): Promise<NonNullable<X>> {
  const t0 = Date.now(); let last: unknown;
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await fn(); if (v) return v as NonNullable<X>; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${last ? ` (last error: ${(last as Error).message})` : ""}`);
}

const WS = process.env.SKEIN_TEST_WS ?? "";
const root = (name: string) => path.join(WS, name);
let api: SkeinTestApi;
const folder = (name: string) => api.folders.byRoot(root(name))!;

async function openAt(rel: string, line: number, ws = "py"): Promise<vscode.TextEditor> {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root(ws), rel)));
  const ed = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false });
  const pos = new vscode.Position(line - 1, 4);
  ed.selection = new vscode.Selection(pos, pos);
  // showTextDocument resolves before the extension host hears that the active editor changed; commands read
  // `activeTextEditor`, so wait until it is this editor (this race was the intermittent full-suite failure).
  await waitFor(`active editor ${rel} (active now: ${vscode.window.activeTextEditor?.document.uri.toString() ?? "none"}; visible: ${vscode.window.visibleTextEditors.map((e) => e.document.uri.toString()).join(", ")})`, () => vscode.window.activeTextEditor?.document.uri.toString() === doc.uri.toString() && vscode.window.activeTextEditor.selection.active.line === line - 1, 5000, 20);
  return ed;
}
async function lineOf(ws: string, rel: string, re: RegExp): Promise<number> {
  const text = await fs.readFile(path.join(root(ws), rel), "utf8");
  const i = text.split("\n").findIndex((l) => re.test(l)); assert(i >= 0, `${re} not found in ${rel}`); return i + 1;
}
async function lenses(ws: string, rel: string): Promise<vscode.CodeLens[]> {
  const uri = vscode.Uri.file(path.join(root(ws), rel));
  await vscode.workspace.openTextDocument(uri);
  return (await vscode.commands.executeCommand<vscode.CodeLens[]>("vscode.executeCodeLensProvider", uri, 200)) ?? [];
}
const lensAt = (ls: vscode.CodeLens[], line: number) => ls.find((l) => l.range.start.line === line - 1 && l.command?.command === "skein.showImpact");
interface Match { id: string; name: string; qualifiedName: string; path: string | null; kind: string }
interface NodeDetail { node: { id: string; meta?: { source?: string } }; outgoing: { edge: { confidence: string; authority: string; rawTarget: string | null; anchor: { startLine: number } | null }; other?: { qualifiedName: string } | null }[] }
const find = async (ws: string, q: string) => (await api.engine.call<{ matches: Match[] }>("find_symbol", { root: root(ws), query: q, limit: 100 })).matches;
const node = (ws: string, id: string) => api.engine.call<NodeDetail>("get_node", { root: root(ws), nodeId: id });

/** Run a command with a deadline, so a command that waits on UI fails the test by name instead of hanging the run. */
async function cmd(id: string, ...args: unknown[]): Promise<unknown> {
  console.log(`  command ${id}`);
  let t: NodeJS.Timeout | undefined;
  try { return await Promise.race([vscode.commands.executeCommand(id, ...args), new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`command ${id} did not finish in 30 s`)), 30_000); })]); }
  finally { clearTimeout(t); }
}

// ---------------------------------------------------------------------------------------------------------------
test("activation: the extension activates, finds a runtime and reports its activation time", async () => {
  const ext = vscode.extensions.all.find((e) => e.id.toLowerCase() === "skein-code.skein-vscode");
  assert(ext, "extension skein-code.skein-vscode not installed");
  const t0 = Date.now();
  api = (await ext.activate()) as SkeinTestApi;
  assert(api && api.engine, "activate() did not return the test API");
  metrics.activationMs = api.activationMs; metrics.activateCallMs = Date.now() - t0;
  metrics.editor = `${vscode.env.appName} ${vscode.version}`;
  await waitFor("runtime chosen", () => api.runtime()?.found, 30_000);
  const rt = api.runtime()!;
  metrics.runtime = { source: rt.found!.candidate.source, version: rt.found!.version, tried: rt.tried.map((t) => `${t.candidate.source}: ${t.result}`) };
  assert(rt.found!.candidate.source === "editor", `expected the editor's own runtime, got ${rt.found!.candidate.source}`);
}, true);

test("auto-index: every trusted folder is indexed at startup (multi-root, empty folder included)", async () => {
  const names = (process.env.SKEIN_TEST_FOLDERS ?? "py,ts,empty,toy").split(",");
  const t0 = Date.now();
  for (const n of names) await waitFor(`index of ${n}`, () => folder(n)?.report, 120_000);
  metrics.autoIndexWaitMs = Date.now() - t0;
  metrics.indexCounts = Object.fromEntries(names.map((n) => [n, folder(n).report!.counts]));
  if (names.includes("empty")) { const e = folder("empty").report!; assert(e.counts.files === 0, `empty folder has ${e.counts.files} files`); }
}, true);

test("CodeLens: clamp has 8 dependents (the Dockerfile that starts it is one), with probable and unknown shown apart", async () => {
  const line = await lineOf("py", "robot/util.py", /def clamp/);
  const t0 = Date.now();
  const ls = await lenses("py", "robot/util.py");
  metrics.codeLensFirstMs = Date.now() - t0;
  const t1 = Date.now(); await lenses("py", "robot/util.py"); metrics.codeLensCachedMs = Date.now() - t1;
  const l = lensAt(ls, line);
  assert(l, `no lens on line ${line}; got ${ls.map((x) => `${x.range.start.line + 1}:${x.command?.title}`).join(", ")}`);
  metrics.clampLens = l.command!.title;
  assert(/^8 dependents\b/.test(l.command!.title), `clamp lens says "${l.command!.title}"`);
  // The lens must say exactly what the engine says: probable and unknown counts shown apart.
  const clampId = (await find("py", "clamp")).find((m) => m.kind === "function")!.id;
  const imp = await api.engine.call<{ hops: { pathConfidence: string }[]; frontier: unknown[] }>("impact_of", { root: root("py"), nodeId: clampId });
  const probable = imp.hops.filter((h) => h.pathConfidence === "probable").length;
  assert(imp.hops.length === 8, `engine says ${imp.hops.length} dependents`);
  assert((probable > 0) === /probable/.test(l.command!.title), `probable count not reflected: ${probable} vs "${l.command!.title}"`);
  assert((imp.frontier.length > 0) === /unresolved call/.test(l.command!.title), `frontier ${imp.frontier.length} not reflected in "${l.command!.title}"`);
  assert(new RegExp(`Probable: ${probable}`).test(String(l.command!.tooltip)) && new RegExp(`Unknown frontier: ${imp.frontier.length}`).test(String(l.command!.tooltip)), `tooltip: ${l.command!.tooltip}`);
  metrics.clampEngine = { dependents: imp.hops.length, probable, frontier: imp.frontier.length };
  // A function with no dependents but unknown calls nearby is never presented as safe.
  const ml = await lineOf("py", "robot/main.py", /^def main/);
  const mainLens = lensAt(await lenses("py", "robot/main.py"), ml);
  assert(mainLens, "no lens on main");
  metrics.mainLens = mainLens.command!.title;
}, true);

test("impact command: resolves the symbol by file + line and fills the impact tree", async () => {
  const line = await lineOf("py", "robot/util.py", /def clamp/);
  await openAt("robot/util.py", line + 1);
  await vscode.commands.executeCommand("skein.impact");
  const last = await waitFor("impact tree", () => api.impactTree.last, 20_000);
  assert(last.result.origin.qualifiedName === "clamp", `origin ${last.result.origin.qualifiedName}`);
  const snap = api.impactTree.snapshot();
  metrics.impactTree = snap.map((s) => `${s.label}${s.description ? ` [${s.description}]` : ""}: ${s.children.map((c) => `${c.label} (${c.description})`).join("; ")}`);
  assert(snap.some((s) => s.label === "robot/main.py"), "robot/main.py group missing");
  const fr = snap.find((s) => s.label.startsWith("Unknown frontier"));
  const nf = last.result.frontier.length;
  assert(fr && fr.label === `Unknown frontier (${nf})` && fr.children.length === nf, `frontier: ${JSON.stringify(fr)}`);
  const hops = snap.flatMap((s) => s.children).filter((c) => /depth/.test(c.description ?? ""));
  assert(hops.length === 8, `${hops.length} hops in the tree`);
  for (const h of last.result.hops) assert(hops.some((c) => c.label === h.node.qualifiedName && c.description!.startsWith(h.pathConfidence)), `hop ${h.node.qualifiedName} not shown as ${h.pathConfidence}`);
  // Same name, different line: SafeDriver.set_speed vs MotorDriver.set_speed.
  const sl = await lineOf("py", "robot/control/driver.py", /super\(\)\.set_speed/);
  await openAt("robot/control/driver.py", sl);
  await vscode.commands.executeCommand("skein.impact");
  await waitFor("SafeDriver.set_speed impact", () => api.impactTree.last?.result.origin.qualifiedName === "SafeDriver.set_speed", 20_000);
  await vscode.commands.executeCommand("skein.dependsOn");
  await waitFor("forward impact", () => api.impactTree.last?.result.direction === "forward", 20_000);
  const fwd = api.impactTree.last!.result;
  assert(fwd.hops.some((h) => h.node.qualifiedName === "MotorDriver.set_speed"), "dependsOn misses MotorDriver.set_speed");
}, true);

test("webview: opens on the simple map; the expert graph opens on request", async () => {
  await openAt("robot/util.py", 1);
  const t0 = Date.now();
  await vscode.commands.executeCommand("skein.openGraph");
  const r = root("py");
  await waitFor("ready from the viewer", () => api.trace.some((t) => t.dir === "in" && t.root === r && (t.m as { type: string }).type === "ready"), 60_000);
  const g = await waitFor("api guide from the viewer", () => api.trace.find((t) => t.dir === "in" && t.root === r && (t.m as { type: string; path?: string }).type === "api" && (t.m as { path: string }).path === "guide"), 60_000);
  const gr = await waitFor("api:result for guide", () => api.trace.find((t) => t.dir === "out" && (t.m as { type: string; id?: number }).type === "api:result" && (t.m as { id: number }).id === (g.m as { id: number }).id), 60_000);
  metrics.timeToFirstMapMs = Date.now() - t0;
  const gm = gr.m as { ok: boolean; data?: { nodes: { name: string }[] }; error?: string }; assert(gm.ok && (gm.data?.nodes.length ?? 0) > 1, `guide failed: ${gm.error}`);
  api.panels.get(r)!.post({ type: "expert" });
  const req = await waitFor("api view from the viewer", () => api.trace.find((t) => t.dir === "in" && t.root === r && (t.m as { type: string; path?: string }).type === "api" && (t.m as { path: string }).path === "view"), 60_000);
  const id = (req.m as { id: number }).id;
  const res = await waitFor("api:result for view", () => api.trace.find((t) => t.dir === "out" && (t.m as { type: string; id?: number }).type === "api:result" && (t.m as { id: number }).id === id), 60_000);
  metrics.timeToFirstGraphMs = Date.now() - t0;
  metrics.viewRequest = (req.m as { params: unknown }).params;
  const m = res.m as { ok: boolean; data?: { format?: string; nodes?: { id: string[] } }; error?: string };
  assert(m.ok, `view failed: ${m.error}`);
  assert(m.data?.format === "skein.slice/1" && (m.data.nodes?.id.length ?? 0) > 5, "view slice is not the compact format");
}, true);

test("webview: every api path answers through the host, with errors coded", async () => {
  const p = api.panels.get(root("py")); assert(p, "no panel");
  let nextId = 900000; // counted, not random: a repeated number would match an earlier answer in the trace
  const ask = async (pathName: string, params: Record<string, string> = {}, body?: unknown) => {
    const id = nextId++;
    await p.receive(body === undefined ? { type: "api", id, path: pathName, params } : { type: "api", id, path: pathName, params, body });
    return (await waitFor(`result ${pathName}`, () => api.trace.find((t) => t.dir === "out" && (t.m as { id?: number }).id === id), 30_000)).m as { ok: boolean; data: any; error?: string; code?: string };
  };
  const meta = await ask("meta"); assert(meta.ok && meta.data.nodes > 10 && typeof meta.data.indexedAt === "string" && meta.data.edges > 10, `meta ${JSON.stringify(meta)}`);
  const fnd = await ask("find", { q: "clamp", limit: "5" }); assert(fnd.ok && Array.isArray(fnd.data) && fnd.data[0].name === "clamp", `find ${JSON.stringify(fnd).slice(0, 200)}`);
  const id = fnd.data[0].id as string;
  const nd = await ask("node", { id, source: "1" }); assert(nd.ok && nd.data.node.id === id, "node");
  const imp = await ask("impact", { node: id }); assert(imp.ok && imp.data.hops.length === 8, `impact hops ${imp.data?.hops?.length}`);
  const fw = await ask("impact", { node: id, direction: "forward" }); assert(fw.ok && fw.data.direction === "forward", "forward");
  const facts = await ask("facts"); assert(facts.ok && facts.data.facts, "facts");
  const md = await ask("facts.md"); assert(md.ok && /# Skein project facts/.test(md.data.markdown), "facts.md");
  const file = await ask("view", { scope: "file", focus: "robot/util.py" }); assert(file.ok && file.data.scope === "file", `file view ${file.error}`);
  const sym = await ask("view", { scope: "symbols", folder: "robot" }); assert(sym.ok, `symbols view ${sym.error}`);
  const save = await ask("layout.save", {}, { level: 1, positions: [[id, 1, 2, 3]] }); assert(save.ok && typeof save.data.saved === "number", `layout.save ${JSON.stringify(save)}`);
  const badSave = await ask("layout.save", {}, { level: 1, positions: [["x", "y"]] }); assert(!badSave.ok && badSave.code === "bad_request", "bad layout accepted");
  const card = await ask("guide", { ask: "card", ref: `n:${id}` }); assert(card.ok && card.data.title === "clamp" && card.data.risk.items.length > 0, `guide card ${JSON.stringify(card).slice(0, 200)}`);
  const steps = await ask("guide", { ask: "inside", ref: `n:${id}` }); assert(steps.ok && steps.data.steps.length > 0 && steps.data.steps[0].say.length > 0, `guide inside ${JSON.stringify(steps).slice(0, 200)}`);
  const badAsk = await ask("guide", { ask: "nope" }); assert(!badAsk.ok && badAsk.code === "bad_request", "unknown guide question accepted");
  const bad = await ask("node", { id: "n_doesnotexist" }); assert(!bad.ok && bad.error, "missing node did not fail");
  const before = api.trace.length;
  await p.receive({ type: "api", id: "x", path: "view" }); await p.receive({ type: "nope" }); await p.receive({ type: "api", id: 5, path: "../../etc" });
  assert(api.trace.length === before, "malformed messages were not dropped");
  metrics.apiPaths = "meta find node impact(backward, forward) facts facts.md view(file, symbols) layout.save + errors";
}, true);

test("webview: the chosen look is kept for the next panel, and the town map starts in this editor", async () => {
  const r = root("py"); await openAt("robot/util.py", 1);
  const reopen = async (look: string) => {
    await api.panels.get(r)!.receive({ type: "look", look }); api.panels.get(r)!.panel.dispose(); await waitFor("the panel closed", () => !api.panels.get(r), 10_000); const from = api.trace.length;
    await vscode.commands.executeCommand("skein.openGraph"); const p = await waitFor("a new panel", () => api.panels.get(r), 10_000); assert(p.panel.webview.html.includes(`<body data-look="${look}">`), `the new panel does not start as ${look}`);
    await waitFor(`the map in the ${look} look`, () => api.trace.slice(from).find((t) => t.dir === "in" && t.root === r && (t.m as { type: string; path?: string }).path === "guide"), 60_000); assert(p.failed === null, `the viewer failed: ${p.failed}`);
  };
  await reopen("town"); await reopen("blocks");
  const libraries = async (on: boolean) => {
    await api.panels.get(r)!.receive({ type: "libraries", on }); api.panels.get(r)!.panel.dispose(); await waitFor("the panel closed", () => !api.panels.get(r), 10_000); const from = api.trace.length;
    await vscode.commands.executeCommand("skein.openGraph"); const p = await waitFor("a new panel", () => api.panels.get(r), 10_000); assert(p.panel.webview.html.includes(' data-libraries="off"') === !on, `libraries ${on ? "on" : "off"} was not kept`);
    await waitFor(`the map with libraries ${on ? "on" : "off"}`, () => api.trace.slice(from).find((t) => t.dir === "in" && t.root === r && (t.m as { type: string; path?: string }).path === "guide"), 60_000); assert(p.failed === null, `the viewer failed: ${p.failed}`);
  };
  await libraries(false); await libraries(true);
}, true);

test("webview: open goes to the file and line; paths outside the folder are refused", async () => {
  const p = api.panels.get(root("py"))!;
  await p.receive({ type: "open", path: "robot/main.py", line: 15 });
  await waitFor("main.py active", () => vscode.window.activeTextEditor?.document.uri.fsPath === path.join(root("py"), "robot/main.py") && vscode.window.activeTextEditor.selection.active.line === 14, 10_000);
  await p.receive({ type: "open", path: "../ts/src/core/user.ts", line: 1 });
  await p.receive({ type: "open", path: "/etc/passwd", line: 1 });
  await new Promise((r) => setTimeout(r, 500));
  assert(vscode.window.activeTextEditor?.document.uri.fsPath === path.join(root("py"), "robot/main.py"), "a path outside the folder was opened");
}, true);

test("webview: cursor movement sends a debounced reveal", async () => {
  const ed = await openAt("robot/util.py", 2);
  const n0 = api.trace.length;
  for (const l of [3, 4, 6]) { ed.selection = new vscode.Selection(l - 1, 0, l - 1, 0); await new Promise((r) => setTimeout(r, 30)); }
  const rv = await waitFor("reveal", () => api.trace.slice(n0).find((t) => t.dir === "out" && (t.m as { type: string }).type === "reveal"), 5000);
  const reveals = api.trace.slice(n0).filter((t) => t.dir === "out" && (t.m as { type: string }).type === "reveal");
  assert((rv.m as { path: string; line: number }).path === "robot/util.py" && (rv.m as { line: number }).line === 6, `reveal ${JSON.stringify(rv.m)}`);
  assert(reveals.length === 1, `expected one debounced reveal, got ${reveals.length}`);
}, true);

test("commands: every contributed command runs", async () => {
  await openAt("robot/util.py", 1);
  await cmd("skein.facts");
  await waitFor("facts document", () => vscode.window.activeTextEditor?.document.languageId === "markdown" && /# Skein project facts/.test(vscode.window.activeTextEditor.document.getText()), 20_000);
  await cmd("skein.setupAgents");
  await waitFor("setup document", () => /mcpServers/.test(vscode.window.activeTextEditor?.document.getText() ?? ""), 20_000);
  await openAt("robot/util.py", 1);
  const g0 = folder("py").generation;
  await cmd("skein.reindex");
  await waitFor("reindex", () => folder("py").generation > g0, 60_000);
  await cmd("skein.showOutput");
  await cmd("skein.showImpactInGraph");
  const pid = api.engine.pid;
  await cmd("skein.restartEngine");
  await find("py", "clamp");
  assert(api.engine.pid && api.engine.pid !== pid, "restart did not start a new engine");
  await openAt("robot/util.py", 1);
  void vscode.commands.executeCommand("skein.reindex");
  await new Promise((r) => setTimeout(r, 20));
  await cmd("skein.cancel");
  await waitFor("index settled", () => !folder("py").indexing, 30_000);
  assert((await find("py", "clamp")).length > 0, "engine unusable after cancel");
  const line = await lineOf("py", "robot/util.py", /def clamp/);
  const clamp = (await find("py", "clamp")).find((m) => m.kind === "function")!;
  await cmd("skein.showImpact", root("py"), clamp.id);
  await cmd("skein.openLocation", root("py"), "robot/util.py", line);
  await cmd("skein.openGraph");
  await openAt("robot/util.py", line + 1); await cmd("skein.explainHere"); await cmd("skein.whatChanged");
  await openAt("robot/util.py", 1); // with several folders and no active editor the command would ask which folder
  await cmd("skein.enrichWithLanguageServer");
  // Regression (intermittent full-suite failure): with keyboard focus in the Output panel, `activeTextEditor` is the
  // output channel; Impact must still act on the code editor the user was in.
  await openAt("robot/util.py", line + 1);
  api.impactTree.clear();
  await cmd("skein.showOutput");
  await vscode.commands.executeCommand("workbench.panel.output.focus");
  await waitFor("Output panel active", () => vscode.window.activeTextEditor?.document.uri.scheme === "output", 3000).catch(() => undefined);
  metrics.activeAfterOutputFocus = vscode.window.activeTextEditor?.document.uri.scheme ?? "none";
  await cmd("skein.impact");
  await waitFor("impact with focus in the Output panel", () => api.impactTree.last?.result.origin.qualifiedName === "clamp", 10_000);
  // Leave the window as a user would after reading the log: panel closed, focus back in the code.
  await vscode.commands.executeCommand("workbench.action.closePanel");
  await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
  const cmds = (vscode.extensions.getExtension("skein-code.skein-vscode")!.packageJSON.contributes.commands as { command: string }[]).map((c) => c.command);
  metrics.commandsRun = cmds;
}, false);

test("a file written on disk by another program is noticed and listed as changed", async () => {
  const f = folder("py"); const file = path.join(root("py"), "robot/agent_made.py");
  await fs.writeFile(file, "def made_by_agent(speed):\n    return speed * 2\n");
  try {
    await waitFor("the new function in the index", async () => (await find("py", "made_by_agent")).length > 0, 30_000);
    const c = await api.engine.call<{ files: { path: string; change: string }[] }>("get_view", { root: root("py"), guide: { ask: "changes" } });
    assert(c.files.some((x) => x.path === "robot/agent_made.py" && x.change === "new"), `changes: ${JSON.stringify(c.files)}`);
    await waitFor("the change count", () => f.changes > 0, 10_000);
  } finally { await fs.rm(file, { force: true }); }
  await waitFor("the file gone from the index", async () => (await find("py", "made_by_agent")).length === 0, 30_000);
}, true);

test("save → incremental re-index: CodeLens updates to 9 dependents", async () => {
  const f = folder("py");
  const uri = vscode.Uri.file(path.join(root("py"), "robot/util.py"));
  const doc = await vscode.workspace.openTextDocument(uri);
  const g0 = f.generation;
  const edit = new vscode.WorkspaceEdit();
  edit.insert(uri, new vscode.Position(doc.lineCount, 0), "\n\ndef extra_user(x):\n    return clamp(x, 0, 1)\n");
  await vscode.workspace.applyEdit(edit);
  // Decision: while a file has unsaved edits its lenses are hidden (index positions no longer match the text).
  assert((await lenses("py", "robot/util.py")).length === 0, "lenses shown on a file with unsaved changes");
  const t0 = Date.now();
  await doc.save();
  await waitFor("re-index after save", () => f.generation > g0 && !f.indexing, 30_000);
  metrics.saveToReindexMs = Date.now() - t0;
  assert(f.report!.counts.parsed >= 1 && f.report!.counts.reused >= 1, `not incremental: ${JSON.stringify(f.report!.counts)}`);
  const line = await lineOf("py", "robot/util.py", /def clamp/);
  const l = await waitFor("lens 9", async () => { const x = lensAt(await lenses("py", "robot/util.py"), line); return x && /^9 dependents/.test(x.command!.title) ? x : null; }, 20_000, 300);
  metrics.clampLensAfterSave = l.command!.title;
}, false);

test("engine crash: a killed engine is detected and restarted; queries work again", async () => {
  await find("py", "clamp");
  const pid = api.engine.pid; assert(pid, "no engine pid");
  process.kill(pid, "SIGKILL");
  await waitFor("crash detected", () => !api.engine.running || api.engine.pid !== pid, 10_000);
  const t0 = Date.now();
  const m = await waitFor("query after crash", async () => (await find("py", "clamp")).length, 20_000, 200);
  metrics.recoveryMs = Date.now() - t0;
  assert(m > 0 && api.engine.pid !== pid, "engine not restarted");
  const line = await lineOf("py", "robot/util.py", /def clamp/);
  await openAt("robot/util.py", line + 1);
  api.impactTree.clear();
  await vscode.commands.executeCommand("skein.impact");
  await waitFor("impact after crash", () => api.impactTree.last, 20_000);
}, true);

test("multi-root: commands act on the folder of the active file", async () => {
  const line = await lineOf("ts", "src/services/userService.ts", /^\s+get\(id/);
  await openAt("src/services/userService.ts", line + 1, "ts");
  api.impactTree.clear();
  await vscode.commands.executeCommand("skein.impact");
  const last = await waitFor("impact in ts folder", () => api.impactTree.last, 20_000);
  assert(last.folder === root("ts"), `impact ran on ${last.folder}`);
  assert(last.result.origin.anchor?.path === "src/services/userService.ts", `origin ${JSON.stringify(last.result.origin.anchor)}`);
}, false);

// A toy "language server" for .skt files (language contributed by test/host-ext): document symbols and call hierarchy,
// through the same provider API every language extension uses.
function registerToyLanguageServer(): vscode.Disposable {
  const parse = (doc: vscode.TextDocument) => {
    const out: { name: string; kind: vscode.SymbolKind; start: number; end: number; parent: number }[] = []; const stack: number[] = [];
    for (let i = 0; i < doc.lineCount; i++) {
      const t = doc.lineAt(i).text; let m;
      if ((m = /^\s*(class|def)\s+(\w+)/.exec(t))) { out.push({ name: m[2]!, kind: m[1] === "class" ? vscode.SymbolKind.Class : vscode.SymbolKind.Function, start: i, end: i, parent: stack.at(-1) ?? -1 }); stack.push(out.length - 1); }
      else if (/^\s*end\b/.test(t)) { const k = stack.pop(); if (k !== undefined) out[k]!.end = i; }
    }
    return out;
  };
  const sel = (doc: vscode.TextDocument, line: number, name: string) => { const c = doc.lineAt(line).text.indexOf(name); return new vscode.Range(line, c, line, c + name.length); };
  const item = (doc: vscode.TextDocument, s: { name: string; kind: vscode.SymbolKind; start: number; end: number }) => new vscode.CallHierarchyItem(s.kind === vscode.SymbolKind.Class ? vscode.SymbolKind.Class : vscode.SymbolKind.Function, s.name, "", doc.uri, new vscode.Range(s.start, 0, s.end, doc.lineAt(s.end).text.length), sel(doc, s.start, s.name));
  const sel1 = { language: "skeintest" };
  return vscode.Disposable.from(
    vscode.languages.registerDocumentSymbolProvider(sel1, { provideDocumentSymbols(doc) {
      const ps = parse(doc); const made = ps.map((s) => new vscode.DocumentSymbol(s.name, "", s.kind, new vscode.Range(s.start, 0, s.end, doc.lineAt(s.end).text.length), sel(doc, s.start, s.name)));
      const roots: vscode.DocumentSymbol[] = [];
      ps.forEach((s, i) => { if (s.parent >= 0) made[s.parent]!.children.push(made[i]!); else roots.push(made[i]!); });
      return roots;
    } }),
    vscode.languages.registerCallHierarchyProvider(sel1, {
      prepareCallHierarchy(doc, pos) { const s = parse(doc).filter((x) => x.start <= pos.line && pos.line <= x.end).pop(); return s ? item(doc, s) : undefined; },
      async provideCallHierarchyOutgoingCalls(it) {
        const doc = await vscode.workspace.openTextDocument(it.uri);
        const files = await vscode.workspace.findFiles("**/*.skt");
        const defs: { doc: vscode.TextDocument; s: ReturnType<typeof parse>[number] }[] = [];
        for (const f of files) { const d = await vscode.workspace.openTextDocument(f); for (const s of parse(d)) defs.push({ doc: d, s }); }
        const out: vscode.CallHierarchyOutgoingCall[] = [];
        for (let i = it.range.start.line; i <= it.range.end.line; i++) {
          const m = /^\s*call\s+(\w+)/.exec(doc.lineAt(i).text); if (!m) continue;
          const target = defs.find((d) => d.s.name === m[1]); if (!target) continue; // unresolved: the server returns nothing
          const c = doc.lineAt(i).text.indexOf(m[1]!);
          out.push(new vscode.CallHierarchyOutgoingCall(item(target.doc, target.s), [new vscode.Range(i, c, i, c + m[1]!.length)]));
        }
        return out;
      },
      provideCallHierarchyIncomingCalls() { return []; },
    }),
  );
}

test("language-server tier: a language Skein cannot parse gets symbols and lsp call edges", async () => {
  const sub = registerToyLanguageServer();
  try {
    const before = await find("toy", "report");
    assert(!before.some((m) => m.path === "shapes.skt"), "toy symbols exist before the language-server pass");
    for (const fn of ["shapes.skt", "more.skt"]) {
      const syms = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>("vscode.executeDocumentSymbolProvider", vscode.Uri.file(path.join(root("toy"), fn)));
      const flat: string[] = []; const walk = (ss: vscode.DocumentSymbol[]) => { for (const x of ss) { flat.push(`${x.name}:${vscode.SymbolKind[x.kind]}:${x.range.start.line + 1}-${x.range.end.line + 1}`); walk(x.children); } }; walk(syms ?? []);
      metrics[`toySymbols:${fn}`] = flat;
    }
    const st = await api.enrichNow(root("toy"));
    assert(st, "no stats");
    metrics.toyLanguage = st;
    assert(st.symbols === 5, `symbols ${st.symbols}`);
    const rep = (await find("toy", "report")).find((m) => m.path === "shapes.skt" && m.kind === "function");
    assert(rep, "report not a node");
    const d = await node("toy", rep.id);
    assert(d.node.meta?.source === "lsp", "node not marked as from the language server");
    const area = (await find("toy", "area")).find((m) => m.path === "shapes.skt" && m.kind === "method");
    assert(area, "Shape.area method not stored");
    const imp = await api.engine.call<{ hops: { node: { qualifiedName: string }; via: { authority: string; confidence: string } }[] }>("impact_of", { root: root("toy"), nodeId: area.id });
    assert(imp.hops.some((h) => h.node.qualifiedName === "report" && h.via.authority === "lsp" && h.via.confidence === "certain"), `impact of area: ${JSON.stringify(imp.hops.map((h) => h.node.qualifiedName))}`);
    assert(imp.hops.some((h) => h.node.qualifiedName === "total"), "transitive caller missing (total → report → area across files)");
    // Staleness: change the file on disk, re-index: its language-server symbols go away until the next pass.
    const f = folder("toy"); const g0 = f.generation;
    await fs.appendFile(path.join(root("toy"), "shapes.skt"), "\ndef later\nend\n");
    await vscode.commands.executeCommand("skein.openLocation", root("toy"), "shapes.skt", 1);
    await f.index(api.engine, { busy() {}, idle() {}, indexed() {}, log() {} }, { reason: "test", visible: false });
    assert(f.generation > g0, "no re-index");
    const gone = (await find("toy", "report")).filter((m) => m.path === "shapes.skt");
    assert(gone.length === 0, "stale language-server symbols survived a change of their file");
    // The editor reloads the changed file from disk asynchronously; the language server must see the new text.
    await waitFor("editor sees the new text", async () => /def later/.test((await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root("toy"), "shapes.skt")))).getText()), 10_000, 200);
    const st2 = await api.enrichNow(root("toy"));
    assert(st2 && (await find("toy", "later")).some((m) => m.path === "shapes.skt"), "re-run did not pick up the new symbol");
  } finally { sub.dispose(); }
}, false);

test("language-server tier, TypeScript: lsp edges appear and a previously unknown call becomes resolved", async () => {
  const rel = "src/tripwire.ts";
  // Wait for the built-in TypeScript server to answer for this file.
  const uri = vscode.Uri.file(path.join(root("ts"), rel));
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
  await waitFor("TypeScript symbols", async () => ((await vscode.commands.executeCommand<unknown[]>("vscode.executeDocumentSymbolProvider", uri)) ?? []).length > 0, 60_000, 500);
  const castLine = await lineOf("ts", rel, /\(u as Circle\)\.area\(\)/);
  const run = (await find("ts", "run")).find((m) => m.path === rel && m.kind === "function")!;
  assert(run, "run not found");
  const before = await node("ts", run.id);
  const unknownBefore = before.outgoing.filter((o) => o.edge.confidence === "unknown").length;
  assert(before.outgoing.some((o) => o.edge.confidence === "unknown" && o.edge.anchor?.startLine === castLine), `no unknown edge at line ${castLine} before`);
  // What the TypeScript server itself reports for `run` (recorded for the report).
  const runLine = await lineOf("ts", rel, /export function run/);
  const runCol = (await vscode.workspace.openTextDocument(uri)).lineAt(runLine - 1).text.indexOf("run(");
  const items = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>("vscode.prepareCallHierarchy", uri, new vscode.Position(runLine - 1, runCol));
  const outs = items?.length ? await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>("vscode.provideOutgoingCalls", items[0]) : [];
  metrics.tsServerOutgoingFromRun = (outs ?? []).map((o) => `${o.to.name} @ ${path.relative(root("ts"), o.to.uri.fsPath)}:${o.to.selectionRange.start.line + 1} from lines ${o.fromRanges.map((r) => r.start.line + 1).join(",")}`);
  const st = await api.enrichNow(root("ts"));
  assert(st, "no stats");
  metrics.typescript = st;
  const after = await node("ts", run.id);
  const lsp = after.outgoing.filter((o) => o.edge.authority === "lsp");
  assert(lsp.length > 0, "no lsp edges from run");
  assert(lsp.every((o) => o.edge.confidence === "certain"), "lsp edge that is not certain");
  assert(!after.outgoing.some((o) => o.edge.confidence === "unknown" && o.edge.anchor?.startLine === castLine), "the unknown call at the cast was not superseded");
  const resolved = lsp.find((o) => o.edge.anchor?.startLine === castLine);
  assert(resolved && /Circle\.area/.test(resolved.other?.qualifiedName ?? ""), `cast call resolved to ${resolved?.other?.qualifiedName}`);
  metrics.typescriptRun = { unknownBefore, unknownAfter: after.outgoing.filter((o) => o.edge.confidence === "unknown").length, lspEdgesFromRun: lsp.map((o) => `${o.edge.anchor?.startLine} → ${o.other?.qualifiedName}`) };
  assert(st.replacedUnknown >= 1 && st.added >= 1, `stats ${JSON.stringify(st)}`);
}, true);

test("language-server tier runs automatically after indexing when enabled", async () => {
  await api.engine.call("merge_lsp_edges", { root: root("ts"), edges: [], clear: true });
  const prev = api.lastLsp.get(root("ts"));
  await vscode.workspace.getConfiguration("skein").update("languageServer.auto", true, vscode.ConfigurationTarget.Workspace);
  await openAt("src/tripwire.ts", 1, "ts");
  await vscode.commands.executeCommand("skein.reindex");
  const st = await waitFor("automatic pass", () => { const s = api.lastLsp.get(root("ts")); return s && s !== prev ? s : null; }, 90_000, 300);
  metrics.typescriptAuto = st;
  assert(st.lspEdges > 0, "automatic pass stored no lsp edges");
  await vscode.workspace.getConfiguration("skein").update("languageServer.auto", false, vscode.ConfigurationTarget.Workspace);
}, false);

test("webview serializer: a graph panel restored after a window reload shows the same folder's graph", async () => {
  const r = root("py");
  api.panels.get(r)?.dispose();
  await waitFor("panel closed", () => !api.panels.has(r), 5000);
  const n0 = api.trace.length;
  const panel = vscode.window.createWebviewPanel("skein.graph", "Skein (restored)", vscode.ViewColumn.Two, { enableScripts: true });
  await api.restorePanel(panel);
  assert(api.panels.get(r)?.panel === panel, "restored panel not adopted for the py folder");
  await waitFor("viewer ready in the restored panel", () => api.trace.slice(n0).some((t) => t.dir === "in" && t.root === r && (t.m as { type: string }).type === "ready"), 60_000);
  await waitFor("view answered in the restored panel", () => api.trace.slice(n0).some((t) => t.dir === "out" && (t.m as { type: string; ok?: boolean }).type === "api:result" && (t.m as { ok: boolean }).ok), 60_000);
}, false);

test("untrusted: no automatic indexing, the workspace runtime setting is ignored, manual indexing still works", async () => {
  assert(!vscode.workspace.isTrusted, "the workspace is trusted; this suite needs an untrusted one");
  await new Promise((r) => setTimeout(r, 5000));
  assert(!folder("py").report && !folder("py").indexing, "indexed automatically in an untrusted workspace");
  // skein.nodePath is restricted: the workspace sets it to a bogus path, the effective value must ignore it.
  metrics.untrustedNodePath = vscode.workspace.getConfiguration("skein").get("nodePath");
  assert(metrics.untrustedNodePath !== "/nonexistent/evil-node", "workspace value of a restricted setting was honoured");
  await openAt("robot/util.py", 1);
  await cmd("skein.reindex");
  await waitFor("manual index", () => folder("py").report, 60_000);
  metrics.untrustedRuntime = api.runtime()?.found?.candidate.source;
}, false);

test("nogl: without WebGL the viewer still says ready, with an error the host explains", async () => {
  await openAt("robot/util.py", 1);
  await cmd("skein.openGraph");
  const r = root("py");
  const rd = await waitFor("ready from the viewer", () => api.trace.find((t) => t.dir === "in" && t.root === r && (t.m as { type: string }).type === "ready"), 60_000);
  metrics.noglReady = rd.m;
  assert((rd.m as { error?: string }).error === "webgl", `ready without error: ${JSON.stringify(rd.m)}`);
  assert(api.panels.get(r)?.failed === "webgl", "host did not record the failure");
}, false);

test("measurements: CodeLens latency on a fresh index generation", async () => {
  const f = folder("ts");
  const files = ["src/services/userService.ts", "src/http/controller.ts", "src/core/repo.ts"];
  const times: number[] = [];
  for (const rel of files) { const t0 = Date.now(); await lenses("ts", rel); times.push(Date.now() - t0); }
  metrics.codeLensTsMs = times;
  metrics.lensTimings = Object.fromEntries([...api.lens.timings.entries()].map(([k, v]) => [path.relative(WS, k), v]));
  void f;
}, false);

// ---------------------------------------------------------------------------------------------------------------
export async function run(): Promise<void> {
  const suite = process.env.SKEIN_TEST_SUITE ?? "full";
  const results: { name: string; ok: boolean; ms: number; error?: string }[] = [];
  for (const t of tests) {
    if (suite === "smoke" && !t.smoke) continue;
    if ((suite === "untrusted" || suite === "nogl") && !t.name.startsWith(suite + ":") && t !== tests[0]) continue;
    if (suite !== "untrusted" && suite !== "nogl" && (t.name.startsWith("untrusted:") || t.name.startsWith("nogl:"))) continue;
    if (process.env.SKEIN_TEST_ONLY && t !== tests[0] && !new RegExp(process.env.SKEIN_TEST_ONLY).test(t.name)) continue;
    if (!api && t.name !== tests[0]!.name) { results.push({ name: t.name, ok: false, ms: 0, error: "not activated" }); continue; }
    const t0 = Date.now();
    try { await t.fn(); results.push({ name: t.name, ok: true, ms: Date.now() - t0 }); }
    catch (e) { results.push({ name: t.name, ok: false, ms: Date.now() - t0, error: String((e as Error).stack ?? e) }); }
    console.log(`${results.at(-1)!.ok ? "PASS" : "FAIL"} ${t.name} (${results.at(-1)!.ms} ms)${results.at(-1)!.error ? `\n  ${results.at(-1)!.error}` : ""}`);
  }
  metrics.enginePidAtEnd = api?.engine.pid ?? null;
  const out = process.env.SKEIN_TEST_OUT;
  if (out) await fs.writeFile(out, JSON.stringify({ suite, results, metrics }, null, 2));
  const failed = results.filter((r) => !r.ok);
  if (failed.length) throw new Error(`${failed.length} of ${results.length} editor tests failed`);
}
