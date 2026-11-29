/**
 * Confidence wording for CodeLens, tree view and messages (D9: certain / probable / unknown are never shown the same).
 * Pure; unit-tested.
 */

export type Confidence = "certain" | "probable" | "unknown";

/** Codicon ids: different shapes, not only different colours. */
export const CONFIDENCE_ICON: Record<Confidence, string> = { certain: "pass-filled", probable: "circle-large-outline", unknown: "question" };
export const CONFIDENCE_COLOR: Record<Confidence, string> = { certain: "charts.green", probable: "charts.yellow", unknown: "charts.orange" };
export const CONFIDENCE_LABEL: Record<Confidence, string> = {
  certain: "certain: located unambiguously in the source",
  probable: "probable: rests on an assumption",
  unknown: "unknown: the target could not be determined from source",
};

export interface ImpactSummary { certain: number; probable: number; frontier: number; depthLimitReached?: boolean }

export function summarize(hops: { pathConfidence: string }[], frontier: unknown[], depthLimitReached = false): ImpactSummary {
  let certain = 0, probable = 0;
  for (const h of hops) if (h.pathConfidence === "probable") probable++; else certain++;
  return { certain, probable, frontier: frontier.length, depthLimitReached };
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** CodeLens title. Never says "0 dependents" as if that were safe when unresolved calls exist nearby. */
export function lensTitle(s: ImpactSummary): string {
  const total = s.certain + s.probable;
  const head = total === 0
    ? (s.frontier > 0 ? "0 known dependents" : "no dependents found")
    : `${plural(total, "dependent")}${s.probable ? ` (${s.probable} probable)` : ""}`;
  const tail = s.frontier > 0 ? ` · ${plural(s.frontier, "unresolved call")} may reach it` : "";
  return `${head}${tail}${s.depthLimitReached ? " · depth limit reached" : ""}`;
}

export function lensTooltip(s: ImpactSummary): string {
  const lines = [
    `Certain: ${s.certain} (located unambiguously in the source)`,
    `Probable: ${s.probable} (rests on an assumption; treat as likely)`,
    `Unknown frontier: ${s.frontier} (calls whose target Skein could not determine; each may hide more dependents)`,
  ];
  if (s.certain + s.probable === 0 && s.frontier > 0) lines.push("No dependent was found, but unresolved calls exist nearby: this does not mean the symbol is unused.");
  if (s.depthLimitReached) lines.push("The search stopped at its depth limit; there may be more.");
  lines.push("Click for the impact tree.");
  return lines.join("\n");
}

/** One-line summary for messages and the tree view header. */
export function impactHeadline(name: string, s: ImpactSummary, direction: "backward" | "forward" = "backward"): string {
  const total = s.certain + s.probable;
  const what = direction === "backward" ? "dependent" : "dependency";
  const whats = direction === "backward" ? "dependents" : "dependencies";
  const counts = total === 0 ? `no known ${whats}` : `${total} ${total === 1 ? what : whats} (${s.certain} certain, ${s.probable} probable)`;
  return `${name}: ${counts}${s.frontier ? `; ${plural(s.frontier, "unresolved edge")} on the frontier may hide more` : ""}`;
}
