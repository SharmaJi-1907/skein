import { describe, it, expect } from "vitest";
import { indexFixture } from "../helpers.js";
import type { GraphStore } from "../../src/graph/store.js";
import { impactReport } from "../../src/application/query.js";

/** QA pass 2a (fork A): bridge regressions found on gotify (Go gin + React/TS) and spring-petclinic-reactjs (Spring + React/TS). */

function bridges(store: GraphStore): string[] {
  const rows = store.db.prepare(`SELECT e.confidence c, s.path sp, s.qualified_name s, t.path tp, t.qualified_name t, e.raw_target raw FROM edges e
    JOIN nodes s ON s.id = e.source_id LEFT JOIN nodes t ON t.id = e.target_id WHERE e.kind = 'bridges_to'`).all() as { c: string; sp: string; s: string; tp: string | null; t: string | null; raw: string }[];
  return rows.map((r) => `${r.sp}:${r.s} -> ${r.t ? `${r.tp}:${r.t}` : "?"} [${r.raw}] ${r.c}`).sort();
}

describe("qa2a: gin route groups and one-argument Get calls (gotify)", () => {
  it("composes each group's own prefix, never reads Header.Get/Query().Get/c.Get as routes, keeps inline-group chains partial", async () => {
    const { store } = await indexFixture("f71_gin_groups");
    try {
      expect(bridges(store)).toEqual([
        "web/app.ts:load -> server/router.go:DeleteItem [/admin/items/3] probable", // admin := g.Group("/admin"), not api's prefix
        "web/app.ts:load -> server/router.go:ListItems [/api/items] probable",      // api := g.Group("/api") next to another g.Group in the same unit
        "web/app.ts:load -> server/router.go:Version [/version] probable",
        // no "/token" (URL.Query().Get("token")), "/auth" (c.Get(authKey)) or "/Authorization" (Header.Get): one argument, no handler
      ]);
      const entries = store.listFacts("entry_points").map((f) => f.value);
      expect(entries.some((v) => /Authorization|\/token/.test(v))).toBe(false);
      // g.Group("/user").Use(Auth).POST("", CreateUser): never claimed as the route "/"
      const user = entries.filter((v) => /CreateUser/.test(v));
      expect(user.length).toBe(1);
      expect(user[0]).toMatch(/prefix unknown: the route is registered on a group built inline/);
    } finally { store.close(); }
  });
});

describe("qa2a: JPQL `join fetch`, the ambiguity limitation and framework imports (spring-petclinic)", () => {
  it("never reads FETCH as a table, and words the ambiguity limitation for tables, not only HTTP routes", async () => {
    const { store, report } = await indexFixture("f72_jpql_tables");
    try {
      const tables = store.listFacts("database_tables").map((f) => f.value);
      expect(tables.some((v) => /\bfetch\b/i.test(v))).toBe(false);
      // `visits` is created in two dialect schemas: one unknown edge naming both
      expect(bridges(store)).toEqual(["src/main/java/org/springframework/samples/demo/OwnerRepository.java:OwnerRepository.countVisits -> ? [visits] unknown"]);
      const lim = report.coverage.limitations;
      expect(lim.some((l) => /HTTP call\(s\) match several routes/.test(l))).toBe(false);
      // `org.springframework.dao` shares only the organisation prefix with the project's `org.springframework.samples.demo`: an
      // external package, not "under a package of this project"; the generated `...samples.demo.dto.OwnerDto` stays unknown
      const imps = store.db.prepare("SELECT raw_target raw, confidence c FROM edges WHERE kind IN ('imports', 'uses_library') AND raw_target LIKE 'org.springframework%'").all() as { raw: string; c: string }[];
      expect(imps.map((r) => `${r.raw.split(" ")[0]} ${r.c}`).sort()).toEqual(["org.springframework.dao.DataAccessException probable", "org.springframework.samples.demo.dto.OwnerDto unknown"]);
      expect(lim.some((l) => /^1 cross-boundary reference\(s\) \(an HTTP path, a table name or a ROS service name\) match several definitions/.test(l))).toBe(true);
    } finally { store.close(); }
  });
});

describe("qa2a: Go method of a field passed as a value (gotify auth tests: s.assertQueryRequest(..., s.auth.RequireClient, 401))", () => {
  it("links s.auth.RequireClient as a value through the field's declared type (probable), and a data field passed as a value to nothing", async () => {
    const { store } = await indexFixture("f73_go_method_values");
    try {
      const rows = store.db.prepare(`SELECT s.qualified_name s, t.qualified_name t, e.confidence c, e.raw_target raw FROM edges e JOIN nodes s ON s.id = e.source_id
        LEFT JOIN nodes t ON t.id = e.target_id WHERE e.kind = 'calls' AND s.qualified_name = 'Suite.TestQueryToken'`).all() as { s: string; t: string | null; c: string; raw: string }[];
      expect(rows.map((r) => `${r.s} -> ${r.t ?? "?"} [${r.raw}] ${r.c}`).sort()).toEqual([
        "Suite.TestQueryToken -> Auth.RequireClient [s.auth.RequireClient] probable",
        "Suite.TestQueryToken -> Suite.assertRequest [s.assertRequest] certain",
      ]); // s.limit (an int field) is no edge, not even unknown
      const id = (store.db.prepare("SELECT id FROM nodes WHERE qualified_name = 'Auth.RequireClient'").get() as { id: string }).id;
      const imp = impactReport(store, id, "backward") as { hops: { node: { qualifiedName: string } }[] };
      expect(imp.hops.map((h) => h.node.qualifiedName)).toContain("Suite.TestQueryToken");
    } finally { store.close(); }
  });
});

describe("qa2a: Go grouped `var ( ... )` declarations (gotify router_test.go: `var ( client = &http.Client{} )`)", () => {
  it("makes each variable of a var block a global, so `client.Do` resolves through its type instead of 'not defined in this package'", async () => {
    const { store } = await indexFixture("f74_go_var_block");
    try {
      const globals = (store.db.prepare("SELECT qualified_name q FROM nodes WHERE kind = 'global' ORDER BY q").all() as { q: string }[]).map((r) => r.q);
      expect(globals).toEqual(["client", "limit", "retries", "single"]);
      const rows = store.db.prepare(`SELECT e.kind k, e.raw_target raw, e.confidence c, t.qualified_name t FROM edges e JOIN nodes s ON s.id = e.source_id
        LEFT JOIN nodes t ON t.id = e.target_id WHERE s.qualified_name = 'Run' AND e.kind <> 'contains'`).all() as { k: string; raw: string; c: string; t: string | null }[];
      expect(rows.map((r) => `${r.k} ${r.raw} -> ${r.t ?? "?"} ${r.c}`).sort()).toEqual([
        "calls client.Do -> Client.Do probable",   // was unknown: "'client' is not defined in this package and not imported"
        "calls single.Do -> Client.Do probable",
        "reads_global client -> client certain",
        "reads_global limit -> limit certain",
        "reads_global retries -> retries certain",
        "reads_global single -> single certain",
      ]);
    } finally { store.close(); }
  });
});
