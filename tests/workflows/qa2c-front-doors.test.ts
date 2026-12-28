import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/mcp/server.js";
import { runCli } from "../../src/cli/index.js";
import { fixture } from "../helpers.js";

/** QA pass 2c: what a coding agent and a first-time CLI user meet at the front doors (names, caps, errors, help). */

async function copyFixture(name: string): Promise<string> {
  const dest = await fs.mkdtemp(path.join(os.tmpdir(), "skein-qa2c-"));
  await fs.cp(fixture(name), dest, { recursive: true });
  await fs.rm(path.join(dest, ".skein"), { recursive: true, force: true });
  return dest;
}

type Res = { isError?: boolean; structuredContent: Record<string, any>; content: { type: string; text: string }[] };

describe("MCP front door", () => {
  let root: string; let client: Client; let server: ReturnType<typeof createServer>;
  const call = async (name: string, args: Record<string, unknown>) => await client.callTool({ name, arguments: { root, ...args } }) as Res;

  beforeAll(async () => {
    root = await copyFixture("f2_multi_python");
    server = createServer();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    client = new Client({ name: "qa2c", version: "0" });
    await client.connect(ct);
  });
  afterAll(async () => { await client.close(); await server.close(); });

  it("index_workspace sends progress notifications when the client asks for them", async () => {
    const seen: string[] = [];
    const r = await client.callTool({ name: "index_workspace", arguments: { root } }, undefined, { onprogress: (p) => { seen.push(String(p.message)); } }) as Res;
    expect(r.isError).toBeFalsy();
    expect(seen).toContain("resolving references");
  });

  it("accepts a unique name for nodeId, and lists candidates instead of guessing", async () => {
    const byName = await call("impact_of", { nodeId: "clamp" });
    expect(byName.isError).toBeFalsy();
    expect(byName.structuredContent.origin.qualifiedName).toBe("clamp");
    const amb = await call("impact_of", { nodeId: "set_speed" });
    expect(amb.isError).toBe(true);
    expect(amb.structuredContent.error.code).toBe("ambiguous");
    expect(amb.structuredContent.error.message).toMatch(/MotorDriver\.set_speed/);
    expect(amb.structuredContent.error.message).toMatch(/SafeDriver\.set_speed/);
    const none = await call("get_node", { nodeId: "no_such_thing" });
    expect(none.structuredContent.error).toMatchObject({ code: "not_found" });
    expect(none.structuredContent.error.remediation).toMatch(/find_symbol/);
    const wall = await call("impact_of", { nodeId: ".venv" });
    expect(wall.isError).toBe(true);
    expect(wall.structuredContent.error.code).toBe("refused");
  });

  it("caps impact results with totals and a truncation note", async () => {
    const r = (await call("impact_of", { nodeId: "clamp", limit: 2 })).structuredContent;
    expect(r.hops).toHaveLength(2);
    expect(r.totals.hops).toBe(8); // seven in the code, and the Dockerfile that starts it
    expect(r.truncated).toBe(true);
    expect(r.coverage.limitations.join("\n")).toMatch(/showing 2 of 8 dependents/);
    const full = (await call("impact_of", { nodeId: "clamp" })).structuredContent;
    expect(full.hops).toHaveLength(8);
    expect(full.truncated).toBe(false);
    // the stale note that callbacks are not tracked is gone: passing a function as an argument is an edge
    expect(full.coverage.limitations.join("\n")).not.toMatch(/passes this as a value .* is not tracked/);
    const trace = (await call("trace_entry_point", { nodeId: "main", limit: 1 })).structuredContent;
    expect(trace.steps).toHaveLength(1);
    expect(trace.totals.steps).toBeGreaterThan(1);
  });

  it("caps facts per category and reports the full counts", async () => {
    const r = (await call("get_project_facts", { category: "entry_points", limit: 1 })).structuredContent;
    expect(r.facts.entry_points).toHaveLength(1);
    expect(r.counts.entry_points).toBeGreaterThan(1);
    expect(r.coverage.status).toBe("partial"); // F2 has files that were not fully analysed
    expect(r.failuresTotal).toBe(2);
  });

  it("every result carries coverage, and the text is compact JSON", async () => {
    const imp = (await call("impact_of", { nodeId: "clamp" })).structuredContent;
    const e = await call("explain_edge", { edgeId: imp.hops[0].via.id });
    expect(e.structuredContent.coverage.status).toBe("complete");
    const fr = await call("explain_edge", { edgeId: imp.frontier[0].id });
    expect(fr.structuredContent.coverage.status).toBe("partial");
    const md = await call("export_facts_markdown", {});
    expect(md.structuredContent.coverage).toBeDefined();
    expect(md.content[0]!.text).not.toMatch(/\n {2}"/);
    const missingEdge = await call("explain_edge", { edgeId: "e_missing" });
    expect(missingEdge.structuredContent.error.remediation).toMatch(/impact_of/);
  });

  it("get_view defaults to level 1", async () => {
    const v = await call("get_view", {});
    expect(v.isError).toBeFalsy();
    expect(v.structuredContent.level).toBe(1);
  });

  it("find_symbol: module paths, file paths first, and a hint when nothing matches", async () => {
    const mod = (await call("find_symbol", { query: "robot.util.clamp" })).structuredContent;
    expect(mod.matches.map((m: { qualifiedName: string }) => m.qualifiedName)).toEqual(["clamp"]);
    const file = (await call("find_symbol", { query: "robot/util.py" })).structuredContent;
    expect(file.matches[0]).toMatchObject({ kind: "file", path: "robot/util.py" });
    const none = (await call("find_symbol", { query: "clmp" })).structuredContent;
    expect(none.matches).toEqual([]);
    expect(none.coverage.limitations[0]).toMatch(/not fuzzy/);
  });

  it("a root that does not exist is not_found, not no_index", async () => {
    const r = await client.callTool({ name: "find_symbol", arguments: { root: path.join(root, "nowhere"), query: "x" } }) as Res;
    expect(r.structuredContent.error.code).toBe("not_found");
  });
});

describe("CLI front door", () => {
  let root: string;
  beforeAll(async () => { root = await copyFixture("f2_multi_python"); await capture(() => runCli(["index", root])); });

  async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
    const o: string[] = []; const e: string[] = [];
    const ow = process.stdout.write.bind(process.stdout); const ew = process.stderr.write.bind(process.stderr);
    (process.stdout as unknown as { write: unknown }).write = (s: string) => { o.push(String(s)); return true; };
    (process.stderr as unknown as { write: unknown }).write = (s: string) => { e.push(String(s)); return true; };
    try { const code = await fn(); return { code, out: o.join(""), err: e.join("") }; }
    finally { (process.stdout as unknown as { write: unknown }).write = ow; (process.stderr as unknown as { write: unknown }).write = ew; }
  }

  it("--version and per-command --help", async () => {
    expect(await capture(() => runCli(["--version"]))).toMatchObject({ code: 0, out: "skein 0.7.0\n" });
    const h = await capture(() => runCli(["impact", "--help"]));
    expect(h.code).toBe(0);
    expect(h.out).toMatch(/^skein impact <name\|nodeId>/);
    expect(h.out).toMatch(/unknown frontier/);
    const missing = await capture(() => runCli(["deps"]));
    expect(missing.code).toBe(2);
    expect(missing.err).toMatch(/skein deps <name\|nodeId>.*--json/);
  });

  it("find says so when nothing matches; impact names the others when a name is ambiguous", async () => {
    const f = await capture(() => runCli(["find", "clmp", root]));
    expect(f.code).toBe(1);
    expect(f.err).toMatch(/nothing matches 'clmp'/);
    const amb = await capture(() => runCli(["impact", "set_speed", root]));
    expect(amb.code).toBe(0);
    expect(amb.err).toMatch(/'set_speed' is ambiguous; using MotorDriver\.set_speed/);
    expect(amb.err).toMatch(/SafeDriver\.set_speed/);
  });

  it("singular counts read as singular", async () => {
    const r = await capture(() => runCli(["impact", "run", root]));
    expect(r.out).toMatch(/— 3 dependents \(2 certain, 1 probable\) in 2 files$/m); // the Dockerfile starts it
    const bare = await fs.mkdtemp(path.join(os.tmpdir(), "skein-qa2c-one-")); await fs.writeFile(path.join(bare, "a.py"), "def one():\n    pass\n\ndef two():\n    one()\n"); await capture(() => runCli(["index", bare]));
    expect((await capture(() => runCli(["impact", "one", bare]))).out).toMatch(/— 1 dependent \(1 certain, 0 probable\) in 1 file$/m);
  });

  it("errors tell the user what to run", async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), "skein-qa2c-empty-"));
    const r = await capture(() => runCli(["impact", "x", empty]));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/no index for .* yet/);
    expect(r.err).toMatch(/run: skein index "/);
    expect(r.err).not.toMatch(/index_workspace/);
    const gone = await capture(() => runCli(["impact", "x", path.join(empty, "nowhere")]));
    expect(gone.err).toMatch(/path not found/);
  });

  it("bad option values are refused with the allowed values", async () => {
    const k = await capture(() => runCli(["bridges", root, "--kind", "bogus"]));
    expect(k.code).toBe(2);
    expect(k.err).toMatch(/--kind must be one of http, ros, queue, config, db/);
    const p = await capture(() => runCli(["view", root, "--port", "99999", "--no-open"]));
    expect(p.code).toBe(2);
    expect(p.err).toMatch(/--port must be a whole number from 0 to 65535/);
  });

  it("setup with an unknown client is a one-line error, not a stack trace", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "skein-qa2c-home-"));
    const prev = process.env.HOME; process.env.HOME = home;
    try {
      const r = await capture(() => runCli(["setup", "--client", "bogus"]));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/^error: unknown client 'bogus'/);
    } finally { process.env.HOME = prev; }
    expect(await fs.readdir(home)).toEqual([]);
  });
});
