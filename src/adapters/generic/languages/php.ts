import type { SyntaxNode, Tree } from "../../grammar.js";
import { chainedIf, stmtsAfter, caseLabel } from "../body.js";
import type { Declared, Heritage, HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * PHP for the generic tier. Grammar: tree-sitter-php (php, with HTML).
 *
 * PHP resolves names per file at compile time: `namespace X;` and `use A\B as C;` decide what every class, function and
 * constant name in the file means. That is file-local syntax, so this spec applies it (spec.nameOf):
 *  - a class name becomes its fully qualified form with a leading backslash: `User` → `\App\Models\User`;
 *  - a function name becomes `\Fully\Qualified\f` when the file states it (`use function`, a leading `\`), else the
 *    namespace-relative candidate without the leading backslash (`App\Http\f`): PHP tries it first and falls back to
 *    the global `f` at runtime.
 * `self` / `static` / `parent` and `$this` are receivers (`static::` is late static binding: never certain).
 * Classes, interfaces, traits (`use T;` in a class body is an `implements` reference), enums, abstract/static methods,
 * closures and arrow functions (they keep `$this`), typed parameters/properties/returns (meta.types, meta.fieldTypes),
 * PHP 8 attributes (`#[Route('/x')]`, decorate references with literal arguments), `require`/`include` with literal
 * paths (`__DIR__ . '/x.php'` is relative to the file: certain; a bare relative path goes through include_path and the
 * working directory: probable). Name lookup across files is in src/resolve/dynamic/php.ts.
 */

interface PhpState { ns: string; classes: Map<string, string>; functions: Map<string, string>; constants: Map<string, string> }
/**
 * The namespace and `use` imports in force at each point of a file, computed once per parsed tree (before the walk:
 * scope collection already needs qualified names). One segment per `namespace` statement; braced blocks included.
 */
const SEGMENTS = new WeakMap<Tree, { start: number; st: PhpState }[]>();
function state(n: SyntaxNode): PhpState {
  let segs = SEGMENTS.get(n.tree);
  if (!segs) { segs = buildSegments(n.tree.rootNode); SEGMENTS.set(n.tree, segs); }
  let cur = segs[0]!.st;
  for (const s of segs) { if (s.start <= n.startIndex) cur = s.st; else break; }
  return cur;
}
function buildSegments(root: SyntaxNode): { start: number; st: PhpState }[] {
  const fresh = (ns: string): PhpState => ({ ns, classes: new Map(), functions: new Map(), constants: new Map() });
  const segs = [{ start: 0, st: fresh("") }];
  const scan = (stmts: SyntaxNode[]) => {
    for (const c of stmts) {
      if (c.type === "namespace_definition") {
        const nm = c.childForFieldName("name");
        segs.push({ start: c.startIndex, st: fresh(nm ? nm.text.replace(/^\\/, "") : "") });
        const body = c.childForFieldName("body");
        if (body) { scan(body.namedChildren); segs.push({ start: c.endIndex, st: fresh("") }); }
      } else if (c.type === "namespace_use_declaration") {
        for (const u of useClauses(c)) (u.kind === "function" ? segs[segs.length - 1]!.st.functions : u.kind === "const" ? segs[segs.length - 1]!.st.constants : segs[segs.length - 1]!.st.classes).set(u.local.toLowerCase(), u.fq);
      }
    }
  };
  scan(root.namedChildren);
  return segs;
}

interface UseClause { kind: "class" | "function" | "const"; fq: string; short: string; local: string; node: SyntaxNode }
function useClauses(n: SyntaxNode): UseClause[] {
  const kindOf = (x: SyntaxNode | null): "class" | "function" | "const" => { const t = x?.children.find((c) => c?.type === "function" || c?.type === "const")?.type; return t === "function" ? "function" : t === "const" ? "const" : "class"; };
  const declKind = kindOf(n);
  const group = n.childForFieldName("body");
  const prefix = group ? (n.namedChildren.find((c) => c.type === "namespace_name")?.text ?? "") : "";
  const clauses = (group ?? n).namedChildren.filter((c) => c.type === "namespace_use_clause");
  const out: UseClause[] = [];
  for (const cl of clauses) {
    const kind = group && kindOf(cl) !== "class" ? kindOf(cl) : declKind;
    const alias = cl.childForFieldName("alias");
    const target = cl.namedChildren.find((c) => c.id !== alias?.id && (c.type === "name" || c.type === "qualified_name"));
    if (!target) continue;
    const fq = (prefix ? `${prefix}\\${target.text}` : target.text).replace(/^\\/, "");
    const short = fq.split("\\").pop()!;
    out.push({ kind, fq, short, local: alias?.text ?? short, node: cl });
  }
  return out;
}

const RESERVED_CLASS = new Set(["self", "static", "parent"]);

/** Fully qualified class name (`\A\B`) of a class name as written. */
export function qualifyClass(text: string, st: PhpState): string {
  if (text.startsWith("\\")) return text;
  if (RESERVED_CLASS.has(text.toLowerCase())) return text;
  if (text.toLowerCase().startsWith("namespace\\")) return `\\${st.ns ? st.ns + "\\" : ""}${text.slice(10)}`;
  const i = text.indexOf("\\");
  const first = i < 0 ? text : text.slice(0, i);
  const alias = st.classes.get(first.toLowerCase());
  if (alias) return `\\${alias}${i < 0 ? "" : text.slice(i)}`;
  return `\\${st.ns ? st.ns + "\\" : ""}${text}`;
}

/** Function name: `\A\f` when stated, else the namespace-relative candidate `NS\f` (falls back to the global f at runtime). */
function qualifyFunction(text: string, st: PhpState): string {
  if (text.startsWith("\\")) return text;
  const i = text.indexOf("\\");
  if (i < 0) {
    const u = st.functions.get(text.toLowerCase());
    if (u) return `\\${u}`;
    return st.ns ? `${st.ns}\\${text}` : text;
  }
  return qualifyClass(text, st); // a qualified function name: the first segment follows class/namespace aliases
}

function nameOf(n: SyntaxNode): string | null {
  if (n.type !== "name" && n.type !== "qualified_name") return null;
  const p = n.parent;
  const st = state(n);
  if (p?.type === "function_call_expression" && p.childForFieldName("function")?.id === n.id) return qualifyFunction(n.text, st);
  if (p?.type === "namespace_name" || p?.type === "qualified_name") return null;
  return qualifyClass(n.text, st);
}

export function phpStringValue(n: SyntaxNode): string | null {
  switch (n.type) {
    case "argument": {
      if (n.childForFieldName("name")) { const v = n.namedChildren[n.namedChildren.length - 1]; return v && v.type !== "name" ? phpStringValue(v) : null; }
      return n.namedChildren.length === 1 ? phpStringValue(n.namedChildren[0]!) : null;
    }
    case "string": case "encapsed_string": {
      let out = "";
      for (const c of n.namedChildren) {
        if (c.type === "string_content" || c.type === "string_value") out += c.text;
        else if (c.type === "escape_sequence") out += unescapePhp(c.text);
        else return null; // interpolation
      }
      return out;
    }
    case "class_constant_access_expression": {
      // Foo::class → the fully qualified class name
      const [a, b] = n.namedChildren;
      if (a && b && b.text === "class" && (a.type === "name" || a.type === "qualified_name") && !RESERVED_CLASS.has(a.text.toLowerCase())) return qualifyClass(a.text, state(n)).slice(1);
      return null;
    }
    case "array_creation_expression": {
      // [Controller::class, 'method'] → "Controller@method" (the Laravel callback notation); other arrays are not literals
      const els = n.namedChildren.filter((c) => c.type === "array_element_initializer");
      if (els.length !== 2 || els.some((e) => e.namedChildren.length !== 1)) return null;
      const cls = els[0]!.namedChildren[0]!; const m = els[1]!.namedChildren[0]!;
      if (cls.type !== "class_constant_access_expression") return null;
      const c = phpStringValue(cls); const mm = phpStringValue(m);
      return c !== null && mm !== null ? `${c}@${mm}` : null;
    }
    default: return null;
  }
}
function unescapePhp(s: string): string { const m: Record<string, string> = { "\\n": "\n", "\\t": "\t", "\\r": "\r", "\\'": "'", '\\"': '"', "\\\\": "\\", "\\$": "$" }; return m[s] ?? s; }

function typeName(t: SyntaxNode): string | null {
  if (t.type === "optional_type") { const inner = t.namedChildren[0]; return inner ? typeName(inner) : null; }
  if (t.type === "named_type") { const nm = t.namedChildren[0]; if (!nm) return null; if (RESERVED_CLASS.has(nm.text.toLowerCase())) return nm.text.toLowerCase(); return qualifyClass(nm.text, state(t)); }
  if (t.type === "primitive_type") return t.text;
  if (t.type === "name" || t.type === "qualified_name") return qualifyClass(t.text, state(t));
  return null; // union / intersection / DNF types: no single class
}

function phpParameters(fn: SyntaxNode, h: SpecHelpers): Declared[] {
  const ps = h.field(fn, "parameters");
  if (!ps) return [];
  const out: Declared[] = [];
  for (const c of ps.namedChildren) {
    const nm = c.childForFieldName("name"); if (!nm) continue;
    const t = c.childForFieldName("type");
    out.push({ name: nm.text, type: t ? typeName(t) : null, node: nm, field: c.type === "property_promotion_parameter" });
  }
  return out;
}

function phpHeritage(n: SyntaxNode): Heritage[] {
  const out: Heritage[] = [];
  for (const c of n.namedChildren) {
    if (c.type === "base_clause") for (const x of c.namedChildren) out.push({ node: x, relation: n.type === "interface_declaration" ? "implements" : "extends" });
    else if (c.type === "class_interface_clause") for (const x of c.namedChildren) out.push({ node: x, relation: "implements" });
  }
  const body = n.childForFieldName("body");
  for (const c of body?.namedChildren ?? []) if (c.type === "use_declaration") for (const x of c.namedChildren) if (x.type === "name" || x.type === "qualified_name") out.push({ node: x, relation: "implements" });
  return out;
}

const hasChild = (n: SyntaxNode, t: string) => n.namedChildren.some((c) => c.type === t);

function namespaceHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const body = h.field(n, "body");
  return body ? { visit: body.namedChildren } : "handled";
}

/** `use A\B;`, `use A\B as C;`, `use A\{B, C as D};`, `use function A\f;`, `use const A\X;` → imports (names were applied by state()). */
function useHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  for (const u of useClauses(n)) h.addImport({ module: u.fq, names: [u.short], aliases: u.local !== u.short ? { [u.local]: u.short } : {}, style: "from", node: u.node, reason: u.kind === "class" ? null : `use ${u.kind} ${u.fq}` });
  return "handled";
}

/** `require 'x.php'`, `include_once __DIR__ . '/x.php'`. */
function requireHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const arg = n.namedChildren[0];
  const path = arg ? literalPath(arg, h) : null;
  const what = n.type.replace(/_expression$/, "");
  if (path === null) { h.addImport({ module: "?", names: null, style: "dynamic", node: n, reason: `${what} with a path computed at runtime` }); return arg ? { visit: [arg] } : "handled"; }
  if (path.fromDir) h.addImport({ module: path.path, names: null, style: "import", node: n, relativeLevel: 1 });
  else h.addImport({ module: path.path, names: null, style: "dynamic", node: n, reason: `${what} '${path.path}' is searched in include_path and the working directory, which are set at runtime` });
  return "handled";
}

/** A literal path: 'x.php', __DIR__ . '/x.php', dirname(__FILE__) . '/x.php'. fromDir = relative to the including file. */
function literalPath(n: SyntaxNode, h: SpecHelpers): { path: string; fromDir: boolean } | null {
  const u = n.type === "parenthesized_expression" && n.namedChildren.length === 1 ? n.namedChildren[0]! : n;
  const s = h.str(u);
  if (s !== null) return { path: s, fromDir: false };
  if (u.type === "binary_expression" && u.children.some((c) => c?.type === ".")) {
    const l = u.childForFieldName("left"); const r = u.childForFieldName("right");
    const rs = r ? h.str(r) : null;
    if (l && rs !== null && (l.text === "__DIR__" || /^dirname\s*\(\s*__FILE__\s*\)$/.test(l.text))) return { path: "." + (rs.startsWith("/") ? rs : "/" + rs), fromDir: true };
  }
  return null;
}

/** Top-level classes and functions are exported under their short and fully qualified names. */
function exportHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  if (h.owner !== "<module>") return "continue";
  const nm = h.field(n, "name");
  if (!nm) return "continue";
  const st = state(n);
  const local = defName(n)!;
  if (local === nm.text) h.exportName(nm.text, local); // a file with several namespaces exports only fully qualified names
  if (st.ns) h.exportName(`${st.ns}\\${nm.text}`, local);
  return "continue";
}

/** True when a file declares more than one named namespace: its top-level names are then qualified to stay distinct. */
function multiNamespace(n: SyntaxNode): boolean {
  state(n);
  return new Set((SEGMENTS.get(n.tree) ?? []).map((x) => x.st.ns).filter((x) => x)).size > 1;
}
/** Name of a class or function node: the short name, or `Ns\\Name` in a file with several namespaces. */
function defName(n: SyntaxNode): string | null {
  const nm = n.childForFieldName("name");
  if (!nm) return null;
  const ns = state(n).ns;
  return ns && multiNamespace(n) ? `${ns}\\${nm.text}` : nm.text;
}


/** Level 3: `if` with sibling `elseif` / `else` clauses. */
const PHP_IF = chainedIf({
  cond: "condition",
  then: (n) => n.childForFieldName("body"),
  alts: (n) => n.childrenForFieldName("alternative").filter((c): c is NonNullable<typeof c> => !!c),
  isElse: (c) => c.type === "else_clause",
  elseBody: (c) => c.childForFieldName("body"),
});

export const PHP_BUILTIN_FUNCTIONS: ReadonlySet<string> = new Set((
  "strlen strtolower strtoupper ucfirst lcfirst ucwords trim ltrim rtrim str_replace str_ireplace substr substr_count strpos stripos strrpos str_contains str_starts_with str_ends_with " +
  "sprintf printf vsprintf number_format implode explode join str_split str_pad str_repeat strrev strcmp strcasecmp strncmp nl2br htmlspecialchars htmlentities html_entity_decode " +
  "strip_tags addslashes stripslashes md5 sha1 crc32 hash hash_hmac base64_encode base64_decode urlencode urldecode rawurlencode http_build_query parse_str parse_url " +
  "json_encode json_decode serialize unserialize var_dump var_export print_r count sizeof in_array array_key_exists array_keys array_values array_merge array_merge_recursive " +
  "array_map array_filter array_reduce array_walk array_search array_slice array_splice array_unique array_reverse array_flip array_combine array_fill array_fill_keys " +
  "array_pop array_push array_shift array_unshift array_sum array_product array_column array_chunk array_diff array_diff_key array_intersect array_intersect_key array_key_first " +
  "array_key_last array_is_list array_replace range compact extract sort rsort usort uasort uksort ksort krsort asort arsort shuffle min max abs ceil floor round sqrt pow intdiv " +
  "rand mt_rand random_int random_bytes uniqid time microtime hrtime date gmdate mktime strtotime checkdate date_default_timezone_set sleep usleep " +
  "is_array is_string is_int is_integer is_float is_bool is_null is_numeric is_object is_callable is_iterable is_countable is_a is_subclass_of isset unset empty " +
  "intval floatval boolval strval settype gettype get_class get_parent_class get_object_vars get_class_methods method_exists property_exists class_exists interface_exists " +
  "function_exists defined define constant call_user_func call_user_func_array func_get_args func_num_args is_resource spl_autoload_register spl_object_hash spl_object_id " +
  "file_exists is_file is_dir is_readable is_writable file_get_contents file_put_contents fopen fclose fread fwrite fgets feof fflush file unlink mkdir rmdir rename copy " +
  "touch glob scandir realpath basename dirname pathinfo tempnam sys_get_temp_dir getcwd chdir chmod filemtime filesize fputcsv fgetcsv " +
  "preg_match preg_match_all preg_replace preg_replace_callback preg_split preg_quote mb_strlen mb_substr mb_strtolower mb_strtoupper mb_strpos mb_str_split iconv " +
  "header headers_sent setcookie session_start session_id session_destroy http_response_code ob_start ob_get_clean ob_end_clean error_log error_reporting ini_set ini_get " +
  "set_error_handler set_exception_handler trigger_error assert getenv putenv exit die echo print array list iterator_to_array spl_autoload_register " +
  "curl_init curl_setopt curl_setopt_array curl_exec curl_close curl_error curl_getinfo fsockopen stream_context_create filter_var password_hash password_verify " +
  "openssl_encrypt openssl_decrypt bin2hex hex2bin dechex hexdec ord chr array_rand str_word_count wordwrap levenshtein similar_text soundex metaphone version_compare phpversion " +
  "memory_get_usage memory_get_peak_usage gc_collect_cycles debug_backtrace debug_print_backtrace class_implements class_uses array_walk_recursive array_count_values array_pad " +
  "array_flip ctype_digit ctype_alpha ctype_alnum ctype_space ctype_upper ctype_lower lcg_value mb_internal_encoding setlocale nl_langinfo money_format sprintf fprintf vprintf " +
  "escapeshellarg escapeshellcmd exec shell_exec system passthru proc_open popen pclose mail gethostname gethostbyname inet_pton long2ip ip2long array_any array_all array_find"
).split(" "));

export const PHP_BUILTIN_CLASSES: ReadonlySet<string> = new Set((
  "stdClass Exception ErrorException Error TypeError ValueError ArgumentCountError ArithmeticError DivisionByZeroError RuntimeException LogicException " +
  "InvalidArgumentException DomainException LengthException OutOfRangeException OutOfBoundsException RangeException OverflowException UnderflowException UnexpectedValueException " +
  "BadFunctionCallException BadMethodCallException JsonException Throwable Traversable Iterator IteratorAggregate ArrayAccess Countable Serializable JsonSerializable Stringable " +
  "Closure Generator ArrayObject ArrayIterator SplStack SplQueue SplObjectStorage SplFixedArray SplPriorityQueue SplHeap SplFileInfo SplFileObject DirectoryIterator " +
  "RecursiveIteratorIterator RecursiveDirectoryIterator DateTime DateTimeImmutable DateTimeInterface DateTimeZone DateInterval DatePeriod PDO PDOStatement PDOException " +
  "ReflectionClass ReflectionMethod ReflectionProperty ReflectionFunction ReflectionNamedType WeakMap WeakReference Fiber UnitEnum BackedEnum Attribute SensitiveParameter " +
  "mysqli SimpleXMLElement DOMDocument DOMXPath XMLReader XMLWriter ZipArchive finfo IntlDateFormatter NumberFormatter Collator Normalizer CURLFile"
).split(" "));

export const php: LanguageSpec = {
  language: "php",
  grammar: "php",
  family: ["php"],

  classes: {
    class_declaration: { classKind: "class", name: (n) => defName(n), heritage: phpHeritage },
    interface_declaration: { classKind: "interface", name: (n) => defName(n), heritage: phpHeritage },
    trait_declaration: { classKind: "trait", name: (n) => defName(n), heritage: phpHeritage },
    enum_declaration: { classKind: "enum", name: (n) => defName(n), heritage: phpHeritage },
  },
  functions: {
    function_definition: { name: (n) => (n.parent?.type === "program" || n.parent?.type === "compound_statement" && n.parent.parent?.type === "namespace_definition" ? defName(n) : n.childForFieldName("name")?.text ?? null), returns: "return_type" },
    method_declaration: { memberOnly: true, returns: "return_type", modifiers: (n) => ({ static: hasChild(n, "static_modifier"), abstract: hasChild(n, "abstract_modifier") }) },
  },
  functionValues: ["anonymous_function", "arrow_function"],
  lexicalThis: ["anonymous_function", "arrow_function"],
  declarations: {
    assignment_expression: { name: "left", value: "right", localOnly: true, onlyIf: (n) => { const t = n.childForFieldName("left")?.type; return t === "variable_name" || t === "list_literal"; } },
    property_element: { name: "name", value: "default_value", type: (n) => n.parent?.childForFieldName("type") ?? null, field: true },
    foreach_statement: { name: (n) => n.namedChildren.filter((c) => c.type !== "compound_statement" && c.type !== "comment")[1] ?? null, localOnly: true },
    catch_clause: { name: "name", localOnly: true },
  },
  parameters: phpParameters,
  patterns: { names: ["variable_name"], skipFields: ["object", "type"] },
  assignments: {
    assignment_expression: { left: "left", right: "right" },
    augmented_assignment_expression: { left: "left", right: "right" },
  },
  typeName: (t) => typeName(t),
  blocks: ["compound_statement"],
  skip: ["comment", "integer", "float", "boolean", "null", "php_tag", "text_interpolation", "text", "heredoc", "nowdoc", "string_content", "namespace_name"],

  calls: {
    function_call_expression: { callee: "function", args: "arguments" },
    member_call_expression: { receiver: "object", method: "name", args: "arguments" },
    nullsafe_member_call_expression: { receiver: "object", method: "name", args: "arguments" },
    scoped_call_expression: { receiver: "scope", method: "name", args: "arguments" },
    object_creation_expression: { calleeChild: ["name", "qualified_name", "variable_name"], args: "arguments", construct: true },
  },
  identifiers: ["name", "qualified_name", "variable_name", "relative_scope"],
  members: {
    member_access_expression: { object: "object", property: "name" },
    nullsafe_member_access_expression: { object: "object", property: "name" },
  },
  transparent: ["parenthesized_expression", "argument"],
  receivers: { $this: "self", self: "self", static: "cls", parent: "super" },
  nameOf: (n) => nameOf(n),
  fieldKey: (name) => name.replace(/^\$/, ""),
  valueTypes: [],
  globalDefinitions: true,
  stringValue: (n) => phpStringValue(n),
  // Level 3 (docs/level3.md): control flow inside a unit; PHP variables are function-scoped
  body: {
    blockScoped: false,
    assignDeclares: true,
    flow: {
      if_statement: PHP_IF.ifRule,
      else_if_clause: PHP_IF.elifRule,
      for_statement: { kind: "loop", form: "for", body: "body" },
      foreach_statement: { kind: "loop", form: "foreach", body: "body" },
      while_statement: { kind: "loop", form: "while", body: "body" },
      do_statement: { kind: "loop", form: "do-while", body: "body", postTest: true },
      switch_statement: { kind: "branch", form: "switch", condition: "condition", fallthrough: true, arms: (n) => (n.childForFieldName("body")?.namedChildren ?? []).filter((c) => c.type === "case_statement" || c.type === "default_statement").map((c) => {
        const v = c.childForFieldName("value");
        return { label: caseLabel(v, c.type === "default_statement"), body: stmtsAfter(c, (x) => x.id === v?.id) };
      }) },
      try_statement: { kind: "try", body: "body", finally: (n) => n.namedChildren.find((c) => c.type === "finally_clause")?.childForFieldName("body") ?? null,
        handlers: (n) => n.namedChildren.filter((c) => c.type === "catch_clause").map((c) => ({ label: "catch", body: c.childForFieldName("body"), binds: c.childForFieldName("name") })) },
      return_statement: { kind: "exit", form: "return" },
      break_statement: { kind: "exit", form: "break" },
      continue_statement: { kind: "exit", form: "continue" },
      goto_statement: { kind: "exit", form: "goto" },
      expression_statement: (n) => (n.namedChildren[0]?.type === "throw_expression" ? { kind: "exit", form: "throw" } : n.namedChildren[0]?.type === "yield_expression" ? { kind: "exit", form: "yield" } : null),
      comment: { kind: "ignore" }, empty_statement: { kind: "ignore" },
    },
    declares: { foreach_statement: (n) => { const pair = n.namedChildren.find((c) => c.type === "pair"); const v = pair ? pair.namedChildren[pair.namedChildCount - 1] : n.namedChildren[1]; return v && v.type === "variable_name" ? { names: [v, ...(pair && pair.namedChildren[0]?.type === "variable_name" ? [pair.namedChildren[0]] : [])], form: "for", value: n.namedChildren[0] ?? null } : null; } },
  },
  // bridge detection (RawReference.args): named arguments (`name: value`) are keywords; `[k => v]` arrays are entries
  arguments: {
    items: { argument: { key: "name", value: (n) => n.namedChildren[n.namedChildCount - 1] ?? null } },
    lists: ["array_creation_expression"],
    maps: [{ types: ["array_creation_expression"], pair: "array_element_initializer", key: (n) => (n.namedChildCount === 2 ? n.namedChildren[0]! : null), value: (n) => (n.namedChildCount === 2 ? n.namedChildren[1]! : null) }],
    concat: ["."], formatCallees: /(^|\.)(sprintf|vsprintf)$/,
    dynString: (n) => (n.type === "encapsed_string" || n.type === "heredoc") && n.namedChildren.some((c) => c.type !== "string_content" && c.type !== "escape_sequence" && c.type !== "heredoc_start" && c.type !== "heredoc_end" && c.type !== "heredoc_body"),
  },
  conditionals: ["if_statement", "else_clause", "else_if_clause", "switch_statement", "case_statement", "default_statement", "try_statement", "catch_clause", "finally_clause",
    "while_statement", "do_statement", "for_statement", "foreach_statement", "conditional_expression", "match_expression"],
  decorators: {
    types: ["attribute"],
    of: (def) => {
      const out: SyntaxNode[] = [];
      for (const c of def.namedChildren) if (c.type === "attribute_list") for (const g of c.namedChildren) for (const a of g.namedChildren) if (a.type === "attribute") out.push(a);
      return out;
    },
    read: (a) => { const callee = a.namedChildren.find((c) => c.type === "name" || c.type === "qualified_name"); return callee ? { callee, args: a.childForFieldName("parameters") } : null; },
  },
  hooks: {
    namespace_definition: namespaceHook,
    namespace_use_declaration: useHook,
    require_expression: requireHook,
    require_once_expression: requireHook,
    include_expression: requireHook,
    include_once_expression: requireHook,
    use_declaration: () => "handled", // trait use: reported by the class heritage rule
    class_declaration: exportHook,
    interface_declaration: exportHook,
    trait_declaration: exportHook,
    enum_declaration: exportHook,
    function_definition: exportHook,
  },
  exportsMode: "explicit",

  builtins: PHP_BUILTIN_FUNCTIONS,
  builtinTypes: new Set(["int", "float", "string", "bool", "array", "mixed", "void", "null", "callable", "iterable", "object", "never", "false", "true"]),
  resolve: {
    strategy: "module-path",
    extensions: [".php"],
    configFiles: ["composer.json"],
    stdlibWall: { key: "php-builtins", name: "PHP built-in classes and functions" },
    uniqueNameFallback: "always",
  },
};
