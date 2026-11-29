import { describe, it, expect } from "vitest";
import { indexFixture } from "../helpers.js";
import { groupedFacts, factsMarkdown } from "../../src/application/query.js";

/** QA bug 2: gettext .mo files and compressed test data were reported as "files not fully analysed", hiding real failures. */
describe("qafix 2: binary data files are a collapsed count, not failures (f101)", () => {
  it("only the binary source file stays a failure; data files are listed as binary files skipped", async () => {
    const { store, report } = await indexFixture("f101_binary_data");
    try {
      expect(report.failures.map((f) => f.path)).toEqual(["app/corrupt.py"]);
      expect(report.counts.failures).toBe(1);
      expect(report.coverage.limitations).toContain("3 binary data file(s) skipped (not source code, e.g. data/sherlock.Z, data/sherlock.br, locale/fr/LC_MESSAGES/django.mo); skein facts lists them");
      expect((groupedFacts(store).binary_files_skipped ?? []).map((f) => f.key).sort()).toEqual(["data/sherlock.Z", "data/sherlock.br", "locale/fr/LC_MESSAGES/django.mo"]);
      const md = factsMarkdown(store, "/x");
      expect(md).toMatch(/## Binary files skipped\n\n3 binary data file\(s\)/);
      expect(md.split("## Files not fully analysed")[1]).toContain("app/corrupt.py");
      expect(md.split("## Files not fully analysed")[1]).not.toContain("django.mo");
      // the data files are still file nodes in the structure
      expect(store.fileNode("locale/fr/LC_MESSAGES/django.mo")).toBeTruthy();
    } finally { store.close(); }
  });
});
