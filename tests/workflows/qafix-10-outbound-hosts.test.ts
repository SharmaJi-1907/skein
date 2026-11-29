import { describe, it, expect } from "vitest";
import { indexFixture } from "../helpers.js";
import type { GraphStore } from "../../src/graph/store.js";

/**
 * QA bug 10 (zulip): `requests.get("https://slack.com/api/api.test")` matched the project's `/api/<slug>` route and two calls
 * to https://www.google.com matched `/`, because HTTP matching compared the path only. An absolute URL may match a route
 * only when its host is local (localhost, loopback, *.local/.internal/.lan, a bare service name) or is written as a literal
 * value in the project's config/env files or as a config default; any other host is an exit point "outbound HTTP to <host>".
 */

function bridges(store: GraphStore): string[] {
  const rows = store.db.prepare(`SELECT s.path sp, s.qualified_name s, t.qualified_name t, e.raw_target raw, e.confidence c FROM edges e
    JOIN nodes s ON s.id = e.source_id LEFT JOIN nodes t ON t.id = e.target_id WHERE e.kind = 'bridges_to'`).all() as { sp: string; s: string; t: string | null; raw: string; c: string }[];
  return rows.map((r) => `${r.s} -> ${r.t ?? "?"} [${r.raw}] ${r.c}`).sort();
}

describe("qafix 10: absolute URLs on third-party hosts never match project routes", () => {
  it("matches relative, local, service-name and configured hosts only; lists the rest as outbound HTTP", async () => {
    const { store } = await indexFixture("f109_outbound_hosts");
    try {
      expect(bridges(store)).toEqual([
        "compose_service -> api_dispatch [/api/users] probable",      // bare single-label host (docker-compose service)
        "corp_status -> api_dispatch [/api/status] probable",         // host written in .env
        "invoices -> api_dispatch [/api/invoices] probable",          // host is the config default os.environ.get(..., "https://billing.example.com")
        "local_health -> api_dispatch [/api/health] probable",        // localhost
      ]);
      const exits = store.listFacts("exit_points").map((f) => `${f.key}: ${f.value}`).sort();
      expect(exits).toEqual([
        "outbound HTTP to slack.com: GET https://slack.com/api/api.test  (check_slack)",
        "outbound HTTP to www.google.com: GET https://www.google.com/  (ping_google)",
        "outbound HTTP to www.google.com: GET https://www.google.com/  (ping_google_again)",
      ]);
    } finally { store.close(); }
  });
});
