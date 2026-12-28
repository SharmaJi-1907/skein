/**
 * Bridge sides found in file text rather than in adapter references: configuration and environment keys, database tables,
 * Next.js file-based routes and curl in shell scripts. Each pattern below is a fixed syntax of a file format or a library
 * call (data, like catalog.ts); nothing is inferred from names. Comment lines are skipped. Every side keeps file and line so
 * the engine can attribute it to the unit that contains it.
 */

export interface TextSide {
  kind: "config" | "db" | "http";
  role: "provider" | "consumer";
  identifier: string;
  file: string;
  line: number;
  framework: string;
  method?: string | null;
  /** The side's unit is this qualified name in the file (Next.js exported handlers), else the unit containing the line. */
  unitQn?: string;
  /** For the http route of a Next.js page handler: matching skips the method. */
  note?: string;
  /** curl: the absolute URL as written, so the engine can check its host. */
  url?: string;
}
export interface TextDynamic { kind: "config" | "db" | "http"; role: "provider" | "consumer"; framework: string; text: string; file: string; line: number }

const CODE_EXT = /\.(py|pyi|js|jsx|mjs|cjs|ts|tsx|mts|cts|go|java|kt|kts|scala|cs|c|h|cc|cpp|cxx|hpp|hh|hxx|ino|rs|rb|php|swift|lua)$/i;
const COMMENT = /^\s*(#|\/\/|\*|\/\*|--)/;

function linesOf(text: string): string[] { return text.split("\n"); }

// ------------------------------------------------------------------ bounded scanning helpers
//
// Every pattern below runs over whole files of the analysed project. A regular expression whose body can run to the end
// of the file (`[\s\S]*?</x>`, `[^>]*` before an attribute, a scan for a closing parenthesis) costs O(n) per possible start,
// so a file made of many unclosed starts costs O(n²). The scanners here give the same results as those expressions with a
// bounded amount of work: a delimiter that is not found once is not searched for again from a later start.

/**
 * 1-based line of an offset (the number of "\n" before it, plus one), by binary search over the newline offsets.
 * Counting from the start of the file for every match was itself quadratic in the number of matches.
 */
export function lineIndex(text: string): (offset: number) => number {
  let nl: number[] | null = null;
  return (offset) => {
    if (!nl) { nl = []; for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) nl.push(i); }
    let lo = 0, hi = nl.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (nl[mid]! < offset) lo = mid + 1; else hi = mid; }
    return lo + 1;
  };
}

/**
 * Offsets of `needle` in `text`, walked from the right: `from(max, lo)` yields each occurrence at or before `max`, down to
 * `lo`. (`lastIndexOf` has no lower bound: a miss walks back to the start of the text every time.)
 */
function occurrences(text: string, needle: string): (max: number, lo: number) => Generator<number> {
  let all: number[] | null = null;
  return function* (max, lo) {
    if (!all) { all = []; for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) all.push(i); }
    let a = 0, b = all.length; // first index whose offset > max
    while (a < b) { const mid = (a + b) >> 1; if (all[mid]! <= max) a = mid + 1; else b = mid; }
    for (let k = a - 1; k >= 0 && all[k]! >= lo; k--) yield all[k]!;
  };
}

/** `text.indexOf(needle, from)` remembering its last answer: queries with increasing `from` before that answer cost nothing. */
function nextOf(text: string, needle: string): (from: number) => number {
  let lastFrom = Infinity, lastAt = -1;
  return (from) => {
    if (from >= lastFrom && (lastAt < 0 || from <= lastAt)) return lastAt;
    lastFrom = from; lastAt = text.indexOf(needle, from); return lastAt;
  };
}

// ------------------------------------------------------------------ configuration and environment keys

const ENV_READERS: { framework: string; ext: RegExp; re: RegExp; dyn?: RegExp }[] = [
  { framework: "python os.environ", ext: /\.pyi?$/, re: /\bos\.(?:environ\.get|getenv)\(\s*[rbuRBU]?["']([A-Za-z_][A-Za-z0-9_]*)["']|\b(?:os\.)?environ\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]|\benv(?:\.str|\.int|\.bool|\.list|\.url|\.db)?\(\s*["']([A-Z_][A-Z0-9_]*)["']/g,
    dyn: /\bos\.(?:environ\.get|getenv)\(\s*([A-Za-z_][\w.]*|f["'][^"']*["'])\s*[,)]|\bos\.environ\[\s*([A-Za-z_][\w.]*|f["'][^"']*["'])\s*\]/g },
  { framework: "node process.env", ext: /\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$/, re: /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)|\bprocess\.env\[\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\]|\bimport\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
    dyn: /\bprocess\.env\[\s*([A-Za-z_$][\w$.]*|`[^`]*\$\{[^`]*`)\s*\]/g },
  { framework: "go os.Getenv", ext: /\.go$/, re: /\bos\.(?:Getenv|LookupEnv)\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g, dyn: /\bos\.(?:Getenv|LookupEnv)\(\s*([A-Za-z_][\w.]*)\s*\)/g },
  { framework: "jvm System.getenv", ext: /\.(java|kt|kts|scala)$/, re: /\bSystem\.getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g, dyn: /\bSystem\.getenv\(\s*([A-Za-z_][\w.]*)\s*\)/g },
  { framework: "c getenv", ext: /\.(c|h|cc|cpp|cxx|hpp|hh|hxx|ino)$/, re: /\b(?:std::)?(?:secure_)?getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g },
  { framework: "rust std::env", ext: /\.rs$/, re: /\benv::var(?:_os)?\(\s*"([A-Za-z_][A-Za-z0-9_]*)"|\b(?:option_)?env!\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g },
  { framework: "ruby ENV", ext: /\.rb$/, re: /\bENV\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]|\bENV\.fetch\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g },
  { framework: "php getenv/env()", ext: /\.php$/, re: /\bgetenv\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']|\$_ENV\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']|\benv\(\s*["']([A-Z_][A-Z0-9_]*)["']/g },
  { framework: ".NET Environment", ext: /\.cs$/, re: /\bEnvironment\.GetEnvironmentVariable\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g },
];

export function configSides(path: string, text: string): { sides: TextSide[]; dynamic: TextDynamic[] } {
  const sides: TextSide[] = []; const dynamic: TextDynamic[] = [];
  const base = path.split("/").pop()!;
  const ls = linesOf(text);
  const def = (identifier: string, line: number, framework: string) => sides.push({ kind: "config", role: "provider", identifier, file: path, line, framework });
  // dotenv files
  if (/^\.env(\..+)?$|\.env$/.test(base)) {
    ls.forEach((l, i) => { const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/); if (m && !COMMENT.test(l)) def(m[1]!, i + 1, "dotenv"); });
    return { sides, dynamic };
  }
  // Dockerfile ENV / ARG
  if (/^Dockerfile|\.dockerfile$|^Containerfile/i.test(base)) {
    ls.forEach((l, i) => {
      const m = l.match(/^\s*(ENV|ARG)\s+(.+)$/i); if (!m) return;
      const body = m[2]!;
      // a start only at the beginning of a run of name characters (the leading digits skipped, as a start on them fails): the
      // same names as /([A-Za-z_][A-Za-z0-9_]*)=/g, without retrying every character of a long run that has no "="
      if (/=/.test(body)) for (const kv of body.matchAll(/(?<![A-Za-z0-9_])[0-9]*([A-Za-z_][A-Za-z0-9_]*)=/g)) def(kv[1]!, i + 1, `Dockerfile ${m[1]!.toUpperCase()}`);
      else { const k = body.match(/^([A-Za-z_][A-Za-z0-9_]*)/); if (k) def(k[1]!, i + 1, `Dockerfile ${m[1]!.toUpperCase()}`); }
    });
    return { sides, dynamic };
  }
  // YAML: docker-compose `environment:`, Kubernetes `env: - name:`, GitHub Actions / CI `env:` maps
  if (/\.ya?ml$/i.test(base)) {
    const framework = /(^|\/)\.github\/workflows\//.test(path) ? "GitHub Actions env" : /(^|\/)(docker-)?compose[^/]*\.ya?ml$/.test(path) ? "docker-compose environment" : /^\s*kind:\s*\w+/m.test(text) && /^\s*apiVersion:/m.test(text) ? "Kubernetes env" : "YAML env";
    for (let i = 0; i < ls.length; i++) {
      const head = ls[i]!.match(/^(\s*)(?:-\s+)?(environment|env):\s*(#.*)?$/);
      if (!head) continue;
      const indent = head[1]!.length + (ls[i]!.includes("- ") ? 2 : 0);
      let childIndent = -1;
      for (let j = i + 1; j < ls.length; j++) {
        const l = ls[j]!; if (/^\s*(#.*)?$/.test(l)) continue;
        const ind = l.match(/^(\s*)/)![1]!.length;
        if (ind <= indent) break;
        if (childIndent < 0) childIndent = ind;
        if (ind !== childIndent) continue;
        const item = l.match(/^\s*-\s*(?:name:\s*)?["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*(?:[=:]|$)/) ?? l.match(/^\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*:/);
        if (item) def(item[1]!, j + 1, framework);
      }
    }
    return { sides, dynamic };
  }
  if (!CODE_EXT.test(base)) return { sides, dynamic };
  // code that sets a key for itself and its children: `os.environ.setdefault("K", ...)`, `os.environ["K"] = ...`, `process.env.K = ...`
  ls.forEach((l, i) => {
    if (COMMENT.test(l)) return;
    for (const m of l.matchAll(/\bos\.environ\.setdefault\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']|\bos\.environ\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]\s*=(?!=)|\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/g)) {
      const k = m.slice(1).find((x) => x !== undefined); if (k) def(k, i + 1, "set in code");
    }
  });
  for (const r of ENV_READERS) {
    if (!r.ext.test(base)) continue;
    ls.forEach((l, i) => {
      if (COMMENT.test(l)) return;
      for (const m of l.matchAll(r.re)) { const k = m.slice(1).find((x) => x !== undefined); if (/^\s*=(?!=)/.test(l.slice(m.index! + m[0].length))) continue; if (k) sides.push({ kind: "config", role: "consumer", identifier: k, file: path, line: i + 1, framework: r.framework }); }
      if (r.dyn) for (const m of l.matchAll(r.dyn)) { const t = m.slice(1).find((x) => x !== undefined); if (t && !/^["']/.test(t)) dynamic.push({ kind: "config", role: "consumer", framework: r.framework, text: m[0].slice(0, 120), file: path, line: i + 1 }); }
    });
  }
  return { sides, dynamic };
}

// ------------------------------------------------------------------ database tables

const SQL_IDENT = String.raw`[\`"\[]?([A-Za-z_][\w$]*(?:[\`"\]]?\.[\`"\[]?[A-Za-z_][\w$]*)?)[\`"\]]?`;
const CREATE = new RegExp(String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL\s+|LOCAL\s+)?TEMP(?:ORARY)?\s+|UNLOGGED\s+|VIRTUAL\s+)?(TABLE|VIEW|MATERIALIZED\s+VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?${SQL_IDENT}`, "gi");
const USE = new RegExp(String.raw`\b(FROM|JOIN|INTO|UPDATE|(?:ALTER|DROP|TRUNCATE|LOCK)\s+TABLE(?:\s+IF\s+EXISTS)?)\s+(?:ONLY\s+|IGNORE\s+)?${SQL_IDENT}`, "gi");
const SQL_START = /^\s*\(?\s*(SELECT|INSERT|UPDATE|DELETE|WITH|CREATE|ALTER|DROP|REPLACE|MERGE|TRUNCATE|UPSERT)\b/i;
const NOT_TABLES = new Set(["select", "lateral", "unnest", "values", "set", "where", "dual", "generate_series", "json_each", "json_table", "jsonb_each", "the", "a", "an", "this", "that", "if", "exists", "only", "fetch"]); // JPQL `JOIN FETCH o.pets`: an association path, not a table

/** ORM and migration declarations that name a table literally (the provider side). */
const TABLE_DECLS: { framework: string; ext: RegExp; re: RegExp; scan?: (text: string) => Iterable<RegExpMatchArray> }[] = [
  { framework: "Django Meta.db_table", ext: /\.py$/, re: /\bdb_table\s*=\s*["']([\w.]+)["']/g },
  { framework: "SQLAlchemy __tablename__", ext: /\.py$/, re: /\b__tablename__\s*=\s*["']([\w.]+)["']/g },
  { framework: "SQLAlchemy Table()", ext: /\.py$/, re: /\b(?:sa\.|sqlalchemy\.)?Table\(\s*["']([\w.]+)["']\s*,\s*\w*meta/gi },
  { framework: "Alembic create_table", ext: /\.py$/, re: /\bop\.create_table\(\s*["']([\w.]+)["']/g },
  { framework: "TypeORM @Entity", ext: /\.(ts|js)$/, re: /@Entity\(\s*(?:["']([\w.]+)["']|\{[^}]*?\bname:\s*["']([\w.]+)["'])/g, scan: typeormEntities },
  { framework: "Sequelize tableName", ext: /\.(ts|js)$/, re: /\btableName:\s*["']([\w.]+)["']/g },
  { framework: "Knex createTable", ext: /\.(ts|js|mjs|cjs)$/, re: /\.createTable(?:IfNotExists)?\(\s*["']([\w.]+)["']/g },
  { framework: "JPA @Table", ext: /\.(java|kt)$/, re: /@Table\(\s*(?:name\s*=\s*)?"([\w.]+)"/g },
  { framework: "ActiveRecord table_name", ext: /\.rb$/, re: /\bself\.table_name\s*=\s*["':]([\w.]+)["']?/g },
  { framework: "Rails create_table", ext: /\.rb$/, re: /\bcreate_table\s*\(?\s*[:"']([\w.]+)["']?/g },
  { framework: "Ecto schema", ext: /\.exs?$/, re: /\bschema\s+"([\w.]+)"\s+do/g },
  { framework: "Laravel Schema::create", ext: /\.php$/, re: /\bSchema::create\(\s*["']([\w.]+)["']/g },
  { framework: "Laravel $table", ext: /\.php$/, re: /\bprotected\s+\$table\s*=\s*["']([\w.]+)["']/g },
];
/** Query builders that name a table literally (the consumer side). */
const TABLE_USES: { framework: string; ext: RegExp; re: RegExp }[] = [
  { framework: "Knex query", ext: /\.(ts|js|mjs|cjs)$/, re: /\b(?:knex|db|trx)\(\s*["']([\w.]+)["']\s*\)|\.(?:from|into|table)\(\s*["']([\w.]+)["']\s*\)/g },
  { framework: "Laravel DB::table", ext: /\.php$/, re: /\bDB::table\(\s*["']([\w.]+)["']/g },
];

/**
 * String literals, as the expression
 *   /[rRbBuUfF]{0,2}("""[\s\S]*?"""|'''[\s\S]*?'''|`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/g
 * would find them (`at` is the offset of the opening quote), in linear time: a quote whose literal does not close is not
 * scanned again from a later quote of the same kind inside the failed scan (that quote was escaped, and the scan from it
 * continues exactly as the failed one did), and a triple quote with no closing one is not searched for again.
 */
export function* stringLiterals(text: string): Generator<{ at: number; lit: string }> {
  const n = text.length;
  const failEnd: Record<string, number> = { '"': -1, "'": -1, "`": -1 };
  const noTriple: Record<string, number> = { '"': Infinity, "'": Infinity };
  const QUOTE = /["'`]/g;
  const simple = (q: number, ch: string): number => { // `"(?:\\.|[^"\\\n])*"`: end offset (exclusive), or -1
    if (q < failEnd[ch]!) return -1;
    let i = q + 1;
    for (;;) {
      if (i >= n) break;
      const c = text.charCodeAt(i);
      if (c === ch.charCodeAt(0)) return i + 1;
      if (c === 92) { if (i + 1 >= n || isLineTerminator(text.charCodeAt(i + 1))) break; i += 2; continue; }
      if (c === 10) break;
      i++;
    }
    failEnd[ch] = i; return -1;
  };
  const backtick = (q: number): number => { // `\`(?:\\[\s\S]|[^\`\\])*\``
    if (q < failEnd["`"]!) return -1;
    let i = q + 1;
    for (;;) {
      if (i >= n) break;
      const c = text.charCodeAt(i);
      if (c === 96) return i + 1;
      if (c === 92) { if (i + 1 >= n) break; i += 2; continue; }
      i++;
    }
    failEnd["`"] = i; return -1;
  };
  let pos = 0;
  while (pos < n) {
    QUOTE.lastIndex = pos;
    const qm = QUOTE.exec(text); if (!qm) break;
    const q = qm.index; const ch = text[q]!;
    let end = -1;
    if (ch === "`") end = backtick(q);
    else {
      const tri = ch + ch + ch;
      if (text.startsWith(tri, q) && q + 3 < noTriple[ch]!) {
        const c = text.indexOf(tri, q + 3);
        if (c >= 0) end = c + 3; else noTriple[ch] = q + 3;
      }
      if (end < 0) end = simple(q, ch);
    }
    if (end < 0) { pos = q + 1; continue; }
    yield { at: q, lit: text.slice(q, end) };
    pos = end;
  }
}
function isLineTerminator(c: number): boolean { return c === 10 || c === 13 || c === 0x2028 || c === 0x2029; }

/** `/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm`: a model whose closing brace is never found ends the scan (none closes after it). */
function prismaModels(text: string): { index: number; name: string; body: string }[] {
  const out: { index: number; name: string; body: string }[] = [];
  const head = /^model\s+(\w+)\s*\{/gm, close = /^\}/gm;
  for (let pos = 0; ;) {
    head.lastIndex = pos; const h = head.exec(text); if (!h) break;
    const a = h.index + h[0].length;
    close.lastIndex = a; const e = close.exec(text); if (!e) break;
    out.push({ index: h.index, name: h[1]!, body: text.slice(a, e.index) });
    pos = e.index + 1;
  }
  return out;
}

/**
 * TypeORM `@Entity("t")` / `@Entity({ ..., name: "t" })`, as `/@Entity\(\s*(?:["']([\w.]+)["']|\{[^}]*?\bname:\s*["']([\w.]+)["'])/g`.
 * The options object is searched up to its first "}"; the next `name:` and "}" after an offset are each looked up once.
 */
function* typeormEntities(text: string): Generator<RegExpMatchArray> {
  const head = /@Entity\(\s*/g, plain = /["']([\w.]+)["']/y, NAME = /\bname:\s*["']([\w.]+)["']/g;
  const brace = nextOf(text, "}");
  let nFrom = Infinity; let nHit: RegExpExecArray | null = null;
  const nextName = (from: number) => {
    if (!(from >= nFrom && (nHit === null || from <= nHit.index))) { nFrom = from; NAME.lastIndex = from; nHit = NAME.exec(text); }
    return nHit;
  };
  const mk = (index: number, end: number, a: string | undefined, b: string | undefined): RegExpMatchArray => {
    const m = [text.slice(index, end), a, b] as unknown as RegExpMatchArray; m.index = index; return m;
  };
  for (let pos = 0; ;) {
    head.lastIndex = pos; const h = head.exec(text); if (!h) return;
    const w = h.index + h[0].length;
    plain.lastIndex = w; const p = plain.exec(text);
    if (p) { yield mk(h.index, plain.lastIndex, p[1], undefined); pos = plain.lastIndex; continue; }
    if (text[w] === "{") {
      const g = brace(w + 1); const x = nextName(w + 1);
      if (x && (g < 0 || x.index < g)) { const end = x.index + x[0].length; yield mk(h.index, end, undefined, x[1]); pos = end; continue; }
    }
    pos = h.index + 1;
  }
}

/**
 * Prose ("Update check done", "Delete from file?") starts with the same words as SQL. A literal counts as SQL only when it
 * has a statement's shape, and, unless its first keyword is upper case, also a clause or placeholder only SQL has.
 */
function looksLikeSql(body: string): boolean {
  const shape = /^\s*\(?\s*(SELECT\b[\s\S]+?\bFROM\s+\S|INSERT\s+(?:OR\s+\w+\s+|IGNORE\s+)?INTO\s+\S|UPDATE\s+\S+\s+SET\b|DELETE\s+FROM\s+\S|WITH\s+\w+\s+AS\s*\(|(?:CREATE|ALTER|DROP|TRUNCATE)\b[\s\S]*?\bTABLE\b|REPLACE\s+INTO\s+\S|MERGE\s+INTO\s+\S|UPSERT\s+INTO\s+\S)/i;
  if (!shape.test(body)) return false;
  const first = body.trim().replace(/^\(\s*/, "").split(/\s+/)[0]!;
  if (first === first.toUpperCase()) return true;
  return /\b(WHERE|VALUES|SET|JOIN|GROUP\s+BY|ORDER\s+BY|LIMIT|RETURNING|ON\s+CONFLICT)\b|[?*]|%s|\$\d|:\w+|=\s*\S/i.test(body.replace(/^\s*\w+/, ""));
}

function tableName(raw: string): string { return raw.replace(/[`"[\]]/g, ""); }

export function tableSides(path: string, text: string): { sides: TextSide[]; dynamic: TextDynamic[] } {
  const sides: TextSide[] = []; const dynamic: TextDynamic[] = [];
  const base = path.split("/").pop()!;
  if (/\.sql$/i.test(base)) {
    const lineAt = lineIndex(text);
    for (const m of text.matchAll(CREATE)) sides.push({ kind: "db", role: "provider", identifier: tableName(m[2]!), file: path, line: lineAt(m.index!), framework: "SQL CREATE " + m[1]!.toUpperCase().replace(/\s+/g, " ") });
    return { sides, dynamic };
  }
  if (/\.prisma$/.test(base)) {
    const lineAt = lineIndex(text);
    for (const m of prismaModels(text)) {
      const mapped = m.body.match(/@@map\(\s*"([\w.]+)"\s*\)/);
      sides.push({ kind: "db", role: "provider", identifier: mapped ? mapped[1]! : m.name, file: path, line: lineAt(m.index), framework: "Prisma model" });
    }
    return { sides, dynamic };
  }
  if (!CODE_EXT.test(base) && !/\.exs?$/.test(base)) return { sides, dynamic };
  const lineAt = lineIndex(text);
  for (const d of TABLE_DECLS) if (d.ext.test(base)) for (const m of d.scan ? d.scan(text) : text.matchAll(d.re)) { const t = m.slice(1).find((x) => x !== undefined); if (t) sides.push({ kind: "db", role: "provider", identifier: t, file: path, line: lineAt(m.index!), framework: d.framework }); }
  for (const d of TABLE_USES) if (d.ext.test(base)) for (const m of text.matchAll(d.re)) { const t = m.slice(1).find((x) => x !== undefined); if (t) sides.push({ kind: "db", role: "consumer", identifier: t, file: path, line: lineAt(m.index!), framework: d.framework }); }
  // SQL statements inside string literals
  for (const { at, lit } of stringLiterals(text)) {
    const body = lit.replace(/^("""|'''|["'`])|("""|'''|["'`])$/g, "");
    if (!SQL_START.test(body) || body.length < 10) continue;
    if (!/\b(FROM|INTO|UPDATE|TABLE|JOIN)\b/i.test(body)) continue;
    if (!looksLikeSql(body)) continue;
    // the line of the literal's start; lines inside a multi-line literal are counted from there
    const startLine = lineAt(at);
    const seen = new Set<string>();
    for (const c of body.matchAll(CREATE)) { const t = tableName(c[2]!); seen.add("c:" + t); sides.push({ kind: "db", role: "provider", identifier: t, file: path, line: startLine, framework: "SQL in code (CREATE)" }); }
    for (const u of body.matchAll(USE)) {
      const t = tableName(u[2]!);
      if (NOT_TABLES.has(t.toLowerCase()) || seen.has("c:" + t) || seen.has(t)) continue;
      // `${table}` / `{table}` / `%s` right before means the name is built at runtime
      const after = body.slice(u.index! + u[0].length, u.index! + u[0].length + 2);
      if (/^[{$%]/.test(after) || /[{$]$/.test(u[0])) continue;
      seen.add(t);
      sides.push({ kind: "db", role: "consumer", identifier: t, file: path, line: startLine, framework: "SQL in code" });
    }
    for (const u of body.matchAll(/\b(FROM|JOIN|INTO|UPDATE)\s+(\$\{[^}]*\}|\{[^}]*\}|%s|\?)/gi)) dynamic.push({ kind: "db", role: "consumer", framework: "SQL in code", text: body.slice(Math.max(0, u.index! - 20), u.index! + u[0].length).replace(/\s+/g, " ").slice(0, 120), file: path, line: startLine });
  }
  return { sides, dynamic };
}

// ------------------------------------------------------------------ Next.js file-based routes

/** `pages/api/users/[id].ts` → /api/users/{id}; `app/api/items/route.ts` → /api/items (route groups `(x)` dropped). */
export function nextRoute(path: string): { route: string; router: "pages" | "app" } | null {
  const p = path.replace(/^(?:.*\/)?src\//, (m) => m); // keep any prefix; the markers below anchor the match
  let m = p.match(/(?:^|\/)pages\/(api\/.*)\.(js|jsx|ts|tsx|mjs)$/);
  if (m) return { route: "/" + segs(m[1]!.replace(/\/index$|^index$/, "")), router: "pages" };
  m = p.match(/(?:^|\/)app\/(.*?)\/?route\.(js|ts|mjs)$/);
  if (m) return { route: "/" + segs(m[1]!), router: "app" };
  return null;
}
function segs(s: string): string {
  return s.split("/").filter((x) => x && !/^\(.*\)$/.test(x) && !x.startsWith("@")).map((x) => {
    const c = x.match(/^\[\[?\.\.\.(\w+)\]\]?$/); if (c) return `<path:${c[1]}>`;
    const d = x.match(/^\[(\w+)\]$/); if (d) return `{${d[1]}}`;
    return x;
  }).join("/");
}

// ------------------------------------------------------------------ curl in shell scripts

export function curlSides(path: string, text: string): { sides: TextSide[]; dynamic: TextDynamic[] } {
  const sides: TextSide[] = []; const dynamic: TextDynamic[] = [];
  if (!/\.(sh|bash|zsh)$/.test(path) && !/^#!.*\b(ba|z)?sh\b/.test(text)) return { sides, dynamic };
  linesOf(text).forEach((l, i) => {
    if (COMMENT.test(l) || !/\bcurl\b/.test(l)) return;
    const method = l.match(/\s(?:-X|--request)\s*["']?([A-Z]+)/)?.[1] ?? (/\s(-d|--data\S*|-F|--form)\s/.test(l) ? "POST" : null);
    for (const u of l.matchAll(/["']?((?:https?:\/\/)[^\s"'<>]+)["']?/g)) {
      const url = u[1]!;
      if (/\$/.test(url.replace(/^https?:\/\/[^/]*/, ""))) { dynamic.push({ kind: "http", role: "consumer", framework: "curl", text: url.slice(0, 120), file: path, line: i + 1 }); continue; }
      const pm = url.match(/^https?:\/\/[^/]+(\/[^?#]*)?/);
      sides.push({ kind: "http", role: "consumer", identifier: pm?.[1] ?? "/", file: path, line: i + 1, framework: "curl", method: method ?? "GET", url });
    }
  });
  return { sides, dynamic };
}

// ------------------------------------------------------------------ ROS launch remappings

/** Total argument text returned by launchNodeCalls; nested or unclosed calls in a hostile file cannot make it grow as n². */
const MAX_CALL_TEXT = 4_000_000;

/**
 * Every `Node(...)` call in a Python launch file, with balanced parentheses: [offset, argument text]. A call that never
 * closes runs to the end of the file. Each call's own scan (from its "(", outside any string, skipping escaped characters
 * inside strings) is the reference; all scans are run together in one pass. Scans that are in the same string state at
 * the same offset continue identically from there (only their depth differs by a constant), so at most one lane per
 * string state is kept and each lane closes its pending calls when its depth returns to their starting depth.
 */
export function launchNodeCalls(text: string): [number, string][] {
  const opens: number[] = [];
  for (const m of text.matchAll(/\bNode\(/g)) opens.push(m.index! + 4); // offset of the "("
  if (!opens.length) return [];
  const close = new Array<number>(opens.length).fill(text.length);
  interface Lane { q: string | null; esc: boolean; depth: number; pending: Map<number, number[]> }
  let lanes: Lane[] = [];
  const merge = (a: Lane, b: Lane) => { // b continues exactly as a from here on: move b's pending calls into a, rebased
    if (b.pending.size > a.pending.size) { const t = a.pending; a.pending = b.pending; b.pending = t; const d = a.depth; a.depth = b.depth; b.depth = d; }
    const off = a.depth - b.depth;
    for (const [base, list] of b.pending) { const k = base + off; const cur = a.pending.get(k); if (cur) cur.push(...list); else a.pending.set(k, list); }
  };
  let k = 0;
  for (let i = opens[0]!; i < text.length; i++) {
    if (!lanes.length) { if (k >= opens.length) break; i = opens[k]!; }
    if (k < opens.length && opens[k] === i) {
      let lane = lanes.find((l) => l.q === null && !l.esc);
      if (!lane) { lane = { q: null, esc: false, depth: 0, pending: new Map() }; lanes.push(lane); }
      const list = lane.pending.get(lane.depth); if (list) list.push(k); else lane.pending.set(lane.depth, [k]);
      k++;
    }
    const ch = text[i]!;
    for (const l of lanes) {
      if (l.esc) { l.esc = false; continue; }
      if (l.q) { if (ch === "\\") l.esc = true; else if (ch === l.q) l.q = null; continue; }
      if (ch === '"' || ch === "'") l.q = ch;
      else if (ch === "(") l.depth++;
      else if (ch === ")") { l.depth--; const done = l.pending.get(l.depth); if (done) { for (const j of done) close[j] = i; l.pending.delete(l.depth); } }
    }
    if (lanes.length > 1) {
      const kept: Lane[] = [];
      for (const l of lanes) { const same = kept.find((x) => x.q === l.q && x.esc === l.esc); if (same) merge(same, l); else kept.push(l); }
      lanes = kept;
    }
    if (lanes.some((l) => l.pending.size === 0)) lanes = lanes.filter((l) => l.pending.size > 0);
  }
  const out: [number, string][] = [];
  let budget = MAX_CALL_TEXT;
  for (let j = 0; j < opens.length; j++) {
    const body = text.slice(opens[j]! + 1, close[j]);
    budget -= body.length; if (budget < 0) break;
    out.push([opens[j]! - 4, body]);
  }
  return out;
}

/**
 * ROS launch XML nodes, as `/<node\b([^>]*?)(\/>|>([\s\S]*?)<\/node>)/g` finds them: attribute text, and the element body
 * (undefined for `<node .../>`). The first ">" after a start and the first "</node>" after it are looked up once.
 */
export function launchXmlNodes(text: string): { index: number; attrs: string; body: string | undefined }[] {
  const out: { index: number; attrs: string; body: string | undefined }[] = [];
  const open = /<node\b/g; const gt = nextOf(text, ">"); const end = nextOf(text, "</node>");
  for (let pos = 0; ;) {
    open.lastIndex = pos; const m = open.exec(text); if (!m) break;
    const a = m.index + 5;
    const g = gt(a); if (g < 0) break; // no ">" after this start: no later start can match either
    if (g - 1 >= a && text[g - 1] === "/") { out.push({ index: m.index, attrs: text.slice(a, g - 1), body: undefined }); pos = g + 1; continue; }
    const e = end(g + 1);
    if (e < 0) { pos = m.index + 1; continue; }
    out.push({ index: m.index, attrs: text.slice(a, g), body: text.slice(g + 1, e) });
    pos = e + 7;
  }
  return out;
}

/**
 * `<remap from="a" to="b"/>` pairs of a launch XML element body, as
 * `/<remap\b[^>]*\bfrom\s*=\s*"([^"$]+)"[^>]*\bto\s*=\s*"([^"$]+)"/g` finds them (`[^"]+` when `noDollar` is false): the
 * last `from` of the tag that has a `to` after it, and the last such `to`. Each tag's candidates are examined once.
 */
export function remapPairs(text: string, noDollar: boolean): [string, string][] {
  const out: [string, string][] = [];
  const n = text.length;
  const open = /<remap\b/g, FROM = /from\s*=\s*"/y, TO = /to\s*=\s*"/y;
  const gt = nextOf(text, ">"); const froms = occurrences(text, "from"), tos = occurrences(text, "to");
  const word = (i: number) => i >= 0 && /\w/.test(text[i]!);
  /** End quote of a valid value starting at `x` (`[^"$]+"`), or -1. */
  const value = (x: number): number => { const q = text.indexOf('"', x); return q <= x || (noDollar && text.slice(x, q).includes("$")) ? -1 : q; };
  /** Start of the value of a `name="..."` attribute written at `x`, or -1. */
  const attr = (re: RegExp, x: number): number => { if (word(x - 1)) return -1; re.lastIndex = x; return re.exec(text) ? re.lastIndex : -1; };
  // rightmost valid `to` before each ">" (keyed by that offset), examined down to `lo`
  const toMemo = new Map<number, { lo: number; at: number; q: number }>();
  const rightmostTo = (lo: number, g: number): { at: number; q: number } | null => {
    let m = toMemo.get(g);
    if (!m) { m = { lo: g, at: -1, q: -1 }; toMemo.set(g, m); }
    if (m.at < 0 && lo < m.lo) {
      for (const x of tos(Math.min(m.lo - 1, g - 2), lo)) {
        const v = attr(TO, x); if (v < 0) continue;
        const q = value(v); if (q < 0) continue;
        m.at = x; m.q = q; break;
      }
      if (m.at < 0) m.lo = lo;
    }
    return m.at >= lo ? { at: m.at, q: m.q } : null;
  };
  for (let pos = 0; ;) {
    open.lastIndex = pos; const s = open.exec(text); if (!s) break;
    const o = s.index + 6;
    const gg = gt(o); const g = gg < 0 ? n : gg;
    let found: { v1: string; v2: string; end: number } | null = null;
    for (const x of froms(g - 4, o)) {
      const v = attr(FROM, x); if (v < 0) continue;
      const q1 = value(v); if (q1 < 0) continue;
      const g2r = gt(q1 + 1); const g2 = g2r < 0 ? n : g2r;
      const t = rightmostTo(q1 + 1, g2); if (!t) continue;
      found = { v1: text.slice(v, q1), v2: text.slice(attr(TO, t.at), t.q), end: t.q + 1 }; break;
    }
    if (found) { out.push([found.v1, found.v2]); pos = found.end; continue; }
    if (g >= n) break; // every later start in this tag has a subset of these candidates
    pos = g;
  }
  return out;
}

/**
 * `<tag ... attr"value"` in XML text, as `/<tag[^>]*android:name="([^"]+)"/g` finds them, with `open` matching the `<tag`
 * part (global) and `attr` the literal before the value (`android:name="`): the last such attribute before the tag's first
 * ">" whose value is non-empty and closed. Each tag's candidates are examined once, from the right.
 */
export function tagAttrValues(text: string, open: RegExp, attr: string): { index: number; tag: string; value: string }[] {
  const out: { index: number; tag: string; value: string }[] = [];
  const n = text.length; const gt = nextOf(text, ">"); const attrs = occurrences(text, attr);
  const memo = new Map<number, { lo: number; at: number; q: number }>();
  const rightmost = (lo: number, g: number): { at: number; q: number } | null => {
    let m = memo.get(g);
    if (!m) { m = { lo: g, at: -1, q: -1 }; memo.set(g, m); }
    if (m.at < 0 && lo < m.lo) {
      for (const x of attrs(Math.min(m.lo - 1, g - attr.length), lo)) {
        const v = x + attr.length; const q = text.indexOf('"', v);
        if (q > v) { m.at = x; m.q = q; break; }
      }
      if (m.at < 0) m.lo = lo;
    }
    return m.at >= lo ? { at: m.at, q: m.q } : null;
  };
  for (let pos = 0; ;) {
    open.lastIndex = pos; const s = open.exec(text); if (!s) break;
    const o = s.index + s[0].length;
    const gg = gt(o); const g = gg < 0 ? n : gg;
    const r = rightmost(o, g);
    if (r) { out.push({ index: s.index, tag: s[1] ?? "", value: text.slice(r.at + attr.length, r.q) }); pos = r.q + 1; continue; }
    if (g >= n) break; // every later start before this ">" has a subset of these candidates
    pos = g;
  }
  return out;
}

/** The list text of `remappings=[...]` in a Python Node(...) call, as `/remappings\s*=\s*\[([\s\S]*?)\]/` finds it, or "". */
export function remappingsList(body: string): string {
  const h = /remappings\s*=\s*\[/.exec(body); if (!h) return "";
  const a = h.index + h[0].length; const e = body.indexOf("]", a);
  return e < 0 ? "" : body.slice(a, e); // no "]" after the first head: none after any later head either
}

export interface LaunchNode { pkg: string; exec: string; remaps: [string, string][]; file: string; line: number }

/** Nodes started by a launch file (ROS 1/2 XML, ROS 2 Python) with their literal remappings. */
export function launchNodes(path: string, text: string): LaunchNode[] {
  const out: LaunchNode[] = [];
  const base = path.split("/").pop()!;
  if (/\.launch$|\.launch\.xml$/.test(base) || (/\.xml$/.test(base) && /<launch\b/.test(text))) {
    const lineAt = lineIndex(text);
    for (const m of launchXmlNodes(text)) {
      const attr = (k: string) => m.attrs.match(new RegExp(`\\b${k}\\s*=\\s*"([^"]*)"`))?.[1];
      const remaps = remapPairs(m.body ?? "", true);
      const pkg = attr("pkg"); const exec = attr("type") ?? attr("exec");
      if (pkg && exec) out.push({ pkg, exec, remaps, file: path, line: lineAt(m.index) });
    }
  }
  if (/launch\.py$/.test(base) && /\bNode\(/.test(text)) {
    const lineAt = lineIndex(text);
    for (const [at, body] of launchNodeCalls(text)) {
      const kw = (k: string) => body.match(new RegExp(`\\b${k}\\s*=\\s*["']([^"']+)["']`))?.[1];
      const remaps = [...remappingsList(body).matchAll(/\(\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']\s*\)/g)].map((r) => [r[1]!, r[2]!] as [string, string]);
      const pkg = kw("package"); const exec = kw("executable") ?? kw("node_executable");
      if (pkg && exec) out.push({ pkg, exec, remaps, file: path, line: lineAt(at) });
    }
  }
  return out;
}

/**
 * Source files of a ROS executable: the package folder is the one whose package.xml names `pkg`; inside it, CMake
 * `add_executable(exec a.cpp ...)` lists C++ sources, setup.py/setup.cfg `exec = module.path:main` names a Python module.
 */
export function executableSources(pkg: string, exec: string, texts: Map<string, string>, packages = rosPackages(texts)): string[] {
  return executableEntries(pkg, exec, texts, packages).map((e) => e.file);
}

/** ROS packages: the name in each package.xml → the folders (with a final "/", "" for the top) that hold one of that name. */
export function rosPackages(texts: Map<string, string>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [p, t] of texts) {
    if (!/(^|\/)package\.xml$/.test(p)) continue; const name = /<name>\s*([^<\s]+)\s*<\/name>/.exec(t)?.[1]; if (!name) continue;
    const dir = p.slice(0, -"package.xml".length); const l = out.get(name); if (l) l.push(dir); else out.set(name, [dir]);
  }
  return out;
}

/** The source files of an executable, with the function it starts in when setup.py names one. */
export function executableEntries(pkg: string, exec: string, texts: Map<string, string>, packages = rosPackages(texts)): { file: string; func: string | null }[] {
  const dirs = packages.get(pkg) ?? []; if (dirs.length !== 1) return [];
  const pre = dirs[0]!; const out: { file: string; func: string | null }[] = [];
  let cm = texts.get(pre + "CMakeLists.txt");
  if (cm) {
    const project = /\bproject\s*\(\s*([\w.-]+)/i.exec(cm)?.[1]; if (project) cm = cm.replaceAll("${PROJECT_NAME}", project).replaceAll("${CMAKE_PROJECT_NAME}", project);
    for (const [name, srcs] of cmakeExecutables(cm)) if (name === exec) for (const src of srcs.split(/\s+/)) if (src && !src.startsWith("$") && texts.has(pre + src)) out.push({ file: pre + src, func: null });
  }
  // a script installed under another name: `install(PROGRAMS pkg/x.py RENAME x DESTINATION ...)`
  if (cm && !out.length) for (let a = cm.indexOf("install("); a >= 0; a = cm.indexOf("install(", a + 8)) {
    const e = cm.indexOf(")", a); if (e < 0) break; const w = cm.slice(a + 8, e).trim().split(/\s+/); const r = w.indexOf("RENAME");
    if (w[0] === "PROGRAMS" && r > 0 && w[r + 1] === exec && texts.has(pre + w[1]!)) { out.push({ file: pre + w[1]!, func: null }); break; }
  }
  for (const setup of ["setup.py", "setup.cfg"]) {
    const t = texts.get(pre + setup); if (!t) continue;
    for (const [name, mod, func] of setupEntryPoints(t)) if (name === exec) { const f = pre + mod.replace(/\./g, "/") + ".py"; if (texts.has(f)) out.push({ file: f, func }); }
  }
  // a script installed as it is (`install(PROGRAMS scripts/x.py)`, ROS 1 `type="x.py"`) carries its file name
  if (!out.length && /\.py$/.test(exec)) { const hits = [...texts.keys()].filter((p) => p.startsWith(pre) && p.endsWith("/" + exec)); if (hits.length === 1) out.push({ file: hits[0]!, func: null }); }
  return out;
}

/** CMake `add_executable(name src...)`, as `/add_executable\(\s*([\w.-]+)\s+([^)]*)\)/g`: [name, sources text]. */
function* cmakeExecutables(cm: string): Generator<[string, string]> {
  const head = /add_executable\(\s*([\w.-]+)\s+/g;
  for (let pos = 0; ;) {
    head.lastIndex = pos; const h = head.exec(cm); if (!h) return;
    const a = h.index + h[0].length; const e = cm.indexOf(")", a);
    if (e < 0) return; // no ")" after this call: none after any later one either
    yield [h[1]!, cm.slice(a, e)];
    pos = e + 1;
  }
}

/**
 * setup.py / setup.cfg `name = pkg.module:func`, as `/["']?([\w.-]+)\s*=\s*([\w.]+):(\w+)/g`: [name, module, function]. The name is a
 * whole run of `[\w.-]` (a shorter one is followed by a name character, not by "=" or space), so each run is tried once
 * instead of once per character of it.
 */
export function* setupEntryPoints(t: string): Generator<[string, string, string]> {
  const run = /[\w.-]+/g, tail = /\s*=\s*([\w.]+):(\w+)/y;
  for (let pos = 0; ;) {
    run.lastIndex = pos; const r = run.exec(t); if (!r) return;
    tail.lastIndex = r.index + r[0].length; const m = tail.exec(t);
    if (!m) { pos = r.index + r[0].length; continue; }
    yield [r[0], m[1]!, m[2]!];
    pos = tail.lastIndex;
  }
}
