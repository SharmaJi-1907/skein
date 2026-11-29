import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { indexWorkspace } from "../../src/application/index.js";
import { GraphStore } from "../../src/graph/store.js";
import { groupedFacts } from "../../src/application/query.js";

/** Facts go to agents over MCP: a token embedded in the git remote URL must not be stored or shown. */
describe("security: privacy of stored facts", () => {
  it("strips credentials from the git remote URL", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "skein-sec-git-"));
    await fs.writeFile(path.join(root, "a.py"), "x = 1\n");
    await fs.mkdir(path.join(root, ".git"));
    await fs.writeFile(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    await fs.writeFile(path.join(root, ".git", "config"), '[remote "origin"]\n\turl = https://alice:ghp_SECRET123@github.com/alice/repo.git\n');
    const indexFile = path.join(root, "..", path.basename(root) + ".db");
    await indexWorkspace(root, { indexFile });
    const store = await GraphStore.open(indexFile);
    try {
      const all = JSON.stringify(groupedFacts(store));
      expect(all).not.toContain("ghp_SECRET123");
      expect(all).toContain("https://github.com/alice/repo.git");
    } finally { store.close(); }
  });
});
