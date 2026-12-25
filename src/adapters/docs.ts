import type { AdapterResult } from "./contract.js";

/**
 * The comments people wrote about their own code: the docstring or the comment block directly above a definition
 * (`meta.doc` on classes, functions and methods) and the header comment of a file (`fileDoc`). Works on the text of one
 * file for every language. It only quotes; nothing is generated (D4). Only the first paragraph is kept, shortened.
 */
export function attachDocs(result: AdapterResult, text: string): void {
  const lines = text.split(/\r?\n/);
  const python = result.language === "python";
  const starts = new Set<number>();
  for (const n of result.nodes) {
    if (n.kind !== "class" && n.kind !== "function" && n.kind !== "method") continue;
    let at = n.startLine - 2;
    while (at >= 0 && isAttribute(lines[at]!, result.language)) at--;
    starts.add(at + 1);
    const doc = (python ? pythonDocstring(lines, n.startLine - 1) : null) ?? commentEndingAt(lines, at, result.language)?.doc ?? null;
    if (doc) n.meta = { ...(n.meta ?? {}), doc };
  }
  const head = fileDoc(lines, result.language, starts);
  if (head) result.fileDoc = head;
}

const HASH_COMMENTS = new Set(["python", "ruby", "shell", "php"]);
const MAX_COMMENT_LINES = 80;
const MAX_DOC = 240;

/** A decorator, annotation or attribute line between a comment and its definition. */
function isAttribute(line: string, language: string): boolean {
  const t = line.trim();
  return /^@\w/.test(t) || (language === "rust" && t.startsWith("#[")) || (language === "c_sharp" && /^\[.*\]$/.test(t)) || (language === "php" && t.startsWith("#["));
}

function lineComment(line: string, language: string): string | null {
  const t = line.trim();
  if (HASH_COMMENTS.has(language)) { if (t.startsWith("#") && !t.startsWith("#!") && !t.startsWith("#[")) return t.replace(/^#+\s?/, ""); if (language !== "php") return null; }
  if (language === "lua") return t.startsWith("--") && !t.startsWith("--[[") ? t.replace(/^-+\s?/, "") : null;
  return t.startsWith("//") ? t.replace(/^\/\/[/!]*\s?/, "") : null;
}

/** The comment block whose last line is `end` (0-based). */
function commentEndingAt(lines: string[], end: number, language: string): { doc: string | null; start: number } | null {
  if (end < 0 || end >= lines.length) return null;
  if (lines[end]!.trim().endsWith("*/") && !HASH_COMMENTS.has(language) || (language === "php" && lines[end]!.trim().endsWith("*/"))) {
    for (let i = end; i >= 0 && i > end - MAX_COMMENT_LINES; i--) {
      const t = lines[i]!.trim();
      if (t.startsWith("/*")) return { doc: cleanDoc(lines.slice(i, end + 1).map((l) => l.trim().replace(/^\/\*+!?/, "").replace(/\*+\/$/, "").replace(/^\*+\s?/, ""))), start: i };
      if (t.includes("/*")) return null; // a trailing comment on a line of code
    }
    return null;
  }
  const got: string[] = []; let i = end;
  for (; i >= 0 && got.length < MAX_COMMENT_LINES; i--) { const c = lineComment(lines[i]!, language); if (c === null) break; got.unshift(c); }
  return got.length ? { doc: cleanDoc(got), start: i + 1 } : null;
}

/** The header comment (or module docstring) of a file: not a licence, and not the comment of the first definition. */
function fileDoc(lines: string[], language: string, definitions: Set<number>): string | null {
  let i = 0;
  const limit = Math.min(lines.length, 120);
  while (i < limit) {
    const t = lines[i]!.trim();
    if (t === "" || t.startsWith("#!") || t === "<?php" || /^['"]use \w+['"];?$/.test(t)) { i++; continue; }
    if (language === "python" && /^[rRuU]?("""|'''|"|')/.test(t)) return pythonStringAt(lines, i);
    let end = i;
    if (t.startsWith("/*")) { while (end < limit && !lines[end]!.includes("*/")) end++; }
    else if (lineComment(t, language) !== null) { while (end + 1 < limit && lineComment(lines[end + 1]!, language) !== null) end++; }
    else return null;
    if (definitions.has(end + 1)) return null;
    const doc = commentEndingAt(lines, end, language)?.doc;
    if (doc) return doc;
    i = end + 1;
  }
  return null;
}

/** The docstring of the `def`/`class` that starts on line `at`: the first statement after the colon that ends its header. */
function pythonDocstring(lines: string[], at: number): string | null {
  let depth = 0; let quote: string | null = null;
  for (let i = at; i < lines.length && i < at + 100; i++) {
    const l = lines[i]!;
    for (let c = 0; c < l.length; c++) {
      const ch = l[c]!;
      if (quote) { if (ch === "\\") c++; else if (l.startsWith(quote, c)) { c += quote.length - 1; quote = null; } continue; }
      if (ch === "#") break;
      if (ch === '"' || ch === "'") { quote = l.startsWith(ch.repeat(3), c) ? ch.repeat(3) : ch; c += quote.length - 1; continue; }
      if ("([{".includes(ch)) depth++;
      else if (")]}".includes(ch)) depth--;
      else if (ch === ":" && depth === 0) {
        if (l.slice(c + 1).replace(/#.*/, "").trim()) return null; // one-line body
        let j = i + 1; while (j < lines.length && (lines[j]!.trim() === "" || lines[j]!.trim().startsWith("#"))) j++;
        return j < lines.length ? pythonStringAt(lines, j) : null;
      }
    }
    if (quote && quote.length === 1) quote = null;
  }
  return null;
}

function pythonStringAt(lines: string[], at: number): string | null {
  const m = /^\s*[rRuU]?("""|'''|"|')/.exec(lines[at]!); if (!m) return null;
  const q = m[1]!; const got: string[] = [];
  for (let i = at; i < lines.length && i < at + MAX_COMMENT_LINES; i++) {
    const l = i === at ? lines[i]!.slice(m[0].length) : lines[i]!;
    const e = l.indexOf(q);
    if (e >= 0) { got.push(l.slice(0, e)); return cleanDoc(got); }
    if (q.length === 1) return null;
    got.push(l);
  }
  return cleanDoc(got);
}

const DIRECTIVE = /^(eslint|prettier|@?ts-|noqa|type:|pylint|mypy|flake8|ruff|nolint|go:|\+build|rubocop|istanbul|c8 |v8 |biome|jshint|globals?\b|#?region|#?endregion|todo\b|fixme\b|xxx\b|-\*-|coding[:=]|vim:|@flow|shellcheck|frozen_string_literal)/i;
const LICENCE = /copyright|\blicen[sc]e|SPDX|all rights reserved|auto-?generated|do not edit/i;
const SECTION = /^\s*([@\\]\w+|:\w+[^:`]*:(\s|$)|(args|arguments|parameters|params|returns?|raises|yields|examples?|usage|notes?|attributes|throws)\s*:?\s*$|[-=~*#]{3,}\s*$|>>>|```)/i;

/** First paragraph of a comment as one line, at most 240 characters; null for directives, licences, dividers and code. */
export function cleanDoc(raw: string[]): string | null {
  const para: string[] = [];
  for (const r of raw) {
    // control characters are dropped: this text is printed to terminals
    const l = r.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/<\/?(summary|p|remarks|para)>/gi, "").trim();
    if (!l || SECTION.test(l)) { if (para.length) break; continue; }
    para.push(l);
  }
  let s = para.join(" ").replace(/\{@\w+\s+([^}]*)\}/g, "$1").replace(/:[\w:]+:`~?\.?([^`]+)`/g, "$1").replace(/``/g, "`").replace(/\s+/g, " ").replace(/^[-=~*#\s]+|[-=~*#\s]+$/g, "");
  if (s.length < 4 || !/\p{L}{2}/u.test(s) || DIRECTIVE.test(s) || LICENCE.test(raw.join(" "))) return null;
  if (/[;{}]$/.test(s)) return null; // commented-out code
  if (s.length > MAX_DOC) { const cut = s.slice(0, MAX_DOC); const stop = cut.lastIndexOf(". "); s = stop > 60 ? cut.slice(0, stop + 1) : cut.slice(0, cut.lastIndexOf(" ") > 0 ? cut.lastIndexOf(" ") : MAX_DOC) + "…"; }
  return s;
}
