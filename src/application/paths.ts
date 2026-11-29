import * as path from "node:path";
import * as os from "node:os";
import { contentHash } from "../domain/ids.js";

/** Where the index for a workspace lives. Inside the workspace by default; SKEIN_INDEX_DIR relocates all indexes. */
export function indexPathFor(root: string, opts: { external?: boolean } = {}): string {
  const abs = path.resolve(root);
  const external = opts.external ?? !!process.env.SKEIN_INDEX_DIR;
  if (external) {
    const base = process.env.SKEIN_INDEX_DIR ?? path.join(os.homedir(), ".skein", "indexes");
    return path.join(base, contentHash(abs).slice(0, 20), "index.db");
  }
  return path.join(abs, ".skein", "index.db");
}
