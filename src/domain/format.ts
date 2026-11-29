/**
 * Number formatting for human-facing text only (CLI output, viewer, the facts Markdown a person reads). JSON output and
 * MCP data keep plain numbers and the engine's own strings: only the presentation layer calls these.
 */
export function fmtInt(n: number): string { return Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : String(n); }

/**
 * Adds thousands separators to the counts inside an engine notice or limitation ("48041 symbols" → "48,041 symbols").
 * Only free-standing whole numbers of four or more digits change; digits inside a name, path, version, date, quote,
 * `file:line` anchor or decimal are left as they are.
 */
export function fmtCountsInText(s: string): string {
  return s.replace(/(?<![\w.:/\\#@$%'"`-])\d{4,}(?![\w/\\:%'"`-]|[.,]\d)/g, (d) => fmtInt(Number(d)));
}
