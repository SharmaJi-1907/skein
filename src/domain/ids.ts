import { createHash } from "node:crypto";

/**
 * Deterministic ids. Same inputs → same id on every run (INV-22).
 * Node ids hash kind + qualified name + anchor path. Line numbers are left out so a
 * node keeps its id when code above it moves; kind + path + qualified name is the identity.
 */
export function nodeId(kind: string, path: string, qualifiedName: string): string {
  return "n_" + sha("node", kind, path, qualifiedName);
}

export function edgeId(
  kind: string,
  sourceId: string,
  targetId: string | null,
  rawTarget: string | null,
  anchorPath: string | null,
  line: number | null,
): string {
  return "e_" + sha("edge", kind, sourceId, targetId ?? "", rawTarget ?? "", anchorPath ?? "", String(line ?? ""));
}

export function contentHash(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha(...parts: string[]): string {
  const h = createHash("sha256");
  for (const p of parts) {
    h.update(p);
    h.update("\u0000");
  }
  return h.digest("hex").slice(0, 32);
}
