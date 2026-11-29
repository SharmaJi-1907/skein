import { describe, it, expect } from "vitest";
import { candidates, type RuntimeEnv } from "../../src/runtime.js";

/** Runtime discovery must never pick a `node` through a relative path (it would resolve inside the opened workspace). */
const env = (o: Partial<RuntimeEnv>): RuntimeEnv => ({ platform: "linux", home: "/home/u", env: {}, execPath: "/opt/editor/code", configured: "", ...o });

describe("security: runtime discovery", () => {
  it("ignores relative PATH entries and a relative nodePath", () => {
    const c = candidates(env({ env: { PATH: ".:node_modules/.bin::/usr/bin" }, configured: "./tools/node" }), () => []);
    const paths = c.map((x) => x.path);
    expect(paths).toContain("/usr/bin/node");
    expect(paths.every((x) => x.startsWith("/"))).toBe(true);
  });
  it("Windows: ignores relative Path entries", () => {
    const c = candidates(env({ platform: "win32", home: "C:\\Users\\u", env: { Path: ".;bin;C:\\nodejs" }, execPath: "C:\\Editor\\Code.exe" }), () => []);
    expect(c.filter((x) => x.source === "PATH").map((x) => x.path)).toEqual(["C:\\nodejs\\node.exe"]);
  });
});
