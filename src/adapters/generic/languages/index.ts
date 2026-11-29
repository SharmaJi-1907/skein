import type { LanguageSpec } from "../spec.js";
import { javascript } from "./javascript.js";
import { typescript } from "./typescript.js";
import { cpp } from "./cpp.js";
import { java } from "./java.js";
import { kotlin } from "./kotlin.js";
import { csharp } from "./csharp.js";
import { scala } from "./scala.js";
import { go } from "./go.js";
import { rust } from "./rust.js";
import { zig } from "./zig.js";
import { ruby } from "./ruby.js";
import { php } from "./php.js";
import { lua } from "./lua.js";
import { shell } from "./shell.js";

/**
 * The generic-tier language registry (D23): the single list that src/application/index.ts (adapters) and
 * src/resolve/index.ts (resolvers) both read. Adding a language = one spec file + one line here + its extensions in
 * src/domain/classify.ts. See docs/adding-a-language.md.
 */
export const GENERIC_LANGUAGES: readonly LanguageSpec[] = [
  javascript,
  typescript,
  cpp,
  java,
  kotlin,
  csharp,
  scala,
  go,
  rust,
  zig,
  ruby,
  php,
  lua,
  shell,
];

export function genericSpecFor(language: string): LanguageSpec | undefined {
  return GENERIC_LANGUAGES.find((s) => s.language === language);
}
