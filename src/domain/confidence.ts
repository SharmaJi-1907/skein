import type { Authority, Confidence } from "./kinds.js";

const RANK: Record<Confidence, number> = { certain: 2, probable: 1, unknown: 0 };

/** A path is as weak as its weakest edge (EC-60, EC-61). */
export function weakest(a: Confidence, b: Confidence): Confidence {
  return RANK[a] <= RANK[b] ? a : b;
}

export function atLeast(c: Confidence, floor: Confidence): boolean {
  return RANK[c] >= RANK[floor];
}

/**
 * D20. The authority bounds what confidence is allowed to claim.
 * Returns the highest confidence this authority may assert.
 */
export function ceilingFor(authority: Authority): Confidence {
  switch (authority) {
    case "structure":
    case "static-syntax":
    case "lsp":
    case "user-assertion":
    case "static-inference":
      return "certain";
    case "identifier-match":
      return "probable";
  }
}

/** Clamp a proposed confidence to what its authority may claim. */
export function clamp(proposed: Confidence, authority: Authority): Confidence {
  return weakest(proposed, ceilingFor(authority));
}
