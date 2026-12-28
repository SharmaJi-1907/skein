import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { indexFixture, edgeSignatures, FIXTURES } from "../helpers.js";
import { impactReport, findSymbol, listBridges } from "../../src/application/query.js";
import type { GraphStore } from "../../src/graph/store.js";

/**
 * Bridge families (catalogue in src/bridges/catalog.ts). Each fixture has a golden graph and a hand-written list of the
 * bridges a reader expects from the source, written before the golden was generated, plus near misses that must not match.
 * Regenerate goldens deliberately with: SKEIN_WRITE_EXPECTED=1 npx vitest run tests/workflows/bridges.test.ts
 */

async function golden(name: string) {
  const r = await indexFixture(name);
  const nodes = r.store.db.prepare("SELECT kind, qualified_name q, path FROM nodes WHERE kind NOT IN ('folder') ORDER BY path, kind, q").all();
  const payload = { nodes, edges: edgeSignatures(r.store) };
  const file = path.join(FIXTURES, name, "expected-graph.json");
  if (process.env.SKEIN_WRITE_EXPECTED) await fs.writeFile(file, JSON.stringify(payload, null, 1) + "\n");
  else { const exp = JSON.parse(await fs.readFile(file, "utf8")); expect(payload.nodes).toEqual(exp.nodes); expect(payload.edges).toEqual(exp.edges); }
  return r;
}

function bridges(store: GraphStore): string[] {
  const rows = store.db.prepare(`SELECT e.confidence c, s.path sp, s.qualified_name s, t.path tp, t.qualified_name t, e.raw_target raw FROM edges e
    JOIN nodes s ON s.id = e.source_id LEFT JOIN nodes t ON t.id = e.target_id WHERE e.kind = 'bridges_to'`).all() as { c: string; sp: string; s: string; tp: string | null; t: string | null; raw: string }[];
  return rows.map((r) => `${r.sp}:${r.s} -> ${r.t ? `${r.tp}:${r.t}` : "?"} [${r.raw}] ${r.c}`).sort();
}

describe("bridges: HTTP routes with router prefixes (FastAPI, Flask blueprints, Express, NestJS)", () => {
  it("matches every literal call to its handler, composing prefixes, and nothing else", async () => {
    const { store } = await golden("f50_http_routes");
    try {
      expect(bridges(store)).toEqual([
        "client/app.py:load -> backend/routers/items.py:create_item [/api/items] probable",        // include_router(prefix="/api") + APIRouter(prefix="/items") + "/"
        "client/app.py:load -> backend/routers/items.py:read_item [/api/items/42] probable",       // ... + "/{item_id}"
        "client/app.py:load -> backend/routers/users.py:me [/users/me] probable",                 // include_router without prefix
        "client/app.py:load -> flask_app/app.py:legacy [/legacy] probable",                       // add_url_rule(view_func=legacy): attributed to the view
        "client/app.py:load -> flask_app/views/admin.py:stats [/admin/stats] probable",           // register_blueprint(url_prefix=) replaces the blueprint's own prefix
        "client/app.py:load -> flask_app/views/reports.py:daily [/reports/daily] probable",       // Blueprint(url_prefix="/reports"); `other` has the same relative path but is never registered
        "client/app.py:with_session -> backend/main.py:health [/health] probable",                // receiver made by requests.Session()
        "client/dashboard.ts:show -> web/accounts.controller.ts:AccountsController.create [/accounts] probable", // @Controller("accounts") + @Post()
        "client/dashboard.ts:show -> web/accounts.controller.ts:AccountsController.findOne [/accounts/3] probable",
        "client/dashboard.ts:show -> web/routes/users.js:getUser [/api/users/7] probable",       // app.use("/api/users", require("./routes/users")) + router.get("/:id", getUser)
        "client/dashboard.ts:show -> web/server.js:status [/status] probable",
      ]);
      const exits = store.listFacts("exit_points").map((f) => f.value.split("  ")[0]);
      expect(exits.sort()).toEqual(["/api/items/42", "/ignored/stats", "/orphan/ping"]); // DELETE has no route; orphan router; replaced prefix
      const partial = store.listFacts("entry_points").filter((f) => /prefix unknown/.test(f.value)).map((f) => f.value.split("  ")[0]);
      expect(partial.sort()).toEqual(["/orphan/ping", "/other/daily"]);
      const dyn = store.listFacts("dynamic_identifiers").map((f) => `${f.path}:${f.line}`);
      expect(dyn.sort()).toEqual(["client/app.py:14", "client/dashboard.ts:8"]);
    } finally { store.close(); }
  });
});

describe("bridges: Django urls.py → views (value references, include() prefixes)", () => {
  it("attributes routes to the view, composes include() prefixes and gives the view a non-empty impact", async () => {
    const { store } = await golden("f51_django");
    try {
      expect(bridges(store)).toEqual([
        "blog/tests.py:BlogTests.test_index -> blog/views.py:index [/blog] probable",          // self.client of django.test.TestCase
        "frontend/client.js:load -> blog/views.py:ArchiveView [/blog/archive] probable",      // views.ArchiveView.as_view()
        "frontend/client.js:load -> blog/views.py:about [/about] probable",                   // root urls.py, view imported under an alias
        "frontend/client.js:load -> blog/views.py:detail [/blog/post/5] probable",            // include("blog.urls") under "blog/"
        "frontend/client.js:load -> blog/views.py:feed [/blog/feed/rss] probable",            // re_path with a named group
      ]);
      // `/Blog/archive/` (case) and `/blog/nope/` stay exit points
      expect(store.listFacts("exit_points").map((f) => f.value.split("  ")[0]).sort()).toEqual(["/Blog/archive", "/blog/nope"]);
      const detail = findSymbol(store, "detail", "function")[0]!;
      const r = impactReport(store, detail.id, "backward", 12)!;
      if ("refused" in r) throw new Error("refused");
      const who = r.hops.map((h) => `${h.node.anchor?.path}:${h.node.qualifiedName}:${h.via.kind}`);
      expect(who).toContain("blog/urls.py:<module>:calls");          // path("post/<int:pk>/", views.detail): a value reference
      expect(who).toContain("frontend/client.js:load:bridges_to");
    } finally { store.close(); }
  });
});

describe("bridges: MQTT across firmware C, Python and a JS dashboard", () => {
  it("matches literal and constant topics with wildcards, and ignores look-alike publish/subscribe calls", async () => {
    const { store } = await golden("f52_topics");
    try {
      expect(bridges(store)).toEqual([
        "dashboard/live.js:follow -> fw/node.c:report_state [robot/+] probable",
        "dashboard/live.js:follow -> host/control.py:send [robot/+] probable",
        "fw/node.c:on_connected -> host/control.py:send [robot/cmd] probable",   // #define TOPIC_CMD ↔ CMD = "robot/cmd"
        "host/control.py:watch -> fw/node.c:report_state [robot/state] probable",
      ]);
      // host/bus.py and dashboard/emitter.js call publish() without any MQTT library: no side at all
      const sideFiles = [...store.listFacts("entry_points"), ...store.listFacts("exit_points"), ...store.listFacts("dynamic_identifiers")].map((f) => f.path);
      expect(sideFiles).not.toContain("host/bus.py");
      expect(sideFiles).not.toContain("dashboard/emitter.js");
      expect(store.listFacts("exit_points").map((f) => f.value.split("  ")[0])).toEqual(["Robot/State"]);
      expect(store.listFacts("dynamic_identifiers").map((f) => `${f.path}:${f.line}`)).toEqual(["host/control.py:16"]);
    } finally { store.close(); }
  });
});

describe("bridges: tripwire", () => {
  it("never stores a certain bridge, and every bridge is identifier-match", async () => {
    for (const name of ["f9_bridges", "f50_http_routes", "f51_django", "f52_topics", "f53_config", "f54_tables", "f55_brokers", "f56_next_curl", "qa_ambiguous_routes"]) {
      const { store } = await indexFixture(name);
      try {
        const rows = store.db.prepare("SELECT confidence, authority FROM edges WHERE kind = 'bridges_to'").all() as { confidence: string; authority: string }[];
        expect(rows.length).toBeGreaterThan(0);
        for (const r of rows) { expect(r.confidence).not.toBe("certain"); expect(r.authority).toBe("identifier-match"); }
      } finally { store.close(); }
    }
  });

  it("a generic get/publish on a dict, map or in-process bus is never a bridge side", async () => {
    const { store } = await indexFixture("f50_http_routes");
    try {
      // cache.get("/api/items/42") (dict) and m.get("/status") (Map) are not HTTP calls
      for (const line of [["client/app.py", 16], ["client/dashboard.ts", 10]] as const) {
        expect(listBridges(store).some((b) => b.edge.anchor?.path === line[0] && b.edge.anchor.startLine === line[1])).toBe(false);
        expect(store.listFacts("exit_points").some((f) => f.path === line[0] && f.line === line[1])).toBe(false);
      }
    } finally { store.close(); }
  });
});

const factsOf = (store: GraphStore, cat: string) => store.listFacts(cat).map((f) => `${f.key} | ${f.path}:${f.line}`).sort();

describe("bridges: configuration and environment keys", () => {
  it("links readers to every file that defines the key, lists keys defined nowhere and keys built at runtime", async () => {
    const { store } = await golden("f53_config");
    try {
      expect(bridges(store)).toEqual([
        "api/settings.py:<module> -> .env:.env [DATABASE_URL] probable",                        // os.environ["..."] ↔ .env
        "api/settings.py:<module> -> docker-compose.yml:docker-compose.yml [DATABASE_URL] probable", // ... and compose `environment:` list
        "api/settings.py:<module> -> docker-compose.yml:docker-compose.yml [REDIS_HOST] probable",
        "web/config.ts:token -> .env:.env [API_TOKEN] probable",                                 // process.env["..."]
        "web/config.ts:web/config.ts -> docker-compose.yml:docker-compose.yml [NEXT_PUBLIC_API] probable", // compose `environment:` map; module-level read
        "worker/main.go:queue -> deploy/worker.yaml:deploy/worker.yaml [QUEUE_NAME] probable",   // Kubernetes env: - name:
      ]);
      expect(factsOf(store, "config_undefined")).toEqual(["SECRET_KEY | api/settings.py:8", "ci_mode | worker/main.go:10"]); // case-sensitive: CI_MODE is defined, ci_mode is not
      expect(factsOf(store, "dynamic_identifiers")).toEqual(["config consumer (python os.environ) | api/settings.py:12"]);
      expect(store.listFacts("config_undefined").some((f) => f.key === "COMMENTED_OUT")).toBe(false);
    } finally { store.close(); }
  });
});

describe("bridges: database tables", () => {
  it("links SQL in code and query builders to CREATE TABLE and ORM declarations", async () => {
    const { store } = await golden("f54_tables");
    try {
      expect(bridges(store)).toEqual([
        "app/repo.py:find_user -> migrations/001_init.sql:migrations/001_init.sql [users] probable",
        "app/repo.py:invoices -> app/models.py:Invoice [billing_invoice] probable",               // Meta.db_table: attributed to the model, not Meta
        "app/repo.py:user_orders -> migrations/001_init.sql:migrations/001_init.sql [orders] probable", // multi-line SQL held in a local
        "app/repo.py:user_orders -> migrations/001_init.sql:migrations/001_init.sql [users] probable",
        "svc/store.ts:recent -> migrations/001_init.sql:migrations/001_init.sql [orders] probable", // knex db("orders")
      ]);
      expect(factsOf(store, "database_tables")).toEqual(["Users | app/repo.py:23", "audit_log | svc/store.ts:10"]);
      expect(factsOf(store, "dynamic_identifiers")).toEqual(["db consumer (SQL in code) | app/repo.py:22"]);
    } finally { store.close(); }
  });
});

describe("bridges: message brokers (Kafka, AMQP, Redis, Socket.IO)", () => {
  it("matches each broker only with itself and ignores look-alike calls", async () => {
    const { store } = await golden("f55_brokers");
    try {
      expect(bridges(store)).toEqual([
        "js/notify.js:show -> py/realtime.py:ready [order_ready] probable",          // socket.on("order_ready", show) ← sio.emit
        "js/notify.js:start -> py/producer.py:emit_order [alerts] probable",         // ioredis subscribe ← redis-py publish
        "py/consumer.py:listen -> py/producer.py:enqueue [emails] probable",         // basic_consume(queue=) ← basic_publish(exchange="", routing_key=)
        "py/consumer.py:run -> py/producer.py:emit_order [orders.created] probable", // KafkaConsumer("...") ← producer.send
      ]);
      // named exchange "logs", r.set("orders.created"), socket.on("connect") and js/bus.js leave no side at all
      const all = [...store.listFacts("entry_points"), ...store.listFacts("exit_points")].map((f) => `${f.path}:${f.line}`);
      expect(all.filter((x) => /producer\.py:16|producer\.py:20|notify\.js:9|bus\.js/.test(x))).toEqual([]);
      const metas = listBridges(store).map((b) => b.edge.meta?.bus).sort();
      expect(metas).toEqual(["amqp", "kafka", "redis", "socketio"]);
    } finally { store.close(); }
  });
});

describe("bridges: Next.js file routes and curl", () => {
  it("derives routes from file paths and matches fetch and curl with their methods", async () => {
    const { store } = await golden("f56_next_curl");
    try {
      expect(bridges(store)).toEqual([
        "lib/client.ts:item -> app/api/items/[id]/route.ts:GET [/api/items/42] probable",     // fetch without options is a GET
        "lib/client.ts:item -> pages/api/users/index.ts:handler [/api/users] probable",
        "scripts/smoke.sh:<module> -> app/api/items/[id]/route.ts:DELETE [/api/items/7] probable", // curl -X DELETE
        "scripts/smoke.sh:<module> -> app/api/items/[id]/route.ts:GET [/api/items/7] probable",
      ]);
      expect(factsOf(store, "exit_points")).toEqual(["http call POST | scripts/smoke.sh:4"]);
      expect(factsOf(store, "dynamic_identifiers")).toEqual(["http consumer (curl) | scripts/smoke.sh:5"]);
    } finally { store.close(); }
  });
});

describe("entry and exit points", () => {
  it("finds console scripts, CLIs, tests, schedulers, launch files, deployment units and exits, pointing at code", async () => {
    const { store } = await golden("f57_entries");
    try {
      const entries = factsOf(store, "entry_points").filter((x) => !/^(npm run|main function|conventional entry file|python __main__)/.test(x));
      expect(entries).toEqual([
        "CLI (argparse) | tool/cli.py:6",
        "GitHub Actions workflow | .github/workflows/ci.yml:1",
        "Procfile web | Procfile:1",
        "ROS launch node | launch/bringup.launch.py:7",
        "ROS launch node | launch/robot.launch:2",
        "android receiver | android/app/src/main/java/com/x/BootReceiver.java:3",
        "console script (pyproject) | tool/cli.py:6",
        "scheduled/background task (Celery) | tool/cli.py:20",
        "systemd unit | deploy/tool.service:2",
        "test file (pytest/unittest) | tests/test_cli.py:null",
      ]);
      expect(store.listFacts("entry_points").find((f) => f.key === "ROS launch node" && f.path === "launch/robot.launch")!.value).toMatch(/image→\/camera\/image_raw/);
      expect(factsOf(store, "exit_points")).toEqual(["file write | tool/cli.py:9", "file write | web/save.js:4", "hardware write (GPIO) | fw/blink.c:4", "subprocess | tool/cli.py:11"]);
      // the viewer resolves each to a node: the console script lands on main()
      const ep = store.entryPointsResolved().find((e) => e.key === "console script (pyproject)")!;
      expect(ep.nodeName).toBe("main");
    } finally { store.close(); }
  });
});

describe("bridges: HTTP across Java, Go, Ruby, PHP, Rust and C#", () => {
  it("composes class and group prefixes, follows string handlers, and keeps method and group near misses apart", async () => {
    const { store } = await golden("f58_http_polyglot");
    try {
      expect(bridges(store)).toEqual([
        "clients/Cart.cs:CartClient.Load -> dotnet/CartController.cs:CartController.Get [/api/cart/5] probable",                 // [Route("api/[controller]")] + [HttpGet("{id}")], relative HttpClient path
        "clients/Client.java:Client.form -> spring/OrderController.java:OrderController.form [/api/orders/new] probable",         // @GetMapping({...}) array; literal route preferred over /{id}
        "clients/Client.java:Client.order -> spring/OrderController.java:OrderController.cancel [/api/orders/9/cancel] probable", // @RequestMapping(value=, method=POST) under the class prefix
        "clients/Client.java:Client.order -> spring/OrderController.java:OrderController.get [/api/orders/9] probable",         // RestTemplate field
        "clients/StockApi.java:StockApi.level -> jaxrs/StockResource.java:StockResource.level [/stock/{sku}] probable",        // Retrofit @GET ↔ JAX-RS @Path + @GET
        "clients/bill.php:bill -> laravel/app/InvoiceController.php:InvoiceController.show [/invoices/12] probable",          // [InvoiceController::class, 'show']
        "clients/poll.go:poll -> goapi/main.go:getUser [/v1/users/3] probable",                                              // r.Group("/v1") via recvInit
        "clients/poll.go:poll -> goapi/main.go:health [/healthz] probable",                                                  // Go 1.22 "GET /healthz"
        "clients/sync.rb:sync -> rails/app/controllers/profiles_controller.rb:ProfilesController.show [/profiles/4] probable", // to: "profiles#show"
        "clients/tags.rs:tags -> rust/main.rs:list_tags [/tags] probable",                                                   // axum .route("/tags", get(list_tags))
      ]);
      expect(factsOf(store, "exit_points")).toEqual(["http call GET | clients/poll.go:8", "http call POST | clients/Client.java:18"]);
    } finally { store.close(); }
  });
});

describe("bridges: ROS launch remappings", () => {
  it("applies a literal remapping to the sides of the executable the launch file starts, keeping the original name", async () => {
    const { store } = await golden("f59_ros_launch");
    try {
      // detector (setup.py console script) subscribes "image"; robot.launch.py remaps image → /camera/image_raw; cam_node (CMake) publishes it
      expect(bridges(store)).toEqual([
        "bringup/launch/robot.launch.py:generate_launch_description -> camera/src/cam.cpp:camera/src/cam.cpp [camera/cam_node] probable", // the launch file starts both programs
        "bringup/launch/robot.launch.py:generate_launch_description -> vision/vision/detector.py:main [vision/detector] probable",
        "vision/setup.py:<module> -> vision/vision/detector.py:main [detector] probable",
        "vision/vision/detector.py:Detector.on_image -> camera/src/cam.cpp:Cam.Cam [/camera/image_raw] probable",
      ]);
      expect(listBridges(store, "ros")[0]!.edge.reason).toMatch(/remapped from 'image' by bringup\/launch\/robot\.launch\.py:8/);
      expect(factsOf(store, "exit_points")).toEqual(["ros topic | vision/vision/detector.py:8"]); // the unremapped name, if started without the launch file
    } finally { store.close(); }
  });
});
