/**
 * `#define NAME ` with a blank at the end of the line: both C grammars skip that blank together with the line end and take
 * the NEXT line (an `#include`, a function) for the macro's value. The blank is moved in front of the name, so every
 * line and the length of the text stay the same.
 */
export function tidyDefines(text: string): string {
  return text.includes("define") ? text.replace(/^([ \t]*#[ \t]*define)([ \t]+)([A-Za-z_]\w*(?:\([^()\n]*\))?)([ \t]+)(?=\r?$)/gm, "$1$2$4$3") : text;
}
