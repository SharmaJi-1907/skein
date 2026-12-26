import type { GraphStore } from "./store.js";
import type { WalkResult } from "../intake/walk.js";
import { edgeId, nodeId } from "../domain/ids.js";
import type { GraphEdge, GraphNode } from "../domain/kinds.js";
import type { AdapterResult } from "../adapters/contract.js";

/**
 * Structure stage (T6): folders, files and walls become nodes joined by `contains` edges.
 * Also turns one adapter result into unit nodes under its file.
 */

export function folderNodeId(relPath: string): string { return nodeId("folder", relPath, relPath === "" ? "<root>" : relPath); }
export function fileNodeId(relPath: string): string { return nodeId("file", relPath, relPath); }
export function wallNodeId(relPath: string): string { return nodeId("library_wall", relPath, relPath); }
export function unitNodeId(relPath: string, kind: string, qualifiedName: string): string { return nodeId(kind, relPath, qualifiedName); }

function parentFolder(relPath: string): string {
  const i = relPath.lastIndexOf("/");
  return i < 0 ? "" : relPath.slice(0, i);
}
function baseName(relPath: string): string {
  const i = relPath.lastIndexOf("/");
  return i < 0 ? relPath : relPath.slice(i + 1);
}

export function buildStructure(store: GraphStore, walk: WalkResult, rootName: string): void {
  store.transaction(() => {
    const root: GraphNode = { id: folderNodeId(""), kind: "folder", name: rootName, qualifiedName: "<root>", language: "unknown", anchor: null, parentId: null, isWall: false, isOwnCode: true };
    store.insertNode(root);
    const sortedFolders = [...walk.folders].filter((f) => f.relPath !== "").sort((a, b) => a.relPath.split("/").length - b.relPath.split("/").length || (a.relPath < b.relPath ? -1 : 1));
    for (const f of sortedFolders) {
      const n: GraphNode = { id: folderNodeId(f.relPath), kind: "folder", name: baseName(f.relPath), qualifiedName: f.relPath, language: "unknown",
        anchor: { path: f.relPath, startLine: 0, endLine: 0 }, parentId: folderNodeId(parentFolder(f.relPath)), isWall: false, isOwnCode: true };
      store.insertNode(n);
      store.insertEdge(contains(n.parentId!, n.id, f.relPath));
    }
    for (const w of walk.walls) {
      const n: GraphNode = { id: wallNodeId(w.relPath), kind: "library_wall", name: baseName(w.relPath), qualifiedName: w.relPath, language: "unknown",
        anchor: { path: w.relPath, startLine: 0, endLine: 0 }, parentId: folderNodeId(parentFolder(w.relPath)), isWall: true, isOwnCode: false, meta: { reason: w.reason } };
      store.insertNode(n);
      store.insertEdge(contains(n.parentId!, n.id, w.relPath));
    }
    for (const f of walk.files) {
      const n: GraphNode = { id: fileNodeId(f.relPath), kind: "file", name: baseName(f.relPath), qualifiedName: f.relPath, language: f.language,
        anchor: { path: f.relPath, startLine: 1, endLine: 1 }, parentId: folderNodeId(parentFolder(f.relPath)), isWall: false, isOwnCode: true, meta: { size: f.size } };
      store.insertNode(n);
      store.insertEdge(contains(n.parentId!, n.id, f.relPath));
    }
  });
}

/** Synthetic walls for things that are outside the project but still real: the language's standard library, and external packages. */
export function ensureSyntheticWall(store: GraphStore, key: "python-stdlib" | "external-packages" | "c-stdlib" | (string & {}), displayName: string): string {
  const id = wallNodeId(`<${key}>`);
  if (!store.nodeExists(id)) {
    store.insertNode({ id, kind: "library_wall", name: displayName, qualifiedName: `<${key}>`, language: "unknown", anchor: { path: `<${key}>`, startLine: 0, endLine: 0 },
      parentId: folderNodeId(""), isWall: true, isOwnCode: false, meta: { synthetic: true, packages: [] } });
    store.insertEdge(contains(folderNodeId(""), id, `<${key}>`));
  }
  return id;
}

export function insertUnits(store: GraphStore, relPath: string, language: string, result: AdapterResult, opts: { write?: boolean } = {}): Map<string, string> {
  const ids = new Map<string, string>();
  const fid = fileNodeId(relPath);
  // Update file anchor to the real line count (buildStructure resets it on every run).
  const file = store.getNode(fid);
  if (file) { file.anchor = { path: relPath, startLine: 1, endLine: Math.max(1, result.lineCount) }; file.meta = { ...(file.meta ?? {}), lines: result.lineCount }; if (result.fileDoc) file.meta.doc = result.fileDoc; else delete file.meta.doc; store.insertNode(file); }
  if (opts.write === false) {
    for (const n of result.nodes) ids.set(n.qualifiedName, unitNodeId(relPath, n.kind, n.qualifiedName));
    return ids;
  }
  // Parents first: sort by qualified-name depth.
  const nodes = [...result.nodes].sort((a, b) => a.qualifiedName.split(".").length - b.qualifiedName.split(".").length);
  // one node, several definitions (a Python property and its setter): the last one gives the node its place, all give their lines
  const parts = new Map<string, [number, number][]>();
  for (const n of nodes) { const id = unitNodeId(relPath, n.kind, n.qualifiedName); const l = parts.get(id); if (l) l.push([n.startLine, n.endLine]); else parts.set(id, [[n.startLine, n.endLine]]); }
  for (const n of nodes) {
    const id = unitNodeId(relPath, n.kind, n.qualifiedName);
    ids.set(n.qualifiedName, id);
    const parentId = n.parentQualifiedName ? (ids.get(n.parentQualifiedName) ?? fid) : fid;
    const g: GraphNode = { id, kind: n.kind, name: n.name, qualifiedName: n.qualifiedName, language: language as GraphNode["language"],
      anchor: { path: relPath, startLine: n.startLine, endLine: n.endLine }, parentId, isWall: false, isOwnCode: true };
    const all = parts.get(id)!; if (all.length > 1) n.meta = { ...(n.meta ?? {}), parts: all };
    if (n.meta && Object.keys(n.meta).length) g.meta = n.meta;
    store.insertNode(g);
    store.insertEdge(contains(parentId, id, relPath, n.startLine));
  }
  return ids;
}

function contains(parentId: string, childId: string, path: string, line: number | null = null): GraphEdge {
  return { id: edgeId("contains", parentId, childId, null, path, line), kind: "contains", sourceId: parentId, targetId: childId, rawTarget: null,
    confidence: "certain", authority: "structure", reason: null, anchor: line !== null ? { path, startLine: line, endLine: line } : null, conditional: false };
}
