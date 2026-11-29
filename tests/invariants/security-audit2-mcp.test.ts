import { describe, it, expect, beforeAll } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/mcp/server.js";
import { isSecretFile } from "../../src/application/query.js";

/**
 * Security audit 2: a prompt-injected agent could index a folder of keys and read them back as "source". get_node never
 * returns the text of secret-looking files or of files that are not source code, caps what it returns, and
 * index_workspace refuses the home folder, the filesystem root and credential folders.
 */
type Payload = { error?: { code: string; message: string }; source?: { text: string; endLine: number; truncated?: string } | null; sourceNote?: string; matches?: { id: string; path: string }[] };

let client: Client;
beforeAll(async () => {
  const server = createServer(); const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
  client = new Client({ name: "t", version: "0" }); await client.connect(ct);
});
const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as { structuredContent: Payload }).structuredContent;

describe("security audit 2: get_node source text", () => {
  it("never returns the text of key, token or non-source files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "skein-sa2-mcp-"));
    const secret = "-----BEGIN OPENSSH PRIVATE KEY-----\nTOPSECRETKEYMATERIAL\n-----END OPENSSH PRIVATE KEY-----\n";
    await fs.writeFile(path.join(root, "id_rsa"), secret);
    await fs.writeFile(path.join(root, ".env"), "API_TOKEN=TOPSECRETKEYMATERIAL\n");
    await fs.writeFile(path.join(root, "server.pem"), secret);
    await fs.writeFile(path.join(root, "notes.txt"), "TOPSECRETKEYMATERIAL\n");
    await fs.writeFile(path.join(root, "app.py"), "def main():\n    return 1\n");
    await call("index_workspace", { root });
    let checked = 0;
    for (const f of ["id_rsa", ".env", "server.pem", "notes.txt"]) {
      const m = (await call("find_symbol", { root, query: f, kind: "file" })).matches ?? [];
      const id = m.find((x) => x.path === f)?.id;
      if (!id) continue; // not indexed at all is fine too
      const r = await call("get_node", { root, nodeId: id, includeSource: true });
      expect(JSON.stringify(r)).not.toContain("TOPSECRETKEYMATERIAL");
      expect(r.source).toBeNull();
      expect(r.sourceNote).toMatch(/source not returned/);
      checked++;
    }
    expect(checked).toBe(4);
    const app = (await call("find_symbol", { root, query: "main" })).matches![0]!;
    const ok = await call("get_node", { root, nodeId: app.id, includeSource: true });
    expect(ok.source?.text).toContain("def main()");
  });

  it("caps the returned text and says it was truncated", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "skein-sa2-mcp-"));
    await fs.writeFile(path.join(root, "big.py"), "def big():\n" + "    x = 1\n".repeat(20_000));
    await call("index_workspace", { root });
    const id = (await call("find_symbol", { root, query: "big" })).matches!.find((m) => m.path === "big.py")!.id;
    const r = await call("get_node", { root, nodeId: id, includeSource: true });
    expect(r.source!.text.split("\n").length).toBeLessThanOrEqual(5000);
    expect(r.source!.truncated).toMatch(/source truncated/);
    expect(r.sourceNote).toMatch(/source truncated/);
  });

  it("recognises common secret file names", () => {
    for (const f of [".env", ".env.production", "prod.env", "id_rsa", "id_ed25519.pub", "id_ecdsa", "k.pem", "tls.key", "c.p12", "c.pfx", ".npmrc", ".pypirc", ".netrc", "credentials", "credentials.json", "sub/.aws/credentials"])
      expect(isSecretFile(f), f).toBe(true);
    for (const f of ["env.py", "keys.py", "environment.ts", "id_rsa_parser.c", "README.md"]) expect(isSecretFile(f), f).toBe(false);
  });
});

describe("security audit 2: index_workspace refuses credential folders", () => {
  // a stand-in home folder, so the test never touches the real one
  let home: string; let saved: string | undefined;
  beforeAll(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skein-sa2-home-")));
    for (const d of [".ssh", ".aws/sub", ".config/gcloud", ".kube", ".gnupg", ".docker", "code/app"]) await fs.mkdir(path.join(home, d), { recursive: true });
    await fs.writeFile(path.join(home, ".ssh", "id_rsa"), "TOPSECRETKEYMATERIAL\n");
    await fs.writeFile(path.join(home, "code", "app", "a.py"), "def f():\n    pass\n");
    saved = process.env.HOME; process.env.HOME = home;
    return () => { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; };
  });

  it("refuses the home folder, the filesystem root and well-known secret folders", async () => {
    expect(os.homedir()).toBe(home);
    for (const root of [home, path.parse(home).root, path.join(home, ".ssh"), path.join(home, ".aws", "sub"), path.join(home, ".config", "gcloud"), path.join(home, ".kube"), path.join(home, ".gnupg"), path.join(home, ".docker")]) {
      const r = await call("index_workspace", { root });
      expect(r.error?.code, root).toBe("refused");
      expect(r.error?.message).toMatch(/^refusing to index /);
    }
    const ok = await call("index_workspace", { root: path.join(home, "code", "app") });
    expect(ok.error).toBeUndefined();
  });

  it("refuses a symbolic link that leads into a secret folder", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-sa2-mcp-"));
    const link = path.join(dir, "innocent");
    await fs.symlink(path.join(home, ".ssh"), link);
    const r = await call("index_workspace", { root: link });
    expect(r.error?.code).toBe("refused");
  });
});
