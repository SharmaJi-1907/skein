# Bridges: links with no symbol reference

A bridge joins two pieces of the user's own code that never reference each other in the syntax:
the app calls a URL, the backend declares a route; a ROS node publishes a topic, another subscribes.
Skein matches them on the **literal identifier** and records a `bridges_to` edge. The call shapes it
knows are data in `src/bridges/catalog.ts`; each edge's `meta.framework` names the row that found it.

| Kind | Provider side | Consumer side | Edge direction |
|---|---|---|---|
| `http` | Flask / FastAPI / Starlette / Quart decorators (`@app.get`, `@router.post`, `@bp.route`), `add_url_rule`, `add_api_route`; Django `path` / `re_path` in `urls.py`; Express / Koa-router / Fastify `app.get("/x", handler)`; NestJS `@Get(":id")` | `requests` / `httpx` / `aiohttp` / `urllib`, Django and pytest test clients, `fetch`, `axios` / `ky` / `got` / `superagent`, Angular `HttpClient` | caller → route **handler** |
| `ros` | `rospy.Publisher`, `create_publisher`, `advertise`, `rclc_publisher_init_*`; services `rospy.Service`, `create_service`, `advertiseService` | `rospy.Subscriber`, `create_subscription`, roscpp `subscribe`, `rclc_subscription_init_*`; clients `ServiceProxy`, `create_client`, `serviceClient` | subscriber **callback** → publisher |
| `queue` (MQTT) | paho / mqtt.js / aiomqtt `publish`, `esp_mqtt_client_publish`, `mosquitto_publish`, Paho C `MQTTClient_publish`, Arduino PubSubClient `publish` | `subscribe` of the same libraries | consumer → producer |
| `queue` (other buses, `meta.bus`) | Kafka `producer.send` / `produce`, kafkajs `send`; AMQP `basic_publish(exchange="")`, amqplib `sendToQueue`; Redis `publish`, `xadd`; NATS `publish`; Socket.IO `emit` | `KafkaConsumer(...)`, `subscribe([...])`; `basic_consume(queue=)`, `consume`; Redis `subscribe` / `psubscribe`; NATS `subscribe` (`*`, `>`); Socket.IO `on("event", handler)` | consumer → producer, same bus only |
| `config` | `.env*`, docker-compose `environment:`, Kubernetes `env: - name:`, GitHub Actions / CI `env:`, Dockerfile `ENV` / `ARG` | `os.environ[...]` / `os.getenv`, `process.env.X`, `import.meta.env.X`, `os.Getenv`, `System.getenv`, `getenv`, `env::var`, `ENV[...]`, `getenv` / `env()` (PHP), `Environment.GetEnvironmentVariable` | reader → every file defining the key |
| `db` | `.sql` `CREATE TABLE/VIEW`, CREATE in code, Django `db_table`, SQLAlchemy `__tablename__` / `Table()`, Alembic, TypeORM `@Entity`, Sequelize `tableName`, Knex `createTable`, JPA `@Table`, Rails `create_table` / `table_name`, Ecto, Laravel, Prisma `model` / `@@map` | SQL in string literals (`FROM`, `JOIN`, `INTO`, `UPDATE`, `ALTER/DROP TABLE`), Knex `db("t")` / `.from("t")`, Laravel `DB::table` | code → table definition; several definitions → one unknown edge naming them |
| `http` (more) | Next.js `pages/api/**` (default export) and `app/**/route.ts` (exported `GET`/`POST`/...) | `curl` in shell scripts (`-X`, `-d` → POST) | caller → handler |
| `http` (JVM, .NET) | Spring `@GetMapping`/`@RequestMapping` (class prefix, `method=`, path arrays), JAX-RS `@Path` + `@GET`, Ktor `get("/x")`, ASP.NET `[HttpGet]` + `[Route("api/[controller]")]` (case-insensitive), minimal APIs `MapGet` + `MapGroup` | RestTemplate, WebClient `.get().uri()`, `HttpRequest.newBuilder(URI.create(...))`, OkHttp `Request.Builder().url()`, Retrofit `@GET("path")`, Spring MockMvc `get("/x")`, Ktor client, .NET `HttpClient.GetAsync` (relative paths allowed) | caller → handler |
| `http` (Go, Rust, Ruby, PHP) | net/http `HandleFunc` (Go 1.22 `"GET /x"`), gin/echo/fiber/chi with `Group("/v1")`, axum `.route("/x", get(h))`, actix/rocket `#[get("/x")]`, Rails `get "/x", to: "c#a"`, Sinatra, Laravel `Route::get` (`[C::class, "m"]`), Slim | `http.Get`, `http.NewRequest`, reqwest, Faraday, Net::HTTP, HTTParty, Guzzle | caller → handler |

## Prefixes and handlers

- Routes are composed with their router prefixes when every part is a literal: FastAPI `APIRouter(prefix=)` +
  `include_router(prefix=)`, Flask `Blueprint(url_prefix=)` + `register_blueprint(url_prefix=)` (which replaces the
  blueprint's own), Express `app.use("/api", router)` (also across files through `require`/`import`), NestJS
  `@Controller("users")` + `@Get(":id")`, Django `path("blog/", include("blog.urls"))`.
- A route on a router that is never mounted in visible code, or mounted under a non-literal prefix, is kept but
  **never matched**; it is listed as an entry point with `[prefix unknown: ...]` saying what is missing.
- A route written out literally wins over parameterised routes that also match (`/owners/new` over `/owners/{id}`),
  as in Spring, ASP.NET, Werkzeug and Starlette; the reason says so.
- Routes inside nesting blocks Skein does not follow (chi `Route()`, Ktor `route {}`, axum `.nest()`, actix `scope`,
  rocket `mount("/base")`, Laravel `Route::prefix()->group()`, Slim `->group()`, Rails `namespace`/`scope`) are kept
  partial: listed, never matched. Express routers mounted through chains (`Router().use("/api", api)`) and default
  exports are followed.
- A route is attributed to its handler: the decorated function, the view passed to `path()` / `add_url_rule(view_func=)`,
  the function passed to `router.get("/x", handler)`, the class of `View.as_view()`. A subscription is attributed to its
  callback. Functions passed by name are also `calls` edges with `meta.form = "value"`, so a Django view's impact shows
  `urls.py`.

## Rules the agent must respect when reporting

- Every bridge is `probable`, authority `identifier-match`. Say "probably" and name the identifier and the reason.
- A URL that matches routes in several places is **one `unknown` edge** naming the candidates, never a guess.
- Route parameters match one path segment (`{id}`, `<int:id>`, `:id`); Django `<path:x>` spans segments. Trailing
  slashes are ignored. A route made only of parameters is never matched. HTTP methods must agree when both are known.
- MQTT wildcards `+` and `#` in a subscription match the published topic. Topics and paths are case-sensitive.
- A generic `get` / `publish` / `subscribe` is a side only when the library is proven: the call's head is imported from
  it, the receiver was made by its constructor in the same file (`s = requests.Session()`, `client = mqtt.Client()`),
  a field is declared with its type, or (for decorator and callback styles) the file imports it, in which case the
  topic must also look like one. `cache.get("/x")` on a dict or `bus.publish("a/b")` without an MQTT import is nothing.
- A constant bound once to a literal counts as literal (`TOPIC = "a/b"`, `#define TOPIC "a/b"` defined once in the
  project, `from config import TOPIC`); the reason says so.
- Identifiers built at runtime (f-strings, template literals, `BASE + "/x"`, variables) are never matched. They are
  listed: `list_bridges` with `dynamic: true`, `get_project_facts` category `dynamic_identifiers`, `skein bridges --dynamic`.
- Unmatched sides: `list_bridges` with `unmatchedOnly: true` (CLI `--unmatched`). A provider with no consumer is an
  entry point, a consumer with no provider an exit point (a call to something outside the project).
- Filter with `kind` (http | ros | queue | config | db) and `framework` (substring: flask, fastapi, django, express, nestjs, rclpy, paho, esp_mqtt).
- `impact_of` walks across bridges. A change to a route handler shows the code that calls it, marked probable.

Configuration keys and tables are not nodes: an edge goes to the unit holding the definition (an ORM class) or to the
definition file (`.env`, `docker-compose.yml`, `001_init.sql`); the key or table name is the edge's raw target. Keys read
but defined nowhere are listed in `get_project_facts` category `config_undefined` (required from the environment); tables
used with no definition in `database_tables`. Table and key names are compared case-sensitively. A table name only matches
across schemas when one side has no schema.

Entry points (`get_project_facts` category `entry_points`) also include console scripts (pyproject, setup.cfg, setup.py),
package.json `bin`, argparse/click/typer CLIs, test files, Celery/APScheduler/Spring/NestJS/node-cron jobs, Android
receivers and providers, Procfile, systemd units, docker-compose services, GitHub Actions workflows and ROS launch nodes
(with literal remappings). Exit points also include file writes, subprocesses and hardware writes (GPIO, serial, I2C, SPI,
CAN), one per function. Each points at the unit when Skein parsed it, so `trace_entry_point` can start there.

ROS services and actions (`create_service`/`create_client`, `rclcpp_action`, rclpy `ActionServer`/`ActionClient`) are
answered by one server: a client whose name several servers provide gets one unknown edge naming them. JPQL in `@Query`
names entity classes, so a "table" that is a JVM class of the project is not reported.

Not detected yet: serial and hardware protocol constants, ZeroMQ, Google Pub/Sub, SNS/SQS, ROS remappings applied to
topic matching (they are listed, not applied), Rails `resources`, Django REST Framework routers, and calls on an MQTT
client whose library is included only through another header.
