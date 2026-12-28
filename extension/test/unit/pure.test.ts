import { describe, it, expect } from "vitest";
import * as path from "node:path";
import { candidates, findRuntime, isSupportedVersion, noRuntimeMessage, parseProbe, type RuntimeEnv } from "../../src/runtime.js";
import { buildWebviewHtml, escapeAttr, parseViewerMessage, planApi, resolveInside, webviewCsp } from "../../src/protocol.js";
import { impactHeadline, lensTitle, lensTooltip, summarize, CONFIDENCE_ICON } from "../../src/wording.js";
import { calleeToken, flattenSymbols, pool, SK, worthAsking, type DocSym } from "../../src/lspshape.js";

const env = (over: Partial<RuntimeEnv> = {}): RuntimeEnv => ({ platform: "linux", home: "/home/u", env: { PATH: "/usr/bin:/home/u/.local/bin" }, execPath: "/opt/editor/code", configured: "", ...over });

describe("runtime discovery", () => {
  it("accepts Node 22.5+ only", () => {
    expect(isSupportedVersion("22.5.0")).toBe(true); expect(isSupportedVersion("v24.1.0")).toBe(true);
    expect(isSupportedVersion("22.4.9")).toBe(false); expect(isSupportedVersion("20.20.2")).toBe(false); expect(isSupportedVersion("garbage")).toBe(false);
  });
  it("orders editor, setting, PATH, then version managers newest first", () => {
    const dirs: Record<string, string[]> = { "/home/u/.nvm/versions/node": ["v20.20.2", "v22.23.2", "v18.0.0"], "/home/u/.volta/tools/image/node": ["24.1.0"] };
    const c = candidates(env({ configured: "/custom/node" }), (d) => dirs[d] ?? []);
    expect(c[0]).toMatchObject({ source: "editor", path: "/opt/editor/code", env: { ELECTRON_RUN_AS_NODE: "1" } });
    expect(c[1]).toMatchObject({ source: "setting", path: "/custom/node" });
    expect(c[2]).toMatchObject({ source: "PATH", path: "/usr/bin/node" });
    const nvm = c.filter((x) => x.source === "nvm").map((x) => x.path);
    expect(nvm).toEqual(["/home/u/.nvm/versions/node/v22.23.2/bin/node", "/home/u/.nvm/versions/node/v20.20.2/bin/node", "/home/u/.nvm/versions/node/v18.0.0/bin/node"]);
    expect(c.some((x) => x.source === "volta" && x.path.includes("24.1.0"))).toBe(true);
    expect(c.some((x) => x.source === "homebrew")).toBe(true);
  });
  it("uses Windows paths on win32", () => {
    const c = candidates(env({ platform: "win32", home: "C:\\Users\\u", env: { Path: "C:\\bin", APPDATA: "C:\\Users\\u\\AppData\\Roaming", ProgramFiles: "C:\\Program Files" }, execPath: "C:\\Editor\\Code.exe" }), () => []);
    expect(c.find((x) => x.source === "PATH")?.path).toBe("C:\\bin\\node.exe");
    expect(c.find((x) => x.source === "system")?.path).toBe("C:\\Program Files\\nodejs\\node.exe");
  });
  it("skips an old editor runtime and an old PATH node, picks the nvm one; explains failures", async () => {
    const versions: Record<string, string> = { "/opt/editor/code": "20.18.0 sqlite", "/usr/bin/node": "20.20.2 sqlite", "/home/u/.nvm/versions/node/v22.23.2/bin/node": "22.23.2 sqlite" };
    const r = await findRuntime(env(), { listDir: (d) => d.endsWith("versions/node") ? ["v22.23.2"] : [], exists: (p) => p in versions, probe: async (c) => parseProbe(versions[c.path]!) });
    expect(r.found?.candidate.source).toBe("nvm");
    expect(r.tried.map((t) => t.result)).toEqual(["Node 20.18.0 is older than 22.5", "Node 20.20.2 is older than 22.5", "ok: Node 22.23.2"]);
    const none = await findRuntime(env(), { listDir: () => [], exists: (p) => p === "/usr/bin/node", probe: async () => parseProbe("20.1.0 nosqlite") });
    expect(none.found).toBeNull();
    const msg = noRuntimeMessage(none);
    expect(msg).toMatch(/Node\.js 22\.5 or newer/); expect(msg).toMatch(/skein\.nodePath/); expect(msg).not.toMatch(/\bat \w+ \(/);
  });
  it("rejects a runtime without node:sqlite and survives a probe that throws", async () => {
    const r = await findRuntime(env(), { listDir: () => [], exists: () => true, probe: async (c) => { if (c.source === "editor") throw new Error("spawn EACCES"); return parseProbe(c.path === "/usr/bin/node" ? "22.6.0 nosqlite" : "23.0.0 sqlite"); } });
    expect(r.tried[0]!.result).toMatch(/could not run: spawn EACCES/);
    expect(r.tried[1]!.result).toMatch(/no node:sqlite/);
    expect(r.found?.version).toBe("23.0.0");
  });
});

describe("webview protocol", () => {
  it("validates messages and drops malformed ones", () => {
    expect(parseViewerMessage({ type: "ready" })).toEqual({ type: "ready" });
    expect(parseViewerMessage({ type: "ready", error: "webgl", message: "WebGL 2 is not available" })).toEqual({ type: "ready", error: "webgl", message: "WebGL 2 is not available" });
    expect(parseViewerMessage({ type: "ready", error: 3 })).toEqual({ type: "ready" });
    expect((parseViewerMessage({ type: "ready", error: "x".repeat(500), message: "m".repeat(5000) }) as { error: string; message: string }).message.length).toBe(500);
    expect(parseViewerMessage({ type: "open", path: "a/b.py", line: 3.7 })).toEqual({ type: "open", path: "a/b.py", line: 3 });
    expect(parseViewerMessage({ type: "open", path: "a\0b", line: 1 })).toBeNull();
    expect(parseViewerMessage({ type: "look", look: "town", x: 1 })).toEqual({ type: "look", look: "town" });
    expect(parseViewerMessage({ type: "look", look: "\"><script>" })).toBeNull();
    expect(parseViewerMessage({ type: "libraries", on: false, x: 1 })).toEqual({ type: "libraries", on: false }); expect(parseViewerMessage({ type: "libraries", on: "no" })).toBeNull();
    expect(buildWebviewHtml("<html>\n<body>\n</body>", { csp: "", styleUri: "", scriptUri: "", look: "blocks", hideLibraries: true })).toContain('<body data-look="blocks" data-libraries="off">');
    expect(buildWebviewHtml("<html>\n<body>\n</body>", { csp: "", styleUri: "", scriptUri: "", look: "town" })).toContain('<body data-look="town">');
    expect(parseViewerMessage({ type: "api", id: 1, path: "view", params: { scope: "overview" } })).toMatchObject({ type: "api", id: 1, path: "view" });
    expect(parseViewerMessage({ type: "api", id: "1", path: "view" })).toBeNull();
    expect(parseViewerMessage({ type: "api", id: 1, path: "exec" })).toBeNull();
    expect(parseViewerMessage({ type: "api", id: 1, path: "find", params: { q: 5 } })).toBeNull();
    expect(parseViewerMessage(null)).toBeNull(); expect(parseViewerMessage([1])).toBeNull(); expect(parseViewerMessage({ type: "eval" })).toBeNull();
  });
  it("keeps open paths inside the folder", () => {
    const root = "/w/proj";
    expect(resolveInside(root, "src/a.ts")).toBe("/w/proj/src/a.ts");
    for (const bad of ["../x", "src/../../x", "/etc/passwd", "", "C:/x"]) expect(resolveInside(root, bad)).toBeNull();
    expect(resolveInside("C:\\w", "..\\x", path.win32)).toBeNull();
    expect(resolveInside("C:\\w", "a\\b.ts", path.win32)).toBe("C:\\w\\a\\b.ts");
  });
  it("maps viewer API calls onto MCP tools exactly", () => {
    expect(planApi("/r", "guide", { ask: "map", ref: "f:a.ts", extra: "x" }, undefined)).toEqual({ kind: "tool", tool: "get_view", args: { root: "/r", guide: { ask: "map", ref: "f:a.ts" } } });
    expect(planApi("/r", "guide", { ask: "inside", ref: "n:x" }, undefined)).toEqual({ kind: "tool", tool: "get_view", args: { root: "/r", guide: { ask: "inside", ref: "n:x" } } });
    expect(planApi("/r", "guide", { ask: "rm" }, undefined)).toMatchObject({ kind: "error", code: "bad_request" });
    expect(planApi("/r", "guide.reviewed", {}, {})).toEqual({ kind: "tool", tool: "get_view", args: { root: "/r", personReviewed: true } });
    expect(planApi("/r", "guide.reviewed", {}, { seen: "abc", x: 1 })).toEqual({ kind: "tool", tool: "get_view", args: { root: "/r", personReviewed: true, seen: "abc" } });
    expect(planApi("/r", "view", { scope: "file", focus: "src/a.ts", expand: "a,b", maxFiles: "500" }, undefined)).toEqual({ kind: "tool", tool: "get_view", args: { root: "/r", level: 2, scope: "file", focusNodeId: "src/a.ts", expandFolders: ["a", "b"], maxFiles: 500 } });
    expect(planApi("/r", "view", { scope: "symbols", folder: "src", expand: "" }, undefined)).toEqual({ kind: "tool", tool: "get_view", args: { root: "/r", level: 1, scope: "symbols", folder: "src", expandFolders: [] } });
    expect(planApi("/r", "layout.save", {}, { level: 1, positions: [["n_1", 1, 2, 3]] })).toEqual({ kind: "tool", tool: "get_view", args: { root: "/r", level: 1, saveLayout: { level: 1, positions: [["n_1", 1, 2, 3]] } } });
    expect(planApi("/r", "layout.save", {}, { level: 1, positions: [["n_1", "x", 2, 3]] })).toMatchObject({ kind: "error", code: "bad_request" });
    expect(planApi("/r", "find", { q: "clamp", limit: "999" }, undefined)).toEqual({ kind: "tool", tool: "find_symbol", args: { root: "/r", query: "clamp", limit: 200 }, post: "matches" });
    expect(planApi("/r", "find", { q: " " }, undefined)).toEqual({ kind: "value", value: [] });
    expect(planApi("/r", "impact", { node: "n", direction: "forward", depth: "99" }, undefined)).toEqual({ kind: "tool", tool: "depends_on", args: { root: "/r", nodeId: "n", maxDepth: 30, limit: 100000 } });
    expect(planApi("/r", "node", { id: "n", source: "1" }, undefined)).toEqual({ kind: "tool", tool: "get_node", args: { root: "/r", nodeId: "n", includeSource: true, limit: 100000 } });
    expect(planApi("/r", "meta", {}, undefined)).toEqual({ kind: "meta" });
    expect(planApi("/r", "facts.md", {}, undefined)).toEqual({ kind: "tool", tool: "export_facts_markdown", args: { root: "/r" } });
  });
  it("builds the webview HTML with escaped values and the worker-src CSP", () => {
    const csp = webviewCsp("https://x.vscode-cdn.net");
    expect(csp).toMatch(/worker-src blob:/); expect(csp).toMatch(/script-src https:\/\/x\.vscode-cdn\.net;/);
    const html = buildWebviewHtml('<head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head><body><script src="app.js"></script></body>', { csp, styleUri: 'https://a/"><script>alert(1)</script>', scriptUri: "https://a/app.js" });
    expect(html).not.toMatch(/<script>alert/);
    expect(html).toContain("&quot;&gt;&lt;script&gt;");
    expect(escapeAttr(`a"b'<c>&`)).toBe("a&quot;b&#39;&lt;c&gt;&amp;");
  });
});

describe("confidence wording", () => {
  it("never calls zero dependents safe when unknown edges exist", () => {
    expect(lensTitle({ certain: 0, probable: 0, frontier: 2 })).toBe("0 known dependents · 2 unresolved calls may reach it");
    expect(lensTitle({ certain: 0, probable: 0, frontier: 0 })).toBe("no dependents found");
    expect(lensTitle({ certain: 4, probable: 3, frontier: 2 })).toBe("7 dependents (3 probable) · 2 unresolved calls may reach it");
    expect(lensTitle({ certain: 1, probable: 0, frontier: 1 })).toBe("1 dependent · 1 unresolved call may reach it");
    expect(lensTooltip({ certain: 0, probable: 0, frontier: 1 })).toMatch(/does not mean the symbol is unused/);
    expect(new Set(Object.values(CONFIDENCE_ICON)).size).toBe(3);
    expect(summarize([{ pathConfidence: "certain" }, { pathConfidence: "probable" }], [1, 2, 3])).toEqual({ certain: 1, probable: 1, frontier: 3, depthLimitReached: false });
    expect(impactHeadline("f", { certain: 0, probable: 0, frontier: 0 })).toBe("f: no known dependents");
  });
});

describe("language-server shapes", () => {
  const r = (a: number, b: number) => ({ start: { line: a, character: 2 }, end: { line: b, character: 0 } });
  it("flattens a symbol tree into units with containers; namespaces name containers, variables are skipped", () => {
    const tree: DocSym[] = [
      { name: "ns", kind: SK.Namespace, range: r(0, 20), selectionRange: r(0, 0), children: [
        { name: "Shape", kind: SK.Class, range: r(1, 10), selectionRange: r(1, 1), children: [
          { name: "area", kind: SK.Method, range: r(2, 4), selectionRange: r(2, 2) },
          { name: "helper", kind: SK.Function, range: r(5, 6), selectionRange: r(5, 5) },
          { name: "x", kind: 13, range: r(7, 7), selectionRange: r(7, 7) },
        ] },
        { name: "main", kind: SK.Function, range: r(11, 15), selectionRange: r(11, 11) },
      ] },
    ];
    const u = flattenSymbols(tree);
    expect(u.map((x) => [x.kind, x.container ?? "", x.name, x.startLine, x.endLine, x.callable])).toEqual([
      ["class", "ns", "Shape", 2, 11, false], ["method", "ns.Shape", "area", 3, 5, true], ["method", "ns.Shape", "helper", 6, 7, true], ["function", "ns", "main", 12, 16, true],
    ]);
  });
  it("treats objects with both shapes as a tree (VS Code returns merged symbol objects)", () => {
    const merged = [{ name: "C", kind: SK.Class, range: r(0, 5), selectionRange: r(0, 0), location: { range: r(0, 5) }, children: [{ name: "m", kind: SK.Method, range: r(1, 2), selectionRange: r(1, 1), location: { range: r(1, 2) }, children: [] }] }];
    expect(flattenSymbols(merged as never).map((x) => x.name)).toEqual(["C", "m"]);
    expect(flattenSymbols([{ name: "f", kind: SK.Function, location: { range: r(3, 4) }, containerName: "M" }]).map((x) => [x.name, x.container])).toEqual([["f", "M"]]);
  });
  it("only identifiers count as callee tokens; data files are not asked", async () => {
    expect(calleeToken("area")).toBe("area"); expect(calleeToken("obj.area")).toBeUndefined(); expect(calleeToken("  π_x ")).toBe("π_x");
    expect(worthAsking({ path: "a.json", language: "json" })).toBe(false);
    expect(worthAsking({ path: "notes.txt", language: "unknown" })).toBe(false);
    expect(worthAsking({ path: "LICENSE", language: "unknown" })).toBe(false);
    expect(worthAsking({ path: "lib/x.hs", language: "unknown" })).toBe(true);
    expect(worthAsking({ path: "a.ts", language: "typescript" })).toBe(true);
    let max = 0, live = 0; const seen: number[] = [];
    await pool([1, 2, 3, 4, 5, 6], 2, () => false, async (x) => { live++; max = Math.max(max, live); await new Promise((r) => setTimeout(r, 5)); seen.push(x); live--; });
    expect(max).toBe(2); expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6]);
    const stopped: number[] = []; await pool([1, 2, 3], 1, () => stopped.length >= 1, async (x) => { stopped.push(x); });
    expect(stopped).toEqual([1]);
  });
});
