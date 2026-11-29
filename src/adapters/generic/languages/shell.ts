import type { SyntaxNode } from "../../grammar.js";
import { chainedIf, stmtsAfter, caseLabel } from "../body.js";
import type { HookResult, LanguageSpec, SpecHelpers } from "../spec.js";

/**
 * Shell (bash, sh, zsh) for the generic tier. Grammar: tree-sitter-bash. Files: .sh .bash .zsh, and extension-less
 * files whose `#!` line names a shell (src/intake/walk.ts refineShebangs).
 *
 * Every command is reported from its unit (a function, or the script's module code; a script with top-level commands
 * is an entry point). A command whose name is a word:
 *  - `source x` / `. x`: an import (the path is relative to the working directory: probable; `$DIR/x` is unknown);
 *  - `./scripts/build.sh`, `bash tools/x.sh`, `python tools/y.py`: a call of that file's module code, target
 *    "<interpreter> <path>" (resolved as probable: the working directory is not provable);
 *  - `trap handler EXIT`: `handler` named as a value;
 *  - anything else: a call by name (a function of this file or a sourced file; external commands are skipped).
 * A command name built from an expansion (`$CMD args`) is dynamic. Literal arguments are kept (`curl http://...`).
 */


/** Level 3: `if` with sibling `elif` / `else` clauses; the then-part is the statements after the conditions. */
const SH_IF = chainedIf({
  cond: (n) => n.childForFieldName("condition") ?? (n.type === "elif_clause" ? (n.namedChildren[0] ?? null) : null),
  then: (n) => n.namedChildren.filter((c) => c.type !== "elif_clause" && c.type !== "else_clause" && !n.childrenForFieldName("condition").some((x) => x?.id === c.id) && c.type !== "comment" && !(n.type === "elif_clause" && c.id === n.namedChildren[0]?.id)),
  alts: (n) => n.namedChildren.filter((c) => c.type === "elif_clause" || c.type === "else_clause"),
  isElse: (c) => c.type === "else_clause",
  elseBody: (c) => c.namedChildren.filter((x) => x.type !== "comment"),
});

export const SHELL_BUILTINS: ReadonlySet<string> = new Set((
  "echo printf read cd pwd pushd popd dirs export unset set shopt local declare typeset readonly let eval exec exit return shift source . test [ [[ true false " +
  "alias unalias type command builtin hash help history jobs fg bg wait kill trap umask ulimit times getopts mapfile readarray caller compgen complete enable logout disown suspend"
).split(" "));

const INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "python", "python3", "python2", "node", "ruby", "perl", "php", "lua", "luajit", "tsx", "ts-node", "deno", "bun"]);
const WRAPPERS = new Set(["exec", "sudo", "nohup", "time", "command", "env", "xargs", "nice"]);

export function shellString(n: SyntaxNode): string | null {
  switch (n.type) {
    case "word": case "number": return n.namedChildCount ? null : n.text.replace(/\\(.)/g, "$1");
    case "raw_string": return n.text.slice(1, -1);
    case "string": {
      let out = "";
      for (const c of n.namedChildren) { if (c.type === "string_content") out += c.text; else return null; }
      return out;
    }
    case "concatenation": {
      let out = "";
      for (const c of n.namedChildren) { const v = shellString(c); if (v === null) return null; out += v; }
      return out;
    }
    default: return null;
  }
}

const isPath = (s: string) => s.includes("/") && !s.startsWith("/") && !s.startsWith("~") && !/^[a-z]+:\/\//i.test(s);

function commandHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const nameNode = h.field(n, "name");
  const args = n.childrenForFieldName("argument").filter((a): a is SyntaxNode => !!a);
  const walkAll = () => { for (const c of n.namedChildren) if (c.id !== nameNode?.id) h.walk(c); if (nameNode) for (const c of nameNode.namedChildren) if (c.namedChildCount) h.walk(c); };
  if (h.owner === "<module>") h.markEntryPoint("shell script");
  if (!nameNode) { walkAll(); return "handled"; }
  const first = nameNode.namedChildren[0];
  let name = first ? shellString(first) : null;
  if (name === null) {
    h.addReference({ target: nameNode.text.length > 40 ? "<command>" : nameNode.text, node: n, dynamic: true });
    walkAll(); return "handled";
  }
  let rest = args.map((a) => shellString(a));
  // `exec ./x`, `sudo bash x.sh`: look through wrappers
  while (WRAPPERS.has(name) && rest.length && rest[0] !== null && !rest[0]!.startsWith("-")) { name = rest[0]!; rest = rest.slice(1); }
  const lits = rest.filter((x): x is string => x !== null);
  if (name === "source" || name === ".") {
    const p = rest[0];
    if (p === undefined) { walkAll(); return "handled"; }
    if (p === null) h.addImport({ module: "?", names: null, style: "dynamic", node: n, reason: `source with a path built at runtime (${args[0]!.text})` });
    else h.addImport({ module: p, names: null, style: "dynamic", node: n, reason: `source "${p}" is resolved against the working directory (or PATH), which is not known` });
    walkAll(); return "handled";
  }
  if (name === "eval") { h.addReference({ target: "eval", node: n, literalArgs: lits }); walkAll(); return "handled"; } // unknown: see resolve/dynamic/shell.ts
  if (name === "trap") {
    const handler = rest[0];
    if (handler && /^[A-Za-z_][\w:.-]*$/.test(handler)) h.addReference({ target: handler, node: args[0]!, form: "value" });
    walkAll(); return "handled";
  }
  if (isPath(name)) h.addReference({ target: name, node: n, literalArgs: lits });
  else if (INTERPRETERS.has(name)) {
    const script = rest.find((x) => x !== null && !x.startsWith("-"));
    if (script && isPath(script) || (script && /\.(sh|bash|zsh|py|js|mjs|ts|rb|pl|php|lua)$/.test(script) && !script.startsWith("/"))) h.addReference({ target: `${name} ${script}`, node: n, literalArgs: lits });
    else h.addReference({ target: name, node: n, literalArgs: lits });
  } else h.addReference({ target: name, node: n, literalArgs: lits });
  walkAll();
  return "handled";
}

/** A second definition of a function name in the same file is reported (write_global) so the resolver never treats either as fixed. */
const DEFINED = new WeakMap<object, Set<string>>();
function functionHook(n: SyntaxNode, h: SpecHelpers): HookResult {
  const nm = h.field(n, "name")?.text;
  if (!nm) return "continue";
  let seen = DEFINED.get(n.tree); if (!seen) { seen = new Set(); DEFINED.set(n.tree, seen); }
  if (seen.has(nm)) h.addReference({ kind: "write_global", target: nm, node: n, localHead: false });
  seen.add(nm);
  return "continue";
}

export const shell: LanguageSpec = {
  language: "shell",
  grammar: "bash",
  family: ["shell"],

  classes: {},
  functions: { function_definition: { emptyBodyOk: true } },
  functionValues: [],
  declarations: {},
  parameters: () => [],
  patterns: { names: [], skipFields: [] },
  assignments: {},
  typeName: () => null,
  blocks: ["compound_statement", "subshell"],
  skip: ["comment", "heredoc_body", "number", "raw_string", "regex", "ansi_c_string", "file_descriptor"],

  calls: {},
  identifiers: [],
  members: {},
  receivers: {},
  globalDefinitions: true,
  // Level 3 (docs/level3.md): control flow inside a function; shell variables are not tracked (no locals listed)
  body: {
    blockScoped: false,
    blocks: ["do_group"],
    limitations: ["shell variables are not tracked at Level 3; no locals or reads/writes are listed"],
    flow: {
      if_statement: SH_IF.ifRule,
      elif_clause: SH_IF.elifRule,
      for_statement: { kind: "loop", form: "for", body: "body" },
      c_style_for_statement: { kind: "loop", form: "for", body: "body" },
      while_statement: { kind: "loop", form: "while", body: "body" },
      case_statement: { kind: "branch", form: "case", condition: "value", arms: (n) => n.namedChildren.filter((c) => c.type === "case_item").map((c) => {
        const v = c.childForFieldName("value");
        return { label: caseLabel(v, v?.text === "*"), body: stmtsAfter(c, (x) => c.childrenForFieldName("value").some((y) => y?.id === x.id)) };
      }) },
      command: (n) => {
        const name = n.childForFieldName("name")?.text ?? "";
        return name === "return" || name === "exit" ? { kind: "exit", form: "return" } : name === "break" ? { kind: "exit", form: "break" } : name === "continue" ? { kind: "exit", form: "continue" } : null;
      },
      comment: { kind: "ignore" },
    },
  },
  stringValue: (n) => shellString(n),
  conditionals: ["if_statement", "elif_clause", "else_clause", "case_statement", "case_item", "while_statement", "for_statement", "c_style_for_statement", "list", "ternary_expression"],
  hooks: { command: commandHook, function_definition: functionHook },
  exportsMode: "all-top-level",

  builtins: SHELL_BUILTINS,
  builtinTypes: new Set(),
  resolve: {
    strategy: "module-path",
    extensions: [".sh", ".bash", ".zsh"],
    uniqueNameFallback: "never",
  },
};
