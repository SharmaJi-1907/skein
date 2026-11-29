import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { PythonAdapter } from "../../src/adapters/python/index.js";
import { CAdapter } from "../../src/adapters/c/index.js";
import { indexFixture, edgeSignatures, fixture } from "../helpers.js";

/**
 * QA bug 9: adapters compared tree-sitter nodes with `===` / `!==`. web-tree-sitter returns a new wrapper object on every
 * access, so the comparison was always "different". Effects today: the left side of a plain assignment to a global was
 * visited as a read (a false reads_global), and a C# `using Alias = Ns.Type;` took the alias as the imported name.
 * The callee of a call is still visited on purpose: it holds nested calls and global reads.
 */
const NAME = "f108_node_identity";
const refs = (r: { references: { kind: string; fromQualifiedName: string; target: string; line: number }[] }) =>
  r.references.map((x) => `${x.kind} ${x.fromQualifiedName} ${x.target} ${x.line}`);

describe("QA bug 9: nodes compared by id, not object identity", () => {
  it("Python: a plain assignment to a global is a write only; += and callees still read", async () => {
    const a = new PythonAdapter(); await a.init();
    const text = await fs.readFile(path.join(fixture(NAME), "app.py"), "utf8");
    const r = refs(a.parse("app.py", text));
    // `counter = 0` (line 20) writes counter and does not read it
    expect(r).toContain("write_global reset counter 20");
    expect(r).not.toContain("read_global reset counter 20");
    // `total += 1` (line 25) both writes and reads total, once each
    expect(r.filter((x) => x === "write_global bump total 25")).toHaveLength(1);
    expect(r.filter((x) => x === "read_global bump total 25")).toHaveLength(1);
    // the callee is still walked: the call nested inside it, and the global object it starts from
    expect(r).toContain("call chained make_client 11");
    expect(r).toContain("read_global from_global CONFIG 15");
    // nothing is reported twice
    expect(new Set(r).size).toBe(r.length);
  });

  it("C: `g = 0` is a write only; `g++` and `g += 2` read once", async () => {
    const a = new CAdapter(); await a.init();
    const text = await fs.readFile(path.join(fixture(NAME), "tick.c"), "utf8");
    const r = refs(a.parse("tick.c", text));
    expect(r).toContain("write_global reset_only g_reset 6");
    expect(r.filter((x) => x.startsWith("read_global reset_only"))).toEqual([]);
    expect(r.filter((x) => x === "read_global increment g_inc 10")).toHaveLength(1);
    expect(r.filter((x) => x === "read_global add_two g_add 14")).toHaveLength(1);
  });

  it("indexed graph: no reads_global for a write-only function; C# using-alias imports the aliased type", async () => {
    const { store } = await indexFixture(NAME);
    try {
      const e = edgeSignatures(store).map((x) => `${x.kind} ${x.source} -> ${x.target} ${x.confidence}`);
      expect(e.filter((x) => x.startsWith("reads_global reset_only"))).toEqual([]);
      expect(e).toContain("writes_global reset_only -> g_reset certain");
      // `using Txt = System.Text.StringBuilder;` names System.Text.StringBuilder, not a package called "Txt"
      expect(e).toContain("uses_library Aliases.cs -> <dotnet-stdlib> certain");
      expect(e.some((x) => x.startsWith("uses_library Aliases.cs -> <external-packages>"))).toBe(false);
      // JSX and shell paths that also compared nodes are unchanged
      expect(e).toContain("calls Page -> Badge certain");
      expect(e).toContain("calls <module> -> greet certain");
    } finally { store.close(); }
  });
});
