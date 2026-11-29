import type { DynamicLanguage } from "./common.js";
import { rubyLanguage } from "./ruby.js";
import { phpLanguage } from "./php.js";
import { luaLanguage } from "./lua.js";
import { shellLanguage } from "./shell.js";

/**
 * Name lookup for the dynamic languages of the generic tier, keyed by language id (not by strategy: Ruby, PHP and Lua
 * share the "module-path" strategy id with Rust and Zig). See common.ts for the confidence rules.
 */
export const DYNAMIC_LANGUAGES: Partial<Record<string, DynamicLanguage>> = {
  ruby: rubyLanguage,
  php: phpLanguage,
  lua: luaLanguage,
  shell: shellLanguage,
};
