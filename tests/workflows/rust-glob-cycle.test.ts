import { describe, it, expect } from "vitest";
import { indexFixture } from "../helpers.js";

/** Modules that glob-import each other must not overflow the stack (found on dtolnay/semver), and nothing is guessed. */
describe("Rust glob-import cycles", () => {
  it("indexes without crashing and leaves unresolvable names unknown", async () => {
    const { store, report } = await indexFixture("f110_rust_glob_cycle");
    try {
      expect(report.failures.filter((f) => /call stack/i.test(f.reason))).toEqual([]);
      const rows = store.db.prepare(`SELECT e.confidence c, e.raw_target r, t.qualified_name t FROM edges e JOIN nodes s ON s.id = e.source_id
        LEFT JOIN nodes t ON t.id = e.target_id WHERE e.kind = 'calls' AND s.qualified_name = 'run'`).all() as { c: string; r: string; t: string | null }[];
      const missing = rows.find((x) => x.r === "missing_everywhere");
      expect(missing?.c).toBe("unknown");
      expect(rows.some((x) => x.t === "from_a" && x.c !== "unknown")).toBe(true);
      const fromB = store.db.prepare(`SELECT e.confidence c FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
        WHERE e.kind = 'calls' AND s.qualified_name = 'from_a' AND t.qualified_name = 'from_b'`).get() as { c: string } | undefined;
      expect(fromB && fromB.c).not.toBe("certain"); // reached only through a glob import
    } finally { store.close(); }
  });
});
