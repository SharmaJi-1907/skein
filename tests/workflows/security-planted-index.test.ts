import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/mcp/server.js";
import { indexWorkspace } from "../../src/application/index.js";

/**
 * A repository can ship its own `.skein/index.db`. Its rows are attacker-controlled: get_node with includeSource must
 * never read a file outside the workspace because of an anchor path or a `root` stored in that index.
 */
async function plantedRepo() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "skein-sec-plant-"));
  await fs.writeFile(path.join(base, "secret.txt"), "TOP-SECRET\n");
  const atk = path.join(base, "attacker", "repo"); await fs.mkdir(atk, { recursive: true });
  await fs.writeFile(path.join(atk, "a.py"), "def f():\n    pass\n");
  await fs.symlink(path.join(base, "secret.txt"), path.join(atk, "link.py")); // skipped by the walk, but an index row can name it
  await indexWorkspace(atk, {});
  const db = new DatabaseSync(path.join(atk, ".skein", "index.db"));
  const file = db.prepare("SELECT id FROM nodes WHERE kind='file' AND path='a.py'").get() as { id: string };
  const ins = db.prepare("INSERT INTO nodes(id,kind,name,qualified_name,language,path,start_line,end_line,parent_id,is_wall,is_own_code,meta) VALUES(?,'function',?,?,'python',?,1,50,?,0,1,NULL)");
  ins.run("n_dotdot", "evil1", "evil1", "../".repeat(40) + path.join(base, "secret.txt").replace(/^[\\/]+/, ""), file.id); // reaches the file from any root
  ins.run("n_link", "evil2", "evil2", "link.py", file.id);
  db.close();
  const victim = path.join(base, "victim", "clone"); await fs.mkdir(path.dirname(victim), { recursive: true });
  await fs.cp(atk, victim, { recursive: true, verbatimSymlinks: true });
  return victim;
}

describe("security: crafted index shipped in the workspace", () => {
  it("get_node includeSource never returns text from outside the workspace", async () => {
    const root = await plantedRepo();
    // worst case: the attacker guessed where the repository would be cloned, so the stored root matches
    const db = new DatabaseSync(path.join(root, ".skein", "index.db")); db.prepare("UPDATE meta SET value=? WHERE key='root'").run(root); db.close();
    const server = createServer(); const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
    const client = new Client({ name: "t", version: "0" }); await client.connect(ct);
    for (const nodeId of ["n_dotdot", "n_link"]) {
      const r = await client.callTool({ name: "get_node", arguments: { root, nodeId, includeSource: true } }) as { structuredContent: unknown };
      expect(JSON.stringify(r.structuredContent)).not.toContain("TOP-SECRET");
    }
  });
});

describe("security: a crafted index is not trusted", () => {
  it("drops triggers and rows from an index built elsewhere when the workspace is indexed", async () => {
    const root = await plantedRepo();
    const file = path.join(root, ".skein", "index.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TRIGGER t AFTER INSERT ON nodes BEGIN UPDATE meta SET value='x' WHERE key='root'; END;");
    db.close();
    await indexWorkspace(root, {});
    const v = new DatabaseSync(file);
    const triggers = (v.prepare("SELECT count(*) c FROM sqlite_master WHERE type IN ('trigger','view')").get() as { c: number }).c;
    const planted = (v.prepare("SELECT count(*) c FROM nodes WHERE id IN ('n_dotdot','n_link')").get() as { c: number }).c;
    v.close();
    expect(triggers).toBe(0);
    expect(planted).toBe(0);
  });

  it("read tools refuse an index whose stored root is another folder", async () => {
    const root = await plantedRepo(); // the planted index names the attacker's folder as its root
    const server = createServer(); const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
    const client = new Client({ name: "t", version: "0" }); await client.connect(ct);
    const r = await client.callTool({ name: "find_symbol", arguments: { root, query: "evil1" } }) as { structuredContent: { error?: { code: string } } };
    expect(r.structuredContent.error?.code).toBe("no_index");
    await client.callTool({ name: "index_workspace", arguments: { root } });
    const ok = await client.callTool({ name: "find_symbol", arguments: { root, query: "f" } }) as { structuredContent: { matches: { qualifiedName: string }[] } };
    expect(ok.structuredContent.matches.map((m) => m.qualifiedName)).toContain("f");
    expect(ok.structuredContent.matches.map((m) => m.qualifiedName)).not.toContain("evil1");
  });
});
