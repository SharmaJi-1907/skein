import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { indexWorkspace } from "../../src/application/index.js";

/** A cloned repository can contain `.skein` or `.skein/index.db` as a symbolic link. Skein must not follow it (D6: never write outside `.skein/index.db`). */
describe("security: symlinked index location in the workspace", () => {
  async function ws(): Promise<{ base: string; root: string; victim: string }> {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "skein-sec-sym-"));
    const root = path.join(base, "repo"); const victim = path.join(base, "victim");
    await fs.mkdir(root); await fs.mkdir(victim);
    await fs.writeFile(path.join(root, "a.py"), "def f():\n    pass\n");
    return { base, root, victim };
  }

  it("refuses a .skein folder that is a symbolic link and writes nothing at its target", async () => {
    const { root, victim } = await ws();
    await fs.symlink(victim, path.join(root, ".skein"));
    await expect(indexWorkspace(root, {})).rejects.toThrow(/symbolic link/);
    expect(await fs.readdir(victim)).toEqual([]);
  });

  it("--reset does not delete files through a symlinked .skein", async () => {
    const { root, victim } = await ws();
    await fs.writeFile(path.join(victim, "index.db"), "keep");
    await fs.writeFile(path.join(victim, "index.db-wal"), "keep");
    await fs.symlink(victim, path.join(root, ".skein"));
    await expect(indexWorkspace(root, { reset: true })).rejects.toThrow(/symbolic link/);
    expect(await fs.readFile(path.join(victim, "index.db"), "utf8")).toBe("keep");
    expect(await fs.readFile(path.join(victim, "index.db-wal"), "utf8")).toBe("keep");
  });

  it("refuses an index.db that is a symbolic link to another SQLite database", async () => {
    const { root, victim } = await ws();
    const other = path.join(victim, "app.sqlite");
    const d = new DatabaseSync(other); d.exec("CREATE TABLE secrets(x)"); d.close();
    await fs.mkdir(path.join(root, ".skein"));
    await fs.symlink(other, path.join(root, ".skein", "index.db"));
    await expect(indexWorkspace(root, {})).rejects.toThrow(/symbolic link/);
    const v = new DatabaseSync(other);
    const tables = (v.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    v.close();
    expect(tables).toEqual(["secrets"]);
  });
});
