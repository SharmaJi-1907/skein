import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import * as os from "node:os";
import { promises as fs } from "node:fs";
import { fixture } from "../helpers.js";

/** INV-1 / INV-6: a full analysis opens no network connection. Runs in a child process with every socket API replaced by a thrower. */
describe("INV-1 no network during analysis", () => {
  it("indexes a fixture with sockets, DNS, http and fetch disabled", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-net-"));
    const out = execFileSync(process.execPath, [
      "--import", "tsx", "--require", path.join(__dirname, "net-blocker.cjs"), path.join(__dirname, "net-child.ts"), fixture("f2_multi_python"), path.join(dir, "index.db"),
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], cwd: path.resolve(__dirname, "..", "..") });
    const rep = JSON.parse(out) as { nodes: number; edges: number };
    expect(rep.nodes).toBeGreaterThan(30);
    expect(rep.edges).toBeGreaterThan(30);
  });
  it("indexes the JavaScript and TypeScript fixtures (generic tier, lazily loaded grammars) with the network disabled", async () => {
    for (const name of ["f12_javascript", "f13_typescript", "f30_go", "f32_rust", "f40_ruby", "f42_php", "f44_lua", "f20_cpp", "f22_java", "f24_kotlin", "f25_scala", "f29_csharp"]) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-net-"));
      const out = execFileSync(process.execPath, [
        "--import", "tsx", "--require", path.join(__dirname, "net-blocker.cjs"), path.join(__dirname, "net-child.ts"), fixture(name), path.join(dir, "index.db"),
      ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], cwd: path.resolve(__dirname, "..", "..") });
      const rep = JSON.parse(out) as { nodes: number; edges: number };
      expect(rep.nodes, name).toBeGreaterThan(20);
      expect(rep.edges, name).toBeGreaterThan(20);
    }
  });
  it("answers Level-3 requests (re-parsing files on demand) with the network disabled", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-net-l3-"));
    const root = path.join(dir, "w");
    await fs.cp(fixture("f60_level3"), root, { recursive: true });
    const out = execFileSync(process.execPath, [
      "--import", "tsx", "--require", path.join(__dirname, "net-blocker.cjs"), path.join(__dirname, "net-child-level3.ts"), root, path.join(dir, "index.db"),
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], cwd: path.resolve(__dirname, "..", "..") });
    const rep = JSON.parse(out) as { units: number; steps: number };
    expect(rep.units).toBeGreaterThan(15);
    expect(rep.steps).toBeGreaterThan(200);
  });
  it("the blocker itself works (control)", async () => {
    let threw = false;
    try {
      execFileSync(process.execPath, ["--require", path.join(__dirname, "net-blocker.cjs"), "-e", "require('node:net').connect(80,'127.0.0.1')"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) { threw = /network blocked by test/.test(String((e as { stderr?: string }).stderr)); }
    expect(threw).toBe(true);
  });
});
